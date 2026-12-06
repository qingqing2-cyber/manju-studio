/**
 * Loomy（讯飞）软件内登录：微信扫码。
 *
 * 协议来自 OFM 插件 vendor/channel-pack/src/loomy-wechat.ts + loomy-oauth.ts：
 *   1. 拉 https://open.weixin.qq.com/connect/qrconnect?appid=...&redirect_uri=...&scope=snsapi_login
 *      HTML 里抠出二维码 uuid
 *   2. 二维码图片 = https://open.weixin.qq.com/connect/qrcode/<uuid>
 *   3. 长轮询 https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=..&last=..&_=ts
 *      wx_errcode: 408 等待 / 404 已扫 / 405 已确认(带 wx_code) / 403 取消 / 402 过期
 *   4. 拿 wx_code 去 account.xfinfr.com 换 Loomy 账号：
 *      POST /login/thirdAccount/bind/auth  -> {rcode, bind, nickname}
 *      bind===1 时 POST /login/thirdAccount/bind/skip -> {session, userid}
 *   请求要 HMAC-SHA1 签名（Authorization: account <keyId>:<sig>）。
 * 凭据写 ~/.dsh/.credentials.yaml 的 LOOMY_ACCOUNT_*，字段 access_token/userid/phone/nickname/expires_at。
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'

const CRED_PREFIX = 'LOOMY_ACCOUNT'
const APP_ID = 'wx18d60be432287cf8'
const REDIRECT_URI = 'https://loomy.xunfei.cn/oauth/wechat/callback'
const ACCOUNT_BASE = 'https://account.xfinfr.com'
// 讯飞开放平台的公共客户端凭据（OFM 插件里同一对，不是某个用户的私有 key）。
// 用环境变量覆盖：接入方自己的账号体系可以换成自己的 appid/secret。
const ACCESS_KEY_ID = process.env.LOOMY_ACCESS_KEY_ID || '2thryby66wxi53sk'
const ACCESS_KEY_SECRET = process.env.LOOMY_ACCESS_KEY_SECRET || 'zsak6eadrbawz683wf5r3m2snrwj868r'
const LOOMY_APP_ID = 'GM3LOOMY'
const SESSION_TTL_SECONDS = 1209600
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const UUID_PATTERN = /^[A-Za-z0-9_\-=+/]{6,64}$/
const POLL_TIMEOUT_MS = 40000
const REQUEST_TIMEOUT_MS = 30000
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000

const sessions = new Map()

function escapeRfc3986(v) {
  return encodeURIComponent(v).replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A')
}

function contentMd5(body) {
  if (!body) return ''
  return createHash('md5').update(body, 'utf8').digest('base64')
}

function authHeaders({ path, body, method = 'POST', contentType = 'application/json' }) {
  const date = new Date().toUTCString()
  const nonce = randomUUID()
  const md5 = contentMd5(body)
  const clean = path.startsWith('/') ? path : '/' + path
  const escapedPath = clean.split('/').map((seg) => (seg ? escapeRfc3986(seg) : '')).join('/')
  const stringToSign = [method.toUpperCase(), escapedPath, '', md5, contentType, date, nonce, '', ''].join('\n')
  const signature = createHmac('sha1', ACCESS_KEY_SECRET).update(stringToSign, 'utf8').digest('base64')
  const headers = {
    Authorization: `account ${ACCESS_KEY_ID}:${signature}`,
    Date: date,
    Nonce: nonce,
    'Content-Type': contentType,
  }
  if (md5) headers['Content-MD5'] = md5
  return headers
}

function accountBody(param) {
  return {
    base: {
      appid: LOOMY_APP_ID,
      modelid: 'Web',
      version: '1.0.0',
      devid: 'web',
      ua: 'Loomy|Desktop|Electron|macOS',
      traceid: randomUUID().replace(/-/g, ''),
    },
    param,
  }
}

async function postAccount(path, body) {
  const serialized = JSON.stringify(body)
  const res = await fetch(ACCOUNT_BASE + path, {
    method: 'POST',
    headers: authHeaders({ path, body: serialized }),
    body: serialized,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const j = await res.json().catch(() => null)
  const code = j && typeof j.code === 'string' ? j.code : ''
  if (code !== '000000') {
    const msg = (j && (j.desc || j.message)) || `业务错误 ${code || '(缺少 code)'}`
    throw new Error(msg)
  }
  return (j && j.data) || {}
}

function buildAuthUrl(state) {
  const q = new URLSearchParams({
    appid: APP_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'snsapi_login',
    state,
  })
  return `https://open.weixin.qq.com/connect/qrconnect?${q.toString()}#wechat_redirect`
}

function extractUuid(html) {
  if (!html) return ''
  const a = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/)
  if (a && UUID_PATTERN.test(a[1])) return a[1]
  const b = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/)
  if (b && UUID_PATTERN.test(b[1])) return b[1]
  return ''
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
      out.push({ ref: m[1], ...JSON.parse(m[2].replace(/''/g, "'")) })
    } catch {
      /* 跳过坏行 */
    }
  }
  return out
}

function writeAccount(key, record) {
  ensureCredDir()
  let text = existsSync(credFile()) ? readFileSync(credFile(), 'utf8') : 'refs:\n'
  try {
    copyFileSync(credFile(), credFile() + '.bak-loomy-' + Date.now())
  } catch {
    /* 备份失败不阻塞 */
  }
  const json = JSON.stringify(record).replace(/'/g, "''")
  const line = `  ${key}: '${json}'`
  const re = new RegExp('^\\s{2}' + key + ':.*$', 'm')
  if (re.test(text)) text = text.replace(re, line)
  else if (/^refs:\s*$/m.test(text)) text = text.replace(/^refs:\s*$/m, 'refs:\n' + line)
  else text = text.replace(/^refs:\s*\n/m, 'refs:\n' + line + '\n')
  writeCredFileSync(text, 'utf8')
}

export function listAccounts() {
  return readYamlAccounts()
}

export function saveAccount(rec) {
  const key = CRED_PREFIX + '_' + randomBytes(4).toString('hex').toUpperCase()
  const record = {
    access_token: rec.session,
    userid: rec.userid || '',
    phone: rec.phone || '',
    nickname: rec.nickname || '',
    expires_at: Date.now() + SESSION_TTL_SECONDS * 1000,
  }
  writeAccount(key, record)
  return { ref: key, ...record }
}

export function deleteAccount(ref) {
  const key = String(ref || '').trim()
  if (!key.startsWith(CRED_PREFIX)) throw new Error('只能删除本软件写入的 Loomy 账号')
  if (!existsSync(credFile())) return false
  let text = readFileSync(credFile(), 'utf8')
  const before = text
  text = text.replace(new RegExp('^\\s{2}' + key + ':.*\r?\n?', 'm'), '')
  if (text === before) return false
  copyFileSync(credFile(), credFile() + '.bak-loomy-' + Date.now())
  writeCredFileSync(text, 'utf8')
  return true
}

export async function beginLogin() {
  const state = randomUUID()
  const res = await fetch(buildAuthUrl(state), {
    headers: { 'User-Agent': UA, Referer: 'https://open.weixin.qq.com/' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`微信授权页返回 HTTP ${res.status}`)
  const html = await res.text()
  const uuid = extractUuid(html)
  if (!uuid) throw new Error('微信授权页里没找到二维码 uuid（页面结构可能变了）')
  const key = randomBytes(8).toString('hex')
  sessions.set(key, {
    uuid,
    lastErrcode: '',
    expiresAt: Date.now() + LOGIN_TIMEOUT_MS,
    result: null,
    error: '',
  })
  const qrUrl = `https://open.weixin.qq.com/connect/qrcode/${encodeURIComponent(uuid)}`
  // 二维码图在微信域名下，渲染进程直接引用可能被 CSP 拦；主进程取回来转成 data URL
  let qrDataUrl = ''
  try {
    const img = await fetch(qrUrl, { headers: { 'User-Agent': UA, Referer: 'https://open.weixin.qq.com/' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (img.ok) {
      const buf = Buffer.from(await img.arrayBuffer())
      const mime = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf[0] === 0x89 ? 'image/png' : 'image/jpeg'
      if (buf.length > 200) qrDataUrl = `data:${mime};base64,${buf.toString('base64')}`
    }
  } catch {
    /* 取图失败就让界面用 qrUrl */
  }
  return {
    state: key,
    uuid,
    qrUrl,
    qrDataUrl,
    expiresAt: sessions.get(key).expiresAt,
  }
}

async function pollOnce(uuid, lastErrcode) {
  const q = `uuid=${encodeURIComponent(uuid)}` + (lastErrcode ? `&last=${encodeURIComponent(lastErrcode)}` : '') + `&_=${Date.now()}`
  let body = ''
  try {
    const res = await fetch(`https://long.open.weixin.qq.com/connect/l/qrconnect?${q}`, {
      headers: { 'User-Agent': UA, Referer: buildAuthUrl('') },
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    })
    body = await res.text()
  } catch {
    return { status: 'waiting', code: '', errcode: '' }
  }
  const errcode = (body.match(/wx_errcode\s*=\s*(\d+)/) || [])[1] || ''
  const code = (body.match(/wx_code\s*=\s*'([^']*)'/) || [])[1] || ''
  if (errcode === '405') return code ? { status: 'confirmed', code, errcode } : { status: 'scanned', code: '', errcode }
  if (errcode === '404') return { status: 'scanned', code: '', errcode }
  if (errcode === '403') return { status: 'cancelled', code: '', errcode }
  if (errcode === '402') return { status: 'expired', code: '', errcode }
  return { status: 'waiting', code: '', errcode }
}

export async function pollLogin(state) {
  const s = sessions.get(String(state || ''))
  if (!s) return { status: 'error', error: '登录会话不存在或已过期' }
  if (s.result) return { status: 'ok', account: s.result }
  if (s.error) return { status: 'error', error: s.error }
  if (Date.now() > s.expiresAt) return { status: 'expired', error: '二维码过期了，重新点一次「添加账号」' }

  const p = await pollOnce(s.uuid, s.lastErrcode)
  if (p.errcode) s.lastErrcode = p.errcode
  if (p.status !== 'confirmed') {
    if (p.status === 'cancelled') {
      s.error = '你在微信里取消了登录'
      return { status: 'cancelled', error: s.error }
    }
    if (p.status === 'expired') {
      s.error = '二维码过期了，重新点一次「添加账号」'
      return { status: 'expired', error: s.error }
    }
    return { status: p.status }
  }

  const auth = await postAccount('/login/thirdAccount/bind/auth', accountBody({ tcode: { code: p.code }, type: 'wx' }))
  const rcode = auth && auth.rcode
  if (!rcode) throw new Error('微信授权响应缺少 rcode')
  if (auth.bind !== 1) {
    return { status: 'need_phone', error: '这个微信号还没绑定手机号，请先在 Loomy 网页端登录一次绑定手机号' }
  }
  const login = await postAccount('/login/thirdAccount/bind/skip', accountBody({ rcode, expire: SESSION_TTL_SECONDS }))
  if (!login.session) throw new Error('Loomy 登录响应缺少 session')
  const account = saveAccount({
    session: login.session,
    userid: login.userid || '',
    nickname: auth.nickname || '',
    phone: '',
  })
  s.result = account
  return { status: 'ok', account }
}

export function forgetLogin(state) {
  sessions.delete(String(state || ''))
  return true
}

export const LOOMY_LOGIN = { appId: APP_ID, accountBase: ACCOUNT_BASE, loomyAppId: LOOMY_APP_ID }
