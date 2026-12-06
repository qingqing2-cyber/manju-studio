/**
 * 豆包桌面版 · 多账号管理 + 额度轮换
 *
 * 用户要求（2026-11-22）：把豆包桌面版的生图 / 视频模型接入软件，用豆包账号额度，
 * 并且可以登录多个豆包账号，一个账号当天额度用完就自动换下一个。
 *
 * 每个豆包账号 = 一份独立的 user-data-dir + 一个独立的 CDP 调试端口：
 *   - 多开实测可行：`Doubao.exe --remote-debugging-port=<port> --user-data-dir=<dir>`
 *     每个实例的登录态、对话历史、额度都互不干扰。
 *   - 软件负责拉起 / 关闭实例、探测登录态与额度、在豆包界面里点模型按钮。
 *
 * 轮换策略（照 account-channels.js 的 EXHAUST 思路）：
 *   1. 出图 / 出片前按「没在冷却 + 已登录 + 最近用过」排序选一个账号
 *   2. 该账号报额度 / 限流类错误 → 记冷却 + 换下一个账号重试
 *   3. 全部账号都用不了 → 报清楚还要等多久 / 该去哪个账号登录
 *
 * 账号数据落在 userdata/doubao-accounts.json，不碰豆包自身的用户目录。
 */

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer as netCreateServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { resolve as resolveLocal } from './local-paths.js'

// 数据根走 core/data-root.js（不能 import store.js，会成环；理由见该文件头注释）。
import { dataRoot } from './data-root.js'
const accountsFile = () => join(dataRoot(), 'doubao-accounts.json')

/**
 * 豆包主程序在哪：设置 → 开发者 → 本地服务 → 豆包桌面版 里选一次，
 * 或者点「自动扫描」。
 *
 * 这里原来写死 E:\Doubao\app 和 D:\Doubao\app 两个候选 —— 那是本机的巧合，
 * 别人装完只会看到「找不到豆包主程序」，而且完全不知道该怎么办。
 */
function doubaoExeCandidates() {
  const list = []
  const home = resolveLocal('doubao', 'home')
  if (home) list.push(join(home, 'app', 'Doubao.exe'), join(home, 'Doubao.exe'))
  // 常规安装位置兜底：不同安装方式落点不同，都试一下，但不再写死盘符
  for (const base of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    list.push(join(base, 'Doubao', 'app', 'Doubao.exe'))
    list.push(join(base, 'Doubao', 'Doubao.exe'))
  }
  return list
}

/** 每账号独立的 profile 根目录。默认放在软件自己的 userdata 下，不再写死 D 盘。 */
const profileRoot = () => process.env.DOUBAO_PROFILE_ROOT || join(dataRoot(), 'doubao-profiles')

/** CDP 端口分配起点（9225 给默认实例，9226 给测试，从 9230 起给多账号）。 */
const CDP_PORT_BASE = 9230

/** 豆包生图模型（用户点哪个，我们就通过 CDP 在豆包里点哪个）。 */
export const SEEDREAM_MODELS = [
  'Seedream 5.5',
  'Seedream 5.0 Pro',
  'Seedream 5.0 Flash',
  'Seedream 4.5',
  'Seedream 4.0',
]

/** 豆包视频模型。 */
export const SEEDANCE_MODELS = [
  'Seedance 2.5',
  'Seedance 2.0',
  'Seedance 1.5 Pro',
  'Seedance 1.0 Pro',
]

/** 撞上这些关键字就当「这个账号额度用尽 / 被限流」，换下一个号。 */
export const EXHAUST_PATTERN = /quota|limit|exhaust|insufficient|429|413|额度|限流|超限|频率|稍后|请求过于频繁|请求太|rate.?limit|too many|不足|冷却|重置|用完了|已用完|没有额度/i

// ------------------------------------------------------------------ 存储

function load() {
  try {
    const raw = readFileSync(accountsFile(), 'utf8')
    const j = JSON.parse(raw)
    if (Array.isArray(j.accounts)) {
      // 修历史脏数据：早期 freePortSync 不排除「已分配但没启动」的端口，会撞号。
      // 撞号会让第二个账号启动时误判「端口已在跑」而复用别人的实例（登录态串号）。
      const seen = new Set()
      let dirty = false
      for (const a of j.accounts) {
        const port = Number(a.cdpPort) || 0
        if (!port || seen.has(port)) {
          a.cdpPort = freePortSync([...seen])
          dirty = true
        }
        seen.add(a.cdpPort)
      }
      if (dirty) { try { save(j) } catch { /* 下次再写 */ } }
      return j
    }
  } catch { /* 没有或坏了 */ }
  return { accounts: [] }
}

function save(data) {
  mkdirSync(dataRoot(), { recursive: true })
  writeFileSync(accountsFile(), JSON.stringify(data, null, 2), 'utf8')
}

function findDoubaoExe() {
  for (const p of doubaoExeCandidates()) {
    if (existsSync(p)) return p
  }
  return ''
}

/** 新账号 id：db- + 6 位 hex。 */
function newId() {
  return 'db-' + randomBytes(3).toString('hex')
}

/** 用 node:net 同步探测端口是否空闲（返回 true/false）。 */
function portFree(p) {
  try {
    const srv = netCreateServer()
    srv.listen(p, '127.0.0.1')
    srv.close()
    return true
  } catch {
    return false
  }
}

function freePortSync(taken = []) {
  const used = new Set((taken || []).map(Number).filter(Boolean))
  for (let p = CDP_PORT_BASE; p < CDP_PORT_BASE + 40; p++) {
    if (used.has(p)) continue // 已经被别的账号分配了，哪怕它现在没启动也不能复用
    if (portFree(p)) return p
  }
  // 全被占了就往后再找
  for (let p = CDP_PORT_BASE + 40; p < CDP_PORT_BASE + 200; p++) {
    if (!used.has(p) && portFree(p)) return p
  }
  return CDP_PORT_BASE
}

// ------------------------------------------------------------------ 账号 CRUD

export function listAccounts() {
  const data = load()
  return data.accounts.map((a) => ({ ...a }))
}

export function getAccount(id) {
  return listAccounts().find((a) => a.id === id) || null
}

/** 添加一个豆包账号：分配 profile 目录与 CDP 端口。 */
export function addAccount({ label, profileDir, cdpPort } = {}) {
  const name = String(label || '').trim()
  if (!name) throw new Error('给这个豆包账号起个名字，列表里才认得出来')
  const data = load()
  if (data.accounts.some((a) => a.label === name)) {
    throw new Error(`已经有一个叫「${name}」的豆包账号了，换个名字`)
  }
  const id = newId()
  const dir = profileDir || join(profileRoot(), id)
  const port = cdpPort || freePortSync(data.accounts.map((a) => a.cdpPort))
  const acc = {
    id,
    label: name,
    profileDir: dir,
    cdpPort: port,
    state: 'stopped', // stopped | running | failed
    pid: 0,
    loggedIn: null, // true | false | null(未知)
    quota: null, // { remaining, unit, raw }
    lastUsed: 0,
    exhaustUntil: 0,
    exhaustReason: '',
    createdAt: Date.now(),
    note: '',
  }
  data.accounts.push(acc)
  save(data)
  return { ...acc }
}

/** 删除一个豆包账号：先停实例，再删 profile 目录（可选），再从列表移除。 */
export async function removeAccount(id, { deleteProfile = true } = {}) {
  const acc = getAccount(id)
  if (!acc) throw new Error(`找不到这个豆包账号：${id}`)
  try { await stopAccount(id) } catch { /* 没在跑就算了 */ }
  const data = load()
  data.accounts = data.accounts.filter((a) => a.id !== id)
  save(data)
  if (deleteProfile) {
    try { if (existsSync(acc.profileDir)) rmSync(acc.profileDir, { recursive: true, force: true }) } catch { /* 删不掉不阻塞 */ }
  }
  return { removed: id, profileDeleted: deleteProfile }
}

/** 更新账号字段（界面改名字 / 备注等）。 */
export function updateAccount(id, patch) {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) throw new Error(`找不到这个豆包账号：${id}`)
  Object.assign(a, patch)
  save(data)
  return { ...a }
}

// ------------------------------------------------------------------ 实例启停

/** 拉起一个豆包实例（带调试端口 + 独立 user-data-dir）。 */
export async function startAccount(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error(`找不到这个豆包账号：${id}`)
  const exe = findDoubaoExe()
  if (!exe) throw new Error('找不到豆包桌面版。到「设置 → 开发者 → 本地服务 → 豆包桌面版」选一下程序目录，或点右上角「自动扫描」。')
  // 端口已经在应答 = 这个账号的实例已经在跑（不管是谁拉起的），直接复用
  if (await portAlive(acc.cdpPort)) {
    // 复用已在跑的实例：也要探一次登录态，否则界面会一直显示上次记下的「未登录」
    let reusedLogin = acc.loggedIn
    try {
      const probed = await readLogin(acc.cdpPort)
      if (probed === true) reusedLogin = true
      else if (probed === false) reusedLogin = false
    } catch { /* 探不到就保留原值 */ }
    updateAccount(id, { state: 'running', loggedIn: reusedLogin })
    try { if (reusedLogin) await captureSession(id) } catch { /* 存不下不影响 */ }
    try { await focusDoubao(acc.cdpPort) } catch { /* 拉不到前台不影响复用 */ }
    return publicAccount(getAccount(id))
  }

  mkdirSync(acc.profileDir, { recursive: true })
  const child = spawn(exe, [
    `--remote-debugging-port=${acc.cdpPort}`,
    `--user-data-dir=${acc.profileDir}`,
    '--lang=zh-CN',
  ], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()

  const ok = await waitForCdp(acc.cdpPort, 60000)
  // 登录态本来就在 profile 目录的 localStorage 里持久化，同一个 user-data-dir 重启后
  // 应该还是已登录。不要每次启动都把 loggedIn 重置成 null——那会让界面每次点「登录」
  // 都显示「未登录」，用户以为要重新扫码。CDP 起来后自动探测一次写回。
  let loggedIn = acc.loggedIn
  if (ok) {
    // 上次登录过的会话先灌回去（cookie 是异步落盘的，强杀会丢，所以自己存一份）
    let restored = false
    if (acc.session) {
      // 页面刚起来时灌 cookie 容易失败，最多重试 3 次
      for (let k = 0; k < 3 && !restored; k++) {
        try {
          await new Promise(r => setTimeout(r, 1500))
          const rs = await restoreSession(id)
          restored = Boolean(rs?.cookies)
        } catch { /* 稍后重试 */ }
      }
      if (restored) {
        try {
          await reloadChatPage(acc.cdpPort)
          await new Promise(r => setTimeout(r, 3000))
        } catch { /* 刷新失败也继续探 */ }
      }
    }
    // 灌过会话就多给几轮时间：reload 之后页面要重新拉起来，cookie 才生效
    // 连读两次 false 才算真没登录（页面刚起来时 cookie 可能还没落地）
    const tries = restored ? 10 : 6
    let falseStreak = 0
    for (let i = 0; i < tries; i++) {
      try {
        const probed = await readLogin(acc.cdpPort)
        if (probed === true) { loggedIn = true; falseStreak = 0; break }
        if (probed === false) falseStreak++
      } catch { /* 页面还没加载完，稍后重试 */ }
      await new Promise(r => setTimeout(r, restored ? 2000 : 1500))
    }
    // 收尾再探一次：启动瞬间页面常没加载完，前面几轮可能全是异常（没算进 falseStreak）
    if (loggedIn !== true) {
      for (let k = 0; k < 5; k++) {
        try {
          const last = await readLogin(acc.cdpPort)
          if (last === true) { loggedIn = true; break }
          if (last === false) { loggedIn = false; break }
        } catch { /* 再等一轮 */ }
        await new Promise(r => setTimeout(r, 1500))
      }
    }
    // 已登录就顺手把会话抄一份，下次启动不用重新扫码
    if (loggedIn === true) {
      try { await captureSession(id) } catch { /* 存不下不影响本次 */ }
    }
  }
  updateAccount(id, {
    state: ok ? 'running' : 'failed',
    pid: child.pid || acc.pid,
    loggedIn,
  })
  return publicAccount(getAccount(id))
}

/** 关闭一个豆包实例（按 user-data-dir 匹配进程，整棵树杀掉）。 */
export async function stopAccount(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error(`找不到这个豆包账号：${id}`)
  if (process.platform !== 'win32') return { stopped: false, reason: '仅支持 Windows' }
  // 关之前先把登录会话抄下来：Chromium 的 cookie 异步落盘，后面强杀会丢
  try { if (await portAlive(acc.cdpPort)) await captureSession(id) } catch { /* 抄不到不影响关 */ }
  const dir = String(acc.profileDir).replace(/\\/g, '\\')
  // 先优雅关窗：Chromium 的 cookie 是异步刷盘的，直接 -Force 强杀会把刚登录的会话丢掉，
  // 下次启动又要重新扫码——这就是「每次点登录都得重登」的根源。
  const graceful = `Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=${dir}*' } | ForEach-Object { try { (Get-Process -Id $_.ProcessId -ErrorAction Stop).CloseMainWindow() | Out-Null } catch {} }`
  const force = `Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=${dir}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  const ps = (cmd) => { try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout: 20000 }) } catch { /* 没有匹配进程 / 已经关了 */ } }
  ps(graceful)
  // 给它 6 秒把 cookie / localStorage 写回磁盘
  for (let i = 0; i < 12; i++) {
    const alive = (() => { try { const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=${dir}*' }).Count`], { encoding: 'utf8', windowsHide: true, timeout: 8000 }); return Number(String(out).trim()) > 0 } catch { return false } })()
    if (!alive) break
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Milliseconds 500'], { windowsHide: true, timeout: 5000 })
  }
  ps(force)
  updateAccount(id, { state: 'stopped', pid: 0 })
  return getAccount(id)
}

/** 批量关闭所有由本软件管理的豆包实例（软件退出时用）。 */
/**
 * 换号时关掉上一个账号的窗口（用户 2026-11-23 要求：不要留着旧号的窗口）。
 * 关之前 stopAccount 已经把会话抄下来了，下次还用得上。
 * 失败不抛：关不掉不能挡住换号本身。
 */
export async function closeAccountWindow(id) {
  if (!id) return false
  try {
    const acc = getAccount(id)
    if (!acc) return false
    await stopAccount(id)
    return true
  } catch {
    return false
  }
}

export async function stopAllAccounts() {
  const out = []
  for (const a of listAccounts()) {
    try { out.push(await stopAccount(a.id)) } catch (e) { out.push({ id: a.id, error: String(e?.message || e) }) }
  }
  return out
}

// ------------------------------------------------------------------ CDP 客户端（自包含，不依赖插件）

async function portAlive(port, timeoutMs = 1500) {
  try {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), timeoutMs)
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ac.signal })
    clearTimeout(t)
    return Boolean(res && res.ok)
  } catch { return false }
}

async function waitForCdp(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await portAlive(port)) return true
    await new Promise((r) => setTimeout(r, 700))
  }
  return false
}

// Electron 内置 Node 20 没有全局 WebSocket（Node 22 才有），退回 undici 的实现。
// 不能在这里顶层 import：undici 可能不存在时整个模块都要能加载。
let WS_IMPL = typeof WebSocket !== 'undefined' ? WebSocket : null

async function wsImpl() {
  if (WS_IMPL) return WS_IMPL
  try {
    const mod = await import('undici')
    if (typeof mod.WebSocket === 'function') { WS_IMPL = mod.WebSocket; return WS_IMPL }
  } catch { /* 下面统一报错 */ }
  throw new Error('这个运行环境没有可用的 WebSocket（既没有全局 WebSocket，也没有 undici），无法连豆包 CDP')
}

async function openWebSocket(url, timeoutMs = 8000) {
  const WS = await wsImpl()
  return new Promise((resolve, reject) => {
    let ws
    try { ws = new WS(url) } catch (e) { reject(new Error('连接 CDP 失败: ' + url + ' — ' + (e?.message || e))); return }
    const timer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error('连接 CDP 超时: ' + url)) }, timeoutMs)
    const onOpen = () => { clearTimeout(timer); resolve(ws) }
    const onErr = (e) => { clearTimeout(timer); reject(new Error('连接 CDP 失败: ' + url + (e?.message ? ' — ' + e.message : ''))) }
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen, { once: true })
      ws.addEventListener('error', onErr, { once: true })
    } else {
      ws.onopen = onOpen
      ws.onerror = onErr
    }
  })
}

/** 在指定 CDP 端口上执行一段页面 JS，返回其值。 */
/** 在 CDP 端口上挑真正的豆包聊天页（排除 cross-site-support 之类的隐藏帧）。 */
export async function pickChatTarget(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  const exact = pages.find((t) => /doubao-chat\/chat/.test(t.url) && !/cross-site-support/.test(t.url))
  if (exact) return exact
  const titled = pages.find((t) => (t.title || '').includes('豆包') && !/cross-site-support|background|launcher/.test(t.url))
  return titled || pages.find((t) => !/cross-site-support|background/.test(t.url)) || null
}

export async function cdpEval(port, expression, timeoutMs = 30000) {
  const target = await pickChatTarget(port)
  if (!target?.webSocketDebuggerUrl) throw new Error(`CDP ${port} 上找不到豆包聊天页`)
  const ws = await openWebSocket(target.webSocketDebuggerUrl)
  try {
    let id = 0
    const call = (method, params = {}, ms = timeoutMs) => new Promise((res, rej) => {
      const i = ++id
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg)
        rej(new Error('CDP ' + method + ' 超时（' + ms + 'ms）：页面没回话，可能这个账号的豆包还没进聊天页'))
      }, ms)
      const onMsg = (ev) => {
        let m
        try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
        if (m.id === i) {
          clearTimeout(timer)
          ws.removeEventListener('message', onMsg)
          m.error ? rej(new Error('CDP ' + method + ': ' + (m.error.message || ''))) : res(m.result)
        }
      }
      ws.addEventListener('message', onMsg)
      try { ws.send(JSON.stringify({ id: i, method, params })) } catch (e) { clearTimeout(timer); rej(e) }
    })
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || '').slice(0, 300))
    }
    return r.result?.value
  } finally { try { ws.close() } catch {} }
}

/** 在豆包聊天页上调任意 CDP 方法（读 cookie 等）。 */
export async function cdpCommand(port, method, params = {}, timeoutMs = 15000) {
  const target = await pickChatTarget(port)
  if (!target?.webSocketDebuggerUrl) throw new Error(`CDP ${port} 上找不到豆包聊天页`)
  const ws = await openWebSocket(target.webSocketDebuggerUrl)
  try {
    let id = 0
    const call = (m, ps = {}, ms = timeoutMs) => new Promise((res, rej) => {
      const i = ++id
      const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); rej(new Error('CDP ' + m + ' 超时（' + ms + 'ms）')) }, ms)
      const onMsg = (ev) => {
        let mm
        try { mm = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
        if (mm.id === i) {
          clearTimeout(timer); ws.removeEventListener('message', onMsg)
          mm.error ? rej(new Error('CDP ' + m + ': ' + (mm.error.message || ''))) : res(mm.result)
        }
      }
      ws.addEventListener('message', onMsg)
      try { ws.send(JSON.stringify({ id: i, method: m, params: ps })) } catch (e) { clearTimeout(timer); rej(e) }
    })
    try { await call('Network.enable', {}, 5000) } catch { /* 有些版本不需要 */ }
    return await call(method, params)
  } finally { try { ws.close() } catch {} }
}

/** 读该实例上所有 cookie（用于判断登录态）。 */
export async function readCookies(port) {
  try {
    const r = await cdpCommand(port, 'Network.getAllCookies')
    return Array.isArray(r?.cookies) ? r.cookies : null
  } catch { return null }
}

/**
 * 把当前实例的登录会话（doubao/bytedance 域 cookie + 认证相关 localStorage）抄一份存进账号记录。
 * 为什么需要：豆包的登录态存在 cookie 里，而 Chromium 的 cookie/localStorage 是异步落盘的；
 * 关实例时若被强杀，刚登录的会话就丢了，下次又得重新扫码。抄一份存起来，下次启动直接灌回去。
 */
export async function captureSession(id, opts = {}) {
  const acc = getAccount(id)
  if (!acc) return null
  const port = acc.cdpPort
  const all = (await readCookies(port)) || []
  const cookies = all.filter((c) => /(^|\.)doubao\.com$|(^|\.)bytedance\.com$|(^|\.)feishu\.cn$/i.test(c.domain || ''))
  // 关键保护：不能拿「已经退化成访客」的 cookie 覆盖掉存着的好会话。
  // 2026-11-25 踩过：stopAccount 每次关窗都无条件 captureSession，把 q10 的 29 条完整会话
  // 覆盖成 5 条访客 cookie，好会话就此丢失、无法回滚。
  // 规则：新抓的里面没有 sessionid / sid_tt，而存着的里面有 → 拒绝覆盖（除非 force）。
  const hasAuth = (list) => list.some((c) => /^(sessionid|sessionid_ss|sid_tt|sid_guard)$/.test(c.name))
  const old = (acc.session && acc.session.cookies) || []
  if (!opts.force && !hasAuth(cookies) && hasAuth(old)) {
    return { cookies: cookies.length, keys: 0, at: acc.session.at, skipped: true, reason: '新抓的 cookie 没有登录态，保留原有会话' }
  }
  const ls = await cdpEval(port, `(() => {
    const o = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (/login|user|token|session|sid|uid|passport|device|account|auth/i.test(k)) o[k] = localStorage.getItem(k);
    }
    return o;
  })()`).catch(() => ({}))
  const session = { cookies, localStorage: ls || {}, at: Date.now() }
  updateAccount(id, { session })
  return { cookies: cookies.length, keys: Object.keys(session.localStorage).length, at: session.at }
}

/** 把存下来的会话灌回新启动的实例（cookie 用 CDP 设，localStorage 用 JS 写）。 */
export async function restoreSession(id) {
  const acc = getAccount(id)
  if (!acc || !acc.session) return { restored: false, reason: '没有存过会话' }
  const port = acc.cdpPort
  let okCookies = 0, failCookies = 0
  for (const c of acc.session.cookies || []) {
    try {
      await cdpCommand(port, 'Network.setCookie', {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite || undefined,
        expires: c.expires && c.expires > 0 ? c.expires : undefined,
      })
      okCookies++
    } catch { failCookies++ }
  }
  let keys = 0
  try {
    const map = acc.session.localStorage || {}
    keys = await cdpEval(port, `(() => {
      const d = ${JSON.stringify(map)};
      let n = 0;
      for (const k in d) { try { localStorage.setItem(k, d[k]); n++ } catch {} }
      return n;
    })()`)
  } catch { /* 页面还没就绪 */ }
  return { restored: okCookies > 0, cookies: okCookies, failedCookies: failCookies, keys }
}

/** 重新加载聊天页，让灌进去的 cookie / localStorage 生效。 */
export async function reloadChatPage(port) {
  try { await cdpCommand(port, 'Page.reload', { ignoreCache: false }, 15000) } catch { /* 忽略 */ }
}

/** 把豆包窗口拉到前台（实例已经在跑时，用户点「打开窗口」得真看得见）。 */
export async function focusDoubao(port) {
  try { await cdpCommand(port, 'Page.bringToFront', {}, 5000) } catch { /* 忽略 */ }
  if (process.platform !== 'win32') return
  // CDP 的 bringToFront 只管标签页；窗口最小化时得用 Win32 ShowWindow 恢复并置前
  try {
    const acc = listAccounts().find((a) => a.cdpPort === Number(port))
    const dir = acc ? String(acc.profileDir).replace(/\\/g, '\\') : ''
    const cmd = dir
      ? `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);' -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" | Where-Object { $_.CommandLine -like '*--user-data-dir=${dir}*' -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { [W.U]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [W.U]::SetForegroundWindow($p.MainWindowHandle) | Out-Null } }`
      : ''
    if (cmd) execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  } catch { /* 拉不到前台不影响主流程 */ }
}

// ------------------------------------------------------------------ 账号状态：登录 / 额度 / 模型

/** 探测该账号是否已登录（豆包里登录过就会保留登录态）。 */
/** 豆包登录后写在 .doubao.com 上的会话 cookie（都是 httpOnly，document.cookie 读不到）。 */
const DOUBAO_SESSION_COOKIE = /^(sessionid|sessionid_ss|sid_tt|sid_guard|uid_tt|uid_tt_ss|sid_ucp_v1|ssid_ucp_v1)$/i

export async function readLogin(port) {
  // ① cookie 是权威判据：能读到 cookie 就一定给得出 true/false，不会含糊
  const cookies = await readCookies(port)
  if (Array.isArray(cookies)) {
    const hit = cookies.find((c) => DOUBAO_SESSION_COOKIE.test(c.name) && String(c.value || '').length > 8)
    return Boolean(hit)
  }
  // ② 读不到 cookie（页面还没起来）才走 DOM 兜底，仍不确定就 null
  try {
    const v = await cdpEval(port, `(() => {
      try {
        if (localStorage.getItem('flow_web_has_login') === 'true') return true;
        const body = document.body.innerText || '';
        if (/用户\\d+/.test(body)) return true;
        return null;
      } catch { return null }
    })()`)
    return v === true ? true : null
  } catch { return null }
}

/** 读该账号的额度（尽力而为，读不到返回 null）。 */
export async function readQuota(port) {
  try {
    const v = await cdpEval(port, `(() => {
      const body = document.body.innerText || '';
      const m = body.match(/(?:剩余|可用|今日|额度)[^\\n]{0,40}/g) || [];
      const raw = m.join(' | ').slice(0, 200);
      // 尝试解析「剩余 X 次 / X 积分 / X 个」
      let remaining = null, unit = '';
      const num = body.match(/(?:剩余|可用|今日)[^\\d]{0,8}(\\d+(?:\\.\\d+)?)[^\\d]{0,6}(次|积分|个|条|张)?/);
      if (num) { remaining = Number(num[1]); unit = num[2] || ''; }
      return { remaining, unit, raw: raw || null };
    })()`)
    if (!v) return null
    return { remaining: v.remaining, unit: v.unit, raw: v.raw }
  } catch { return null }
}

/** 在豆包界面里点某个模型按钮（按名字匹配，点第一个匹配的）。 */
export async function selectModel(port, modelName) {
  const name = String(modelName || '').trim()
  if (!name) throw new Error('模型名字为空')
  const v = await cdpEval(port, `(() => {
    const want = ${JSON.stringify(name)};
    // 模型按钮在列表里，文本第一行是模型名
    const cands = [];
    for (const el of document.querySelectorAll('button, li, [role=option], [role=menuitem]')) {
      const t = (el.innerText || '').trim();
      if (t && t.length < 80 && t.split('\\n')[0].trim() === want) { cands.push(el); }
    }
    if (!cands.length) return { ok: false, reason: '豆包里没找到「' + want + '」这个模型按钮' };
    const btn = cands[0];
    btn.click();
    return { ok: true, text: (btn.innerText || '').split('\\n')[0].trim() };
  })()`)
  if (!v?.ok) throw new Error(v?.reason || `点不到模型「${name}」`)
  return v
}

/** 刷新一个账号的实时状态（登录 / 额度 / 运行态），返回给界面。 */
export async function refreshStatus(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error(`找不到这个豆包账号：${id}`)
  const running = await portAlive(acc.cdpPort)
  let loggedIn = acc.loggedIn
  let quota = acc.quota
  if (running) {
    // 读不到不算失败：豆包可能还在启动 / 停在校验页，下一次再读
    try { loggedIn = await readLogin(acc.cdpPort) } catch { /* 保留上次的值 */ }
    try { quota = await readQuota(acc.cdpPort) } catch { /* 保留上次的值 */ }
  }
  if (running && loggedIn === true) {
    try { await captureSession(id) } catch { /* 存不下不影响刷新 */ }
  }
  updateAccount(id, {
    state: running ? 'running' : acc.state === 'running' ? 'failed' : 'stopped',
    loggedIn,
    quota,
  })
  return publicAccount(getAccount(id))
}

// ------------------------------------------------------------------ 轮换

/**
 * 按轮换顺序选一个可用账号。
 * 排序：不在冷却 > 已登录 > 最近用过（轮转，别把同一个打死）。
 */
export function pickAccount(opts = {}) {
  const data = load()
  const now = Date.now()
  const usable = data.accounts
    .filter((a) => a.exhaustUntil <= now) // 没在冷却
    .filter((a) => opts.requireLogin ? a.loggedIn === true : true)
    .sort((a, b) => {
      // 已登录优先
      if (a.loggedIn === true && b.loggedIn !== true) return -1
      if (b.loggedIn === true && a.loggedIn !== true) return 1
      // 最近用过的排后面 → 轮流用
      return a.lastUsed - b.lastUsed
    })
  return usable[0] || null
}

/** 标记某账号额度用尽 / 被限流，进入冷却。 */
export function markExhausted(id, reason = '', minutes = 10) {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) throw new Error(`找不到这个豆包账号：${id}`)
  a.exhaustUntil = Date.now() + minutes * 60 * 1000
  a.exhaustReason = String(reason || '').slice(0, 120)
  save(data)
  return getAccount(id)
}

/** 标记某账号这次用成功了。 */
export function markOk(id) {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) throw new Error(`找不到这个豆包账号：${id}`)
  a.lastUsed = Date.now()
  a.exhaustUntil = 0
  a.exhaustReason = ''
  a.failStreak = 0
  save(data)
  return getAccount(id)
}

/**
 * 连续失败阈值：到几次就换号（用户 2026-11-23 定的规矩，默认 5）。
 * 读 userdata/config.json 的 image.providers['doubao-desktop'].maxFailBeforeSwitch，读不到就用 5。
 */
export function maxFailBeforeSwitch() {
  try {
    const cfg = JSON.parse(readFileSync(join(dataRoot(), 'config.json'), 'utf8'))
    const p = cfg?.image?.providers?.['doubao-desktop']
    const n = Number(p?.maxFailBeforeSwitch)
    if (Number.isFinite(n) && n >= 1) return Math.floor(n)
  } catch { /* 没配置就默认 */ }
  return 5
}

/**
 * 记一次失败，返回该账号当前连续失败次数。
 * 到阈值不要自己换号，交给调用方：调用方拿到 >= maxFailBeforeSwitch 就 markExhausted 并换下一个。
 */
export function markFail(id, reason = '') {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) throw new Error(`找不到这个豆包账号：${id}`)
  a.failStreak = (Number(a.failStreak) || 0) + 1
  a.lastFailAt = Date.now()
  a.lastFailReason = String(reason || '').slice(0, 160)
  save(data)
  return a.failStreak
}

/**
 * 带账号轮换地执行一个动作（出图 / 出片）。
 *
 *   - 按 pickAccount 的顺序逐个账号尝试
 *   - 撞到 EXHAUST 类错误 → markExhausted + 换下一个
 *   - 成功 → markOk，返回结果
 *   - 全部失败 → 汇总报错（说明每个账号为什么不行）
 *
 * fn(account) 返回结果或抛错。fn 内部负责真正干活（选模型 + 出图/出片）。
 */
export async function withAccountRotation(fn, { maxTry = 4 } = {}) {
  const data = load()
  const now = Date.now()
  const tried = []
  // 每轮从「最该先用谁」的列表里取，避开已试过的
  for (let round = 0; round < maxTry; round++) {
    const acc = pickAccount({ requireLogin: false })
    if (!acc) break
    if (tried.some((t) => t.id === acc.id)) break
    tried.push(acc)
    try {
      const res = await fn(acc)
      markOk(acc.id)
      return { ...res, account: { id: acc.id, label: acc.label, cdpPort: acc.cdpPort } }
    } catch (e) {
      const msg = String(e?.message || e)
      const limit = maxFailBeforeSwitch()
      const streak = markFail(acc.id, msg)
      if (EXHAUST_PATTERN.test(msg)) {
        markExhausted(acc.id, msg, 10)
        await closeAccountWindow(acc.id) // 换号先把旧号窗口关掉（用户 2026-11-23）
        continue // 额度类：立刻换下一个
      }
      if (streak >= limit) {
        // 连续失败到阈值：不管什么原因都换号（用户 2026-11-23 的规矩）
        markExhausted(acc.id, `连续失败 ${streak} 次：${msg}`, 10)
        await closeAccountWindow(acc.id)
        continue
      }
      // 还没到阈值：同一个号继续用，把错误抛上去
      throw new Error(`豆包账号「${acc.label}」出错（连续第 ${streak}/${limit} 次）：${msg}`)
    }
  }
  // 报错必须带「为什么不行」：只写「连着试了都没成功」，用户没法判断是额度、
  // 登录还是别的问题，只能去猜。所以把每个号最后一次的失败原因带出来。
  const detail = tried.map((t) => {
    const why = String(t.exhaustReason || t.lastFailReason || '').replace(/\s+/g, ' ').trim()
    return why ? `${t.label}（${why.slice(0, 120)}）` : t.label
  }).join('、')
  if (!tried.length) {
    // 所有号都在冷却里：把「还要等多久」说清楚，别让用户以为是没配账号
    const cooling = listAccounts()
      .filter((a) => a.exhaustUntil > Date.now())
      .map((a) => {
        const mins = Math.max(1, Math.ceil((a.exhaustUntil - Date.now()) / 60000))
        const why = String(a.exhaustReason || '').replace(/\s+/g, ' ').trim().slice(0, 90)
        return `${a.label}（冷却 ${mins} 分钟${why ? '：' + why : ''}）`
      })
    if (cooling.length) {
      throw new Error('豆包账号全在冷却中 —— ' + cooling.join('、'))
    }
    throw new Error('没有可用的豆包账号。先在设置 → 账号渠道 → 豆包里添加账号并登录。')
  }
  throw new Error(`豆包账号连着试了都没成功 —— ${detail}`)
}

/** 账号渠道块用的聚合状态（对齐 account-channels 的 channelStatus 形状）。 */
export function channelStatus() {
  const accts = listAccounts()
  const now = Date.now()
  const usable = accts.filter((a) => a.exhaustUntil <= now)
  return {
    id: 'doubao',
    label: '豆包桌面版（免费额度）',
    note: '用豆包桌面版的免费额度出图 / 出片。可添加多个账号，一个账号当天额度用完自动换下一个。',
    canChat: false,
    canImage: true,
    canVideo: true,
    canQuota: true,
    impossible: false,
    accountCount: accts.length,
    usableCount: usable.length,
    error: '',
    accounts: accts.map((a) => ({
      nickname: a.label,
      ref: a.id,
      cooling: a.exhaustUntil > now ? { until: a.exhaustUntil, reason: a.exhaustReason } : null,
    })),
  }
}

/** 给界面用的完整账号视图（含实时状态）。 */
/** 对外视图：session 里是 cookie 原文，只留在主进程。 */
export function publicAccount(a) {
  if (!a) return a
  const { session, ...rest } = a
  return {
    ...rest,
    hasSession: Boolean(session && (session.cookies?.length || Object.keys(session.localStorage || {}).length)),
    sessionAt: session?.at || 0,
  }
}

export async function accountsView() {
  const out = []
  for (const a of listAccounts()) {
    // session 里是 cookie 原文，只留在主进程，别发给渲染进程
    const { session, ...rest } = a
    out.push({
      ...rest,
      running: await portAlive(a.cdpPort),
      hasSession: Boolean(session && (session.cookies?.length || Object.keys(session.localStorage || {}).length)),
      sessionAt: session?.at || 0,
    })
  }
  return out
}
