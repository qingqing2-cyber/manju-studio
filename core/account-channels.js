/**
 * 账号登录型免费渠道 —— 复用 Our Free Model 已登录的账号，支持多账号轮换。
 *
 * 用户要求：一个账号额度用完了就切另一个。Our Free Model 本身就是这么做的
 * （它用 `withQueueAccountRotation` + `getAvailableAccount` + 账号级冷却），
 * 这里按同样思路实现：
 *   1. 每次请求前按「是否冷却中 / 上次成功时间」排序，优先用最健康的那个
 *   2. 撞到额度或限流错误 → 把该账号标记冷却（带时长），下一轮自动换下一个
 *   3. 全部账号都在冷却 → 报清楚还要等多久，而不是笼统失败
 *
 * 五家的协议（2026-11-05 全部从 pack.js 挖出来并逐个实测通过）：
 *
 *   Loomy（讯飞）     chat:  POST loomyad.xunfei.cn/api/v1/chat/completions   (Bearer)
 *                     image: POST .../api/v1/images/generations
 *                     quota: GET  .../api/v1/points/records                     (裸头 token)
 *   Raccoon（商汤）   chat:  POST xiaohuanxiong.com/api/web/llm/v2/chat/completions
 *                     quota: GET  .../api/web/points/v1/balance
 *   TRAE（字节）      chat:  POST trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat  (SSE)
 *                     注意：chat 不在 api.trae.cn —— 那是额度/签到域名。
 *                     body 里 content 必须是数组，且要 app_id / app_version / app_version_code(int)。
 *   MiniMax Code      chat:  POST agent.minimax.cn/mavis/api/v1/llm/v1/messages  (Anthropic 形状)
 *                     quota: GET  .../minimax-cloud/api/v1/credit/details
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { pythonCandidates } from './local-paths.js'
import * as credentials from './credentials.js'
import * as wb from './workbuddy.js'
import * as cline from './cline.js'
import * as doubaoAcct from './doubao-accounts.js'

// 数据根走 core/data-root.js：这里不能 import store.js（core/local-paths.js、
// core/novel-fs.js 都 import store，反向会成环，且顶层取值命中 TDZ），
// 但必须共用同一套「软件目录不可写就退 %APPDATA%」判断，否则安装版会往 asar 里写。
import { dataRoot } from './data-root.js'
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'
const stateFile = () => join(dataRoot(), 'account-state.json')

/** 撞到这些关键字就当「这个账号暂时不能用」，进冷却并换下一个号。
 *  注意「您的模型请求频率超限，请稍后重试」(Raccoon) 里是「超限 / 频率 / 稍后」，
 *  老正则只有「限流 / 超出」匹配不上，会直接 throw 到 callJson，重试全打在同一个热号上。 */
const EXHAUST_PATTERN = /quota|limit|exhaust|insufficient|429|413|额度|限流|超限|频率|稍后|请求过于频繁|请求太|rate.?limit|too many|不足|冷却|重置/i

/** 各渠道协议定义。所有 URL / 头 / 形状都是实测出来的，别凭猜改。 */
const CHANNELS = {
  loomy: {
    label: 'Loomy（讯飞）',
    prefix: 'LOOMY_ACCOUNT',
    providerId: 'loomy-acct',
    // 免费与否上游写在模型 name 里（「…(限时免费)(x0.0)」），只能现拉现读
    freeFromName: true,
    canChat: true,
    canImage: true,
    canQuota: true,
    chatUrl: 'https://loomyad.xunfei.cn/api/v1/chat/completions',
    imageUrl: 'https://loomyad.xunfei.cn/api/v1/images/generations',
    modelsUrl: 'https://loomyad.xunfei.cn/api/v1/models',
    quotaUrl: 'https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all',
    // Loomy 两套鉴权：chat 用 Bearer；models / points 只认裸头 token。
    // 两个都带上，两条链路都不误伤。
    auth: (a) => ({
      Authorization: `Bearer ${a.access_token}`,
      token: a.access_token,
      Accept: 'application/json',
    }),
    // 鉴权失败也回 200，必须看业务码
    isError: (j, httpOk) => !httpOk || (j?.code && String(j.code) !== '000000' && !j?.choices && !j?.data),
    quotaParse: (j) => ({ remaining: Number(j?.data?.availableBalance ?? 0), unit: '积分' }),
    defaultModel: 'spark-x2.6',
    // 推理型：max_tokens 太小会把额度全花在思考上
    minMaxTokens: 1500,
    note: '讯飞 Spark。有「限时免费」档，额度按积分算。',
  },

  raccoon: {
    label: 'Raccoon（商汤）',
    prefix: 'RACCOON_ACCOUNT',
    providerId: 'raccoon-acct',
    // 目录里前两个是免费额度模型（上游 name 带「· 免费」）
    freeModels: {
      'sn-sensenova-6-8-flash': '免费',
      'sn-sensenova-6-8-flash-lite': '免费',
    },
    canChat: true,
    canImage: false,
    canQuota: true,
    chatUrl: 'https://xiaohuanxiong.com/api/web/llm/v2/chat/completions',
    modelsUrl: '',
    quotaUrl: 'https://xiaohuanxiong.com/api/web/points/v1/balance',
    auth: (a) => ({
      Authorization: `Bearer ${a.access_token}`,
      'User-Agent': 'Raccoon Work/1.0.35 (Windows)',
      'X-Client-Platform': 'desktop-windows',
      'X-Client-Version': 'v1.0.35',
    }),
    isError: (j, httpOk) => !httpOk || (j?.code && Number(j.code) !== 0),
    quotaParse: (j) => ({ remaining: Number(j?.data?.available_points ?? 0), unit: '积分' }),
    defaultModel: 'sn-sensenova-6-8-flash',
    note: '商汤。模型名会被服务端改写成 raccoon-xxx。',
  },

  trae: {
    label: 'TRAE（字节）',
    prefix: 'TRAE_ACCOUNT',
    providerId: 'trae-acct',
    canChat: true,
    canImage: false,
    canQuota: true,
    // chat 在 agentHost（mchost.guru），不是 api.trae.cn
    chatUrl: 'https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat',
    // 模型清单：POST 批量接口（见 traeModels）
    modelsUrl: 'https://trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param',
    quotaUrl: 'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage',
    checkinUrl: 'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status',
    auth: (a) => ({
      Accept: 'text/event-stream',
      'User-Agent': 'Trae/0.1.52 (Windows 15.7.4)',
      Authorization: `Cloud-IDE-JWT ${a.access_token}`,
      'X-Cloudide-Token': a.access_token,
      'X-Ide-Token': a.access_token,
      'X-Uid': String(a.uid ?? ''),
      'X-App-Id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
      'X-App-Version': 'default',
      'X-Ide-Version': '0.1.52',
      'X-Ide-Version-Code': '20260811',
      'X-App-Version-Code': '20260811',
      'X-Ide-Version-Type': 'stable',
      'X-Device-Type': 'macos',
      'X-OS-Version': 'macOS 15.7.4',
      'X-Device-Brand': 'Apple',
      'Request-Traffic-Type': 'prod',
      'X-Machine-Id': String(a.machine_id ?? ''),
      'X-Device-Id': String(a.device_id ?? ''),
    }),
    streaming: true, // 返回 SSE，不是 JSON
    quotaParse: (j) => ({ used: Number(j?.usage_summary?.consumed_amount ?? 0), remaining: null, unit: 'credits' }),
    defaultModel: 'glm-5.2',
    note: '字节。chat 走 agent 网关（SSE 流），额度另走 api.trae.cn。',
  },

  minimax: {
    label: 'MiniMax Code',
    prefix: 'MINIMAX_ACCOUNT',
    providerId: 'minimax-acct',
    canChat: true,
    canImage: false,
    canQuota: true,
    // Anthropic 形状的 /v1/messages
    chatUrl: 'https://agent.minimax.cn/mavis/api/v1/llm/v1/messages',
    modelsUrl: '',
    quotaUrl: 'https://agent.minimax.cn/minimax-cloud/api/v1/credit/details',
    auth: (a) => ({
      Authorization: `Bearer ${a.access_token}`,
      'anthropic-version': '2023-06-01',
    }),
    anthropicShape: true,
    isError: (j, httpOk) => !httpOk || (j?.base_resp?.status_code && Number(j.base_resp.status_code) !== 0),
    quotaParse: (j) => {
      const list = j?.details ?? []
      const total = list.reduce((s, d) => s + Number(d.remaining_amount ?? 0), 0)
      return { remaining: total, unit: '积分', packs: list.length }
    },
    defaultModel: 'MiniMax-M2.7',
    note: 'MiniMax。积分按券发放，有到期时间。',
  },


  // WorkBuddy 两版（协议见 core/workbuddy.js，全部实测）。只有聊天模型，没有生图/生视频/配音。
  workbuddy: {
    label: 'WorkBuddy（国内版）',
    prefix: 'BUDDY_ACCOUNT',
    providerId: 'workbuddy-acct',
    canChat: true,
    canImage: false,
    canQuota: true,
    workbuddy: true,
    region: 'cn',
    defaultModel: 'hy4free',
    note: '腾讯 CodeBuddy 国内版。聊天必须走流式；额度是拉新/赠送包，有到期日，用完不会自动补。',
  },

  'workbuddy-global': {
    label: 'WorkBuddy（国际版）',
    prefix: 'WORKBUDDY_ACCOUNT',
    providerId: 'workbuddy-global-acct',
    canChat: true,
    canImage: false,
    canQuota: true,
    workbuddy: true,
    region: 'global',
    defaultModel: 'deepseek-v4.1-flash-sg',
    note: 'WorkBuddy 国际版。模型最多（含 GPT / Gemini / Grok 系列）；额度是 Bonus Pack，有到期日，用完不会自动补。',
  },

  // Cline（cline.bot，WorkOS 设备码登录；协议见 core/cline.js，2026-11-07 实测）。
  // 只有聊天模型，没有生图/生视频/生音频端点。免费模型 16 个（:free 后缀 + cline-free/ 前缀）。
  cline: {
    label: 'Cline',
    prefix: 'CLINE_ACCOUNT',
    providerId: 'cline-acct',
    canChat: true,
    canImage: false,
    canQuota: true,
    cline: true,
    defaultModel: 'nvidia/nemotron-3.5-lightning:free',
    note: 'Cline 免费模型走 :free 后缀；余额按美元算（1 积分 = 1e-5 美元）。实测 reasoning_effort:none 能关思考。',
  },

  // 豆包桌面版（2026-11-22 新增）。不走 credentials.yaml，账号与实例由
  // core/doubao-accounts.js 管理（每账号独立 user-data-dir + CDP 端口）。
  // 只出图 / 出片，不走聊天；额度读豆包界面，读不到时靠出图失败兜底轮换。
  doubao: {
    label: '豆包桌面版（免费额度）',
    prefix: 'DOUBAO_ACCOUNT',
    providerId: 'doubao-desktop-image',
    canChat: false,
    canImage: true,
    canVideo: true,
    canQuota: true,
    doubao: true,
    defaultModel: 'Seedream 5.5',
    note: '用豆包桌面版的免费额度出图 / 出片。可添加多个账号，一个账号当天额度用完自动换下一个。',
  },
}

// ------------------------------------------------------------------ 账号池与冷却

/**
 * 找一个「装了 PyYAML」的 python。
 *
 * 踩过的坑（2026-11-07）：注册表 PATH 上排第一的是 C:\Python315\python.exe，它没装 PyYAML；
 * 从资源管理器/快捷方式启动 Electron 时拿到的就是这条 PATH，而开发时从终端启动，
 * PATH 里 E:\python 排在前面 —— 于是「本机明明登录了，界面却说还没登录」。
 * 所以不能只写死 'python'，得逐个试到能 `import yaml` 的那个；试通了缓存住，每次启动只探一次。
 */
let PY_CACHE
function pyWithYaml() {
  if (PY_CACHE !== undefined) return PY_CACHE
  // 候选统一由 local-paths 给（PATH → 设置里填的 → 标准安装位 → dsh 运行时）。
  // 原来这里抄了一份带 C:/Python315、E:/python 的表，换台机器一条都不命中。
  const cands = pythonCandidates().map((c) => [c.exe, c.args])
  for (const [exe, args] of cands) {
    try {
      execFileSync(exe, [...args, '-c', 'import yaml'], { stdio: 'ignore', timeout: 20000, windowsHide: true })
      PY_CACHE = { exe, args }
      return PY_CACHE
    } catch { /* 这个不行，试下一个 */ }
  }
  PY_CACHE = { exe: null, args: [] }
  return PY_CACHE
}

/** 上一次读登录态失败的原因。空字符串 = 没出错。
 *  以前这里 catch 住一律 return {}，界面就只能说「还没登录」——
 *  明明是 python 缺个模块，却让用户去重新登录，白折腾。 */
let CRED_ERROR = ''

/** 用 python 解 yaml（Node 没有内置解析，为这个装依赖不值当）。 */
function loadAllAccounts() {
  CRED_ERROR = ''
  if (!existsSync(credFile())) {
    CRED_ERROR = `找不到登录态文件 ${credFile()}`
    return {}
  }
  const py = pyWithYaml()
  if (!py.exe) {
    CRED_ERROR = '本机没有装了 PyYAML 的 python，读不了登录态文件'
    return {}
  }
  try {
    const posix = credFile().split(String.fromCharCode(92)).join('/')
    const code = [
      'import yaml, json, sys, io',
      'sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")',
      `d = yaml.safe_load(open(r'${posix}', encoding='utf-8'))`,
      "refs = d.get('refs', {})",
      'out = {}',
      'for k, v in refs.items():',
      '    if "_ACCOUNT_" not in k: continue',
      '    try: out[k] = json.loads(v)',
      '    except Exception: out[k] = {}',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join(String.fromCharCode(10))
    const stdout = execFileSync(py.exe, [...py.args, '-c', code], {
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  } catch (e) {
    CRED_ERROR = `读登录态失败：${String(e?.message || e).slice(0, 120)}`
    return {}
  }
}

function loadState() {
  try {
    if (!existsSync(stateFile())) return { cooldowns: {}, ok: {}, pinned: {} }
    const j = JSON.parse(readFileSync(stateFile(), 'utf8'))
    // pinned：用户在手界面上手选「就用这个号」（键 = 凭据前缀，值 = 账号 ref）。
    // 为什么要它：自动挑号再聪明也有猜错的时候（某号额度是活动送的、
    // 或用户想把某号留给别的用途）。手选优先级高于自动排序，
    // 但仍会跳过冷却中的号 —— 否则手选一个已欠费的号等于把任务钉死。
    return { cooldowns: j.cooldowns ?? {}, ok: j.ok ?? {}, pinned: j.pinned ?? {} }
  } catch {
    return { cooldowns: {}, ok: {}, pinned: {} }
  }
}

function saveState(st) {
  try {
    mkdirSync(dataRoot(), { recursive: true })
    writeFileSync(stateFile(), JSON.stringify(st, null, 2), 'utf8')
  } catch {
    /* 存不了就算了，不影响主流程 */
  }
}

/** 把某个账号标记为冷却。 */
function markCooldown(ref, minutes = 10, reason = '') {
  const st = loadState()
  st.cooldowns[ref] = { until: Date.now() + minutes * 60000, reason: String(reason).slice(0, 120) }
  saveState(st)
}

function markOk(ref) {
  const st = loadState()
  st.ok[ref] = Date.now()
  delete st.cooldowns[ref]
  saveState(st)
}

/**
 * WorkBuddy 两版的账号表。
 *
 * 它和另外几家不一样：账号有两处来源（credentials.yaml + 插件自己的 auth json），
 * 由 core/workbuddy.js 合并去重后给我们，这里只负责按「冷却 / 上次成功」排序。
 */
function wbAccountsOf(c) {
  const st = loadState()
  const now = Date.now()
  const list = wb.accountsOf(c.region).map((a) => ({
    ref: a.ref,
    access_token: a.accessToken,
    nickname: a.nickname,
    uid: a.uid,
    source: a.source,
    wb: a,
    cooling: st.cooldowns[a.ref] && st.cooldowns[a.ref].until > now ? st.cooldowns[a.ref] : null,
    lastOk: st.ok[a.ref] ?? 0,
    // 余额缓存（可能为 null = 还没查过）
    balance: cachedBalance(a.ref),
  }))
  // 手选的号（用户在界面上点过「就用这个」）
  const pinnedRef = st.pinned?.[c.prefix] || ''
  for (const a of list) a.pinned = a.ref === pinnedRef

  // WorkBuddy 两个版本**不按余额排**。
  //
  // 原因（2026-11-12 用户纠正）：这两家的卖点是「有免费模型」
  // （hy4free / hy3 / :free 这类），额度 0 完全不影响使用 ——
  // 拿余额当排序依据会把它排到最后，等于白白把能用的号晾着。
  // 它只需要「手选优先 + 冷却让位 + 轮流用」。
  return list.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned) && !a.cooling && !b.cooling) return a.pinned ? -1 : 1
    if (Boolean(a.cooling) !== Boolean(b.cooling)) return a.cooling ? 1 : -1
    return a.lastOk - b.lastOk
  })
}

function clineAccountsOf(c) {
  const st = loadState()
  const now = Date.now()
  const list = cline.listAccounts().map((a) => ({
    ref: a.ref,
    access_token: a.access_token,
    nickname: a.nickname || a.email,
    uid: a.account_id,
    cline: a,
    cooling: st.cooldowns[a.ref] && st.cooldowns[a.ref].until > now ? st.cooldowns[a.ref] : null,
    lastOk: st.ok[a.ref] ?? 0,
  }))
  return list.sort((a, b) => {
    if (Boolean(a.cooling) !== Boolean(b.cooling)) return a.cooling ? 1 : -1
    return a.lastOk - b.lastOk
  })
}

/** 豆包桌面版账号：由 doubao-accounts.js 管理（独立 user-data-dir + CDP 端口），不走 yaml。 */
function doubaoAccountsOf(c) {
  const st = loadState()
  const now = Date.now()
  const list = doubaoAcct.listAccounts().map((a) => ({
    ref: a.id,
    nickname: a.label,
    uid: a.id,
    doubao: a,
    cooling: a.exhaustUntil > now ? { until: a.exhaustUntil, reason: a.exhaustReason } : null,
    lastOk: a.lastUsed || 0,
    balance: a.quota && Number.isFinite(a.quota.remaining) ? a.quota.remaining : null,
  }))
  return list.sort((a, b) => {
    if (Boolean(a.cooling) !== Boolean(b.cooling)) return a.cooling ? 1 : -1
    return a.lastOk - b.lastOk
  })
}

/**
 * 该渠道的账号，按「最该先用谁」排好：
 *   1. 不在冷却里的排前面
 *   2. 同组里「最近成功过」的排后面 → 轮流用，别把同一个打死
 */
// ------------------------------------------------------------------ 余额缓存
//
// 为什么要有它（2026-11-12）：accountsOf() 是**同步**函数，被十几处调用
// （chat / 模型清单 / 界面状态 / 出图…）。想让它按余额排，就得查余额；
// 但查余额是异步 HTTP，改成 async 会把所有调用点全改一遍 —— 收益不值那个风险。
//
// 所以走缓存：后台异步刷新，排序时同步读。读不到（还没刷过 / 接口挂了）就当 null，
// 排序里 null 排在「有余额」之后、「明确为 0」之前 —— 查不到不等于没有。

/** ref → { remaining, unit, at, error } */
const BALANCE_CACHE = new Map()
const BALANCE_TTL_MS = 90 * 1000
let balanceInflight = null

/** 读某个账号的缓存余额（同步，给排序用）。没有就 null。 */
function cachedBalance(ref) {
  const v = BALANCE_CACHE.get(ref)
  if (!v) return null
  if (Date.now() - v.at > BALANCE_TTL_MS) return null
  return Number.isFinite(v.remaining) ? v.remaining : null
}

/** 查单个账号的余额。查不到就抛，由调用方记成 null。 */
async function quotaOfAccount(c, a) {
  if (c.workbuddy) {
    const q = await wb.quota(a.wb, c.region)
    return { remaining: Number(q.remain ?? 0), unit: '积分' }
  }
  if (c.cline) {
    const q = await cline.quota(a.cline)
    if (!q.ok) throw new Error(q.error || '查不到余额')
    return { remaining: Number(q.usd ?? 0), unit: 'USD' }
  }
  if (c.doubao) {
    // 豆包额度经 CDP 读界面；读不到就当 null（未知），排序里当未知处理，不阻塞。
    const live = await doubaoAcct.refreshStatus(a.ref)
    const q = live?.quota
    if (!q || !Number.isFinite(q.remaining)) return { remaining: null, unit: q?.unit || '' }
    return { remaining: q.remaining, unit: q.unit || '' }
  }
  if (!c.quotaUrl) throw new Error('这个渠道没有额度接口')
  const r = await fetch(c.quotaUrl, { headers: c.auth(a), signal: AbortSignal.timeout(12000) })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { throw new Error('返回不是 JSON') }
  const parsed = c.quotaParse(j)
  return parsed
}

/**
 * 后台把所有渠道的余额刷一遍（带 TTL，并发去重）。
 *
 * 失败不抛：单个号查不到就记 error，排序时当 null。
 * 调用方不用 await —— 它只是个"顺手把缓存填上"的动作。
 */
export async function refreshBalances(id = '') {
  const now = Date.now()
  if (balanceInflight && now - (balanceInflight.at || 0) < 5000) return balanceInflight.promise
  const targets = id ? [id] : Object.keys(CHANNELS)
  const promise = (async () => {
    for (const cid of targets) {
      const c = CHANNELS[cid]
      if (!c || c.impossible || !c.canQuota) continue
      let accts = []
      try { accts = accountsOf(cid) } catch { continue }
      await Promise.all(accts.map(async (a) => {
        try {
          const q = await quotaOfAccount(c, a)
          BALANCE_CACHE.set(a.ref, { remaining: q?.remaining ?? null, unit: q?.unit ?? '', at: Date.now(), error: '' })
        } catch (e) {
          BALANCE_CACHE.set(a.ref, { remaining: null, unit: '', at: Date.now(), error: String(e?.message || e).slice(0, 80) })
        }
      }))
    }
    return { refreshed: targets.length, at: Date.now() }
  })()
  balanceInflight = { at: now, promise }
  promise.finally(() => { if (balanceInflight?.promise === promise) balanceInflight = null })
  return promise
}

/** 读缓存快照（给界面画余额列，同步）。 */
export function balanceSnapshot(id = '') {
  const out = {}
  const ids = id ? [id] : Object.keys(CHANNELS)
  for (const cid of ids) {
    const c = CHANNELS[cid]
    if (!c?.prefix) continue
    let accts = []
    try { accts = accountsOf(cid) } catch { continue }
    for (const a of accts) {
      const v = BALANCE_CACHE.get(a.ref)
      out[a.ref] = v ? { remaining: v.remaining, unit: v.unit, at: v.at, error: v.error } : null
    }
  }
  return out
}

/**
 * 该渠道的账号，按「最该先用谁」排好。
 *
 *   1. 手选的号（pinned）排最前 —— 但冷却中就让位，否则等于把任务钉死
 *   2. 不在冷却里的排前面
 *   3. 有余额的优先，余额多的优先；查不到余额的夹在"有额"和"明确为 0"之间
 *   4. 同组里「最近成功过」的排后面 → 轮流用，别把同一个号打死
 *
 * 第 3 条是 2026-11-12 加的：原来只看「冷却 / 最近成功」，
 * 结果最健康的号可能是余额为 0 的那个，撞了才换 —— 白白浪费一轮请求。
 */

export function accountsOf(id) {
  const c = CHANNELS[id]
  if (!c || c.impossible) return []
  if (c.workbuddy) return wbAccountsOf(c)
  if (c.cline) return clineAccountsOf(c)
  if (c.doubao) return doubaoAccountsOf(c)
  const all = loadAllAccounts()
  const st = loadState()
  const now = Date.now()
  const list = Object.entries(all)
    .filter(([k]) => k.startsWith(c.prefix))
    .map(([ref, a]) => ({
      ref,
      ...a,
      cooling: st.cooldowns[ref] && st.cooldowns[ref].until > now ? st.cooldowns[ref] : null,
      lastOk: st.ok[ref] ?? 0,
      // 缓存余额（同步）。没刷过 / 过期 → null，排序里当"未知"处理
      balance: cachedBalance(ref),
    }))
    .filter((a) => a.access_token)

  // 手选的号（用户在界面上点过「就用这个」）
  const pinnedRef = st.pinned?.[c.prefix] || ''
  for (const a of list) a.pinned = a.ref === pinnedRef

  return list.sort((a, b) => {
    // 手选优先，但冷却中让位 —— 否则手选一个已欠费的号等于把任务钉死
    if (Boolean(a.pinned) !== Boolean(b.pinned) && !a.cooling && !b.cooling) return a.pinned ? -1 : 1
    if (Boolean(a.cooling) !== Boolean(b.cooling)) return a.cooling ? 1 : -1

    // 按缓存余额排（同步读，查不到当 null）
    // 注意：这条只对「靠积分干活」的渠道有效。WorkBuddy 两版走 wbAccountsOf，
    // 它们靠免费模型，余额 0 不影响使用，那边不看 balance。
    const rank = (x) => (x.balance === null ? 1 : x.balance > 0 ? 0 : 2)
    if (rank(a) !== rank(b)) return rank(a) - rank(b)
    if (rank(a) === 0 && (b.balance - a.balance) !== 0) return b.balance - a.balance

    return a.lastOk - b.lastOk
  })
}

/** 某渠道的整体状态（给界面看）。 */
export function channelStatus(id) {
  const c = CHANNELS[id]
  if (!c) return null
  const accts = accountsOf(id)
  const usable = accts.filter((a) => !a.cooling)
  return {
    id,
    label: c.label,
    note: c.note,
    canChat: c.canChat,
    canImage: c.canImage,
    canQuota: c.canQuota,
    impossible: Boolean(c.impossible),
    accountCount: accts.length,
    usableCount: usable.length,
    // 读登录态本身失败（python 缺 PyYAML / 文件不在 / 解析炸了）时把原因带上去，
    // 界面要能分清「真没登录」和「读不到」——这两种提示语完全不一样。
    error: CRED_ERROR,
    accounts: accts.map((a) => ({
      nickname: a.nickname || a.ref.slice(-8),
      ref: a.ref,
      cooling: a.cooling ? { until: a.cooling.until, reason: a.cooling.reason } : null,
    })),
  }
}

export function listAccountChannels() {
  // WorkBuddy 两版有自己的一块 UI（能在这里登录/增删账号），不混进这排老渠道，
  // 否则同一个号会出现两次，而且它返回的额度形状和这里不一样。
  // Cline：用户 2026-11-16 要求从「账号型免费额度」里撤掉，不再显示这一行；
  // 底层 cline.js 和聊天通道保留，不影响已经配好的 cline-acct。
  return Object.keys(CHANNELS)
    .filter((id) => id !== 'cline' && !CHANNELS[id].workbuddy && !CHANNELS[id].doubao)
    .map((id) => channelStatus(id))
}

// ------------------------------------------------------------------ HTTP

async function post(url, headers, body, timeoutMs, stream = false) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await r.text()
    if (stream) return { ok: r.ok, status: r.status, text }
    let json = null
    try { json = JSON.parse(text) } catch { /* 保留 text */ }
    return { ok: r.ok, status: r.status, text, json }
  } catch (e) {
    return { ok: false, status: 0, text: String(e?.message || e), json: null, netError: true }
  }
}

/** TRAE 的 SSE：把 data: 行里的 response 拼成正文。 */
function parseTraeSse(raw) {
  let answer = ''
  let reasoning = ''
  for (const line of raw.split(String.fromCharCode(10))) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const payload = t.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const d = JSON.parse(payload)
      if (typeof d.response === 'string' && d.response) answer += d.response
      if (typeof d.reasoning_content === 'string' && d.reasoning_content) reasoning += d.reasoning_content
    } catch {
      /* 跳过坏行 */
    }
  }
  return { answer: answer.trim(), reasoning: reasoning.trim() }
}

// ------------------------------------------------------------------ 聊天

/**
 * 用某个账号型渠道调一次模型。自动多账号轮换。
 */
export async function accountChat({ id, model, messages, maxTokens = 2048, temperature, timeoutMs = 180000, extra, reasoningOff }) {
  const c = CHANNELS[id]
  if (!c) throw new Error(`没有这个账号型渠道：${id}`)
  if (c.impossible) throw new Error(c.note)
  if (!c.canChat) throw new Error(`${c.label} 没有 chat 端点`)

  // 余额缓存没热的话先热一次 —— 冷启动时所有账号都是"未知"，
  // 排序就退化成"谁上次成功早先用谁"，等于没这个优化。
  // 只等一小会儿：查余额是为了选得准，不该让一次对话多等十几秒。
  if (!BALANCE_CACHE.size) {
    await Promise.race([
      refreshBalances(id).catch(() => {}),
      new Promise((r) => setTimeout(r, 2500)),
    ])
  }
  const accts = accountsOf(id)
  if (!accts.length) throw new Error(`${c.label} 还没登录（去 Our Free Model 里登录一次）`)

  const cooling = accts.filter((a) => a.cooling)
  if (cooling.length === accts.length) {
    const soon = Math.min(...accts.map((a) => a.cooling.until))
    const mins = Math.max(1, Math.round((soon - Date.now()) / 60000))
    throw new Error(`${c.label} 所有账号都在冷却中（约 ${mins} 分钟后恢复）。额度用完就等它重置。`)
  }

  const useModel = model || c.defaultModel
  let lastErr = ''

  for (const a of accts) {
    if (a.cooling) continue
    try {
      const r = await callOnce(c, a, { model: useModel, messages, maxTokens, temperature, timeoutMs, extra, reasoningOff })
      markOk(a.ref)
      return { ...r, account: a.nickname || a.ref.slice(-8) }
    } catch (e) {
      const msg = String(e?.message || e)
      lastErr = msg
      // 额度/限流 → 这个号先歇着，换下一个。
      // 瞬时限频（频率超限 / 稍后重试 / 429）只歇 1 分钟，别把还能用的号锁 10 分钟；
      // 真·欠费/额度耗尽才按 10 分钟冷却，等额度重置。
      if (EXHAUST_PATTERN.test(msg)) {
        const transient = /频率|超限|稍后|请求过于频繁|请求太|限流|429|413|rate.?limit|too many|冷却|重置/i.test(msg)
        markCooldown(a.ref, transient ? 1 : 10, msg)
        continue
      }
      // 网络类也换号再试
      if (/timeout|fetch failed|ECONN|ETIMEDOUT|abort/i.test(msg)) {
        markCooldown(a.ref, 2, msg)
        continue
      }
      // 这个号本身坏了（令牌失效 / 被停用）→ 冷却久一点，换下一个
      if (e?.accountBad) {
        markCooldown(a.ref, 30, msg)
        continue
      }
      // 参数类错误换号没用，直接抛
      throw e
    }
  }
  throw new Error(`${c.label} 所有账号都失败了。最后一次错误：${lastErr.slice(0, 200)}`)
}

/** 按渠道形状发一次请求。 */
async function callOnce(c, a, { model, messages, maxTokens, temperature, timeoutMs, extra, reasoningOff }) {
  if (c.workbuddy) {
    const r = await wb.chat({
      account: a.wb,
      region: c.region,
      model,
      messages,
      maxTokens,
      temperature,
      extra,
      reasoningOff,
    })
    return { text: r.text, model: r.model || model, usage: null, reasoning: r.reasoning || '' }
  }
  if (c.cline) {
    const r = await cline.chat({
      account: a.cline,
      model,
      messages,
      maxTokens,
      temperature,
      extra,
      reasoningOff,
    })
    return { text: r.text, model: r.model || model, usage: null, reasoning: r.reasoning || '' }
  }
  const headers = c.auth(a)
  // maxTokens = 0 表示调用方不想设限（core/llm.js 的 outLimit）。账号型通道的端点
  // 普遍把这个字段当必填，所以给一个「大到不会被拦」的值，真正的上限由账号套餐决定。
  const maxTok = maxTokens > 0
    ? (c.minMaxTokens ? Math.max(maxTokens, c.minMaxTokens) : maxTokens)
    : Math.max(c.minMaxTokens || 0, 16000)

  let body
  if (c.anthropicShape) {
    // MiniMax：Anthropic messages 形状
    const sys = messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content ?? ''))
      .join(String.fromCharCode(10))
    body = {
      model,
      max_tokens: maxTok,
      messages: messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '') })),
      ...(sys ? { system: sys } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(extra || {}),
    }
  } else if (c.streaming) {
    // TRAE：content 必须是数组，另要 app_id / 版本字段（app_version_code 是 int）
    body = {
      app_id: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
      function: 'solo_work_lite',
      app_version: '0.1.52',
      app_version_code: 20260811,
      channel: 'stable',
      model,
      max_tokens: maxTok,
      messages: messages.map((m) => ({
        role: m.role,
        // 多模态：调用方给的是 content 数组（text + image_url）就原样透传；
        // 纯文本照旧包成单个 text 块。TRAE 的 content 必须是数组。
        content: Array.isArray(m.content)
          ? m.content.map((p) => (p && p.type === 'image_url'
            ? { type: 'image_url', image_url: { url: String(p.image_url && p.image_url.url ? p.image_url.url : (p.image_url || '')) } }
            : { type: 'text', text: String(p && p.text ? p.text : '') }))
          : [{ type: 'text', text: String(m.content ?? '') }],
      })),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(extra || {}),
    }
  } else {
    body = {
      model,
      // 多模态：数组内容（OpenAI 形状）原样透传，纯文本仍是字符串
      messages: messages.map((m) => ({
        role: m.role,
        content: Array.isArray(m.content) ? m.content : String(m.content ?? ''),
      })),
      max_tokens: maxTok,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(extra || {}),
    }
  }

  const r = await post(c.chatUrl, headers, body, timeoutMs, c.streaming)

  if (c.streaming) {
    if (!r.ok) throw new Error(`${c.label} HTTP ${r.status}：${r.text.slice(0, 150)}`)
    const { answer, reasoning } = parseTraeSse(r.text)
    const text = answer || reasoning
    if (!text) throw new Error(`${c.label} 返回空内容（SSE 里没找到 response）`)
    return { text, model, usage: null, reasoning }
  }

  const j = r.json
  if (!r.ok || c.isError?.(j, r.ok)) {
    const msg = j?.desc || j?.message || j?.error?.message || j?.base_resp?.status_msg || r.text.slice(0, 150)
    throw new Error(`${c.label}：${msg}`)
  }

  // 三种返回形状
  let text = ''
  if (j?.choices?.[0]?.message) {
    const m = j.choices[0].message
    text = String(m.content ?? '').trim() || String(m.reasoning_content ?? '').trim()
  } else if (Array.isArray(j?.content)) {
    // Anthropic：content 是 block 数组，正文在 type=text
    text = j.content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('').trim()
  } else if (typeof j?.content === 'string') {
    text = j.content.trim()
  }

  if (!text) throw new Error(`${c.label} 返回空内容（模型可能把额度全花在思考上，调大 maxTokens）`)
  return { text, model: j?.model || model, usage: j?.usage ?? null, reasoning: String(j?.choices?.[0]?.message?.reasoning_content ?? '') }
}

// ------------------------------------------------------------------ 额度

async function wbQuota(c) {
  const accts = wbAccountsOf(c)
  if (!accts.length) throw new Error(`${c.label} 还没登录`)
  const rows = []
  for (const a of accts) {
    try {
      const q = await wb.quota(a.wb, c.region)
      rows.push({
        account: a.nickname || a.ref.slice(-8),
        ref: a.ref,
        remaining: q.remain,
        total: q.size,
        unit: '积分',
        packs: q.packages.length,
        cycleEnd: q.cycleEnd,
        cooling: Boolean(a.cooling),
      })
    } catch (e) {
      rows.push({ account: a.nickname || a.ref.slice(-8), ref: a.ref, error: String(e?.message || e).slice(0, 100) })
    }
  }
  const ok = rows.filter((r) => !r.error)
  return {
    id: c.id,
    label: c.label,
    total: Math.round(ok.reduce((s2, r) => s2 + (r.remaining || 0), 0) * 100) / 100,
    size: Math.round(ok.reduce((s2, r) => s2 + (r.total || 0), 0) * 100) / 100,
    unit: '积分',
    rows,
  }
}

/**
 * 查某渠道额度。多账号时逐个都查，返回总额 + 每个号的明细。
 */
async function clineQuota(c) {
  const accts = clineAccountsOf(c)
  if (!accts.length) throw new Error(`${c.label} 还没登录`)
  const rows = []
  for (const a of accts) {
    const q = await cline.quota(a.cline)
    if (!q.ok) {
      rows.push({ account: a.nickname || a.ref.slice(-8), ref: a.ref, error: q.error || '查不到余额' })
      continue
    }
    rows.push({
      account: a.nickname || a.ref.slice(-8),
      ref: a.ref,
      remaining: q.usd,
      total: q.usd,
      unit: 'USD',
      packs: 1,
      cooling: Boolean(a.cooling),
    })
  }
  const ok = rows.filter((r) => !r.error)
  const total = Math.round(ok.reduce((s2, r) => s2 + (r.remaining || 0), 0) * 100) / 100
  return {
    id: c.id,
    label: c.label,
    ok: true,
    totalRemaining: total,
    total,
    size: Math.round(ok.reduce((s2, r) => s2 + (r.total || 0), 0) * 100) / 100,
    unit: 'USD',
    accounts: rows,
    rows,
    summary: `${rows.length} 个账号 · ${total > 0 ? `共 $${total.toFixed(2)}` : '已用完或查不到'}`,
    checkin: null,
  }
}

export async function accountQuota(id) {
  const c = CHANNELS[id]
  if (!c) throw new Error(`没有这个账号型渠道：${id}`)
  if (c.impossible) throw new Error(c.note)
  if (c.workbuddy) return wbQuota(c)
  if (c.cline) return clineQuota(c)
  if (!c.quotaUrl) throw new Error(`${c.label} 没有额度接口`)

  const accts = accountsOf(id)
  if (!accts.length) throw new Error(`${c.label} 还没登录（去 Our Free Model 登录一次）`)

  const rows = []
  for (const a of accts) {
    try {
      const r = await fetch(c.quotaUrl, { headers: c.auth(a), signal: AbortSignal.timeout(15000) })
      const t = await r.text()
      let j = null
      try {
        j = JSON.parse(t)
      } catch {
        rows.push({ account: a.nickname || a.ref.slice(-8), ref: a.ref, error: '返回不是 JSON' })
        continue
      }
      rows.push({
        account: a.nickname || a.ref.slice(-8),
        ref: a.ref,
        ...c.quotaParse(j),
        cooling: Boolean(a.cooling),
      })
    } catch (e) {
      rows.push({ account: a.nickname || a.ref.slice(-8), ref: a.ref, error: String(e?.message || e).slice(0, 100) })
    }
  }

  const unit = rows.find((x) => x.unit)?.unit ?? ''
  const total = rows.reduce((s, x) => s + (Number(x.remaining) || 0), 0)
  return {
    id,
    label: c.label,
    ok: true,
    totalRemaining: total,
    unit,
    accounts: rows,
    summary: `${rows.length} 个账号 · ${total > 0 ? `共 ${total} ${unit}` : '已用完或查不到'}`,
    checkin: await maybeCheckin(c, accts[0]),
  }
}

async function maybeCheckin(c, a) {
  if (!c.checkinUrl || !a) return null
  try {
    const r = await fetch(c.checkinUrl, { headers: c.auth(a), signal: AbortSignal.timeout(12000) })
    const j = await r.json()
    return {
      checkedIn: Boolean(j?.checked_in),
      claimable: Boolean(j?.enable) && !j?.checked_in,
      credits: Number(j?.credits ?? 0),
    }
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ 模型清单

/**
 * 这个账号渠道里哪些模型是免费的。
 *
 * 值就是界面上要显示的那个后缀（「免费」/「限时免费」）。来源分三种：
 *  · workbuddy  —— 上游目录的 credits 是 x0.00（已固化进 WB_MODELS.free）
 *  · raccoon    —— 目录固定表（channel.freeModels）
 *  · loomy      —— 上游把促销写在模型 name 里，只能拉清单现读
 */
export async function freeModelsOf(id) {
  const c = CHANNELS[id]
  if (!c) return {}
  if (c.workbuddy) {
    const out = {}
    for (const m of wb.WB_MODELS[c.region] || []) if (m.free) out[m.id] = '免费'
    return out
  }
  if (c.cline) {
    const accts = clineAccountsOf(c)
    if (!accts.length) return {}
    try {
      const rows = await cline.modelsForUi({ account: accts[0].cline })
      const out = {}
      for (const m of rows) if (m.free) out[m.id] = '免费'
      return out
    } catch {
      return {}
    }
  }
  if (c.freeModels) return { ...c.freeModels }
  if (c.freeFromName && c.modelsUrl) {
    const accts = accountsOf(id)
    if (!accts.length) return {}
    try {
      const r = await fetch(c.modelsUrl, { headers: c.auth(accts[0]), signal: AbortSignal.timeout(15000) })
      const j = await r.json()
      const out = {}
      for (const m of j?.data ?? []) {
        if (!m?.id) continue
        const nm = String(m.name || '')
        if (nm.includes('限时免费')) out[m.id] = '限时免费'
        else if (nm.includes('免费')) out[m.id] = '免费'
      }
      return out
    } catch {
      return {}
    }
  }
  return {}
}

/** 所有账号渠道的免费模型表，键是「kind:providerId」，给界面标后缀用。 */
export async function allFreeModels() {
  const out = {}
  for (const [id, c] of Object.entries(CHANNELS)) {
    if (!c.providerId) continue
    try {
      const m = await freeModelsOf(id)
      if (Object.keys(m).length) out['llm:' + c.providerId] = m
    } catch {
      /* 一家读不到不影响别家 */
    }
  }
  return out
}

// ------------------------------------------------------------ TRAE 模型清单
/**
 * TRAE 的模型清单是 POST 批量接口（batch_get_detail_param），不是普通的 GET 列表。
 * 返回里按 function（solo_agent / solo_coder / git_ai …）分组，同一个模型可能在多组里出现，
 * 按 CHANNEL_PRIORITY 取最靠前那一组；关掉的、隐藏的、非 chat_completion 的丢掉。
 * 实测 2026-11-07 返回 35 个，和客户端里显示的一致。
 */
const TRAE_CHANNEL_PRIORITY = [
  'solo_agent', 'solo_work_lite', 'solo_agent_remote', 'solo_work_remote', 'solo_agent_lite',
  'chat_v3', 'builder_v3', 'solo_coder', 'solo_design_lite', 'solo_design_remote',
  'git_ai', 'code_reviewer', 'code_review_summary', 'multimodal', 'system_diagnosis',
]
let TRAE_MODELS_CACHE = { at: 0, list: [] }

async function traeModels() {
  const now = Date.now()
  if (now - TRAE_MODELS_CACHE.at < 10 * 60 * 1000 && TRAE_MODELS_CACHE.list.length) return TRAE_MODELS_CACHE.list
  const accts = accountsOf('trae')
  if (!accts.length) return TRAE_MODELS_CACHE.list
  const a = accts[0]
  const c = CHANNELS.trae
  const body = {
    functions: [
      'ui_builder_v2', 'solo_coder', 'chat_v3', 'solo_builder', 'builder_v3', 'builder',
      'chat', 'inline_chat', 'git_ai', 'custom_agent_generation', 'utils', 'code_reviewer',
      'code_review_summary', 'solo_agent', 'solo_agent_remote', 'solo_work_remote',
      'solo_agent_lite', 'solo_work_lite', 'solo_design_lite', 'solo_design_remote',
      'multimodal', 'system_diagnosis',
    ],
    agent_type: '',
    current_config_info: { config_name: '', is_custom_model: false },
    mode_type: 0,
    access_type: 0,
    ab_force_vids: '',
    ab_autotest_advanced_mode: 0,
    show_custom_model: true,
  }
  try {
    const r = await fetch(c.modelsUrl, {
      method: 'POST',
      headers: { ...c.auth(a), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    if (!r.ok) return TRAE_MODELS_CACHE.list
    const j = await r.json()
    const groups = j?.function_configs ?? j?.FunctionConfigs ?? []
    const rank = (ch) => TRAE_CHANNEL_PRIORITY.indexOf(ch)
    const byId = new Map()
    for (const g of groups) {
      const ch = String(g?.function || '')
      if (rank(ch) < 0) continue
      for (const it of g?.config_info_list ?? []) {
        const id = String(it?.config_name || '')
        if (!id) continue
        if (it.usage && it.usage !== 'chat_completion') continue
        if (it.config_switch === false) continue
        if (it.is_invisible_to_user === true) continue
        const prev = byId.get(id)
        if (!prev || rank(ch) < rank(prev.ch)) {
          byId.set(id, { id, ch, name: String(it?.display_config?.display_name || id) })
        }
      }
    }
    const list = [...byId.values()].map((m) => ({ id: m.id, name: m.name }))
    if (list.length) TRAE_MODELS_CACHE = { at: now, list }
    return list.length ? list : TRAE_MODELS_CACHE.list
  } catch {
    return TRAE_MODELS_CACHE.list
  }
}

export async function accountModels(id) {
  const c = CHANNELS[id]
  if (!c) throw new Error(`没有这个账号型渠道：${id}`)
  if (c.impossible) throw new Error(c.note)
  if (id === 'trae') {
    const list = await traeModels()
    if (list.length) return { id, models: list.map((m) => m.id), names: list }
  }
  if (c.workbuddy) {
    const list = (wb.WB_MODELS[c.region] || []).map((m) => ({ id: m.id, name: m.name || m.id }))
    return { id, models: list.map((m) => m.id), names: list }
  }
  if (c.cline) {
    const accts = clineAccountsOf(c)
    const rows = await cline.modelsForUi({ account: accts[0]?.cline })
    const list = rows.map((m) => ({ id: m.id, name: m.free ? `${m.name}（免费）` : m.name }))
    return { id, models: list.map((m) => m.id), names: list }
  }
  if (!c.modelsUrl) throw new Error(`${c.label} 没有模型清单接口`)

  const accts = accountsOf(id)
  if (!accts.length) throw new Error(`${c.label} 还没登录`)

  const r = await fetch(c.modelsUrl, { headers: c.auth(accts[0]), signal: AbortSignal.timeout(20000) })
  const j = await r.json()
  const list = (j?.data ?? []).map((m) => ({ id: m.id, name: m.name || m.id })).filter((m) => m.id)
  return { id, models: list.map((m) => m.id), names: list }
}

// ------------------------------------------------------------------ 给「出图」用的账号挑选

/**
 * Loomy 的生图账号，按「最该先用谁」排好 —— 和 accountsOf 不同，这里**看余额**。
 *
 * 为什么必须单开一个（2026-11-12 用户实测）：
 *   core/account-media.js 的 loomyImage 原来只调 credentials.newestAccount()，
 *   那是「过期时间最晚的那个」。用户有 2 个号：
 *     #1 userId=261031…179459233  availableBalance=5000  （过期较早）
 *     #2 userId=261103…835564378  availableBalance=0     （过期最晚）
 *   于是永远选中 #2，撞额度就整个任务停住 —— 而 #1 的 5000 积分一次都没用上。
 *   用户的原话：「另一个账号明明有额度，就是切换不了」。
 *
 * 排序（前面的先用）：
 *   1. 不在冷却里
 *   2. 余额 > 0（查不到余额的排在有余额之后，但仍在 0 之前 —— 可能是接口临时挂了）
 *   3. 余额多的优先
 *   4. 最近成功过的排后面 → 轮流用
 *
 * 余额查询失败不阻断：标 balance=null 继续用，别让"查不到"变成"不能用"。
 *
 * @param {string} prefix 凭据前缀，默认 LOOMY_ACCOUNT
 * @returns {Promise<Array<{ref,nickname,access_token,balance,cooling,balanceError}>>}
 */
/**
 * 出图/生成用的账号列表 —— **任何渠道都能用**，和 accountsOf 的区别是会真查余额。
 *
 * 为什么单开一个（2026-11-12）：
 *   accountsOf 是同步的（十几处调用不能改异步），所以只能读余额缓存。
 *   而「用户点开设置想看每个号到底还剩多少」这种场景，需要当场查最新值。
 *   这个函数就是那个"当场查"的入口：并发查完，顺手把缓存刷了。
 *
 * 举个例子说明它解决什么：用户 2 个 Loomy 号，
 *   #1 余额 5000（过期较早）  #2 余额 0（过期最晚）
 * 旧逻辑按"过期时间最晚"取号，永远选 #2，撞额度就停，另一个号一次用不上。
 *
 * @param {string} id 渠道 id（loomy / raccoon / trae / minimax / workbuddy / cline）
 * @returns {Promise<Array<{ref,nickname,balance,balanceError,cooling,lastOk,pinned}>>}
 */
export async function imageAccountsOf(id = 'loomy') {
  const c = CHANNELS[id]
  if (!c) return []
  const st = loadState()
  const now = Date.now()

  // 用 credentials.js 的纯 Node 读法（workbuddy/cline 有自己的来源，走 accountsOf）
  let list = []
  if (c.workbuddy || c.cline) {
    list = accountsOf(id).map((a) => ({ ...a }))
  } else {
    const all = loadAllAccounts()
    list = Object.entries(all)
      .filter(([k]) => k.startsWith(c.prefix))
      .map(([ref, a]) => ({ ref, ...a }))
      .filter((a) => a.access_token)
  }
  // 昵称兜底：不同渠道存在 userid / nickname / email 里
  for (const a of list) {
    if (!a.nickname) a.nickname = String(a.userid ?? a.user_id ?? a.email ?? a.uid ?? a.ref.slice(-8))
    a.cooling = st.cooldowns[a.ref] && st.cooldowns[a.ref].until > now ? st.cooldowns[a.ref] : null
    a.lastOk = st.ok[a.ref] ?? 0
    a.balance = cachedBalance(a.ref)
    a.unit = BALANCE_CACHE.get(a.ref)?.unit || ''
    a.balanceError = ''
  }

  // 并发查最新余额（账号一般就几个，串行会让"点继续"多等好几秒）
  await Promise.all(list.map(async (a) => {
    if (!c.canQuota) return
    try {
      const q = await quotaOfAccount(c, a)
      if (q?.remaining !== null && q?.remaining !== undefined && Number.isFinite(Number(q.remaining))) {
        a.balance = Number(q.remaining)
        a.unit = q.unit || ''
        BALANCE_CACHE.set(a.ref, { remaining: a.balance, unit: a.unit, at: Date.now(), error: '' })
      } else {
        a.balanceError = '额度接口没给余额'
        a.unit = q?.unit || ''
      }
    } catch (e) {
      a.balanceError = String(e?.message || e).slice(0, 80)
    }
  }))

  const pinnedRef = st.pinned?.[c.prefix] || ''
  for (const a of list) a.pinned = a.ref === pinnedRef

  return list.sort((x, y) => {
    // 手选的号排最前，但它要是正在冷却，就让位（否则等于把任务钉死）
    if (Boolean(x.pinned) !== Boolean(y.pinned) && !x.cooling && !y.cooling) return x.pinned ? -1 : 1
    if (Boolean(x.cooling) !== Boolean(y.cooling)) return x.cooling ? 1 : -1
    // 有余额的排最前；查不到余额的（null）夹在"有余额"和"明确为 0"之间
    const rank = (a) => (a.balance === null ? 1 : a.balance > 0 ? 0 : 2)
    if (rank(x) !== rank(y)) return rank(x) - rank(y)
    if (rank(x) === 0 && (y.balance - x.balance) !== 0) return y.balance - x.balance
    return x.lastOk - y.lastOk
  })
}

/**
 * 手选「出图就用这个账号」。ref 传空 = 取消手选，回到自动按余额挑。
 * @returns {{pinned:string}} 当前生效的手选值
 */
/** 渠道 id 或凭据前缀 → 凭据前缀。界面里两种写法都有，统一在这儿收口。 */
function prefixOf(idOrPrefix) {
  if (!idOrPrefix) return 'LOOMY_ACCOUNT'
  const c = CHANNELS[idOrPrefix]
  if (c?.prefix) return c.prefix
  return String(idOrPrefix)
}

/**
 * 手选「生成就用这个账号」。ref 传空 = 取消手选，回到自动按余额挑。
 * @param {string} idOrPrefix 渠道 id（推荐）或凭据前缀
 * @returns {{pinned:string}} 当前生效的手选值
 */
export function pinAccount(idOrPrefix, ref) {
  const prefix = prefixOf(idOrPrefix)
  const st = loadState()
  st.pinned = st.pinned || {}
  if (ref) {
    if (!/^[A-Za-z0-9_:.-]+$/.test(String(ref))) throw new Error('账号编号不合法')
    st.pinned[prefix] = String(ref)
  } else {
    delete st.pinned[prefix]
  }
  saveState(st)
  return { pinned: st.pinned[prefix] || '' }
}

/** 读当前手选的账号（给界面画选中态）。 */
export function pinnedAccount(idOrPrefix) {
  return loadState().pinned?.[prefixOf(idOrPrefix)] || ''
}

/** 把某个账号标成冷却（给 core/account-media.js 的出图重试失败时用）。 */
export function coolDownAccount(ref, minutes = 10, reason = '') {
  markCooldown(ref, minutes, reason)
  return true
}

/** 记一次成功（清掉冷却，并让它在轮换里排到后面）。 */
export function markAccountOk(ref) {
  markOk(ref)
  return true
}

// ------------------------------------------------------------------ 冷却管理

/** 让某个账号立刻解除冷却（界面上「换号重试」用）。 */
export function clearCooldown(ref) {
  const st = loadState()
  delete st.cooldowns[ref]
  saveState(st)
  return true
}

/** 解除该渠道全部冷却。 */
export function clearChannelCooldowns(id) {
  const c = CHANNELS[id]
  if (!c) return false
  const st = loadState()
  for (const ref of Object.keys(st.cooldowns)) {
    if (ref.startsWith(c.prefix)) delete st.cooldowns[ref]
  }
  saveState(st)
  return true
}

/** 删掉一条账号登录态（只动 .credentials.yaml 里本软件认识的前缀）。 */
export function deleteCredential(ref) {
  const prefixes = Object.values(CHANNELS).map((c) => c.prefix).filter(Boolean)
  if (!prefixes.some((p) => String(ref).startsWith(`${p}_`))) {
    throw new Error('这条不是本软件管的账号，不能删')
  }
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes(String.fromCharCode(13)) ? String.fromCharCode(13) + String.fromCharCode(10) : String.fromCharCode(10)
  const lines = text.split(nl)
  const i = lines.findIndex((l) => l.startsWith(`  ${ref}:`))
  if (i < 0) throw new Error('这条账号已经不在了')
  lines.splice(i, 1)
  try {
    copyFileSync(credFile(), `${credFile()}.bak-manju-${Date.now()}`)
  } catch {
    /* 备份失败不拦着删 */
  }
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { removed: ref }
}

/** 渠道的 key 获取方式（界面判断「能不能填 key」用）。 */
export function channelMeta() {
  const out = {}
  for (const [id, c] of Object.entries(CHANNELS)) {
    out[id] = {
      label: c.label,
      canChat: c.canChat,
      canImage: c.canImage,
      canQuota: c.canQuota,
      impossible: Boolean(c.impossible),
      // 账号型通道一律不填 key，凭据在 Our Free Model 里
      keyMode: 'account',
    }
  }
  return out
}
