/**
 * 豆包「同一窗口内切换账号」。
 *
 * 背景（用户 2026-11-25 原话）：
 *   「这些账号我都登录在 q1 开出来的客户端里面了，你记得保存好，然后以后没额度了
 *    只需要在同一个客户端里切换账号就可以了，把我软件里的这个规则改了」
 *
 * 实测依据（2026-11-25，port 9230）：
 *   q1 那个客户端窗口的 cookie 里有 `multi_sids`，格式 `uid:sid|uid:sid|...`，
 *   共 14 段 —— 正好是用户在「更多账号」面板里登录的 14 个号。
 *   当前生效身份由 `sessionid` 决定；把 `sessionid` / `sid_tt` / `sid_guard`
 *   三个一起换成目标号的 sid，reload 之后 probeAccount 立刻变成 ok:true，
 *   侧边栏也变成目标账号。
 *
 *   → 所以「换号」不需要关窗、不需要多开实例，只需要换三个 cookie。
 *     旧规则（失败就 stopAccount 关窗、再开下一个号的新窗口）整套废弃。
 *
 * 用法：
 *   import * as sw from './doubao-switch.js'
 *   const ids = await sw.listSids(port)          // [{uid, sid, current}]
 *   await sw.switchTo(port, uid)                 // 换到某个 uid
 *   await sw.switchToNext(port, triedUids)       // 换到下一个没试过的
 */
import fs from 'node:fs'
import path from 'node:path'
import * as acct from './doubao-accounts.js'
import { dataRoot } from './data-root.js'

// 状态文件落在可写数据根：装进 Program Files 时是 %APPDATA%\许愿台，而不是只读的安装目录
const stateFile = () => path.join(dataRoot(), 'doubao-current-account.json')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 读当前窗口的全部 cookie（只要名字和值，够用）。 */
async function cookies(port) {
  return (await acct.readCookies(port).catch(() => [])) || []
}

const pick = (arr, n) => arr.find((c) => c.name === n)

/** 解析 multi_sids → [{uid, sid}]。没有就返回空数组。 */
export function parseMultiSids(raw) {
  if (!raw) return []
  return String(raw)
    .split('|')
    .filter(Boolean)
    .map((seg) => {
      const i = seg.indexOf(':')
      if (i < 0) return null
      const uid = seg.slice(0, i)
      const sid = seg.slice(i + 1)
      if (!uid || !sid) return null
      return { uid, sid }
    })
    .filter(Boolean)
}

/**
 * 列出这个窗口里登录着的所有账号。
 * @returns {Promise<{ok:boolean, current:string|null, accounts:Array<{uid:string,sid:string,current:boolean}>, staleSid?:boolean, error?:string}>}
 */
export async function listSids(port) {
  const cs = await cookies(port)
  const ms = pick(cs, 'multi_sids')
  const accounts = parseMultiSids(ms ? decodeURIComponent(ms.value || '') : '')
  const curSid = pick(cs, 'sessionid')?.value || ''

  // 正常情况：当前 sessionid 就在 multi_sids 里某一段。
  let current = accounts.find((a) => a.sid === curSid)?.uid || null
  let staleSid = false

  // 异常情况（实测会碰到）：豆包自己给这个号换了一把新 sid，
  // 于是 sessionid 跟 multi_sids 里那一整段都对不上，current 变成 null。
  // 后果有两个，都是坏的：
  //   ① UI 上「当前是哪个号」消失；
  //   ② switchToNextUsable 里「跳过当前号」的判断失效，可能原地切到自己。
  // 我们自己记得上次切到了谁（writeCurrent 写的 uid），拿它兜底。
  if (!current && accounts.length) {
    const remembered = readCurrent().uid
    if (remembered && accounts.some((a) => a.uid === String(remembered))) {
      current = String(remembered)
      staleSid = true
    }
  }

  return {
    ok: accounts.length > 0,
    current,
    staleSid,
    accounts: accounts.map((a) => ({ ...a, current: a.uid === current })),
    error: accounts.length ? undefined : '这个窗口里没有 multi_sids（说明没在同一个客户端里登录多个号）',
  }
}

/**
 * 当前号的 sid 跟 multi_sids 对不上时，把 multi_sids 里那一段换成现在的 sessionid。
 *
 * 为什么必须做：换号的实现是「把 sessionid 换成目标号在 multi_sids 里的那段 sid」。
 * 如果那一段是旧 sid（豆包已经给这个号发了新 sid），切过去会直接失效。
 * 每次发现对不上就顺手校正，下次切回来才是有效的。
 *
 * @returns {Promise<{ok:boolean, uid?:string, changed?:boolean, error?:string}>}
 */
export async function syncCurrentSid(port) {
  const cs = await cookies(port)
  const ms = pick(cs, 'multi_sids')
  if (!ms) return { ok: false, error: '窗口里没有 multi_sids' }
  const curSid = pick(cs, 'sessionid')?.value || ''
  if (!curSid) return { ok: false, error: '窗口里没有 sessionid' }

  let raw = ms.value || ''
  try { raw = decodeURIComponent(raw) } catch {}
  const accounts = parseMultiSids(raw)
  if (!accounts.length) return { ok: false, error: 'multi_sids 解析不出账号' }

  const hit = accounts.find((a) => a.sid === curSid)
  if (hit) return { ok: true, uid: hit.uid, changed: false }

  // 用记住的 uid 定位该换哪一段
  const remembered = readCurrent().uid
  const idx = accounts.findIndex((a) => a.uid === String(remembered))
  if (idx < 0) return { ok: false, error: `multi_sids 里找不到当前号（记住的是 ${remembered || '空'}）` }

  accounts[idx] = { uid: accounts[idx].uid, sid: curSid }
  const next = accounts.map((a) => `${a.uid}:${a.sid}`).join('|')
  await acct.cdpCommand(port, 'Network.setCookie', {
    name: 'multi_sids',
    value: next,
    domain: ms.domain || '.doubao.com',
    path: ms.path || '/',
    secure: true,
    httpOnly: true,
    sameSite: 'None',
  })
  // 校正后的值比备份新，覆盖备份（否则下次 heal 会把旧 sid 又写回来）
  fs.mkdirSync(path.dirname(sidsBackupFile()), { recursive: true })
  fs.writeFileSync(sidsBackupFile(), JSON.stringify({
    at: new Date().toISOString(), count: accounts.length, value: next,
  }, null, 1), 'utf8')
  return { ok: true, uid: accounts[idx].uid, changed: true }
}

/** 记下「这个窗口现在是谁」。 */
export function readCurrent() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) } catch { return {} }
}

export function writeCurrent(patch) {
  const cur = readCurrent()
  const next = { ...cur, ...patch, at: new Date().toISOString() }
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
  fs.writeFileSync(stateFile(), JSON.stringify(next, null, 1), 'utf8')
  return next
}

/**
 * 把 sid_guard 换成目标 sid，保留后半段（expire|maxage|date）。
 * 实测格式：`<sid>|<expire>|<maxage>|<http-date>`
 */
function retagGuard(oldGuard, newSid) {
  const g = decodeURIComponent(oldGuard || '')
  const parts = g.split('|')
  if (parts.length < 2) return newSid
  return [newSid, ...parts.slice(1)].join('|')
}

// ---------------------------------------------------------------- multi_sids 自愈
//
// 实测（2026-11-25）：豆包会周期性地把 multi_sids 裁短 —— 一次从 14 段裁到 3 段、
// 又一次裁到 2 段。一裁短，「同一个窗口里换号」就没号可换了，整个主窗口模型失效。
// 所以把完整值另存一份（userdata/doubao-sids-backup.json），发现变短就写回去。
const sidsBackupFile = () => path.join(dataRoot(), 'doubao-sids-backup.json')

/** 读备份的 multi_sids 值（完整、已解码）。没有就返回 null。 */
export function sidsBackup() {
  try {
    const j = JSON.parse(fs.readFileSync(sidsBackupFile(), 'utf8'))
    if (!j?.value) return null
    return { value: String(j.value), count: parseMultiSids(j.value).length, at: j.at || '' }
  } catch { return null }
}

/** 把当前窗口的 multi_sids 存成备份（段数比旧备份多才覆盖，避免用残缺值覆盖完整值）。 */
export async function saveSidsBackup(port) {
  const cs = await cookies(port)
  const ms = pick(cs, 'multi_sids')
  if (!ms) return { ok: false, error: '窗口里没有 multi_sids' }
  let v = ms.value || ''
  try { v = decodeURIComponent(v) } catch {}
  const count = parseMultiSids(v).length
  const old = sidsBackup()
  if (old && old.count >= count) return { ok: true, count, kept: true }
  fs.mkdirSync(path.dirname(sidsBackupFile()), { recursive: true })
  fs.writeFileSync(sidsBackupFile(), JSON.stringify({ at: new Date().toISOString(), count, value: v }, null, 1), 'utf8')
  return { ok: true, count, kept: false }
}

/**
 * 发现 multi_sids 被裁短就写回备份。
 * @returns {Promise<{before:number, after:number, healed:boolean, want?:number, error?:string}>}
 */
export async function healSids(port) {
  const cur = await listSids(port)
  const before = cur.ok ? cur.accounts.length : 0
  const bak = sidsBackup()
  if (!bak) return { before, after: before, healed: false, error: '没有 multi_sids 备份' }
  if (before >= bak.count) return { before, after: before, healed: false, want: bak.count }

  const cs = await cookies(port)
  const tmpl = pick(cs, 'multi_sids')
  await acct.cdpCommand(port, 'Network.setCookie', {
    name: 'multi_sids',
    value: bak.value,
    domain: tmpl?.domain || '.doubao.com',
    path: tmpl?.path || '/',
    secure: true,
    httpOnly: true,
    sameSite: 'None',
  })
  await acct.cdpCommand(port, 'Page.reload', {})
  await sleep(12000)
  const after = await listSids(port)
  return { before, after: after.ok ? after.accounts.length : 0, healed: true, want: bak.count }
}

async function setCookie(port, name, value, tmpl) {
  await acct.cdpCommand(port, 'Network.setCookie', {
    name,
    value,
    domain: tmpl?.domain || '.doubao.com',
    path: tmpl?.path || '/',
    secure: tmpl ? Boolean(tmpl.secure) : true,
    httpOnly: tmpl ? Boolean(tmpl.httpOnly) : true,
  })
}

/**
 * 在同一个窗口里切换到某个 uid。
 *
 * 只动三个 cookie（sessionid / sid_tt / sid_guard），别的都不碰 ——
 * 其它 cookie（ttwid / odin_tt / msToken / multi_sids）跟设备绑定，换掉反而会被判异常。
 *
 * @param {number} port
 * @param {string} uid
 * @param {{verify?:boolean, verifyMs?:number}} opts verify=false 时不等 reload 后的验证（快）
 * @returns {Promise<{ok:boolean, uid:string, ms:number, error?:string}>}
 */
export async function switchTo(port, uid, { verify = true, verifyMs = 15000 } = {}) {
  const t0 = Date.now()
  const cs = await cookies(port)
  const ms = pick(cs, 'multi_sids')
  const accounts = parseMultiSids(ms ? decodeURIComponent(ms.value || '') : '')
  if (!accounts.length) return { ok: false, uid, ms: 0, error: '窗口里没有 multi_sids' }
  const target = accounts.find((a) => a.uid === String(uid))
  if (!target) return { ok: false, uid, ms: 0, error: `multi_sids 里没有 uid=${uid}` }

  const curSid = pick(cs, 'sessionid')?.value || ''
  if (curSid === target.sid) {
    writeCurrent({ port, uid: target.uid })
    return { ok: true, uid: target.uid, ms: 0, already: true }
  }

  const tmplSid = pick(cs, 'sessionid')
  const tmplTt = pick(cs, 'sid_tt')
  const tmplGuard = pick(cs, 'sid_guard')

  try {
    await setCookie(port, 'sessionid', target.sid, tmplSid)
    await setCookie(port, 'sid_tt', target.sid, tmplTt || tmplSid)
    await setCookie(port, 'sid_guard', retagGuard(tmplGuard?.value, target.sid), tmplGuard || tmplSid)
  } catch (e) {
    return { ok: false, uid, ms: Date.now() - t0, error: `写 cookie 失败：${e.message}` }
  }

  await acct.cdpCommand(port, 'Page.reload', { ignoreCache: false }, 15000).catch(() => {})
  writeCurrent({ port, uid: target.uid })

  if (!verify) {
    // 豆包 reload 之后有时会给这个号发一把新 sid（实测 3638697270712012 就是这样，
    // 于是 sessionid 跟 multi_sids 里那段对不上，下次切回来直接失效）。
    // 这里等一下再校正，把它写回 multi_sids。
    setTimeout(() => { syncCurrentSid(port).catch(() => {}) }, 4000)
    return { ok: true, uid: target.uid, ms: Date.now() - t0 }
  }

  await sleep(verifyMs)
  // 同上：验完之后把可能被轮换的 sid 写回 multi_sids，否则这个号下次切回来会失效
  await syncCurrentSid(port).catch(() => {})
  return { ok: true, uid: target.uid, ms: Date.now() - t0 }
}

/**
 * 换到下一个没试过的账号。已经试完就返回 ok:false。
 * @param {number} port
 * @param {string[]} tried 已经试过的 uid
 */
export async function switchToNext(port, tried = [], opts = {}) {
  const info = await listSids(port)
  if (!info.ok) return { ok: false, error: info.error, tried }
  const used = new Set(tried.map(String))
  const next = info.accounts.find((a) => !used.has(a.uid))
  if (!next) return { ok: false, error: '这个窗口里的账号都试过了', tried, total: info.accounts.length }
  const r = await switchTo(port, next.uid, opts)
  return { ...r, tried: [...tried, next.uid], total: info.accounts.length }
}

/** 给 UI 用：这个窗口里有哪些号、现在是谁。 */
export async function overview(port) {
  const info = await listSids(port)
  const cur = readCurrent()
  return {
    ...info,
    port,
    savedAt: cur.at || null,
    savedPort: cur.port ?? null,
    savedUid: cur.uid || null,
  }
}
