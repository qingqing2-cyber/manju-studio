/**
 * Cline 通道（cline.bot / WorkOS 登录）。
 *
 * 协议事实（2026-11-07 从 Our Free Model 的 vendor/channel-pack/pack.js 实读 + 本机实测）：
 * - 聊天只有 `POST https://api.cline.bot/api/v1/chat/completions`，**必须 stream:true**
 * - 鉴权头 `Authorization: Bearer workos:<access_token>`（token 已带前缀就不重复加）
 * - 模型清单 `GET /api/v1/models`（443 个，只有 id/owned_by，**没有能力字段**）
 * - 免费清单 `GET /api/v1/ai/cline/recommended-models` 的 `free[]`（4 个）
 *   + id 以 `:free` 结尾（12 个）+ `cline-free/` 前缀 —— 三路取并集
 * - 余额 `GET /api/v1/users/<account_id>/balance` → `{data:{balance}}`，balance ÷ 1e5 = USD
 * - 思考：可发 `reasoning_effort`（none/low/medium/high/max），实测 200 接受；
 *   流里思考可能出现在 `delta.reasoning` / `delta.reasoning_content` / `reasoning_details`
 * - 没有任何生图 / 生视频 / 生音频端点
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pythonCandidates } from './local-paths.js'

const HOME = homedir()
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'
const API_BASE = 'https://api.cline.bot'
const WORKOS_BASE = 'https://api.workos.com'
const WORKOS_CLIENT_ID = 'client_01K3A541FN8TA3EPPHTD2325AR'
const CRED_PREFIX = 'CLINE_ACCOUNT'
const TIMEOUT_MS = 180000

export const CLINE = {
  id: 'cline',
  label: 'Cline',
  apiBase: API_BASE,
  workOsBase: WORKOS_BASE,
  workOsClientId: WORKOS_CLIENT_ID,
  tokenPrefix: 'workos:',
}

/** 客户端头：缺了会被上游拒。 */
function baseHeaders(extra = {}) {
  return {
    Accept: 'application/json',
    'HTTP-Referer': 'https://cline.bot',
    'X-Title': 'Cline',
    'X-IS-MULTIROOT': 'false',
    'X-CLIENT-TYPE': 'cline-sdk',
    ...extra,
  }
}

function authHeaders(accessToken, extra = {}) {
  const t = String(accessToken || '').trim()
  const val = t.startsWith('workos:') ? t : `workos:${t}`
  return baseHeaders({ Authorization: `Bearer ${val}`, ...extra })
}

/** 兜底清单：远端拉不到时至少这些可用（2026-10-05 插件实测 + 本机实测）。 */
export const CLINE_FALLBACK = [
  { id: 'cline-free/nemotron-3.5-super-vl', name: 'Nemotron 3.5 Super VL', img: true, free: true },
  { id: 'cline-free/solar-mini4', name: 'Solar Mini 4', img: false, free: true },
  { id: 'reflection/beam-free', name: 'Beam', img: false, free: true },
  { id: 'nvidia/nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning', img: false, free: true },
  { id: 'stealth/space-bunny-alpha', name: 'Space Bunny Alpha', img: true, free: true },
  { id: 'cline-free/mimo-v2.6-flash', name: 'MiMo-V2.6-Flash', img: true, free: true },
  { id: 'cline-free/muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor', img: true, free: true },
]

/**
 * 能看图的模型（按家族名判断 —— 上游 /models 不给能力字段）。
 * 保守：只认明显带视觉信号的家族。
 */
const VISION_RE = /(?:^|\/)(?:.*(?:vl|vision|omni|multimodal|image))|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude|gemma-4|qwen.*vl|glm-.*v|kimi.*vl|nemotron-3\.5-super-vl/i

export function looksVision(id) {
  const s = String(id || '')
  if (VISION_RE.test(s)) return true
  return false
}

/** 免费判定：远端 free[] ∪ `:free` 后缀 ∪ `cline-free/` 前缀。 */
export function isFreeId(id, remoteFree = new Set()) {
  const s = String(id || '')
  return remoteFree.has(s) || s.endsWith(':free') || s.startsWith('cline-free/')
}

let MODEL_CACHE = { at: 0, list: [], free: new Set() }
const MODEL_TTL = 10 * 60 * 1000

/** 拉模型清单 + 免费清单（10 分钟缓存）。 */
export async function listModels({ account, force = false, signal } = {}) {
  if (!force && MODEL_CACHE.list.length && Date.now() - MODEL_CACHE.at < MODEL_TTL) return MODEL_CACHE
  const token = account?.access_token || firstAccount()?.access_token
  if (!token) return MODEL_CACHE
  const out = { at: Date.now(), list: [], free: new Set() }
  try {
    const [rm, rr] = await Promise.all([
      fetch(`${API_BASE}/api/v1/models`, { headers: authHeaders(token), signal: signal ?? AbortSignal.timeout(30000) }),
      fetch(`${API_BASE}/api/v1/ai/cline/recommended-models`, { headers: authHeaders(token), signal: signal ?? AbortSignal.timeout(30000) }),
    ])
    if (rm.ok) {
      const j = await rm.json()
      out.list = (j?.data ?? []).map((m) => ({ id: String(m.id || ''), name: String(m.id || ''), owned: String(m.owned_by || '') })).filter((m) => m.id)
    }
    if (rr.ok) {
      const j = await rr.json()
      for (const f of j?.free ?? []) if (f?.id) out.free.add(String(f.id))
    }
  } catch {
    /* 拉不到就用缓存/兜底 */
  }
  if (!out.list.length && MODEL_CACHE.list.length) return MODEL_CACHE
  MODEL_CACHE = out
  return out
}

/** 给界面用的模型列表：`[{id, name, free, img}]`，免费的排前面。 */
export async function modelsForUi({ account } = {}) {
  const { list, free } = await listModels({ account })
  const base = list.length ? list : CLINE_FALLBACK
  const seen = new Set()
  const rows = []
  for (const m of base) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    rows.push({ id: m.id, name: m.name || m.id, free: isFreeId(m.id, free), img: m.img ?? looksVision(m.id) })
  }
  // 远端 free[] 里可能有 /models 没列的 id，补进来
  for (const id of free) {
    if (seen.has(id)) continue
    seen.add(id)
    rows.push({ id, name: id, free: true, img: looksVision(id) })
  }
  rows.sort((a, b) => (b.free ? 1 : 0) - (a.free ? 1 : 0) || a.id.localeCompare(b.id))
  return rows
}

/* ------------------------------------------------------------ 错误归类 */

const QUOTA_RE = /insufficient\s+credits?|payment\s+required|credit\s+balance|out\s+of\s+credits?|quota|余额不足|额度不足|欠费|402/i
const AUTH_RE = /401|403|unauthori[sz]ed|invalid[_ ]token|token\s+expired|forbidden/i

/** 把上游错误映射成带 code 的 Error，供上层决定「换号 / 暂停」。 */
export function upstreamError(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
  const msg = `Cline（${status}）：${text.slice(0, 240)}`
  const e = new Error(msg)
  if (status === 402 || QUOTA_RE.test(text)) {
    e.code = 'QUOTA_EXHAUSTED'
  } else if (status === 429 || /rate[\s_-]?limit|too\s+many\s+requests|status:\s*429|暂时|频率/i.test(text)) {
    e.rateLimit = true
  } else if (status === 401 || status === 403 || AUTH_RE.test(text)) {
    e.accountBad = true
  }
  return e
}

/* ------------------------------------------------------------ 聊天 */

function collectDelta(delta, acc) {
  if (!delta) return
  if (typeof delta.content === 'string' && delta.content) acc.content += delta.content
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) acc.reasoning += delta.reasoning_content
  if (typeof delta.reasoning === 'string' && delta.reasoning) acc.reasoning += delta.reasoning
  const details = delta.reasoning_details
  if (Array.isArray(details)) {
    for (const d of details) if (typeof d?.text === 'string' && d.text) acc.reasoning += d.text
  }
}

/**
 * 对话（SSE 流式）。
 * @param {object} opts
 * @param {object} opts.account 账号记录（要 access_token）
 * @param {string} opts.model
 * @param {Array} opts.messages
 * @param {number} [opts.maxTokens]
 * @param {number} [opts.temperature]
 * @param {boolean} [opts.reasoningOff] 关思考 → reasoning_effort:'none'
 * @param {object} [opts.extra] 额外字段
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{text:string, reasoning:string, model:string, raw:any}>}
 */
export async function chat({ account, model, messages, maxTokens = 4096, temperature, reasoningOff = false, extra = {}, signal } = {}) {
  const token = account?.access_token
  if (!token) throw new Error('Cline 没有可用账号')
  if (!model) throw new Error('Cline 没有指定模型')
  const body = {
    model,
    messages: Array.isArray(messages) ? messages : [],
    stream: true,
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    ...(typeof temperature === 'number' ? { temperature } : {}),
    ...(reasoningOff ? { reasoning_effort: 'none' } : {}),
    ...extra,
  }
  const res = await fetch(`${API_BASE}/api/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    throw upstreamError(res.status, t)
  }
  const acc = { content: '', reasoning: '' }
  const reader = res.body?.getReader?.()
  if (!reader) {
    const t = await res.text()
    return { text: t, reasoning: '', model, raw: t }
  }
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const ln of lines) {
      const t = ln.trim()
      if (!t.startsWith('data:')) continue
      const p = t.slice(5).trim()
      if (!p || p === '[DONE]') continue
      let j
      try {
        j = JSON.parse(p)
      } catch {
        continue
      }
      if (j?.error) throw upstreamError(400, j.error)
      collectDelta(j?.choices?.[0]?.delta, acc)
    }
  }
  return { text: acc.content, reasoning: acc.reasoning, model, raw: acc }
}

/* ------------------------------------------------------------ 余额 */

/**
 * 查余额：balance ÷ 1e5 = USD。
 * @returns {Promise<{ok:boolean, usd:number, raw:number, error?:string}>}
 */
export async function quota(account) {
  const id = String(account?.account_id || '').trim()
  if (!id) return { ok: false, usd: 0, raw: 0, error: '这条账号没有 account_id，查不了余额' }
  try {
    const r = await fetch(`${API_BASE}/api/v1/users/${encodeURIComponent(id)}/balance`, {
      headers: authHeaders(account.access_token),
      signal: AbortSignal.timeout(30000),
    })
    const j = await r.json().catch(() => null)
    if (!r.ok) return { ok: false, usd: 0, raw: 0, error: `余额接口 HTTP ${r.status}` }
    if (j?.success === false) return { ok: false, usd: 0, raw: 0, error: String(j?.error || '服务端返回失败') }
    const raw = Number(j?.data?.balance)
    if (!Number.isFinite(raw)) return { ok: false, usd: 0, raw: 0, error: '余额响应缺少 balance' }
    return { ok: true, usd: Math.round((raw / 1e5) * 100) / 100, raw }
  } catch (e) {
    return { ok: false, usd: 0, raw: 0, error: `余额查询失败：${e?.message || e}` }
  }
}

/* ------------------------------------------------------------ 账号读写 */

let PY_CACHE = null
function pyWithYaml() {
  if (PY_CACHE) return PY_CACHE
  // 候选统一由 local-paths 给，不再抄一份本机路径表
  const cands = pythonCandidates()
  for (const c of cands) {
    try {
      execFileSync(c.exe, [...c.args, '-c', 'import yaml'], { stdio: 'ignore', timeout: 15000, windowsHide: true })
      PY_CACHE = c
      return c
    } catch {
      /* 试下一个 */
    }
  }
  PY_CACHE = { exe: null, args: [] }
  return PY_CACHE
}

/** 读 credentials.yaml 里 CLINE_ACCOUNT* 的记录。 */
export function readYamlAccounts() {
  if (!existsSync(credFile())) return {}
  const py = pyWithYaml()
  if (!py.exe) return {}
  const posix = credFile().split(String.fromCharCode(92)).join('/')
  const code = [
    'import yaml, json, sys, io',
    'sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")',
    `d = yaml.safe_load(open(r'${posix}', encoding='utf-8'))`,
    "refs = (d or {}).get('refs', {})",
    'out = {}',
    'for k, v in refs.items():',
    '    if "CLINE_ACCOUNT" not in k: continue',
    '    try: out[k] = json.loads(v)',
    '    except Exception: out[k] = {}',
    'print(json.dumps(out, ensure_ascii=False))',
  ].join(String.fromCharCode(10))
  try {
    const stdout = execFileSync(py.exe, [...py.args, '-c', code], {
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  } catch {
    return {}
  }
}

/** 所有账号：[{ref, access_token, refresh_token, expire_time, account_id, email, nickname}]。 */
export function listAccounts() {
  const yaml = readYamlAccounts()
  return Object.entries(yaml)
    .map(([ref, v]) => ({
      ref,
      access_token: String(v?.access_token || ''),
      refresh_token: String(v?.refresh_token || ''),
      expire_time: Number(v?.expire_time || 0),
      account_id: String(v?.account_id || ''),
      email: String(v?.email || ''),
      nickname: String(v?.nickname || v?.email || ''),
    }))
    .filter((a) => a.access_token)
}

function firstAccount() {
  return listAccounts()[0] || null
}

function backupCred() {
  try {
    const bak = `${credFile()}.bak-cline-${Date.now()}`
    copyFileSync(credFile(), bak)
    return bak
  } catch {
    return ''
  }
}

/** 写一条账号（覆盖同 account_id 的旧记录）。 */
export function saveAccount({ accessToken, refreshToken, expireTime, accountId, email, nickname }) {
  if (!accessToken) throw new Error('没有拿到 access_token，登录没完成')
  const key = `${CRED_PREFIX}_${randomBytes(4).toString('hex').toUpperCase()}`
  const record = {
    access_token: String(accessToken).startsWith('workos:') ? String(accessToken) : `workos:${accessToken}`,
    refresh_token: refreshToken || '',
    expire_time: Number(expireTime || 0),
    account_id: accountId || '',
    email: email || '',
    nickname: nickname || email || '',
  }
  const line = `  ${key}: '${JSON.stringify(record).replace(/'/g, "''")}'`
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(nl)
  const i = lines.findIndex((l) => /^refs:\s*$/.test(l))
  if (i < 0) throw new Error('credentials.yaml 里找不到 refs: 段，没法写入')
  lines.splice(i + 1, 0, line)
  backupCred()
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { ref: key, accountId: record.account_id }
}

/** 删一条账号（只允许删 CLINE_ACCOUNT* 前缀的）。 */
export function deleteAccount(ref) {
  if (!/^CLINE_ACCOUNT/.test(String(ref))) throw new Error('只能删除本软件写入的 Cline 账号')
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

/* ------------------------------------------------------------ 设备码登录 */

const pending = new Map()

/**
 * 第一步：要设备码。
 * @returns {Promise<{state:string, userCode:string, url:string, expiresIn:number, interval:number}>}
 */
export async function beginLogin() {
  const r = await fetch(`${WORKOS_BASE}/user_management/authorize/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: WORKOS_CLIENT_ID }).toString(),
    signal: AbortSignal.timeout(30000),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(`Cline 设备码授权失败（HTTP ${r.status}）${j?.error_description ? '：' + j.error_description : ''}`)
  const deviceCode = String(j.device_code || '')
  const userCode = String(j.user_code || '')
  const verificationUri = String(j.verification_uri || '')
  if (!deviceCode || !userCode || !verificationUri) throw new Error('Cline 设备码响应缺少必要字段')
  const state = randomBytes(8).toString('hex')
  const interval = Math.max(2, Number(j.interval) || 5)
  pending.set(state, {
    deviceCode,
    at: Date.now(),
    expiresAt: Date.now() + (Number(j.expires_in) || 600) * 1000,
    interval,
  })
  return {
    state,
    userCode,
    url: String(j.verification_uri_complete || verificationUri),
    expiresIn: Number(j.expires_in) || 600,
    interval,
  }
}

/**
 * 第二步：轮询是否登录完成。
 * @returns {Promise<{status:'pending'|'ok', account?:object}>}
 */
export async function pollLogin(state) {
  const p = pending.get(state)
  if (!p) throw new Error('这次登录已经失效了，重新点「添加账号」')
  if (Date.now() > p.expiresAt) {
    pending.delete(state)
    throw new Error('设备码过期了，重新点「添加账号」')
  }
  const r = await fetch(`${WORKOS_BASE}/user_management/authenticate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: p.deviceCode,
      client_id: WORKOS_CLIENT_ID,
    }).toString(),
    signal: AbortSignal.timeout(30000),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = String(j?.error || '')
    if (err === 'authorization_pending' || err === 'slow_down' || r.status === 400) return { status: 'pending' }
    throw new Error(`Cline 登录轮询失败（HTTP ${r.status}）${j?.error_description ? '：' + j.error_description : ''}`)
  }
  const accessToken = String(j.access_token || '')
  if (!accessToken) return { status: 'pending' }
  pending.delete(state)
  const refreshToken = String(j.refresh_token || '')
  const expireTime = Date.now() + (Number(j.expires_in) || 3600) * 1000
  const who = await whoAmI(accessToken)
  const saved = saveAccount({
    accessToken,
    refreshToken,
    expireTime,
    accountId: who.accountId,
    email: who.email,
    nickname: who.nickname,
  })
  return { status: 'ok', account: { ref: saved.ref, accountId: who.accountId, email: who.email, nickname: who.nickname } }
}

/** 用 token 问一下这是谁（拿 account_id / email）。 */
async function whoAmI(accessToken) {
  const out = { accountId: '', email: '', nickname: '' }
  try {
    const r = await fetch(`${API_BASE}/api/v1/users/me`, { headers: authHeaders(accessToken), signal: AbortSignal.timeout(20000) })
    if (r.ok) {
      const j = await r.json().catch(() => null)
      const d = j?.data ?? j ?? {}
      out.accountId = String(d.id || d.userId || d.user_id || '')
      out.email = String(d.email || '')
      out.nickname = String(d.name || d.nickname || d.email || '')
    }
  } catch {
    /* 拿不到就留空，账号照样能存 */
  }
  return out
}

export function forgetLogin(state) {
  pending.delete(state)
}
