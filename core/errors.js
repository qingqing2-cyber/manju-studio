/**
 * 漫剧工坊 —— 错误人话化
 *
 * core/* 里抛出来的错误，一半是「我们已经写好的中文」（人话），
 * 另一半是服务商接口原样回吐的东西，比如：
 *
 *   429 {"error":{"message":"Your account org-xxx request reached organization max RPM: 3…"}}
 *   403 {"error":{"code":"AccountOverdueError","message":"…account has an overdue balance."}}
 *   fetch failed
 *
 * 那种东西直接甩到界面上，用户只能看着一串 JSON 发呆。
 * 所以 IPC 出口统一过一遍 friendly()：能认出来的翻译成人话 + 告诉用户下一步点哪儿，
 * 认不出来的原样保留（宁可露出技术细节，也不要把真因吞掉）。
 */

/**
 * 2026-12-06 审计：状态码不能用裸的 \b401\b 去认。
 *
 * 我们的错误文案大量是中文，而「第401章不存在」「第404镜缺图」「第429行」这类
 * 文本里 401/404/429 前后正好是汉字 —— 在 JS 里汉字算非单词字符，\b 会命中，
 * 于是一句「章节不存在」被翻译成「API Key 不对或已经失效」，用户照着去重填 Key，
 * 真正的原因（章节被删了）永远找不到。
 *
 * 现在要求状态码两侧不能紧贴汉字或数字：前面不能是汉字/数字，后面也不能是。
 * 这样 "429 {...}" / "HTTP 403" / "status=404" 照旧认得，中文里的编号不再误伤。
 */
const HTTP_CODE = (n) => new RegExp(`(?<![\\u4e00-\\u9fa5\\d])${n}(?![\\u4e00-\\u9fa5\\d])`)

/** 常见错误的翻译表。顺序有讲究：更具体的放前面。 */
const RULES = [
  {
    // 免费额度 / 每日免费次数 / 账号冷却等重置：本质都是「没额度了」，不是请求太密集。
    // 必须放在 429 限速规则前面，否则「free-models-per-day」会被误判成「等一分钟再点」。
    re: /free\s*usage\s*limit|free[-_ ]?models[-_ ]?per[-_ ]?day|freerusagelimit|free\s*quota|daily\s*(quota|limit)|insufficient_quota|额度用完|免费额度|资源包|冷却|等它重置/i,
    say: '这个账号没有可用额度了（余额不足 / 免费额度或资源包用完了）。去服务商后台充值、等免费额度重置，或者到设置里换一家通道。',
  },
  {
    re: /insufficient|quota|余额|额度不足|欠费|arrears|account\s*overdue|overdue\s*balance|no\s*available|resource[_ ]?pack|arrears/i,
    say: '这个账号没有可用额度了（余额不足 / 免费额度或资源包用完了）。去服务商后台充值、等免费额度重置，或者到设置里换一家通道。',
  },
  {
    // 2026-12-06 审计补：服务商说「没带钥匙」的原话五花八门，但都不带 401。
    // MiniMax 是 `login fail: Please carry the API secret key in the 'Authorization' field`，
    // 以前这句话一条规则都不命中，最后被 squeeze() 把 JSON 整段剪掉，界面上只剩
    // 「MiniMax 语音 没返回音频：」—— 冒号后面什么都没有，用户完全不知道该干什么。
    re: /api[\s_-]*(secret[\s_-]*)?key|login\s*fail|鉴权失败|密钥(不对|无效|错误|失效)|not\s*authori[sz]ed|missing\s*(api\s*)?key/i,
    say: 'API Key 不对或已经失效。到设置里把这一家的 Key 重新填一次（或在服务商后台重新生成一把）。',
  },
  {
    re: new RegExp(
      'invalid\\s*x-api-key|token\\s*is\\s*invalid|invalid.*api.?key|incorrect\\s*api.?key|unauthori[sz]ed|authentication\\s*error|' +
        HTTP_CODE(401).source,
      'i',
    ),
    say: 'API Key 不对或已经失效。到设置里把这一家的 Key 重新填一次（或在服务商后台重新生成一把）。',
  },
  {
    // 2026-12-06 审计补：`EACCES: permission denied` 里也含 permission denied，
    // 但那是「本机文件没权限」，不是「账号没开通模型」。文件类错误必须排在前面，
    // 否则用户会被引到服务商控制台去开通一个根本不存在的模型。
    re: /eperm|eacces|operation\s*not\s*permitted|access\s*is\s*denied|permission\s*denied.*(open|write|read|rename|unlink)/i,
    say: '没有权限动这个文件或文件夹。换个位置（比如放到 D 盘自己建的目录），或者用管理员身份重开一次。',
  },
  {
    re: new RegExp('modelnotopen|not\\s*authorized|permission\\s*denied|forbidden|' + HTTP_CODE(403).source, 'i'),
    say: '这个账号没开通这个模型，或者没有它的调用权限。去服务商控制台的「开通管理」里开一下。',
  },
  {
    re: new RegExp(
      'reached\\s+organization\\s+max\\s+RPM|rate\\s*limit|too\\s*many\\s*requests|' + HTTP_CODE(429).source,
      'i',
    ),
    say: '被服务商限速了（请求太密集）。等一分钟再点，或者到设置里换一家文本模型 —— 有些账号每分钟只能发 3 次。',
  },
  {
    re: new RegExp(
      'not\\s*found\\s*the\\s*model|model\\s*not\\s*exist|invalidendpointormodel|model\\s*does\\s*not\\s*exist|' +
        HTTP_CODE(404).source,
      'i',
    ),
    say: '服务商那边没有这个模型 —— 多半是已经下线，或者这个接入点没开通。到设置里换一个模型，或点「刷新模型清单」。',
  },
  {
    // 推理型模型的经典坑：它会先「思考」再回答，思考把 max_tokens 吃光之后
    // 正文是空的（或只剩半截 JSON），回包里 finish_reason 是 length。
    // 这种不是网络问题、不是密钥问题，是额度给少了 —— 必须单独认出来，
    // 否则界面上只会显示「JSON 解析失败」，用户完全不知道该调哪儿。
    re: /finish_reason"?\s*[:=]\s*"?length|finish_reason[^\n]{0,20}\blength\b|max_output_tokens|incomplete_details|输出被截断|只输出了思考|思考把\s*token\s*用光|思考吃光|token\s*额度被思考|max_tokens\s*(?:太小|不够)/i,
    say: '输出被截断了 —— 这条模型会先「思考」再回答，token 额度被思考吃光了。把要它输出的内容缩短，或到设置里换一条不思考的模型（deepseek 这类）。',
  },
  {
    // 2026-12-06 审计补：本机服务（ComfyUI / GPT-SoVITS / CosyVoice / Ollama …）没启动时，
    // Node 给的是 `connect ECONNREFUSED 127.0.0.1:8188`。以前这条落到下面的「网络」规则上，
    // 界面告诉用户「检查一下网络（或代理）」—— 用户会去重启路由器，真正该做的是点「启动」。
    // 所以本地地址单独认，必须排在通用网络规则前面。
    re: /(econnrefused|econnreset|etimedout|fetch\s*failed)[^\n]{0,40}(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])|(127\.0\.0\.1|localhost)[^\n]{0,40}(econnrefused|econnreset)/i,
    say: '本机这个服务没在运行。到「设置」里点它的「启动」，或者确认它已经开着、端口没被别的程序占用。',
  },
  {
    re: /enotfound|eai_again|econnrefused|econnreset|etimedout|fetch\s*failed|network\s*error|socket\s*hang\s*up/i,
    say: '连不上服务器。检查一下网络（或代理），也可能是这家服务商临时抽风，过一会儿再试。',
  },
  { re: /enospc/i, say: '磁盘满了，腾点空间再继续。' },
  { re: /ebusy|device\s*or\s*resource\s*busy/i, say: '这个文件正被别的程序占用（多半是正在播放的视频）。关掉它再试。' },
  { re: /enoent/i, say: '找不到这个文件，可能已经被删掉或改名了。' },
  // 2026-12-06 审计补：超时。以前 `timeout of 60000ms exceeded` 原样透出，
  // 用户不知道是「网络慢」还是「服务商卡住了」。
  {
    re: /timeout\s+of\s+\d+\s*ms\s+exceeded|etimedout|timed?\s*out|请求超时|等待超时/i,
    say: '等太久了还没回音。可能是网络慢或服务商卡住，过一会儿再试；连续几次都这样，就到设置里换一家通道。',
  },
  {
    // 这类是「我们自己的代码传了空值」而不是用户操作错，但界面上必须说人话，
    // 否则用户只看到 `The "path" argument must be of type string`。
    re: /must\s*be\s*of\s*type\s*string|received\s*undefined|cannot\s*read\s*propert(y|ies)\s+of\s+(undefined|null)/i,
    say: '软件内部出了个错（有一步没拿到该有的数据）。先重试一次；还不行就重启软件，并把这一步的操作告诉作者。',
  },
  { re: /unexpected\s*token|json\s*parse|is\s*not\s*valid\s*json/i, say: '服务商回了一段看不懂的内容（不是正常的 JSON）。多半是它那边出错了或返回了网页，过一会儿再试。' },
]

/**
 * 「这个账号没额度了」的判据 —— 单独抽出来给两边共用。
 *
 * 为什么不能只看 friendly()：额度错误和「被限速」在服务商那边都可能是 429，
 * 但处理方式完全相反 —— 限速等一分钟就好，额度没了要换模型。渲染层要在
 * 长任务中途判断「该不该暂停」，核心层要在抛错时打标记，两边标准必须一致。
 */
/** 额度耗尽错误统一带这个 code，渲染层据此暂停任务而不是记一次失败。 */
export const QUOTA_CODE = 'QUOTA_EXHAUSTED'

const QUOTA_RE = new RegExp(
  [
    'free\\s*usage\\s*limit', 'free[-_ ]?models[-_ ]?per[-_ ]?day', 'freerusagelimit',
    'free\\s*quota', 'daily\\s*(quota|limit)', 'insufficient_quota', 'resource[_ ]?pack',
    '额度用完', '免费额度', '资源包', '余额不足', '额度不足', '欠费', '冷却', '等它重置',
    'overdue[-_ ]?payment', 'overdue\\s*balance', 'account\\s*overdue', 'arrears',
    '"code"\\s*:\\s*"?1113', 'no\\s*available\\s*resource', '无可用资源',
    // 2026-11-07 补：OpenRouter 402 的原话是 Insufficient credits；Cline 余额也是美元额度
    'insufficient\\s+credits?', 'payment\\s+required', 'credit\\s+balance', 'out\\s+of\\s+credits?',
    'add\\s+credits?', 'top\\s?up', '充值',
  ].join('|'),
  'i',
)

/** 这段错误文本是不是「没额度了」。传 Error 或字符串都行。 */
export function isQuotaError(err) {
  const text = err instanceof Error ? err.message : String(err ?? '')
  if (!text) return false
  if (err && typeof err === 'object' && err.code === QUOTA_CODE) return true
  return QUOTA_RE.test(text)
}

/**
 * 造一个「额度没了」的错误。
 * message 保留原始细节（排障要看是哪家哪条），code 给程序判断用。
 */
export function quotaError(detail) {
  const e = new Error(String(detail || '这个账号没有可用额度了'))
  e.code = QUOTA_CODE
  return e
}

/** 太长的一律截断，界面上放不下。 */
const MAX = 320

/** 把一段可能带 JSON 的错误正文收干净：去掉尾部的大段 JSON。 */
function squeeze(text) {
  const s = String(text || '').trim()
  if (!s) return ''
  // 「429 {...}」这种：状态码留着，JSON 扔掉。
  const brace = s.indexOf('{')
  if (brace > 0) {
    const head = s.slice(0, brace).trim()
    if (head.length >= 3) return head
  }
  return s.length > MAX ? s.slice(0, MAX) + '…' : s
}

/**
 * @param {unknown} err 原始错误（Error 或字符串）
 * @returns {string} 给人看的一句话
 */
export function friendly(err) {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const text = String(raw || '未知错误')

  for (const r of RULES) {
    if (r.re.test(text)) return r.say
  }

  // 认不出来：原样给，但别把几百字 JSON 泼到界面上。
  const short = squeeze(text)
  return short || '出了点问题，重试一次；还不行就重启软件。'
}

/**
 * 把一个普通 Error 包成「message 已经是人话」的 Error。
 * 想在某处单独兜底时用它，不要重复实现一遍正则。
 */
export function humanize(err) {
  const e = new Error(friendly(err))
  e.cause = err
  return e
}
