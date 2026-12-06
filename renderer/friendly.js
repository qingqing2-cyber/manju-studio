/**
 * 渲染进程版「错误人话化」。
 *
 * 主进程有一份完整的 core/errors.js，所有 IPC 都从 handle() 出口过了一遍。
 * 但渲染进程里还有几处自己 catch 的异常（批量出图/出视频/配音的单镜失败、
 * 补跑失败、启动失败），它们拿到的是 Electron 抛过来的原始 Error，
 * 直接 e.message 甩出去，就又变成一串 JSON 了。
 *
 * 这里只做最必要的一层：把常见的那几种翻译成人话 + 给下一步。
 * 认不出来的照样原样给 —— 宁可露技术细节，也不要把真因吞掉。
 * 和 core/errors.js 保持同样的判定顺序（更具体的在前）。
 */

const RULES = [
  {
    // 免费额度 / 每日免费次数 / 账号冷却等重置：本质都是「没额度了」，不是请求太密集。
    // 必须放在 429 限速规则前面，否则「free-models-per-day」会被误判成「等一分钟再点」。
    re: /free\s*usage\s*limit|free[-_ ]?models[-_ ]?per[-_ ]?day|freerusagelimit|free\s*quota|daily\s*(quota|limit)|insufficient_quota|额度用完|免费额度|资源包|冷却|等它重置/i,
    say: '这个账号没有可用额度了（余额不足 / 免费额度或资源包用完了）。去服务商后台充值、等免费额度重置，或者到设置里换一家通道。',
  },
  {
    re: /insufficient|quota|余额|额度不足|欠费|arrears|account\s*overdue|overdue\s*balance|no\s*available|resource[_ ]?pack/i,
    say: '这个账号没有可用额度了（余额不足 / 免费额度或资源包用完了）。去服务商后台充值、等免费额度重置，或者到设置里换一家通道。',
  },
  {
    re: /invalid\s*x-api-key|token\s*is\s*invalid|invalid.*api.?key|incorrect\s*api.?key|unauthori[sz]ed|authentication\s*error|\b401\b/i,
    say: 'API Key 不对或已经失效。到设置里把这一家的 Key 重新填一次。',
  },
  {
    re: /modelnotopen|not\s*authorized|permission\s*denied|\b403\b|forbidden/i,
    say: '这个账号没开通这个模型，或者没有它的调用权限。去服务商控制台的「开通管理」里开一下。',
  },
  {
    re: /reached\s+organization\s+max\s+RPM|rate\s*limit|\b429\b|too\s*many\s*requests/i,
    say: '被服务商限速了（请求太密集）。等一分钟再点，或者到设置里换一家通道。',
  },
  {
    re: /not\s*found\s*the\s*model|model\s*not\s*exist|invalidendpointormodel|model\s*does\s*not\s*exist|\b404\b/i,
    say: '服务商那边没有这个模型 —— 多半是已经下线，或者这个接入点没开通。到设置里换一个模型。',
  },
  {
    re: /enotfound|eai_again|econnrefused|econnreset|etimedout|fetch\s*failed|network\s*error|socket\s*hang\s*up/i,
    say: '连不上服务器。检查一下网络（或代理），也可能是这家服务商临时抽风，过一会儿再试。',
  },
  { re: /enospc/i, say: '磁盘满了，腾点空间再继续。' },
  { re: /ebusy|device\s*or\s*resource\s*busy/i, say: '这个文件正被别的程序占用（多半是正在播放的视频）。关掉它再试。' },
  { re: /enoent/i, say: '找不到这个文件，可能已经被删掉或改名了。' },
]

/** 太长的一律截断；带大段 JSON 的只留前面那句状态码。 */
function squeeze(text) {
  const s = String(text || '').trim()
  if (!s) return ''
  const brace = s.indexOf('{')
  if (brace > 0) {
    const head = s.slice(0, brace).trim()
    if (head.length >= 3) return head
  }
  return s.length > 320 ? s.slice(0, 320) + '…' : s
}

/**
 * @param {unknown} err 原始错误（Error 或字符串）
 * @returns {string} 给人看的一句话
 */
export function friendly(err) {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const text = String(raw || '未知错误')
  for (const r of RULES) if (r.re.test(text)) return r.say
  return squeeze(text) || '出了点问题，重试一次；还不行就重启软件。'
}
