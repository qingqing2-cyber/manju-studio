/**
 * core/dreamina-accounts.js —— 国际版即梦 Dreamina 多账号（账号型免费通道）
 *
 * 设计：本模块不自己实现浏览器自动化，而是把 scripts/dv.mjs（CDP 版）当 CLI 用。
 *   - 账号库存 = userdata/dreamina-accounts.json（dv.mjs 用 DSH_HOME 指过来）
 *   - 每个号 = 一份 cookies（dv.mjs 用无痕 ProxyContext + Network.setCookies 恢复登录）
 *   - 额度规则和可灵一样：**生成成功一次 → 该号今天算用掉 → 换下一个号**，不看余额字段
 *     （即梦新号页面上永远显示 0 credits，用户 2026-11-24 明确说过这是正常的）
 *
 * 对外接口与 core/kling-accounts.js 保持同形，方便 core/image.js 直接接。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dataRoot } from './data-root.js'

// 账号库与产物都放可写数据根；模块顶层不再求值，避免打包后指向 asar 只读目录。
// 保留 ROOT 给 findDv() 找 skills/ 下的 dv.mjs（那是随包资源，只读没问题）。
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
export const userdataDir = () => dataRoot()
export const storePath = () => path.join(dataRoot(), 'dreamina-accounts.json')

// ------------------------------------------------------------------ 找 dv.mjs / node
export function findDv() {
  const cands = [
    process.env.DREAMINA_DV,
    path.join(ROOT, 'skills', 'dreamina-free-credits', 'scripts', 'dv.mjs'),
    path.join(process.env.USERPROFILE || '', '.dsh', 'skills', 'dreamina-free-credits', 'scripts', 'dv.mjs'),
    path.join(process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh'), 'skills', 'dreamina-free-credits', 'scripts', 'dv.mjs'),
  ].filter(Boolean)
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p } catch { /* next */ } }
  return cands[1]
}

function findNode() {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const cands = [
    process.env.DREAMINA_NODE,
    // 随包带的那份（extraResources 把 bin 拷到 resources/bin）：没装 node 的机器也能跑
    process.resourcesPath ? path.join(process.resourcesPath, 'bin', exe) : '',
    path.join(ROOT, 'bin', exe),
    path.join(process.env.USERPROFILE || '', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
  ].filter(Boolean)
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p } catch { /* next */ } }
  if (/node(\.exe)?$/i.test(process.execPath)) return process.execPath
  return 'node'
}

// 即梦专用代理（Clash Verge 本地混合口）：Dreamina 对国内出口直接踢回营销页
export const DEFAULT_DV_PROXY = process.env.DREAMINA_PROXY || 'http://127.0.0.1:7897'

/**
 * 找即梦 CDP 端口。候选顺序（逐个探测 /json/version 的活性，取第一个活的）：
 *   1) 环境变量 DREAMINA_PORT / DREAMINA_CDP_PORT
 *   2) 9222-9226 —— 本机即梦 Edge（--remote-debugging-port=9222 --user-data-dir=_dvprofile）
 *   3) ego-lite 浏览器的 DevToolsActivePort —— dv.mjs 同源逻辑，但那个文件可能是陈旧端口
 *      （浏览器关了就留一个死端口，dv.mjs 的 autoPort 不会验活，会连不上），所以放最后探
 * 结果按进程缓存；返回 null 时调用方不传 --port，让 dv.mjs 自己报清楚的错。
 */
let _dvPort = null
export function resolveDvPort() {
  if (_dvPort) return _dvPort
  const byEnv = Number(process.env.DREAMINA_PORT || process.env.DREAMINA_CDP_PORT || 0)
  if (byEnv > 0) { _dvPort = byEnv; return _dvPort }
  const cands = [9222, 9223, 9224, 9225, 9226]
  const pFile = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'ego-lite-linux', 'profile', 'DevToolsActivePort')
  try {
    const first = fs.readFileSync(pFile, 'utf8').split('\n')[0].trim()
    if (/^\d+$/.test(first)) cands.push(Number(first))
  } catch { /* ignore */ }
  for (const port of cands) {
    try {
      const { status } = spawnSync(
        process.execPath,
        ['-e', `fetch('http://127.0.0.1:${port}/json/version').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`],
        { timeout: 2000, windowsHide: true },
      )
      if (status === 0) { _dvPort = port; return _dvPort }
    } catch { /* next */ }
  }
  return null
}

// ------------------------------------------------------------------ 数据
export function load() {
  try {
    const s = JSON.parse(fs.readFileSync(storePath(), 'utf8'))
    if (!Array.isArray(s.accounts)) s.accounts = []
    return s
  } catch { return { accounts: [] } }
}

export function save(s) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true })
  fs.writeFileSync(storePath(), JSON.stringify(s, null, 2))
}

const DAY = 24 * 3600 * 1000
/**
 * 今天是哪天（本地时区，YYYY-MM-DD）。
 *
 * 2026-12-06 审计：原来用的是 `new Date().toISOString().slice(0,10)` —— toISOString 是
 * **UTC**。中国是 UTC+8，所以每天 0:00–8:00 这段时间算出来的「今天」还是昨天。
 * 后果：早上 7 点用过的号，8 点以后 still 显示「今天用过」，要等到第二天才恢复；
 * 反过来 markUsed 里先写 usedDate 再拿 usedDate 跟 todayStr() 比，两个值必然相等，
 * 「跨天清零」这条分支**从来没执行过**（对照 core/kling-accounts.js 用的是本地日期）。
 */
export function todayStr() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 能不能今天用：有 cookie、没被禁用、今天还没成功出过图 */
export function isUsableToday(a) {
  if (!a) return false
  if (a.disabled) return false
  if (!a.uid || !Array.isArray(a.cookies) || !a.cookies.length) return false
  if (a.usedDate === todayStr() && Number(a.usedCount || 0) > 0) return false
  return true
}

export function publicAccount(a) {
  return {
    id: a.address,
    address: a.address,
    uid: a.uid || '',
    note: a.note || '',
    createdAt: a.createdAt || '',
    loginAt: a.loginAt || '',
    usedDate: a.usedDate || '',
    usedCount: Number(a.usedCount || 0),
    usableToday: isUsableToday(a),
    lastError: a.lastError || '',
    hasCookies: Array.isArray(a.cookies) && a.cookies.length > 0,
    cookieCount: Array.isArray(a.cookies) ? a.cookies.length : 0,
  }
}

export function listAccounts() { return load().accounts.map(publicAccount) }
export function getAccount(id) { return load().accounts.find((a) => a.address === id || a.uid === id) || null }

export function removeAccount(id) {
  const s = load()
  const before = s.accounts.length
  s.accounts = s.accounts.filter((a) => a.address !== id && a.uid !== id)
  save(s)
  return before !== s.accounts.length
}

export function updateAccount(id, patch = {}) {
  const s = load()
  const a = s.accounts.find((x) => x.address === id || x.uid === id)
  if (!a) return null
  const allow = ['note', 'disabled', 'usedDate', 'usedCount', 'lastError']
  for (const k of allow) if (k in patch) a[k] = patch[k]
  save(s)
  return publicAccount(a)
}

export function markUsed(id) {
  const s = load()
  const a = s.accounts.find((x) => x.address === id || x.uid === id)
  if (!a) return
  // 2026-12-06 审计：原来是先 `a.usedDate = todayStr()` 再拿 `a.usedDate === todayStr()`
  // 判断要不要清零 —— 自己刚写进去的值当然等于今天，「跨天清零」永远不成立，
  // usedCount 只会一路往上涨（界面上「今天已用 N 次」越用越离谱）。
  // 先取旧的日期做比较，再写新日期。
  const today = todayStr()
  a.usedCount = a.usedDate === today ? Number(a.usedCount || 0) + 1 : 1
  a.usedDate = today
  delete a.exhaustedAt
  delete a.lastError
  save(s)
}

export function markFail(id, msg) {
  const s = load()
  const a = s.accounts.find((x) => x.address === id || x.uid === id)
  if (a) { a.lastError = String(msg || '').slice(0, 300); save(s) }
}

// ------------------------------------------------------------------ 跑 dv.mjs
const EXHAUST_RE = /credit|额度|Unlimited\s*0\s*Today|not enough/i
const AUTH_RE = /cookie 恢复登录失败|重新登录|未登录|login/i

export function errorOf(text) {
  const t = String(text || '')
  const m = t.match(/出错：([^\n]+)/)
  return (m ? m[1] : t).trim()
}

/** 子进程跑 dv.mjs。返回 { code, stdout, stderr } */
export function runDv(args, { timeoutMs = 300000, signal, proxy } = {}) {
  const dv = findDv()
  const node = findNode()
  const full = [...args]
  // CDP 端口：dv.mjs 的 autoPort 只认 ego-lite 浏览器的 DevToolsActivePort，
  // 本机即梦 Edge（--remote-debugging-port=9222 --user-data-dir=_dvprofile）必须显式传
  const port = resolveDvPort()
  if (port && !full.includes('--port')) full.push('--port', String(port))
  // 代理：Dreamina 对国内出口 IP 会踢回营销页 / Join the waitlist，任何场景都不能走直连。
  // 旧默认值 'none' 是字面量，dv.mjs 见到 'none' 会整段跳过挂代理 → 注册必失败
  const p = (!proxy || proxy === 'none') ? DEFAULT_DV_PROXY : proxy
  if (p && !full.includes('--proxy')) full.push('--proxy', p)
  const env = { ...process.env, DSH_HOME: path.dirname(storePath()), DREAMINA_PROXY: p || DEFAULT_DV_PROXY }
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(node, [dv, ...full], { env, windowsHide: true })
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e?.message || e) }); return
    }
    let out = ''; let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeoutMs)
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } }
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }) })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: String(e?.message || e) }) })
  })
}

function parseJsonBlock(text) {
  const t = String(text || '')
  const i = t.indexOf('{')
  if (i < 0) return null
  for (let j = t.length; j > i; j--) {
    try { return JSON.parse(t.slice(i, j)) } catch { /* shrink */ }
  }
  return null
}

// ------------------------------------------------------------------ 单号出图
async function genOnce(acc, { prompt, outPath, signal, onProgress, timeoutMs }) {
  onProgress?.({ stage: 'account', message: `即梦 · 用号 ${acc.address}` })
  const out = outPath || path.join(dataRoot(), 'dreamina-out', `d-${Date.now()}.png`)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const r = await runDv(['gen', '--account', acc.address, '--prompt', prompt, '--out', out], { timeoutMs, signal })
  const txt = r.stdout + '\n' + r.stderr
  if (r.code !== 0) {
    const j = parseJsonBlock(r.stdout)
    const code = j && j.ok === false ? String(j.code || '') : ''
    const msg = (j && j.message) || errorOf(txt)
    const e = new Error(msg)
    // 优先用 dv.mjs 给出的结构化 code；没有就退回文案匹配
    e.quota = code ? code === 'QUOTA' : EXHAUST_RE.test(msg)
    e.auth = !e.quota && (code ? code === 'AUTH' : AUTH_RE.test(msg))
    e.code = code
    throw e
  }
  const j = parseJsonBlock(r.stdout)
  const urls = j?.images || []
  let file = out
  if (!fs.existsSync(file) && urls.length === 0) throw new Error('即梦没有返回图片')
  const buf = fs.readFileSync(file)
  return { buffer: buf, ext: 'png', url: urls[0] || '', account: acc.address, outPath: file }
}

// ------------------------------------------------------------------ 轮换出图
export async function generateDreaminaImage(opts = {}) {
  const { prompt, signal, onProgress } = opts
  const maxTry = Number(opts.maxTry || 6)      // 一次调用最多试几个号（全 0 额度时别把 20 个号挨个跑一遍）
  const maxQuotaMiss = Number(opts.maxQuotaMiss || 4) // 连续这么多号报没额度，就认为今天整批都没额度了
  if (!prompt) throw new Error('即梦出图缺少 prompt')
  const s = load()
  const usable = s.accounts.filter(isUsableToday).slice(0, maxTry)
  if (!usable.length) {
    const total = s.accounts.length
    throw new Error(total
      ? `即梦 ${total} 个账号今天都用完了（每个号每天 1 次免费）。明天自动恢复，或去账号区加新号。`
      : '即梦账号库是空的：先去账号区「添加账号」或跑一次批量注册。')
  }
  const errors = []
  let quotaMiss = 0
  for (const acc of usable) {
    if (signal?.aborted) throw new Error('已取消')
    try {
      const res = await genOnce(acc, { ...opts, prompt })
      markUsed(acc.address)
      return res
    } catch (e) {
      const msg = String(e?.message || e)
      errors.push(`${acc.address}: ${msg}`)
      if (e.quota) {
        markUsed(acc.address)          // 记「今天已用」= 今天不再碰它，避免下次又挨个重试
        quotaMiss++
        onProgress?.({ stage: 'switch', message: `即梦号 ${acc.address} 没额度，换下一个` })
        if (quotaMiss >= maxQuotaMiss) { errors.push(`连续 ${quotaMiss} 个号都没额度，先停下（剩下的号今天多半也没有）`); break }
        continue
      }
      markFail(acc.address, msg)
      if (e.auth) { onProgress?.({ stage: 'switch', message: `即梦号 ${acc.address} 登录失效，换下一个` }); continue }
      // 提交都没生效 = 系统性问题（页面结构变了 / 被风控拦），换号也没用，直接抛出
      if (e.code === 'SUBMIT') { errors.push('提交未生效，疑似页面结构变更或被拦，停止轮换'); break }
      continue
    }
  }
  throw new Error('即梦账号都没出图：' + errors.join(' | '))
}

// ------------------------------------------------------------------ 账号管理
export async function addAccount({ address, password, note } = {}) {
  if (!address || !password) throw new Error('要同时给邮箱和密码')
  const r = await runDv(['login', '--address', address, '--password', password], { timeoutMs: 180000 })
  const j = parseJsonBlock(r.stdout)
  if (!j || !j.ok) throw new Error('登录失败：' + errorOf(r.stderr || r.stdout))
  if (note) updateAccount(address, { note })
  return getAccount(address)
}

/** 全自动注册一个新号（走 mail.tm 临时邮箱） */
export async function registerOne({ note, timeoutMs = 420000, closeNode = true } = {}) {
  // --closenode：教程关键一步——生日填完后把 Clash 切 DIRECT（本地 IP 完成落库）才有每日免费积分；
  // 注册结束 dv.mjs 会自动把节点恢复到 CLASH_RESTORE / ♻️ 自动选择
  const r = await runDv(['register', '--timeout', '150000', ...(closeNode ? ['--closenode'] : [])], { timeoutMs })
  const j = parseJsonBlock(r.stdout)
  if (!j || !j.ok) throw new Error('注册失败：' + errorOf(r.stderr || r.stdout))
  if (note) updateAccount(j.address, { note })
  return getAccount(j.address)
}

export async function refreshStatus(id) {
  const acc = id ? getAccount(id) : null
  const args = ['whoami']
  if (acc) args.push('--account', acc.address)
  const r = await runDv(args, { timeoutMs: 120000 })
  const j = parseJsonBlock(r.stdout)
  const loggedIn = !!(j && j.loggedIn)
  if (acc) {
    const s = load()
    const a = s.accounts.find((x) => x.address === acc.address)
    if (a) { a.lastCheckAt = new Date().toISOString(); if (!loggedIn) a.lastError = '登录态失效'; else delete a.lastError; save(s) }
  }
  return { ok: loggedIn, ...(j || {}) }
}

export function accountsView() {
  const s = load()
  const list = s.accounts.map(publicAccount)
  const usable = list.filter((a) => a.usableToday).length
  return {
    store: storePath(),
    dv: findDv(),
    total: list.length,
    usableToday: usable,
    accounts: list,
  }
}

export function channelStatus() {
  const v = accountsView()
  return { ready: v.total > 0, total: v.total, usableToday: v.usableToday, label: `即梦 ${v.total} 号 · 今天还能用 ${v.usableToday} 个` }
}
