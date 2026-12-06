/**
 * TRAE（字节）软件内登录 —— 浏览器 + 本地回调。
 *
 * 流程（照 OFM 的 trae-oauth.ts）：
 *   1. 随机 machineId / deviceId（各 16 字节 hex）
 *   2. 本地起 http 服务监听 /authorize（优先 18080，占用就换随机端口）
 *   3. 拼登录页地址 https://www.trae.cn/authorization?...&auth_callback_url=http://127.0.0.1:<port>/authorize
 *   4. 浏览器登录成功后回调带回 userInfo / userJwt / refreshToken
 *   5. 用 refreshToken 调 ExchangeToken 换正式 access_token
 *   6. 调 GetUserInfo 补 uid / 昵称 / 手机 / 企业
 *   7. 写进 ~/.dsh/.credentials.yaml 的 TRAE_ACCOUNT_<hex8>
 *
 * 注意：参数名必须是 auth_callback_url（写成 callback_url 上游不认）。
 */
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'

const CRED_PREFIX = 'TRAE_ACCOUNT'

const CONSOLE_HOST = 'https://www.trae.cn'
const OAUTH_HOST = 'https://api.trae.com.cn'
const EXCHANGE_PATH = '/cloudide/api/v3/trae/oauth/ExchangeToken'
const USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'

const CLIENT_ID = 'en1oxy7wnw8j9n'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const IDE_VERSION = '0.1.52'
const IDE_VERSION_CODE = '20260811'
const PLUGIN_VERSION = '2.3.62834'
const USER_AGENT = 'Trae/0.1.52'

export const CALLBACK_PORT = 18080
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 30000

function hex32() {
  return randomBytes(16).toString('hex')
}

/** 登录页要的 login_trace_id：machineId+deviceId 取后 16 位。 */
function traceId(machineId, deviceId) {
  const joined = String(machineId || '') + String(deviceId || '')
  return joined.length >= 16 ? joined.slice(-16) : joined.padStart(16, '0')
}

/** 拼登录页地址。 */
export function buildLoginUrl({ machineId, deviceId, port }) {
  const params = new URLSearchParams({
    login_version: '1',
    auth_from: 'solo',
    login_channel: 'native_ide',
    plugin_version: PLUGIN_VERSION,
    auth_type: 'local',
    client_id: CLIENT_ID,
    redirect: '0',
    login_trace_id: traceId(machineId, deviceId),
    auth_callback_url: `http://127.0.0.1:${port}/authorize`,
    machine_id: machineId,
    device_id: deviceId,
    x_device_id: deviceId,
    x_machine_id: machineId,
    x_device_brand: 'PC',
    x_device_type: 'PC',
    x_os_version: '1.0',
    x_app_version: IDE_VERSION,
    x_app_type: 'stable',
  })
  return `${CONSOLE_HOST}/authorization?${params.toString()}`
}

function parseJsonParam(raw) {
  if (raw === null || raw === undefined || raw === '') return undefined
  const candidates = [raw]
  try {
    const unescaped = decodeURIComponent(raw)
    if (unescaped !== raw) candidates.push(unescaped)
  } catch {}
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return undefined
}

function str(o, key) {
  const v = o && o[key]
  return typeof v === 'string' ? v : ''
}

/** 解析回调 URL 上的参数。 */
export function parseCallback(rawUrl) {
  let query
  try {
    const u = rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`
    query = new URL(u).searchParams
  } catch {
    return { ok: false, reason: '回调地址解析不了' }
  }
  const userInfo = parseJsonParam(query.get('userInfo'))
  const userJwt = parseJsonParam(query.get('userJwt'))
  let refreshToken = query.get('refreshToken') || ''
  const jwtToken = str(userJwt, 'Token')
  const jwtRefresh = str(userJwt, 'RefreshToken')
  if (!refreshToken) refreshToken = jwtRefresh
  const uid = str(userInfo, 'UserID')
  const nickname = str(userInfo, 'ScreenName')
  const enterpriseId = str(userInfo, 'TenantID')
  const accessToken = refreshToken ? '' : jwtToken
  if (!refreshToken && !accessToken) {
    return { ok: false, reason: '回调里没有 refreshToken / userJwt.Token' }
  }
  return { ok: true, info: { refreshToken, accessToken, uid, nickname, enterpriseId } }
}

function oauthHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  }
}

/** 用回调里的 refreshToken 换正式 token。 */
async function exchangeToken(refreshToken) {
  const r = await fetch(`${OAUTH_HOST}${EXCHANGE_PATH}`, {
    method: 'POST',
    headers: oauthHeaders(),
    body: JSON.stringify({
      ClientID: CLIENT_ID,
      RefreshToken: refreshToken,
      ClientSecret: '-',
      UserID: '',
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await r.text().catch(() => '')
  if (!r.ok) throw new Error(`TRAE 换 token 失败（HTTP ${r.status}）：${text.slice(0, 200)}`)
  let j = {}
  try { j = JSON.parse(text) } catch {}
  const res = j.Result || j.result || {}
  const accessToken = res.Token || res.token || res.accessToken || ''
  if (!accessToken) throw new Error('TRAE 换 token 的响应里没有 Token')
  return {
    accessToken,
    refreshToken: res.RefreshToken || res.refreshToken || refreshToken,
    tokenExpireAt: Number(res.TokenExpireAt || res.tokenExpireAt || 0),
    tokenExpireDuration: Number(res.TokenExpireDuration || res.tokenExpireDuration || 0),
    refreshExpireAt: Number(res.RefreshExpireAt || res.refreshExpireAt || 0),
  }
}

/** 拿 uid / 昵称 / 手机 / 企业。失败不影响登录（回调里已有基础信息）。 */
async function getUserInfo(accessToken, ideVersion) {
  try {
    const r = await fetch(`${OAUTH_HOST}${USER_INFO_PATH}`, {
      method: 'POST',
      headers: { ...oauthHeaders(), 'X-Cloudide-Token': accessToken },
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: ideVersion || IDE_VERSION }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!r.ok) return null
    const j = await r.json().catch(() => ({}))
    const res = j.Result || j.result || {}
    return {
      uid: String(res.UserID || res.Uid || res.uid || ''),
      nickname: String(res.ScreenName || res.Nickname || res.nickname || ''),
      phone: String(res.Phone || res.phone || ''),
      email: String(res.Email || res.email || ''),
      enterpriseId: String(res.TenantID || res.TenantId || res.enterpriseId || ''),
    }
  } catch {
    return null
  }
}

function backupCred() {
  try {
    const bak = `${credFile()}.bak-trae-${Date.now()}`
    copyFileSync(credFile(), bak)
    return bak
  } catch {
    return ''
  }
}

/** 写一条 TRAE 账号。 */
export function saveAccount(record) {
  const accessToken = String(record.accessToken || '')
  if (!accessToken) throw new Error('没有拿到 access_token，登录没完成')
  const key = `${CRED_PREFIX}_${randomBytes(4).toString('hex').toUpperCase()}`
  const body = {
    access_token: accessToken,
    refresh_token: String(record.refreshToken || ''),
    expires_at: Number(record.expiresAt || 0),
    uid: String(record.uid || ''),
    nickname: String(record.nickname || ''),
    phone: String(record.phone || ''),
    machine_id: String(record.machineId || ''),
    device_id: String(record.deviceId || ''),
    enterprise_id: String(record.enterpriseId || ''),
  }
  const line = `  ${key}: '${JSON.stringify(body).replace(/'/g, "''")}'`
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(nl)
  const i = lines.findIndex((l) => /^refs:\s*$/.test(l))
  if (i < 0) throw new Error('credentials.yaml 里找不到 refs: 段，没法写入')
  lines.splice(i + 1, 0, line)
  backupCred()
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { ref: key, uid: body.uid, nickname: body.nickname }
}

/** 删一条 TRAE 账号（只允许删本软件写的）。 */
export function deleteAccount(ref) {
  if (!/^TRAE_ACCOUNT/.test(String(ref))) throw new Error('只能删除本软件写入的 TRAE 账号')
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(nl)
  const i = lines.findIndex((l) => l.startsWith(`  ${ref}:`))
  if (i < 0) throw new Error('这条账号已经不在了')
  lines.splice(i, 1)
  backupCred()
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { removed: ref }
}

/* ------------------------------------------------------------ 登录会话 */

/** state -> { server, machineId, deviceId, port, at, result, error, done } */
const sessions = new Map()

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { server.off('listening', onOk); reject(e) }
    const onOk = () => { server.off('error', onErr); resolve(server.address().port) }
    server.once('error', onErr)
    server.once('listening', onOk)
    server.listen(port, '127.0.0.1')
  })
}

async function listenWithFallback(server, preferred) {
  try {
    return await listen(server, preferred)
  } catch (e) {
    if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e
    return await listen(server, 0)
  }
}

function closeSession(state) {
  const s = sessions.get(state)
  if (!s) return
  try { s.server.close() } catch {}
  sessions.delete(state)
}

/**
 * 第一步：起本地回调服务，给出要打开的登录页地址。
 * @returns {Promise<{state:string, url:string, port:number}>}
 */
export async function beginLogin() {
  const machineId = hex32()
  const deviceId = hex32()
  const state = randomBytes(8).toString('hex')
  const server = createServer()
  const port = await listenWithFallback(server, CALLBACK_PORT)
  const url = buildLoginUrl({ machineId, deviceId, port })
  const sess = { server, machineId, deviceId, port, at: Date.now(), result: null, error: '', done: false }
  sessions.set(state, sess)

  server.on('request', (req, res) => {
    const u = req.url || ''
    if (!u.startsWith('/authorize')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const parsed = parseCallback(u)
    if (!parsed.ok) {
      sess.error = parsed.reason || '回调参数不全'
      sess.done = true
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<meta charset="utf-8"><h3>登录没成功</h3><p>' + sess.error + '</p><p>可以关掉这个页面，回到软件重试。</p>')
      return
    }
    sess.result = parsed.info
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<meta charset="utf-8"><h3>登录成功</h3><p>可以关掉这个页面，回到软件。</p>')
    // 换 token 放后台跑，别卡住浏览器
    ;(async () => {
      try {
        const info = parsed.info
        let accessToken = info.accessToken
        let refreshToken = info.refreshToken
        let expiresAt = 0
        if (info.refreshToken) {
          const ex = await exchangeToken(info.refreshToken)
          accessToken = ex.accessToken
          refreshToken = ex.refreshToken || info.refreshToken
          expiresAt = ex.tokenExpireAt || (ex.tokenExpireDuration ? Date.now() + ex.tokenExpireDuration * 1000 : 0)
        }
        const u2 = await getUserInfo(accessToken, IDE_VERSION)
        const saved = saveAccount({
          accessToken,
          refreshToken,
          expiresAt,
          uid: (u2 && u2.uid) || info.uid,
          nickname: (u2 && u2.nickname) || info.nickname,
          phone: (u2 && u2.phone) || '',
          machineId: sess.machineId,
          deviceId: sess.deviceId,
          enterpriseId: (u2 && u2.enterpriseId) || info.enterpriseId,
        })
        sess.result = { ...saved, ...info }
        sess.done = true
      } catch (e) {
        sess.error = String(e?.message || e)
        sess.done = true
      }
    })()
  })

  const timer = setTimeout(() => {
    if (!sess.done) {
      sess.error = 'TRAE 登录超时（10 分钟没完成）'
      sess.done = true
    }
  }, LOGIN_TIMEOUT_MS)
  timer.unref?.()
  sess.timer = timer

  return { state, url, port }
}

/**
 * 第二步：轮询是否登录完成。
 * @returns {Promise<{status:'pending'|'ok', account?:object}>}
 */
export async function pollLogin(state) {
  const s = sessions.get(state)
  if (!s) throw new Error('这次登录已经失效了，重新点「添加账号」')
  if (!s.done) return { status: 'pending', port: s.port }
  try { clearTimeout(s.timer) } catch {}
  if (s.error) {
    closeSession(state)
    throw new Error(s.error)
  }
  const account = s.result
  closeSession(state)
  return { status: 'ok', account }
}

/** 放弃这次登录（关端口）。 */
export function forgetLogin(state) {
  closeSession(state)
  return { ok: true }
}
