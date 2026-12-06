/**
 * Raccoon（商汤小浣熊）软件内登录 —— 扫码。
 *
 * 流程（照 OFM 的 raccoon-login-page.ts）：
 *   1. 生成 qrcode_code（16 字节 hex）
 *   2. 二维码图片就是上游一个 URL：{apiBase}/login/mp?code=<code>&appname=商汤小浣熊官网
 *      —— 不用本地画，直接 <img> 显示
 *   3. 轮询 POST {apiBase}/api/web/auth/v1/login_with_qrcode_code  {qrcode_code}
 *      data.status: pending / logging / canceled / success
 *   4. success 时取 data.access_token / refresh_token，写 TRAE 风格凭据到 RACCOON_ACCOUNT_<hex8>
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { renderQrSvg } from './qr.js'
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'

const CRED_PREFIX = 'RACCOON_ACCOUNT'

const API_BASE = 'https://xiaohuanxiong.com'
const AUTH_PREFIX = '/api/web/auth/v1'
const QR_APPNAME = '商汤小浣熊官网'
const REQUEST_TIMEOUT_MS = 60000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000

const pending = new Map()

function qrImageUrl(code) {
  const p = new URLSearchParams({ code, appname: QR_APPNAME })
  return `${API_BASE}/login/mp?${p.toString()}`
}

function decodeJwtExpMs(token) {
  const parts = String(token || '').split('.')
  if (parts.length < 2) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/**
 * 第一步：拿二维码。
 * @returns {{state:string, code:string, imageUrl:string, expiresAt:number}}
 */
export function beginLogin() {
  const code = randomBytes(16).toString('hex')
  const state = randomBytes(8).toString('hex')
  pending.set(state, { code, at: Date.now(), expiresAt: Date.now() + LOGIN_TIMEOUT_MS })
  const url = qrImageUrl(code)
  // 上游 /login/mp 不是图片、是手机扫码后打开的页面 —— 本地画成二维码
  const svg = renderQrSvg(url, { size: 220, margin: 4 })
  return { state, code, qrText: url, svg, imageUrl: url, expiresAt: Date.now() + LOGIN_TIMEOUT_MS }
}

/**
 * 第二步：问一次扫码结果。
 * @returns {Promise<{status:'pending'|'logging'|'ok', account?:object}>}
 */
export async function pollLogin(state) {
  const p = pending.get(state)
  if (!p) throw new Error('这次登录已经失效了，重新点「添加账号」')
  if (Date.now() > p.expiresAt) {
    pending.delete(state)
    throw new Error('二维码过期了，重新点「添加账号」')
  }
  let j = {}
  try {
    const r = await fetch(`${API_BASE}${AUTH_PREFIX}/login_with_qrcode_code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qrcode_code: p.code }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    j = await r.json().catch(() => ({}))
  } catch {
    return { status: 'pending' }
  }
  const env = j && typeof j === 'object' ? j : {}
  const data = env.data
  if (Number(env.code) !== 0 || !data) return { status: 'pending' }
  const st = String(data.status || '')
  if (st === 'canceled') {
    pending.delete(state)
    throw new Error('你在手机上取消了登录')
  }
  if (st === 'logging') return { status: 'logging' }
  if (st !== 'success') return { status: 'pending' }
  const accessToken = String(data.access_token || '')
  if (!accessToken) return { status: 'pending' }
  pending.delete(state)
  const account = saveAccount({
    accessToken,
    refreshToken: String(data.refresh_token || ''),
    expiresAt: decodeJwtExpMs(accessToken),
    userId: data.user_id || data.userId || '',
    nickname: data.nickname || data.screen_name || '',
    phone: data.phone || '',
  })
  return { status: 'ok', account }
}

export function forgetLogin(state) {
  pending.delete(state)
  return { ok: true }
}

/* ------------------------------------------------------------ 凭据 */

function backupCred() {
  try {
    const bak = `${credFile()}.bak-raccoon-${Date.now()}`
    copyFileSync(credFile(), bak)
    return bak
  } catch {
    return ''
  }
}

export function saveAccount({ accessToken, refreshToken, expiresAt, userId, nickname, phone }) {
  if (!accessToken) throw new Error('没有拿到 access_token，登录没完成')
  const key = `${CRED_PREFIX}_${randomBytes(4).toString('hex').toUpperCase()}`
  const body = {
    access_token: String(accessToken),
    refresh_token: String(refreshToken || ''),
    expires_at: Number(expiresAt || 0),
    user_id: String(userId || ''),
    nickname: String(nickname || ''),
    phone: String(phone || ''),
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
  return { ref: key, nickname: body.nickname, userId: body.user_id }
}

export function deleteAccount(ref) {
  if (!/^RACCOON_ACCOUNT/.test(String(ref))) throw new Error('只能删除本软件写入的 Raccoon 账号')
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
