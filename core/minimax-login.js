/**
 * MiniMax 软件内登录（PKCE 设备码授权）。
 *
 * 协议来自 OFM 插件 vendor/channel-pack/src/minimax-oauth.ts：
 *   POST {accountHost}/oauth2/device/code  (form-urlencoded, client_id/scope/audience/code_challenge/code_challenge_method=S256)
 *   POST {accountHost}/oauth2/token        (grant_type=urn:ietf:params:oauth:grant-type:device_code + device_code + client_id + code_verifier)
 * 轮询期间 body.status 会是 pending / slow_down / denied / expired，成功才回 access_token。
 * 凭据写进 ~/.dsh/.credentials.yaml 的 MINIMAX_ACCOUNT_*，字段与插件现有账号一致。
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'

const CRED_PREFIX = 'MINIMAX_ACCOUNT'
const ACCOUNT_HOST = 'https://account.minimax.cn'
const DEVICE_CODE_PATH = '/oauth2/device/code'
const TOKEN_PATH = '/oauth2/token'
const CLIENT_ID = 'mcode-public'
const AUDIENCE = 'agent-backend'
const SCOPE = 'agent.default'
const REQUEST_TIMEOUT_MS = 20000
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

const sessions = new Map()

function decodeJwt(token) {
  const seg = String(token || '').split('.')
  if (seg.length !== 3) return {}
  try {
    return JSON.parse(Buffer.from(seg[1], 'base64url').toString('utf8')) || {}
  } catch {
    return {}
  }
}

function readYamlAccounts() {
  if (!existsSync(credFile())) return []
  let text = ''
  try {
    text = readFileSync(credFile(), 'utf8')
  } catch {
    return []
  }
  const out = []
  const re = new RegExp('^\\s{2}(' + CRED_PREFIX + '_\\w+):\\s*\'(.*)\'\\s*$', 'gm')
  let m
  while ((m = re.exec(text)) !== null) {
    try {
      const rec = JSON.parse(m[2].replace(/''/g, "'"))
      out.push({ ref: m[1], ...rec })
    } catch {
      /* 跳过坏行 */
    }
  }
  return out
}

function writeAccount(key, record) {
  let text = existsSync(credFile()) ? readFileSync(credFile(), 'utf8') : 'refs:\n'
  try {
    copyFileSync(credFile(), credFile() + '.bak-minimax-' + Date.now())
  } catch {
    /* 备份失败不阻塞 */
  }
  const json = JSON.stringify(record).replace(/'/g, "''")
  const line = `  ${key}: '${json}'`
  const exists = new RegExp('^\\s{2}' + key + ':', 'm')
  if (exists.test(text)) {
    text = text.replace(new RegExp('^\\s{2}' + key + ':.*$', 'm'), line)
  } else if (/^refs:\s*$/m.test(text)) {
    text = text.replace(/^refs:\s*$/m, 'refs:\n' + line)
  } else {
    text = text.replace(/^refs:\s*\n/m, 'refs:\n' + line + '\n')
  }
  ensureCredDir()
  writeCredFileSync(text, 'utf8')
}

export function saveAccount(rec) {
  const key = CRED_PREFIX + '_' + randomBytes(4).toString('hex').toUpperCase()
  const record = {
    access_token: rec.accessToken,
    refresh_token: rec.refreshToken,
    token_type: 'Bearer',
    expires_at: String(rec.expiresAt || Date.now() + 3600 * 1000),
    scope: SCOPE,
    ...(rec.accountId ? { account_id: rec.accountId } : {}),
    ...(rec.nickname ? { nickname: rec.nickname } : {}),
  }
  writeAccount(key, record)
  return { ref: key, ...record }
}

export function deleteAccount(ref) {
  const key = String(ref || '').trim()
  if (!key.startsWith(CRED_PREFIX)) {
    throw new Error('只能删除本软件写入的 MiniMax 账号')
  }
  if (!existsSync(credFile())) return false
  let text = readFileSync(credFile(), 'utf8')
  const before = text
  text = text.replace(new RegExp('^\\s{2}' + key + ':.*\\r?\\n?', 'm'), '')
  if (text === before) return false
  copyFileSync(credFile(), credFile() + '.bak-minimax-' + Date.now())
  ensureCredDir()
  writeCredFileSync(text, 'utf8')
  return true
}

export async function beginLogin() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  const res = await fetch(ACCOUNT_HOST + DEVICE_CODE_PATH, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`MiniMax 设备码申请失败（HTTP ${res.status}）`)
  const j = await res.json().catch(() => null)
  const deviceCode = j && j.device_code
  const userCode = j && j.user_code
  const uri = (j && (j.verification_uri || j.verification_url)) || ''
  if (!deviceCode || !userCode || !uri) throw new Error('MiniMax 设备码响应无法解析')
  const state = randomBytes(8).toString('hex')
  const intervalSec = Number(j.interval) > 0 ? Number(j.interval) : 5
  sessions.set(state, {
    state,
    deviceCode,
    verifier,
    userCode,
    verificationUri: (j && j.verification_uri_complete) || uri,
    intervalSec,
    expiresAt: Date.now() + (Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : LOGIN_TIMEOUT_MS),
    at: Date.now(),
    result: null,
    error: '',
  })
  return {
    state,
    userCode,
    verificationUri: sessions.get(state).verificationUri,
    intervalSec,
    expiresAt: sessions.get(state).expiresAt,
  }
}

export async function pollLogin(state) {
  const s = sessions.get(String(state || ''))
  if (!s) return { status: 'error', error: '登录会话不存在或已过期' }
  if (s.result) return { status: 'ok', account: s.result }
  if (s.error) return { status: 'error', error: s.error }
  if (Date.now() > s.expiresAt) return { status: 'expired', error: '设备码已过期，请重新登录' }

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: s.deviceCode,
    client_id: CLIENT_ID,
    code_verifier: s.verifier,
  })
  let res
  try {
    res = await fetch(ACCOUNT_HOST + TOKEN_PATH, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e) {
    return { status: 'pending' }
  }
  const j = await res.json().catch(() => null)
  const rec = j && typeof j === 'object' ? j : {}
  const st = String(rec.status || '')
  const err = String(rec.error || '')
  if (st === 'pending' || err === 'authorization_pending') return { status: 'pending' }
  if (st === 'slow_down') return { status: 'pending', slow: true }
  if (st === 'denied' || st === 'access_denied') {
    s.error = '你在授权页点了拒绝'
    return { status: 'denied', error: s.error }
  }
  if (st === 'expired' || st === 'expired_token') {
    s.error = '设备码已过期，请重新登录'
    return { status: 'expired', error: s.error }
  }
  const accessToken = rec.access_token
  if (!accessToken) return { status: 'pending' }
  const payload = decodeJwt(accessToken)
  const account = saveAccount({
    accessToken,
    refreshToken: rec.refresh_token || '',
    expiresAt: payload.exp ? payload.exp * 1000 : Date.now() + (Number(rec.expires_in) || 3600) * 1000,
    accountId: payload.sub || '',
  })
  s.result = account
  return { status: 'ok', account }
}

export function forgetLogin(state) {
  sessions.delete(String(state || ''))
  return true
}

export function listAccounts() {
  return readYamlAccounts()
}

export const MINIMAX_LOGIN = {
  accountHost: ACCOUNT_HOST,
  clientId: CLIENT_ID,
  scope: SCOPE,
  audience: AUDIENCE,
}
