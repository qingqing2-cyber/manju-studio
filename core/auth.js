/**
 * 许愿台 —— 账号客户端
 *
 * 干两件事：
 *   1. 跟 server/auth-server.js 说话（注册、登录、发码、续期、改笔名）
 *   2. 把 token 存在本机（<数据根>/auth.json），下次开机自动续上登录态
 *
 * 为什么要存盘而不是每次开机重新登录：这是个写作软件，人会关掉去吃饭再回来。
 * 每回都输一遍密码，最后的结果一定是「设个最简单的密码」或者干脆不用账号。
 *
 * token 的存放：auth.json 只给当前用户可读（Windows 上靠目录权限，不额外加密）。
 * 不上密钥链 —— 那个在 Windows 上要额外的原生模块，装不上的时候整台机器就登不了。
 */

import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from './store.js'

const FILE = () => path.join(dataRoot(), 'auth.json')

/** 默认服务地址。改这里或改 auth.json 的 baseUrl 都能换到自己的服务器。 */
export const DEFAULT_BASE = 'http://127.0.0.1:7710'

function readStore() {
  try {
    const t = fs.readFileSync(FILE(), 'utf8')
    const o = JSON.parse(t)
    return o && typeof o === 'object' ? o : {}
  } catch {
    return {}
  }
}

function writeStore(o) {
  const f = FILE()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return o
}

const baseUrlOf = (o) => String(o?.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')

/**
 * 一次请求。
 *
 * 网络不通时给的是人话（「连不上账号服务」），不是 `fetch failed`——
 * 后者对用户毫无意义，他只会以为软件坏了。
 */
async function req(p, { method = 'GET', body, token, timeoutMs = 15000 } = {}) {
  const store = readStore()
  const base = baseUrlOf(store)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let res
  try {
    res = await fetch(base + p, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    if (e?.name === 'AbortError') throw new Error(`账号服务 ${timeoutMs / 1000} 秒没回应（${base}）`)
    throw new Error(`连不上账号服务（${base}）。它没开着？`)
  }
  clearTimeout(timer)
  const j = await res.json().catch(() => ({}))
  if (!res.ok || j.ok === false) {
    const err = new Error(j.error || `账号服务返回 ${res.status}`)
    err.status = res.status
    throw err
  }
  return j
}

/** 存下登录结果。 */
function saveSession(j) {
  const store = readStore()
  store.token = j.token
  store.expiresAt = j.expiresAt
  store.user = j.user
  store.savedAt = Date.now()
  writeStore(store)
  return store
}

// ------------------------------------------------------------------ 对外

/** 服务地址：读一次、可改。 */
export function getBaseUrl() {
  return baseUrlOf(readStore())
}

export function setBaseUrl(url) {
  const store = readStore()
  store.baseUrl = String(url || '').trim().replace(/\/+$/, '') || DEFAULT_BASE
  writeStore(store)
  return store.baseUrl
}

/** 本地存着的登录态（不验真假，只读）。 */
export function storedSession() {
  const s = readStore()
  return {
    loggedIn: Boolean(s.token),
    token: s.token || '',
    expiresAt: Number(s.expiresAt) || 0,
    user: s.user || null,
    baseUrl: baseUrlOf(s),
  }
}

/** 清掉本地登录态（退出登录）。 */
export function clearSession() {
  const s = readStore()
  delete s.token
  delete s.expiresAt
  delete s.user
  delete s.savedAt
  writeStore(s)
  return true
}

/** 发验证码。purpose: signup | reset */
export async function sendCode({ email, purpose = 'signup' }) {
  return req('/auth/code', { method: 'POST', body: { email, purpose } })
}

/** 注册。成功即写入本地登录态。 */
export async function signup({ email, pen, password, code }) {
  const j = await req('/auth/signup', { method: 'POST', body: { email, pen, password, code } })
  saveSession(j)
  return { user: j.user, expiresAt: j.expiresAt }
}

/** 登录。 */
export async function login({ email, password }) {
  const j = await req('/auth/login', { method: 'POST', body: { email, password } })
  saveSession(j)
  return { user: j.user, expiresAt: j.expiresAt }
}

/**
 * 开机时问一句「我这个登录态还算数吗」。
 *
 * 三种结果：
 *   还在      → 返回用户
 *   过期/失效 → 清掉本地 token，返回 null（不抛错：过期是正常事，不是故障）
 *   服务连不上 → 抛错，但**不清 token** —— 网断了不等于账号没了
 */
export async function verify() {
  const s = readStore()
  if (!s.token) return null
  try {
    const j = await req('/auth/me', { token: s.token })
    const store = readStore()
    store.user = j.user
    writeStore(store)
    return j.user
  } catch (e) {
    if (e?.status === 401) {
      clearSession()
      return null
    }
    throw e
  }
}

/** 续期：把快到期的 token 换成新的。 */
export async function refresh() {
  const s = readStore()
  if (!s.token) throw new Error('还没登录')
  const j = await req('/auth/refresh', { method: 'POST', token: s.token })
  saveSession(j)
  return { user: j.user, expiresAt: j.expiresAt }
}

/** 退出登录：先通知服务端作废 token，再清本地。服务端不通也照样清本地。 */
export async function logout() {
  const s = readStore()
  if (s.token) {
    try {
      await req('/auth/logout', { method: 'POST', token: s.token })
    } catch {
      /* 服务端不通不影响本地退出 */
    }
  }
  clearSession()
  return true
}

/** 重设密码。成功后自动登录。 */
export async function resetPassword({ email, code, password }) {
  const j = await req('/auth/reset', { method: 'POST', body: { email, code, password } })
  saveSession(j)
  return { user: j.user, expiresAt: j.expiresAt }
}

/** 改笔名。 */
export async function renamePen(pen) {
  const s = readStore()
  if (!s.token) throw new Error('还没登录')
  const j = await req('/auth/pen', { method: 'POST', token: s.token, body: { pen } })
  const store = readStore()
  store.user = j.user
  writeStore(store)
  return j.user
}

/** 探一下服务在不在（登录页打开时用来决定要不要提示「服务没开」）。 */
export async function ping() {
  try {
    const j = await req('/health', { timeoutMs: 4000 })
    return { ok: true, mailVia: j.mailVia || 'unknown', baseUrl: getBaseUrl() }
  } catch (e) {
    return { ok: false, error: String(e?.message || e), baseUrl: getBaseUrl() }
  }
}
