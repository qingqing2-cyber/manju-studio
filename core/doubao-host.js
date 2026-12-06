/**
 * 豆包「主窗口」模型 —— 一个客户端窗口装全部账号，靠换 sid 切号。
 *
 * 用户 2026-11-25 定的规则（原话）：
 *   「这些账号我都登录在 q1 开出来的客户端里面了，你记得保存好，然后以后没额度了
 *    只需要在同一个客户端里切换账号就可以了，把我软件里的这个规则改了」
 *
 * 旧规则（已废弃）：每个账号一个独立 profile 目录、一个独立 CDP 端口；
 *   失败或额度用完就 stopAccount 关掉这个窗口、再开下一个账号的窗口。
 *   实测代价：一镜连开连关 8 个窗口，cookie 异步落盘来不及，十几个号一起报废。
 *
 * 新规则：只保留 **一个** 豆包窗口（主窗口），所有账号的 sid 都存在它的
 *   `multi_sids` cookie 里（格式 `uid:sid|uid:sid|...`，实测 14 段）。
 *   换号 = 把 `sessionid` / `sid_tt` / `sid_guard` 三个 cookie 换成目标号的 sid + reload。
 *   窗口不关、profile 不动、cookie 不会丢。
 *
 * 状态文件：<数据根>/doubao-host.json
 *   {
 *     port: 9230,                       // 主窗口的 CDP 端口
 *     at: "2026-11-25T...",             // 最后一次同步
 *     accounts: {
 *       "<uid>": { label, remaining, exhaustUntil, failStreak, lastFailAt, lastFailReason, okAt }
 *     }
 *   }
 */
import fs from 'node:fs'
import path from 'node:path'
import * as acct from './doubao-accounts.js'
import * as sw from './doubao-switch.js'
import { dataRoot } from './data-root.js'

// 状态文件落在可写数据根：装进 Program Files 时是 %APPDATA%\许愿台，而不是只读的安装目录
const hostFile = () => path.join(dataRoot(), 'doubao-host.json')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readHost() {
  try {
    const j = JSON.parse(fs.readFileSync(hostFile(), 'utf8'))
    return { port: Number(j.port) || 0, at: j.at || '', accounts: j.accounts || {} }
  } catch {
    return { port: 0, at: '', accounts: {} }
  }
}

function writeHost(h) {
  fs.mkdirSync(path.dirname(hostFile()), { recursive: true })
  fs.writeFileSync(hostFile(), JSON.stringify(h, null, 1), 'utf8')
  return h
}

/** 登录失效要重新登录：这段时间内别再挑它，但也别当成「额度用完」。 */
const LOGIN_DEAD_TTL_MS = 30 * 60 * 1000

/** 某个 uid 现在能不能用（没冷却、没被判失效、没被登录失效挡住）。 */
function uidUsable(rec) {
  if (!rec) return true
  if (rec.exhaustUntil && Date.now() < rec.exhaustUntil) return false
  if (rec.loginDeadUntil && Date.now() < rec.loginDeadUntil) return false
  if (rec.remaining !== null && rec.remaining !== undefined && Number(rec.remaining) <= 0) return false
  return true
}

// ---------------------------------------------------------------- 通道能力（对话 / 工作区画布）
//
// 用户 2026-11-25 的原话：
//   「有些账号好像不能通过对话生图，只能进工作区的画布模式，这个也要做到能够自己切换，
//    一旦检测到对话不能出图就转到工作区模式（但是不要和余额不足搞混了啊）」
//
// 所以每个号要单独记「哪条通道能用」：
//   channel: 'chat' | 'canvas' | ''   上次成功的通道（空 = 还没测过）
//   chatDead / canvasDead           这条通道被判定不可用的原因（空 = 没被判死）
//   chatDeadAt / canvasDeadAt       判死的时间（太老的判死要重试一次，别永久拉黑）
//
// 判死是「通道级」的、跟额度无关；额度用完是「账号级」的（exhaustUntil）。
// 这两件事必须分开：额度用完 → 换号；通道不通 → 同一个号换通道。

/** 通道判死的有效期：过期就再试一次，避免一次偶发失败把通道永久拉黑。 */
const CHANNEL_DEAD_TTL_MS = 6 * 3600 * 1000

export const CHAT = 'chat'
export const CANVAS = 'canvas'

/** 这条通道现在是否可用（没被判死，或判死已过期）。 */
export function channelUsable(rec, channel) {
  if (!rec) return true
  const dead = rec[channel === CHAT ? 'chatDead' : 'canvasDead']
  if (!dead) return true
  const at = Number(rec[channel === CHAT ? 'chatDeadAt' : 'canvasDeadAt']) || 0
  if (!at) return true
  return Date.now() - at > CHANNEL_DEAD_TTL_MS
}

/** 这条通道上次被判死的原因（可用时返回空串）。 */
export function channelDeadReason(rec, channel) {
  if (!rec || channelUsable(rec, channel)) return ''
  return String(rec[channel === CHAT ? 'chatDead' : 'canvasDead'] || '')
}

/** 记这条通道能用（清掉判死标记，并把 channel 记成默认通道）。 */
export function markChannelOk(port, uid, channel) {
  if (!uid || !channel) return null
  const patch = { channel }
  if (channel === CHAT) { patch.chatDead = ''; patch.chatDeadAt = 0 }
  else { patch.canvasDead = ''; patch.canvasDeadAt = 0 }
  return patchUid(port, uid, patch)
}

/** 记这条通道不能用（只影响通道，不影响额度/可用性）。 */
export function markChannelDead(port, uid, channel, reason = '') {
  if (!uid || !channel) return null
  const patch = channel === CHAT
    ? { chatDead: String(reason || '这条通道出不了图').slice(0, 160), chatDeadAt: Date.now() }
    : { canvasDead: String(reason || '这条通道出不了图').slice(0, 160), canvasDeadAt: Date.now() }
  return patchUid(port, uid, patch)
}

/**
 * 给某个号挑一条要用的通道。
 * 优先上次成功的那条；那条死了就用另一条；两条都死就返回 null（该换号了）。
 *
 * prefer：调用方指定「这次先试哪条」。2026-11-27 加这个参数的原因：
 *   用户从「豆包画布」这个 provider 点出图，期望的就是走画布。但新号 rec.channel
 *   是空的，下面的兜底是 CHAT，于是它会先去跑桌面 CLI 那条路（timeoutMs 240 秒），
 *   表现就是「点了生成，十分钟没动静」。实测：画布通道 26 秒就出图，
 *   被这条兜底白白拖了 4 分钟才降级。
 *   不传 prefer 时行为完全不变（还是按上次成功的通道 / 兜底对话）。
 *
 * @param {string} [prefer] CHAT 或 CANVAS
 * @returns {{uid:string, channel:string|null, reason?:string}}
 */
export function pickChannel(port, uid, prefer = null) {
  const rec = readHost().accounts[String(uid)] || {}
  const want = prefer === CANVAS || prefer === CHAT ? prefer : null
  const first = want || (rec.channel === CANVAS ? CANVAS : CHAT)
  const other = first === CHAT ? CANVAS : CHAT
  if (channelUsable(rec, first)) return { uid: String(uid), channel: first }
  if (channelUsable(rec, other)) {
    return { uid: String(uid), channel: other, reason: `「${first === CHAT ? '对话' : '画布'}」通道不可用：${channelDeadReason(rec, first)}` }
  }
  return { uid: String(uid), channel: null, reason: `两条通道都不可用（对话：${rec.chatDead || '—'}；画布：${rec.canvasDead || '—'}）` }
}

// ---------------------------------------------------------------- 错误分类
//
// 三种失败必须分清，否则会做错决定：
//   quota   额度用完          → 这个号今天不能用了，换号
//   channel 这条通道出不了图  → 同一个号换另一条通道（不换号、不记额度）
//   login   登录态失效        → 这个号要重新登录，换号
//   other   其它（网络/超时）  → 记一次失败，可以再试
//
// 用户原话（2026-11-25）：
//   「一旦检测到对话不能出图就转到工作区模式（但是不要和余额不足搞混了啊）」

/**
 * 额度用完 / 被限流。
 *
 * ⚠ 这里**不能**放单字「签到」：豆包侧栏常驻一个「签到」按钮，任何附带页面文本的
 * 报错都会命中它。实测代价：一条「等待超时」的错误因为尾部带了「签到」两个字，
 * 被分类成 quota，于是一连把好几个还能用的号标成「今天没额度了」（819 秒、废掉 3 个号）。
 * 要匹配签到也必须带上下文（「签到得额度」这种），别用裸词。
 */
const QUOTA_RX = /今日图片生成免费额度已用完|免费额度已用完|额度已用完|没有额度|额度不足|余额不足|quota exceeded|insufficient.?quota|exhaust(ed|ing)?\s*(quota|credit|limit)|限流|请求过于频繁|too many requests|rate.?limit/i

/** 通道级失败：跟额度无关，是这个入口（对话页 / 画布）本身出不了图。 */
const CHANNEL_RX = /没有返回图片|等待超时|没找到豆包的文件上传入口|页面结构可能变了|需要登录后才能使用图片生成能力|生成图片需要登录|当前客户端暂不支持|工具执行完成|canvas workspace was not found|canvas workspace is not available|canvas workspace cannot be created|画布打不开|doc\/get|tool\/exec/i

/** 登录态失效（服务端不认 cookie）。 */
const LOGIN_RX = /用户不合法|710012000|未登录|请先登录|重新登录/i

/**
 * 报错里如果带着「页面尾部文本」，只拿冒号前那句真正的错误去分类。
 *
 * 为什么必须切：超时错误会附上整页文本（侧栏「工作台 / 定时任务 / 插件 · 技能 / 资料库 /
 * 签到 / 更多」），那些字样会污染关键字匹配。实测「等待超时」被判成 quota 就是这么来的。
 */
function errHead(msg) {
  const s = String(msg || '')
  const i = s.search(/页面尾部文本|页面文本|page tail/i)
  return (i > 0 ? s.slice(0, i) : s).slice(0, 300)
}

/**
 * 把一条豆包报错分类。
 *
 * @param {string|Error} err
 * @returns {{kind:'quota'|'channel'|'login'|'other', msg:string}}
 */
export function classifyDoubaoError(err) {
  const raw = String(err?.message || err || '')
  const msg = raw.slice(0, 300)
  // 只用「真正的错误句」分类，别让附带的页面文本参与匹配
  const head = errHead(raw)
  // 顺序有讲究：额度关键字最具体，先判；通道关键字里也含「登录」字样
  // （「该任务需要登录后才能使用图片生成能力」），所以通道要排在 login 前面。
  if (QUOTA_RX.test(head)) return { kind: 'quota', msg }
  if (CHANNEL_RX.test(head)) return { kind: 'channel', msg }
  if (LOGIN_RX.test(head)) return { kind: 'login', msg }
  return { kind: 'other', msg }
}

/** 记一个 uid 的状态（局部合并）。 */
export function patchUid(port, uid, patch) {
  const h = readHost()
  h.port = port || h.port
  h.at = new Date().toISOString()
  h.accounts[String(uid)] = { ...(h.accounts[String(uid)] || {}), ...patch }
  writeHost(h)
  return h.accounts[String(uid)]
}

export function markUidExhausted(port, uid, reason = '', minutes = 30) {
  return patchUid(port, uid, {
    exhaustUntil: Date.now() + Math.max(1, minutes) * 60000,
    lastFailAt: Date.now(),
    lastFailReason: String(reason || '').slice(0, 160),
  })
}

export function markUidOk(port, uid, { remaining } = {}) {
  const patch = { failStreak: 0, lastFailAt: 0, lastFailReason: '', okAt: Date.now(), exhaustUntil: 0 }
  if (remaining !== undefined) patch.remaining = remaining
  return patchUid(port, uid, patch)
}

export function markUidFail(port, uid, reason = '') {
  const h = readHost()
  const prev = h.accounts[String(uid)] || {}
  const streak = (Number(prev.failStreak) || 0) + 1
  patchUid(port, uid, { failStreak: streak, lastFailAt: Date.now(), lastFailReason: String(reason || '').slice(0, 160) })
  return streak
}

/**
 * 记这个号「登录态失效、要重新登录」。
 *
 * 和 markUidExhausted 分开：额度用完是「今天用完了」，登录失效是「这个号得重新登一次」。
 * 混在一起会让 UI 显示「冷却中」，用户会以为额度没了。
 * 30 分钟后自动解除（用户可能已经重登了）。
 */
export function markUidLoginDead(port, uid, reason = '', minutes = 30) {
  if (!uid) return null
  return patchUid(port, uid, {
    loginDeadUntil: Date.now() + minutes * 60 * 1000,
    lastFailReason: String(reason || '登录态失效，需要在豆包客户端里重新登录这个号').slice(0, 160),
    lastFailAt: Date.now(),
  })
}

/**
 * 找出「主窗口」：在所有还活着的 CDP 端口里，找一个有 multi_sids 的。
 * 找不到就按配置里的账号顺序把窗口拉起来。
 *
 * @param {{startIfMissing?:boolean}} opts
 * @returns {Promise<{ok:boolean, port:number, accounts:Array, current:string|null, error?:string}>}
 */
export async function resolveHost({ startIfMissing = true } = {}) {
  const h = readHost()

  // ① 先看上次记的端口还活着没有、还带不带多账号
  if (h.port) {
    const alive = await portUp(h.port)
    if (alive) {
      let info = await sw.listSids(h.port)
      // 豆包会把 multi_sids 裁短（实测 14 → 3 → 2）。号少了就等于换号能力废了，
      // 这里顺手从备份补回来；补不回来就继续用现有的（至少还有一个号能用）。
      const bak = sw.sidsBackup()
      if (info.ok && bak && info.accounts.length < bak.count) {
        const r = await sw.healSids(h.port).catch(() => null)
        if (r?.healed && r.after > r.before) {
          info = await sw.listSids(h.port)
          // 补回来之后顺手把完整值再存一遍备份（防止备份本身也变旧）
          await sw.saveSidsBackup(h.port).catch(() => {})
        }
      }
      if (info.ok) return { ok: true, port: h.port, accounts: info.accounts, current: info.current }
    }
  }

  // ② 扫所有账号配置里的端口
  const all = acct.listAccounts()
  for (const a of all) {
    if (!(await portUp(a.cdpPort))) continue
    let info = await sw.listSids(a.cdpPort)
    if (info.ok) {
      const bak = sw.sidsBackup()
      if (bak && info.accounts.length < bak.count) {
        const r = await sw.healSids(a.cdpPort).catch(() => null)
        if (r?.healed && r.after > r.before) info = await sw.listSids(a.cdpPort)
      }
      writeHost({ ...readHost(), port: a.cdpPort, at: new Date().toISOString() })
      await sw.saveSidsBackup(a.cdpPort).catch(() => {})
      return { ok: true, port: a.cdpPort, accounts: info.accounts, current: info.current }
    }
  }

  // ③ 都没有 → 拉起一个窗口（优先用上次记的那个号的 profile）
  if (startIfMissing) {
    const preferId = h.port ? all.find((a) => a.cdpPort === h.port)?.id : null
    const pick2 = all.find((a) => a.id === preferId) || all.find((a) => a.loggedIn) || all[0]
    if (pick2) {
      try {
        await acct.startAccount(pick2.id)
        await sleep(8000)
        let info = await sw.listSids(pick2.cdpPort)
        if (info.ok) {
          const bak = sw.sidsBackup()
          if (bak && info.accounts.length < bak.count) {
            const r = await sw.healSids(pick2.cdpPort).catch(() => null)
            if (r?.healed && r.after > r.before) info = await sw.listSids(pick2.cdpPort)
          }
          writeHost({ ...readHost(), port: pick2.cdpPort, at: new Date().toISOString() })
          await sw.saveSidsBackup(pick2.cdpPort).catch(() => {})
          return { ok: true, port: pick2.cdpPort, accounts: info.accounts, current: info.current }
        }
      } catch (e) {
        return { ok: false, port: 0, accounts: [], current: null, error: `拉起豆包窗口失败：${e.message}` }
      }
    }
  }

  return {
    ok: false,
    port: 0,
    accounts: [],
    current: null,
    error: '没找到带多账号的豆包窗口。请打开豆包客户端，在「更多账号」里把号都登进去。',
  }
}

async function portUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch {
    return false
  }
}

/** 主窗口里的账号列表 + 各自的额度/冷却状态，给 UI 和挑号用。 */
export async function hostOverview() {
  const host = await resolveHost({ startIfMissing: false })
  if (!host.ok) return { ok: false, error: host.error, port: 0, accounts: [], current: null }
  const h = readHost()
  return {
    ok: true,
    port: host.port,
    current: host.current,
    at: h.at,
    accounts: host.accounts.map((a) => {
      const rec = h.accounts[a.uid] || {}
      return {
        uid: a.uid,
        current: a.current,
        label: rec.label || '',
        remaining: rec.remaining ?? null,
        exhaustUntil: rec.exhaustUntil || 0,
        cooling: (rec.exhaustUntil || 0) > Date.now(),
        failStreak: rec.failStreak || 0,
        usable: uidUsable(rec),
        // 登录态失效（要重新登）跟额度用完是两件事，UI 上要分开显示
        loginDead: (rec.loginDeadUntil || 0) > Date.now(),
        loginDeadUntil: rec.loginDeadUntil || 0,
        lastFailReason: rec.lastFailReason || '',
        // 这个号走哪条通道（对话 / 画布），以及哪条被判死了 —— UI 上要能看见
        channel: rec.channel || '',
        chatDead: channelUsable(rec, CHAT) ? '' : (rec.chatDead || ''),
        canvasDead: channelUsable(rec, CANVAS) ? '' : (rec.canvasDead || ''),
      }
    }),
  }
}

/**
 * 挑下一个可用账号并切过去。已经试过的、冷却中的都跳过。
 *
 * @param {number} port
 * @param {string[]} tried 已试过的 uid
 * @param {{verify?:boolean}} opts
 */
export async function switchToNextUsable(port, tried = [], opts = {}) {
  // 先校正「当前号」那一段的 sid —— 豆包会给号换新 sid，multi_sids 里留着旧的，
  // 不校正的话下次切回这个号会直接失效（实测踩过）。
  await sw.syncCurrentSid(port).catch(() => {})
  const info = await sw.listSids(port)
  if (!info.ok) return { ok: false, error: info.error, tried }
  const h = readHost()
  const used = new Set(tried.map(String))
  const cand = info.accounts.filter((a) => {
    if (used.has(a.uid)) return false
    if (a.current) return false // 当前这个刚失败过，除非没别的
    return uidUsable(h.accounts[a.uid])
  })
  const target = cand[0] || info.accounts.find((a) => !used.has(a.uid) && !a.current)
  if (!target) return { ok: false, error: '这个窗口里的账号都试过了', tried, total: info.accounts.length }
  const r = await sw.switchTo(port, target.uid, opts)
  return { ...r, tried: [...tried, target.uid], total: info.accounts.length }
}

/** 把窗口当前身份记下来（含页面上的昵称，能读到就读）。 */
export async function rememberCurrent(port) {
  const info = await sw.listSids(port)
  if (!info.ok || !info.current) return null
  let label = ''
  try {
    // 2026-11-25 修：原来的选择器扫全页找 2–12 字叶子节点，抓到的是侧栏「会话标题」
    // （实测 3638697270712012 被记成 "新画布"、2697577636834139 记成 "成都造纸染料厂家排行"）。
    // 实测 DOM 几何（viewport 1186x779）：
    //   会话标题  class="block whitespace-nowrap"                     left=47 w=215 h=22 top=688/720/752…
    //   用户 chip class="min-w-0 overflow-hidden text-left text-sm
    //                    text-ellipsis whitespace-nowrap …"           left=57 w=77  h=22 top=736
    // 两者都在左下角、都带 whitespace-nowrap，唯一稳定的差别是**宽度**：
    // 会话标题固定 215 宽（撑满侧栏），用户 chip 只有 77（跟着昵称走）。
    // 再加一条「class 里带 text-ellipsis 更可信」做加权，避免将来侧栏改宽又撞上。
    label = String(
      await acct.cdpEval(
        port,
        `(()=>{
          const H = innerHeight;
          const cands = [];
          for (const x of document.querySelectorAll('*')) {
            if (x.children.length) continue;
            const t = (x.innerText || '').trim();
            if (!t || t.length > 20) continue;
            const r = x.getBoundingClientRect();
            if (r.height < 8) continue;
            if (r.top < H - 60 || r.left > 60) continue;   // 只认左下角
            if (r.width < 20 || r.width > 200) continue;   // 会话标题 215 宽，排掉
            if (!/^用户\\d+$|^[\\u4e00-\\u9fa5A-Za-z0-9_\\-·]{2,20}$/.test(t)) continue;
            const cls = String(x.className || '');
            const score = (cls.includes('text-ellipsis') ? 2 : 0) + (cls.includes('text-sm') ? 1 : 0);
            cands.push({ t, score, area: r.width * r.height });
          }
          if (!cands.length) return '';
          cands.sort((a, b) => (b.score - a.score) || (b.area - a.area));
          return cands[0].t;
        })()`,
        8000
      )
    ).trim()
  } catch { /* ignore */ }
  if (label) patchUid(port, info.current, { label })
  writeHost({ ...readHost(), port, at: new Date().toISOString() })
  return { uid: info.current, label }
}

/** 上次记住的主窗口端口（没有就 0）。 */
export function lastPort() {
  return readHost().port || 0
}

/** 切到指定 uid（UI 里点某个号时用）。 */
export async function switchByUid(uid) {
  const host = await resolveHost({ startIfMissing: true })
  if (!host.ok) return { ok: false, error: host.error }
  const r = await sw.switchTo(host.port, uid, { verify: true })
  if (r.ok) writeHost({ ...readHost(), port: host.port, at: new Date().toISOString() })
  return r
}

/** 切到下一个可用号（UI 里点「换号」时用）。 */
export async function switchNext(tried = []) {
  const host = await resolveHost({ startIfMissing: true })
  if (!host.ok) return { ok: false, error: host.error }
  return switchToNextUsable(host.port, tried, { verify: true })
}

export default {
  resolveHost,
  hostOverview,
  switchToNextUsable,
  switchByUid,
  switchNext,
  lastPort,
  markUidOk,
  markUidExhausted,
  markUidFail,
  markUidLoginDead,
  patchUid,
  rememberCurrent,
  CHAT,
  CANVAS,
  channelUsable,
  channelDeadReason,
  markChannelOk,
  markChannelDead,
  pickChannel,
  classifyDoubaoError,
  QUOTA_RX,
  CHANNEL_RX,
  LOGIN_RX,
}
