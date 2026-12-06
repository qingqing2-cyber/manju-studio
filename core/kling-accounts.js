/**
 * 可灵 Kling · 多账号管理 + 每号每日一次轮换 + 出图/出视频
 *
 * 用户要求（2026-11-24）：
 *   - 接入可灵：agent 能用；图片通道、视频通道里能自己点生成；账号型免费通道里能添加账号、记住账号（同豆包桌面版）。
 *   - 检测到一个账号没额度就自动换下一个账号重新生成。
 *   - 新账号积分为 0 是正常的：每个号每天有 1 次免费生成。所以规则是「每个账号生成一次，然后换下一个账号」。
 *
 * 实现：官方 CLI `@klingai/plugin-global`（~/.kling/plugins/kling-universal/current/dist/cli.js）。
 *   - 每个账号 = 一个独立 KLING_HOME 目录（.credentials 里是 OAuth access/refresh token，CLI 自动刷新）。
 *   - 登录：KLING_HOME=<dir> kling-plugin login → 自动开浏览器授权（5 分钟内），回调 127.0.0.1:8787。
 *   - 生成：kling-plugin -q <text_to_image|image_to_image|text_to_video|image_to_video> --model M ... --poll=N
 *   - 服务端回 `Insufficient credits` → 该号记「今日已用」，换下一个号重试。
 *
 * 数据：userdata/kling-accounts.json；每号目录 userdata/kling-homes/<id>/；模型声明缓存 userdata/kling-models.json
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, openSync, closeSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import * as web from './kling-web.js'

// ★ 2026-11-28：生成通道固定走独立 Edge（CDP 9224 / _klgen），与注册流水线（reg12，9223/_klprofile）隔离。
// 否则注册器每 ~2 分钟 Network.clearBrowserCookies + rotateFP 会清掉设计器账号的登录态，
// 点 Generate 就弹「Verification code sent」验证码挑战、/api/task/submit 发不出去。
process.env.KLING_CDP_PORT = process.env.KLING_CDP_PORT || '9224'

// 数据根走 core/data-root.js（不能 import store.js，会成环；理由见该文件头注释）。
import { dataRoot } from './data-root.js'
const accountsFile = () => join(dataRoot(), 'kling-accounts.json')
const modelsFile = () => join(dataRoot(), 'kling-models.json')
const homesRoot = () => join(dataRoot(), 'kling-homes')
const DEFAULT_HOME = join(homedir(), '.kling')

/** 额度类错误：命中就把这个号记为今日已用并换号。 */
export const EXHAUST_PATTERN = /insufficient credits|insufficient|top up|membership-agent|quota|exhaust|429|rate.?limit|too many|额度|积分不足|余额不足|次数|限流|超限|频率/i
/** 登录失效类错误：命中就标未登录并换号。 */
export const AUTH_PATTERN = /\b401\b|unauthori[sz]ed|invalid_grant|not logged|login required|run kling-plugin login|请先登录|未登录/i

export const KLING_IMAGE_MODELS = ['kling-image-v4_0', 'kling-image-v3_0_omni', 'kling-image-o1', 'kling-image-v3_0', 'kling-image-v2_1', 'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gpt-image-2', 'gpt-image-2.5']
export const KLING_VIDEO_MODELS = ['kling-video-v4_0', 'kling-video-v4_0_flash', 'kling-video-v3_0', 'kling-video-v3_0_omni', 'kling-video-v3_0_turbo', 'kling-video-o1', 'kling-video-v2_6', 'kling-video-v2_5']

const MAX_FAIL = 5 // 非额度类错误连续 5 次也换号（与豆包「失败五次换号」规则一致）

// ------------------------------------------------------------------ 基础

export function findCli() {
  const cands = [process.env.KLING_CLI, join(DEFAULT_HOME, 'plugins', 'kling-universal', 'current', 'dist', 'cli.js')].filter(Boolean)
  for (const p of cands) if (existsSync(p)) return p
  return ''
}

function today() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function load() {
  try {
    // 2026-12-05 审计：这里原来写的是 `ACCOUNTS_FILE`，而那个常量**根本不存在**
    // （只有函数 `accountsFile()`）。ReferenceError 被下面的 catch 吞掉，
    // 于是 load() 永远返回空表 —— 存进去的账号在磁盘上，界面上永远是 0 个，
    // 而且「换号」逻辑永远找不到可用的号。
    const j = JSON.parse(readFileSync(accountsFile(), 'utf8'))
    if (Array.isArray(j.accounts)) return j
  } catch { /* 没有或坏了 */ }
  return { accounts: [], lastId: '' }
}
function save(data) {
  mkdirSync(dataRoot(), { recursive: true })
  writeFileSync(accountsFile(), JSON.stringify(data, null, 2), 'utf8')
}
function newId() { return 'kl-' + randomBytes(3).toString('hex') }

function patch(id, p) {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) return null
  Object.assign(a, p)
  save(data)
  return { ...a }
}

export function listAccounts() { return load().accounts.map((a) => ({ ...a })) }
export function getAccount(id) { return load().accounts.find((a) => a.id === id) || null }

export function updateAccount(id, p = {}) {
  const allow = {}
  for (const k of ['label', 'note', 'disabled']) if (k in p) allow[k] = p[k]
  return patch(id, allow)
}

// ------------------------------------------------------------------ 跑 CLI

/**
 * 在某个账号的 KLING_HOME 下跑一次 CLI。返回 { code, stdout, stderr, json }。
 * json = stdout 里最后一行能 parse 的 JSON。
 */
export function runCli(home, args, { timeoutMs = 600000, signal, onStderr } = {}) {
  const cli = findCli()
  if (!cli) return Promise.reject(new Error('没找到可灵 CLI。先装：npm.cmd i -g @klingai/plugin-global@latest --registry=https://registry.npmjs.org --allow-scripts=@klingai/plugin-global'))
  return new Promise((resolve, reject) => {
    const env = { ...process.env, KLING_NONINTERACTIVE: '1' }
    if (home) env.KLING_HOME = home
    const child = spawn(process.execPath, [cli, ...args], { env, windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch {} ; reject(new Error(`可灵 CLI 超时（${Math.round(timeoutMs / 1000)}s）`)) }, timeoutMs)
    const onAbort = () => { try { child.kill() } catch {} ; reject(new Error('已取消')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (b) => { out += b })
    child.stderr.on('data', (b) => { const s = String(b); err += s; onStderr?.(s) })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      let json = null
      const lines = out.trim().split(/\r?\n/).reverse()
      for (const l of lines) { try { json = JSON.parse(l); break } catch { /* 下一行 */ } }
      if (!json) { try { json = JSON.parse(out) } catch { /* 不是 JSON */ } }
      resolve({ code, stdout: out, stderr: err, json })
    })
  })
}

/** 从 CLI 结果里抽一句人话错误。 */
export function errorOf(r) {
  const b = r?.json?.body
  if (typeof b === 'string') return b
  if (b?.message) return String(b.message)
  if (r?.json?.error) return String(r.json.error?.message || r.json.error)
  const m = String(r?.stderr || '').match(/failed[^:]*:\s*(.+)/i)
  if (m) return m[1].trim()
  return String(r?.stderr || r?.stdout || '未知错误').trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400)
}

// ------------------------------------------------------------------ 账号 CRUD / 登录

/** 新建一个空账号（还没登录）。 */
export function addAccount({ label } = {}) {
  const data = load()
  const id = newId()
  const home = join(homesRoot(), id)
  mkdirSync(home, { recursive: true })
  const acc = {
    id, label: label || `可灵账号 ${data.accounts.length + 1}`, home, createdAt: Date.now(),
    loggedIn: false, userId: '', credits: null, membership: '',
    usedDate: '', usedCount: 0, failStreak: 0, lastError: '', lastOkAt: 0,
  }
  data.accounts.push(acc)
  save(data)
  return { ...acc }
}

/** 把本机默认 ~/.kling/.credentials（装插件时登过的号）导入成一个账号。 */
export async function importDefaultLogin({ label } = {}) {
  const src = join(DEFAULT_HOME, '.credentials')
  if (!existsSync(src)) throw new Error('本机 ~/.kling 下没有可灵登录态')
  const acc = addAccount({ label: label || '可灵账号（本机已登录）' })
  copyFileSync(src, join(acc.home, '.credentials'))
  return refreshStatus(acc.id)
}

export async function removeAccount(id) {
  const data = load()
  const a = data.accounts.find((x) => x.id === id)
  if (!a) return { removed: false }
  data.accounts = data.accounts.filter((x) => x.id !== id)
  save(data)
  try { if (a.home && a.home.startsWith(homesRoot())) rmSync(a.home, { recursive: true, force: true }) } catch { /* 留着也无妨 */ }
  return { removed: true }
}

/** 正在进行中的登录（id → {child, url, startedAt}）。 */
const pendingLogins = new Map()

/**
 * 拉起浏览器 OAuth 登录（不阻塞）。返回授权 URL；用户在浏览器里点「授权」后，
 * CLI 自己写 .credentials，之后靠 refreshStatus 探。
 */
export async function loginAccount(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error('没有这个可灵账号')
  const cli = findCli()
  if (!cli) throw new Error('没找到可灵 CLI，先按 README 装 @klingai/plugin-global')
  mkdirSync(acc.home, { recursive: true })
  // 先清掉陈旧凭据，否则 login 会沿用旧号
  try { rmSync(join(acc.home, '.credentials'), { force: true }) } catch { /* 没有就算了 */ }
  const prev = pendingLogins.get(id)
  if (prev?.child && !prev.child.killed) { try { prev.child.kill() } catch { /* 已退出 */ } }
  const env = { ...process.env, KLING_NONINTERACTIVE: '1', KLING_HOME: acc.home }
  // 必须 detached + 完全脱离父进程的 stdio：login 会挂着一个本地回调服务器不退出，
  // 直接 spawn 且继承管道会让调用方（CLI / Electron 主进程）一起卡住。
  const logFile = join(acc.home, 'login.log')
  let fd = null
  try { fd = openSync(logFile, 'a') } catch { /* 打不了日志也继续 */ }
  const child = spawn(process.execPath, [cli, 'login'], {
    env, windowsHide: true, detached: true,
    stdio: fd == null ? 'ignore' : ['ignore', fd, fd],
  })
  if (fd != null) try { closeSync(fd) } catch { /* 已关 */ }
  try { child.unref() } catch { /* 已脱钩 */ }
  const rec = { child, url: '', startedAt: Date.now(), logFile }
  pendingLogins.set(id, rec)
  // 日志文件是唯一能看到授权 URL 的地方（进程已脱钩，不能靠 stdout 管道）
  const pickFrom = (s) => {
    const m = String(s).match(/(https:\/\/kling\.ai\/auth\/authorize[^\s"'\r\n]+)/)
    if (m && !rec.url) rec.url = m[1]
  }
  for (let i = 0; i < 40 && !rec.url; i++) {
    await new Promise((r) => setTimeout(r, 250))
    try { pickFrom(readFileSync(logFile, 'utf8')) } catch { /* 还没写 */ }
  }
  return { url: rec.url, home: acc.home, log: logFile }
}

/** 读一次登录过程中抓到的授权 URL。
 *  注意：CLI 每次调用都是独立进程，pendingLogins 里往往没有记录，
 *  所以主路径是直接读账号目录下的 login.log（脱钩的登录进程写在那里）。 */
export function loginUrl(id) {
  const rec = pendingLogins.get(id)
  if (rec?.url) return rec.url
  const acc = getAccount(id)
  const logFile = rec?.logFile || (acc ? join(acc.home, 'login.log') : '')
  if (!logFile) return ''
  try {
    const m = readFileSync(logFile, 'utf8').match(/(https:\/\/kling\.ai\/auth\/authorize[^\s"'\r\n]+)/)
    if (m) { if (rec) rec.url = m[1]; return m[1] }
  } catch { /* 还没写 */ }
  return ''
}

/**
 * 全自动完成 OAuth 授权（点两次按钮，见下方铁律）。
 *
 * 铁律（2026-11-26 实测，kauth4 / kauth8 / kauth9 三次复现）：
 *   · 授权页的按钮会**变两次身**，只点一次永远拿不到 token。
 *       第一次点击 `User Account Authorization` → 页面变成「Kling connected / Authentication successful」，
 *       同一个按钮的文案变成 `Open kling-cli`；
 *       第二次点击它 → 才把 code 打到 http://127.0.0.1:8787/callback，CLI 收到后写 .credentials。
 *   · 只点第一次的现象：页面显示成功、.credentials 里只有 CLIENT_ID / LOGIN_ID、没有 ACCESS_TOKEN。
 *   · 必须用 **DOM `button.click()`**。用鼠标坐标（clickAt / forceClickAt）时页面同样显示成功，
 *     但第二次点击不触发回调 —— kauth3 / kauth4 就是这么卡住的。
 *   · 按钮出现要等 8~20 秒（页面先渲染 View Profile / Create Team Space，w=0 不可见）。
 */
export async function autoAuthorize(id, { timeoutMs = 180000, port } = {}) {
  const acc = getAccount(id)
  if (!acc) throw new Error('没有这个可灵账号')
  const sess = web.loadWebSession(acc.home)
  if (!sess?.cookie) throw new Error('这个号没有网页登录态（web-session.json），先跑一次网页登录')
  const started = await loginAccount(id)
  if (!started.url) throw new Error('没拿到授权 URL，看 ' + started.log)
  const t0 = Date.now()
  const p = port || await web.pickPort()
  const c = await web.connectPage(p)
  let clicked = 0
  try {
    const cookies = String(sess.cookie).split(';').map((s) => s.trim()).filter(Boolean).map((kv) => {
      const i = kv.indexOf('=')
      return { name: kv.slice(0, i), value: kv.slice(i + 1), domain: '.kling.ai', path: '/' }
    })
    await c.raw('Network.enable', {}).catch(() => {})
    await c.raw('Network.clearBrowserCookies', {}).catch(() => {})
    for (const ck of cookies) await c.raw('Network.setCookie', { ...ck, url: 'https://kling.ai/' }).catch(() => {})
    await c.raw('Page.navigate', { url: started.url }).catch(() => {})

    const clickByText = (re) => c.ev(`(function(){
      var bs=document.querySelectorAll('button');
      for(var i=0;i<bs.length;i++){
        var t=(bs[i].innerText||'').replace(/\\s+/g,' ').trim();
        var r=bs[i].getBoundingClientRect();
        if(${re}.test(t) && r.width>40){bs[i].click();return 'clicked'}}
      return ''})()`).catch(() => '')

    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      if (Date.now() - t0 > timeoutMs) break
      if (clicked === 0) {
        if (await clickByText(/User Account Authorization/i) === 'clicked') { clicked = 1; continue }
      } else if (clicked === 1) {
        if (await clickByText(/Open kling-cli/i) === 'clicked') { clicked = 2; break }
      }
    }
    const credFile = join(acc.home, '.credentials')
    let token = false
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      try {
        if (existsSync(credFile) && /ACCESS_TOKEN=/.test(readFileSync(credFile, 'utf8'))) { token = true; break }
      } catch { /* 还在写 */ }
    }
    if (token) await refreshStatus(id).catch(() => {})
    return { ok: token, clicked, token, url: started.url, log: started.log }
  } finally {
    try { c.close() } catch { /* 已关 */ }
  }
}

/** 结束一次进行中的登录进程。 */
export function cancelLogin(id) {
  const rec = pendingLogins.get(id)
  if (!rec) return { cancelled: false }
  try { process.kill(rec.child.pid) } catch { /* 已退出 */ }
  pendingLogins.delete(id)
  return { cancelled: true }
}

/** 网页登录（账号已过期时）：登出再登录。 */
export async function logoutAccount(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error('没有这个可灵账号')
  const r = await runCli(acc.home, ['-q', 'logout'], { timeoutMs: 60000 }).catch((e) => ({ code: 1, json: null, stderr: String(e) }))
  try { rmSync(join(acc.home, '.credentials'), { force: true }) } catch { /* 没有就算了 */ }
  patch(id, { loggedIn: false, userId: '', credits: null, membership: '' })
  return { ok: r.code === 0, output: errorOf(r) }
}

/** 查一个账号的登录态 + 积分。 */
export async function refreshStatus(id) {
  const acc = getAccount(id)
  if (!acc) throw new Error('没有这个可灵账号')
  if (!existsSync(join(acc.home, '.credentials'))) {
    patch(id, { loggedIn: false, userId: '', credits: null, membership: '' })
    return { ...getAccount(id), loggedIn: false }
  }
  const r = await runCli(acc.home, ['-q', 'account'], { timeoutMs: 90000 })
    .catch((e) => ({ code: 1, json: null, stderr: String(e) }))
  const body = r.json?.body || {}
  const ok = r.json?.ok === true && r.code === 0
  const err = ok ? '' : errorOf(r)
  const out = patch(id, {
    loggedIn: ok,
    userId: body.userId ? String(body.userId) : (getAccount(id)?.userId || ''),
    credits: typeof body.availableRemainCredits === 'number' ? body.availableRemainCredits : null,
    membership: body.membershipTypeDescription || body.membershipType || '',
    lastError: err,
    checkedAt: Date.now(),
  })
  return { ...out, error: err }
}

// ------------------------------------------------------------------ 轮换

function isUsableToday(a) {
  if (!a || a.disabled) return false
  if (!a.loggedIn) return false
  if (a.usedDate === today() && Number(a.usedCount) > 0) return false // 今天已经用掉那一次
  if (Number(a.failStreak) >= MAX_FAIL) return false                  // 连续失败太多次，先放着
  return true
}

/**
 * 选号顺序：今天还没用的排前面，最近成功过的优先；
 * 今天都用过了就把「用得最早」的排前面（额度若真按天刷新，它会自己恢复）。
 */
export function pickOrder() {
  const data = load()
  const all = data.accounts.filter((a) => !a.disabled && a.loggedIn)
  const fresh = all.filter(isUsableToday)
  const used = all.filter((a) => !isUsableToday(a))
  const byOk = (x, y) => (Number(y.lastOkAt) || 0) - (Number(x.lastOkAt) || 0)
  fresh.sort(byOk)
  used.sort((x, y) => (Number(x.usedAt) || 0) - (Number(y.usedAt) || 0))
  return [...fresh, ...used]
}

/** 记「这个号今天那一次用掉了」。 */
export function markUsed(id, note = '') {
  const a = getAccount(id)
  if (!a) return null
  const n = a.usedDate === today() ? Number(a.usedCount || 0) + 1 : 1
  return patch(id, { usedDate: today(), usedCount: n, usedAt: Date.now(), lastOkAt: Date.now(), failStreak: 0, lastError: note })
}

/** 记额度用尽 / 被判无额度（不论服务端怎么措辞，都按「今日已用」处理）。 */
export function markExhausted(id, reason = '') {
  const a = getAccount(id)
  if (!a) return null
  const n = a.usedDate === today() ? Math.max(1, Number(a.usedCount || 0)) : 1
  return patch(id, { usedDate: today(), usedCount: n, usedAt: Date.now(), lastError: reason, failStreak: 0 })
}

export function markOk(id) { return patch(id, { failStreak: 0, lastError: '' }) }
export function markFail(id, reason = '') {
  const a = getAccount(id)
  if (!a) return null
  return patch(id, { failStreak: Number(a.failStreak || 0) + 1, lastError: reason })
}
export function markAuthDead(id, reason = '') { return patch(id, { loggedIn: false, lastError: reason }) }

/**
 * 用轮换跑一件事：fn(account) 抛错时按错误类型换号。
 * - EXHAUST_PATTERN → 记「今日已用」，换下一个（这就是用户要的「生成一次就换下一个号」）
 * - AUTH_PATTERN    → 标未登录，换下一个
 * - 其他            → failStreak+1，连续 MAX_FAIL 次才换
 */
export async function withRotation(fn, { maxTry = 0 } = {}) {
  const order = pickOrder()
  if (!order.length) {
    const all = listAccounts()
    if (!all.length) throw new Error('还没有可灵账号。去「账号型免费渠道 → 可灵」点「添加账号」并登录。')
    throw new Error(`可灵 ${all.length} 个账号今天都用完了（每个号每天 1 次免费）。明天再跑，或再添一个账号。`)
  }
  const limit = maxTry > 0 ? Math.min(maxTry, order.length) : order.length
  let lastErr = null
  for (let i = 0; i < limit; i++) {
    const acc = order[i]
    try {
      const r = await fn(acc)
      markOk(acc.id)
      return { ...((typeof r === 'object' && r) || { value: r }), account: { id: acc.id, label: acc.label, home: acc.home } }
    } catch (e) {
      const msg = String(e?.message || e)
      const code = String(e?.code || '')
      lastErr = e
      if (/no_retry/i.test(code)) throw e
      // ★ 2026-11-28：原来只按文案匹配 AUTH_PATTERN，但 kling-web.js 抛的是**带 code 的结构化错误**
      //   （auth_dead / busy / exhausted / submit_rejected），文案里未必含 unauthorized 之类字样
      //   （例如「网页会话已失效（余额从 6600 被读成 0…）」）。
      //   结果这类错误既不换号也不算额度，直接 failStreak+1 然后 throw，一次会话失效就把整轮打死。
      if (code === 'auth_dead') { markAuthDead(acc.id, msg); continue }
      if (code === 'exhausted') { markExhausted(acc.id, msg); continue }
      if (AUTH_PATTERN.test(msg)) { markAuthDead(acc.id, msg); continue }
      if (EXHAUST_PATTERN.test(msg)) { markExhausted(acc.id, msg); continue }
      const a2 = markFail(acc.id, msg)
      if (Number(a2?.failStreak || 0) >= MAX_FAIL) continue
      throw e
    }
  }
  throw new Error(lastErr ? `可灵所有账号都试过了：${lastErr.message}` : '可灵没有可用账号')
}

// ------------------------------------------------------------------ 模型声明缓存

/** 拉一次 who_am_i 并把「哪些参数合法」缓存下来（省得每次生成都问一遍）。 */
export async function refreshModels(home) {
  const r = await runCli(home, ['-q', 'who_am_i'], { timeoutMs: 90000 })
  if (r.json?.ok !== true) throw new Error(errorOf(r) || 'who_am_i 失败')
  const models = {}
  for (const [tool, v] of Object.entries(r.json.body?.availableModels || {})) {
    for (const m of v.models || []) {
      models[m.model] = { tool, args: m.arguments || [], slots: m.inputSlots || [] }
    }
  }
  mkdirSync(dataRoot(), { recursive: true })
  writeFileSync(modelsFile(), JSON.stringify({ at: Date.now(), models }, null, 2), 'utf8')
  return models
}

export function loadModels() {
  try { return JSON.parse(readFileSync(modelsFile(), 'utf8')).models || {} } catch { return {} }
}

function allowedOf(models, model, arg) {
  const a = models?.[model]?.args?.find((x) => x.name === arg)
  return a?.allowedValues || null
}

// ------------------------------------------------------------------ 结果解析

/** 从任意深度的 JSON 里捞媒体地址；优先无 watermark 的那份。 */
export function harvestUrls(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const x of node) harvestUrls(x, out); return out }
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && /^https?:\/\//.test(v) && /\.(png|jpe?g|webp|mp4|mov|webm)(\?|$)/i.test(v)) {
      out.push({ key: k, url: v })
    } else if (v && typeof v === 'object') harvestUrls(v, out)
  }
  return out
}

/** 挑最该用的那个地址：无 watermark > 普通 url > preview。 */
export function bestUrl(json) {
  const all = harvestUrls(json)
  if (!all.length) return ''
  const rank = (k) => (/withoutwatermark/i.test(k) ? 0 : /previewurl/i.test(k) ? 2 : /\burl\b/i.test(k) ? 1 : 3)
  all.sort((a, b) => rank(a.key) - rank(b.key))
  return all[0].url
}

async function download(url, outPath) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buf)
  return { path: outPath, bytes: buf.length }
}

// ------------------------------------------------------------------ 出图 / 出视频

function baseArgs(tool, model, prompt, extra = []) {
  const args = [tool, '--model', model]
  for (const e of extra) args.push(e)
  args.push('--prompt', String(prompt || ''))
  return args
}

/**
 * 出图。refImages 给了就走 image_to_image（参考图/改图），否则 text_to_image。
 * 返回 { buffer, ext, url, account }。
 *
 * 通道选择（实测决定性）：网页赠额（每号 6600/月）与 CLI 的 MCP API 额度池**互不相通**，
 * CLI 侧 availableRemainCredits 恒为 0、生成直接报 Insufficient credits。
 * 所以**网页通道优先**，CLI 只作兜底（有账号自带 API 额度时仍可走）。
 * 网页通道：CDP 驱动 kling.ai/app 页面点 Generate（submit 依赖页面生成的 omniRecognition
 * 签名，纯 Node 复现不了），再用 Node 侧 cookie 轮询 gen_progress / feeds 拿直链。
 */
export async function generateKlingImage(opts = {}) {
  const {
    prompt, refImages = [], aspectRatio = '1:1', model = 'kling-image-v4_0',
    signal, onProgress, count = 4,
  } = opts
  if (!prompt || !String(prompt).trim()) throw new Error('没有提示词')
  const models = loadModels()
  const useRef = refImages.length > 0 && existsSync(refImages[0])
  const tool = useRef ? 'image_to_image' : 'text_to_image'
  const webOk = !useRef && web.hasWebSession  // 参考图模式网页通道暂不支持

  return withRotation(async (acc) => {
    onProgress?.({ stage: `可灵 ${acc.label || acc.id}`, pct: 8 })

    // ---------- 网页通道（优先） ----------
    if (webOk && web.hasWebSession(acc.home)) {
      try {
        const r = await web.submitImageViaWeb(acc, {
          prompt, count, resolution: '2k', signal,
          onProgress: (p) => onProgress?.({ stage: p.stage, pct: Math.max(8, p.pct) }),
        })
        const url = r.urls[0]
        if (!url) throw new Error('网页通道没返回图片地址')
        onProgress?.({ stage: '下载图片', pct: 90 })
        const dl = await download(url, opts.outPath || join(dataRoot(), 'tmp', `kling-${Date.now()}.png`))
        markOk(acc.id)
        onProgress?.({ stage: '完成', pct: 100 })
        return {
          buffer: readFileSync(dl.path), path: dl.path,
          ext: /\.jpe?g$/i.test(dl.path) ? 'jpg' : 'png',
          url, urls: r.urls, projectId: r.projectId, channel: 'web',
        }
      } catch (e) {
        // 认证死了 / 积分用完 / 平台高峰期限流 → 都不能靠「换号」或「改走 CLI」解决，直接上抛。
        // busy = 服务端 AUTH.RUnauthorized「高峰期非会员不能提交新任务」，此时任何号都一样，
        // 而 CLI 通道本机没有 ACCESS_TOKEN，降级过去只会把真实原因盖成一个看不懂的登录错误。
        if (e?.code === 'busy') throw e
        if (e?.code === 'auth_dead') throw e
        if (e?.code === 'exhausted') { markExhausted(acc.id); throw e }
        onProgress?.({ stage: `网页通道失败，改走 CLI：${e.message}`, pct: 15 })
      }
    }

    // ---------- CLI 兜底 ----------
    const extra = []
    const ratioOk = allowedOf(models, model, 'aspect_ratio')
    if (!ratioOk || ratioOk.includes(aspectRatio)) extra.push('--aspect_ratio', aspectRatio)
    const cntOk = allowedOf(models, model, 'imageCount') || allowedOf(models, model, 'image_count')
    if (cntOk && cntOk.includes(String(count))) extra.push('--imageCount', String(count))
    for (const f of refImages.slice(0, 10)) if (f && existsSync(f)) extra.push('--image', f)
    extra.push('--poll=300')
    const r = await runCli(acc.home, ['-q', ...baseArgs(tool, model, prompt, extra)], { timeoutMs: 420000, signal })
    if (r.json?.ok !== true) throw new Error(errorOf(r) || `可灵没有返回结果（exit ${r.code}）`)
    const url = bestUrl(r.json)
    if (!url) throw new Error('可灵返回了结果但没有图片地址')
    onProgress?.({ stage: '下载图片', pct: 85 })
    const dl = await download(url, opts.outPath || join(dataRoot(), 'tmp', `kling-${Date.now()}.png`))
    onProgress?.({ stage: '完成', pct: 100 })
    return { buffer: readFileSync(dl.path), path: dl.path, ext: /\.jpe?g$/i.test(dl.path) ? 'jpg' : 'png', url, channel: 'cli' }
  })
}

/**
 * 出视频。imageFile 给了就走 image_to_video（首帧），否则 text_to_video。
 * 返回 { path, url, account }。
 */
export async function generateKlingVideo(opts = {}) {
  const {
    prompt, imageFile, duration = 5, aspectRatio = '9:16', model = 'kling-video-v4_0',
    outPath, signal, onProgress, accountId = '',
  } = opts
  if (!prompt || !String(prompt).trim()) throw new Error('没有提示词')
  const models = loadModels()
  const tool = imageFile && existsSync(imageFile) ? 'image_to_video' : 'text_to_video'
  // 指定了号就只跑那一个（调试/补跑用），否则走轮换
  const runner = accountId
    ? async (fn) => {
        const a = getAccount(accountId)
        if (!a) throw new Error('没有这个账号：' + accountId)
        const r = await fn(a)
        return { ...((typeof r === 'object' && r) || { value: r }), account: { id: a.id, label: a.label, home: a.home } }
      }
    : withRotation
  return runner(async (acc) => {
    onProgress?.({ stage: `可灵 ${acc.label || acc.id}`, pct: 8 })

    // ---------- 网页通道（优先） ----------
    // CLI 通道要走 `availableRemainCredits`（会员 MCP 额度），免费号恒为 0，
    // 所以只要这个号有网页登录态就必须走网页，CLI 只在没有网页态时兜底。
    if (web.hasWebSession(acc.home)) {
      try {
        const r = await web.submitVideoViaWeb(acc, {
          prompt, imageFile, duration, aspectRatio, signal,
          onProgress: (p) => onProgress?.({ stage: p.stage, pct: Math.max(8, p.pct) }),
        })
        const url = (r.urls && r.urls[0]) || ''
        if (!url) throw new Error('网页通道没返回视频地址')
        onProgress?.({ stage: '下载视频', pct: 90 })
        const dl = await download(url, outPath || join(dataRoot(), 'tmp', `kling-${Date.now()}.mp4`))
        markOk(acc.id)
        onProgress?.({ stage: '完成', pct: 100 })
        return { path: dl.path, bytes: dl.bytes, url, projectId: r.projectId, channel: 'web' }
      } catch (e) {
        // busy = 服务端 AUTH.RUnauthorized「高峰期非会员不能提交新任务」，此时任何号都一样，
        // 降级到 CLI 只会把真实原因盖成一个「积分不足 / 缺 token」的假错误，直接上抛。
        if (e?.code === 'busy') throw e
        if (e?.code === 'auth_dead') throw e
        if (e?.code === 'exhausted') { markExhausted(acc.id); throw e }
        if (e?.code === 'submit_rejected' || e?.code === 'no_prompt') throw e
        onProgress?.({ stage: `网页通道失败，改走 CLI：${e.message}`, pct: 15 })
      }
    }

    const extra = []
    const durOk = allowedOf(models, model, 'duration')
    if (!durOk || durOk.includes(String(duration))) extra.push('--duration', String(duration))
    const ratioOk = allowedOf(models, model, 'aspect_ratio')
    if (ratioOk && ratioOk.includes(aspectRatio)) extra.push('--aspect_ratio', aspectRatio)
    if (tool === 'image_to_video') extra.push('--image', imageFile)
    extra.push('--poll=900')
    const r = await runCli(acc.home, ['-q', ...baseArgs(tool, model, prompt, extra)], { timeoutMs: 1500000, signal })
    if (r.json?.ok !== true) throw new Error(errorOf(r) || `可灵没有返回结果（exit ${r.code}）`)
    const url = bestUrl(r.json)
    if (!url) throw new Error('可灵返回了结果但没有视频地址')
    onProgress?.({ stage: '下载视频', pct: 90 })
    const dl = await download(url, outPath || join(dataRoot(), 'tmp', `kling-${Date.now()}.mp4`))
    onProgress?.({ stage: '完成', pct: 100 })
    return { path: dl.path, bytes: dl.bytes, url }
  })
}

// ------------------------------------------------------------------ 给界面看的状态

/** 单号对外展示（不带 home 全路径，界面不关心）。 */
export function publicAccount(a) {
  const t = today()
  const hasWeb = !!(a.webEmail || a.webUserId) && web.hasWebSession(a.home)
  return {
    id: a.id,
    label: a.label,
    loggedIn: !!a.loggedIn,
    userId: a.userId || '',
    credits: a.credits,
    membership: a.membership || '',
    // 网页通道（kling.ai 登录态）：赠额 6600/月与 CLI 额度池互不相通，必须分开显示
    webEmail: a.webEmail || '',
    webUserId: a.webUserId || '',
    webBalance: a.webBalance ?? null,
    webReady: hasWeb,
    channel: hasWeb ? 'web' : 'cli',
    usedToday: a.usedDate === t && Number(a.usedCount) > 0,
    usedCount: a.usedDate === t ? Number(a.usedCount || 0) : 0,
    usable: isUsableToday(a),
    failStreak: Number(a.failStreak || 0),
    lastError: a.lastError || '',
    disabled: !!a.disabled,
    pendingLogin: pendingLogins.has(a.id) && !pendingLogins.get(a.id).closed,
    loginUrl: loginUrl(a.id),
    createdAt: a.createdAt,
  }
}

export async function accountsView({ refresh = false } = {}) {
  let list = listAccounts()
  if (refresh) {
    const out = []
    for (const a of list) {
      out.push(await refreshStatus(a.id).catch(() => a))
    }
    list = out
  }
  const pub = list.map(publicAccount)
  return {
    accounts: pub,
    total: pub.length,
    usableToday: pub.filter((x) => x.usable).length,
    usedToday: pub.filter((x) => x.usedToday).length,
    cli: findCli(),
    rule: '每个可灵账号每天 1 次免费生成：用掉就自动换下一个号；新账号积分为 0 属正常。',
  }
}

export function channelStatus() {
  const list = listAccounts()
  return {
    accounts: list.length,
    usableToday: list.filter(isUsableToday).length,
    loggedIn: list.filter((a) => a.loggedIn).length,
    cli: findCli(),
  }
}

export default {
  EXHAUST_PATTERN, AUTH_PATTERN, KLING_IMAGE_MODELS, KLING_VIDEO_MODELS,
  findCli, listAccounts, getAccount, addAccount, importDefaultLogin, removeAccount, updateAccount,
  loginAccount, loginUrl, cancelLogin, logoutAccount, refreshStatus, autoAuthorize,
  markUsed, markExhausted, markOk, markFail, markAuthDead, pickOrder, withRotation,
  refreshModels, loadModels, harvestUrls, bestUrl,
  generateKlingImage, generateKlingVideo, publicAccount, accountsView, channelStatus,
}