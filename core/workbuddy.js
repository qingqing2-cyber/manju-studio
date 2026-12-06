/**
 * WorkBuddy 两个供应商的接入层（国内版 workbuddy / 国际版 workbuddy-global）。
 *
 * 协议来自本机 dsh-workbuddy-connect 插件的实测实现，这里只保留漫剧工坊需要
 * 的三件事：对话（SSE）、余额（billing）、账号（读/写 credentials.yaml + 设备码登录）。
 *
 * 账号来源两处，按 uid 去重：
 *   1. ~/.dsh/.credentials.yaml 的 refs 下（前缀 BUDDY_ACCOUNT / WORKBUDDY_ACCOUNT）—— 我们可增可删
 *   2. 插件自带的 .workbuddy-auth.json / .workbuddy-ai-auth.json —— 只读，标注「插件自带」
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { pythonCandidates } from './local-paths.js'

const HOME = homedir()
import { credFile, ensureCredDir, writeCredFileSync } from './cred-path.js'
const PLUGIN_DIR = join(HOME, '.dsh', 'profiles', 'desktop', '.dsh-workbuddy-connect')

const UA_CLI = 'CLI/2.63.2 CodeBuddy/2.63.2'
const CLIENT_VERSION = '2.63.2'
const IDE_NAME = 'WorkBuddy'

export const WB_REGIONS = {
  cn: {
    id: 'workbuddy',
    label: 'WorkBuddy（国内版）',
    prefix: 'BUDDY_ACCOUNT',
    chatBase: 'https://copilot.tencent.com',
    billingBase: 'https://www.codebuddy.cn',
    billingPath: '/v2/billing/meter/get-user-resource',
    loginBase: 'https://copilot.tencent.com',
    origin: 'https://www.codebuddy.cn',
    lang: 'zh-CN',
    authFile: '.workbuddy-auth.json',
    defaultModel: 'deepseek-v4.1-flash',
  },
  global: {
    id: 'workbuddy-global',
    label: 'WorkBuddy AI（国际版）',
    prefix: 'WORKBUDDY_ACCOUNT',
    chatBase: 'https://www.workbuddy.ai',
    billingBase: 'https://www.workbuddy.ai',
    billingPath: '/billing/meter/get-user-resource',
    loginBase: 'https://www.workbuddy.ai',
    origin: 'https://www.workbuddy.ai',
    lang: 'en-US',
    authFile: '.workbuddy-ai-auth.json',
    defaultModel: 'deepseek-v4.1-flash-sg',
  },
}

const m = (id, name, img, free) => ({ id, name, img, free: Boolean(free) })

export const WB_MODELS = {
  cn: [
    m('auto', 'Auto', true),
    m('hy4free', 'Hy4', true, true),
    m('hy4std', 'Hy4', true),
    m('hy3', 'Hy3', true, true),
    m('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', true),
    m('glm-5.3', 'GLM-5.3', true),
    m('glm-5.3-flash', 'GLM-5.3-Flash', true),
    m('glm-5.2', 'GLM-5.2', true),
    m('kimi-k3.1-pro', 'Kimi-K3.1-Pro', true),
    m('kimi-k3-1', 'Kimi-K3', true),
    m('kimi-k2.8-preview', 'Kimi-K2.8-Preview', true),
    m('space-bunny', 'Space-Bunny', true),
    m('minimax-m3.1-flash', 'MiniMax-M3.1-Flash', true),
    m('deepseek-v4-pro', 'DeepSeek-V4-Pro', true),
    m('step-5-preview', 'Step-5-Preview', true),
    m('mimo-v2.6-pro', 'Xiaomi MiMo-V2.6-Pro', true),
  ],
  global: [
    m('default-model', 'Auto', true),
    m('fast-model', 'Fast', true),
    m('balanced-model', 'Balanced', true),
    m('primary-model', 'Primary', true),
    m('hy4-preview', 'Hy4 Preview', true),
    m('hy3', 'Hy3', true, true),
    m('deepseek-v4.1-flash', 'Deepseek-V4.1-Flash', true, true),
    m('deepseek-v4.1-flash-sg', 'Deepseek-V4.1-Flash', true),
    m('gpt-6-astra', 'GPT-6-Astra', true),
    m('gpt-6.1-sol', 'GPT-6.1-Sol', true),
    m('gpt-6-sol', 'GPT-6-Sol', true),
    m('gpt-6-luna', 'GPT-6-Luna', true),
    m('gpt-5.6-sol', 'GPT-5.6-Sol', true),
    m('gpt-5.6-terra', 'GPT-5.6-Terra', true),
    m('gpt-5.6-luna', 'GPT-5.6-Luna', true),
    m('gpt-5.5', 'GPT-5.5', true),
    m('gpt-5.4', 'GPT-5.4', true),
    m('grok-4.7', 'Grok-4.7', true),
    m('gemini-3.8-flash', 'Gemini-3.8-Flash', true),
    m('glm-5.3-flash', 'GLM-5.3-Flash', true),
    m('glm-5.3', 'GLM-5.3', true),
    m('glm-5.2', 'GLM-5.2', true),
    m('minimax-m3.1-flash', 'MiniMax-M3.1-Flash', true),
    m('kimi-k3.1-pro', 'Kimi-K3.1-Pro', true),
    m('kimi-k3.1-pro-highspeed', 'Kimi-K3.1-Pro-Highspeed', true),
    m('kimi-k3', 'Kimi-K3', true),
  ],
}

/** 能看图的模型（进剪辑通道）。 */
// 每个模型「会不会思考 / 能不能关」的声明，来自 WorkBuddy 插件自带的目录。
// s=支持思考 o=只能思考（关不掉） d=可以关。上游只认 reasoning_effort:"off"，
// 而且只有 d=true 的模型接受这个值，别的模型传了会 11133/400。
export const WB_REASONING = {
  'cn': {
    'auto': {
      's': true,
      'o': true,
      'd': false
    },
    'hy4-preview': {
      's': true,
      'o': true,
      'd': false
    },
    'hy3': {
      's': true,
      'o': true,
      'd': false
    },
    'hy3-x': {
      's': true,
      'o': true,
      'd': false
    },
    'deepseek-v4.1-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5.3': {
      's': true,
      'o': true,
      'd': true
    },
    'glm-5.3-flash': {
      's': true,
      'o': true,
      'd': true
    },
    'glm-5.2': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5.1': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5v-turbo': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k3-1': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k2.8-preview': {
      's': true,
      'o': true,
      'd': true
    },
    'kimi-k2.7': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k2.6': {
      's': true,
      'o': true,
      'd': false
    },
    'minimax-m3': {
      's': true,
      'o': true,
      'd': false
    },
    'deepseek-v4-pro': {
      's': true,
      'o': true,
      'd': false
    }
  },
  'global': {
    'default-model': {
      's': false,
      'o': false,
      'd': true
    },
    'fast-model': {
      's': true,
      'o': true,
      'd': false
    },
    'balanced-model': {
      's': true,
      'o': true,
      'd': false
    },
    'primary-model': {
      's': true,
      'o': true,
      'd': false
    },
    'hy4-preview': {
      's': true,
      'o': true,
      'd': false
    },
    'hy3': {
      's': true,
      'o': true,
      'd': false
    },
    'step-5-preview': {
      's': true,
      'o': true,
      'd': false
    },
    'deepseek-v4.1-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'deepseek-v4.1-flash-sg': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-6-astra': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-6.1-sol': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-6-sol': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-6-luna': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-5.6-sol': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-5.6-terra': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-5.6-luna': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-5.5': {
      's': true,
      'o': true,
      'd': false
    },
    'gpt-5.4': {
      's': true,
      'o': true,
      'd': false
    },
    'grok-4.7': {
      's': true,
      'o': true,
      'd': false
    },
    'gemini-3.8-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'gemini-3.5-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5.3-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5.3': {
      's': true,
      'o': true,
      'd': false
    },
    'glm-5.2': {
      's': true,
      'o': true,
      'd': false
    },
    'minimax-m3.1-flash': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k3': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k2.6': {
      's': true,
      'o': true,
      'd': false
    },
    'kimi-k2.8-preview': {
      's': true,
      'o': true,
      'd': false
    }
  }
}

/*
 * 2026-12-06 审计：原来这里有一个 visionModels()，把 WB_MODELS 里 img:true 的挑出来。
 * 它唯一的使用者是 main.js 的 wb:visionModels 通道，而那个通道从没被 preload 暴露过，
 * 渲染层根本调不到 —— 等于两段永远不执行的代码。一起删掉；要「只看能看图的模型」，
 * 直接筛 wb:models 返回的 img 字段即可。
 */

const hexId = () => randomBytes(16).toString('hex')
const uuid = () => {
  const h = randomBytes(16).toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}
const stableId = (uid, purpose) => {
  const h = createHash('sha256').update(`wb2a:${purpose}:${uid}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

function commonHeaders(acc, region) {
  const R = WB_REGIONS[region]
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': R.origin,
    'Referer': `${R.origin}/`,
    'User-Agent': UA_CLI,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': R.lang,
    ...(acc.enterpriseId ? { 'X-Enterprise-Id': acc.enterpriseId, 'X-Tenant-Id': acc.enterpriseId } : {}),
    ...(acc.uid ? { 'X-Machine-ID': stableId(acc.uid, 'machine'), 'X-Session-ID': stableId(acc.uid, 'session') } : {}),
    'Authorization': `Bearer ${acc.accessToken}`,
    ...(acc.uid ? { 'X-User-Id': acc.uid } : {}),
    ...(acc.domain ? { 'X-Domain': acc.domain } : {}),
    'X-IDE-Name': IDE_NAME,
    'X-IDE-Type': IDE_NAME,
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
  }
}

function chatHeaders(acc, region) {
  const R = WB_REGIONS[region]
  const g = region === 'global'
  return {
    ...commonHeaders(acc, region),
    'Accept': 'application/json, text/event-stream',
    'X-No-Enterprise-Id': '1',
    ...(g ? { 'X-Agent-Type': 'main' } : {}),
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Conversation-Message-ID': hexId(),
    'X-Request-ID': hexId(),
    'X-Conversation-Request-ID': hexId(),
    'X-Root-Request-ID': hexId(),
    'X-Conversation-ID': uuid(),
  }
}

/** 把上游错误体翻译成人话。 */
function upstreamError(status, body) {
  let code = 0
  let msg = ''
  try {
    const j = JSON.parse(body)
    code = j?.code ?? j?.error?.data?.code ?? 0
    msg = j?.msg ?? j?.error?.data?.msg ?? j?.message ?? ''
  } catch {
    msg = String(body || '').slice(0, 200)
  }
  const e = new Error(`WorkBuddy：${msg || `HTTP ${status}`}`)
  e.status = status
  e.upstreamCode = code
  if (code === 14018 || /额度已用尽|purchase|加量包/i.test(msg)) {
    e.code = 'QUOTA_EXHAUSTED'
  }
  // 这个号本身用不了（令牌失效 / 账号被停 / 请求非法多半也是号的问题）→ 换下一个号，
  // 别把整条链路卡死在一个坏账号上。
  // 模型本身对这类账号不开放（免费账号看不到 GPT / Gemini 那些）→ 换号也没用，换模型才行。
  if (/not allowed for user type|not available for your|无权限使用该模型/i.test(msg)) {
    e.modelBlocked = true
  } else if (status === 401 || status === 403 || code === 11140 || code === 11128 || code === 11101) {
    e.accountBad = true
  }
  return e
}

/**
 * 一次对话。上游只接受 SSE，所以这里必须流式读。
 * @returns {Promise<{text: string, model: string, raw: object}>}
 */
export async function chat({ account, region, model, messages, maxTokens = 4096, temperature, signal, extra, reasoningOff }) {
  const R = WB_REGIONS[region]
  const msgs = Array.isArray(messages) ? [...messages] : []
  // 国际版网关要求首条必须是 system，否则 400 / 11128。
  if (!msgs.length || msgs[0]?.role !== 'system') {
    msgs.unshift({ role: 'system', content: 'You are a helpful assistant.' })
  }
  const body = {
    model: model || R.defaultModel,
    messages: msgs,
    stream: true,
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    ...(typeof temperature === 'number' ? { temperature } : {}),
    // 调用方可以塞额外字段（比如「别思考」的开关）；上游不认就会 400，所以只由实测通过的通道传。
    ...(extra || {}),
    // 「别思考」：只有目录里声明 canDisableThinking 的模型才认这个值，别的一律不传。
    ...(reasoningOff && WB_REASONING[region]?.[body.model]?.d ? { reasoning_effort: 'off' } : {}),
  }
  const res = await fetch(`${R.chatBase}/v2/chat/completions`, {
    method: 'POST',
    headers: chatHeaders(account, region),
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(180000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw upstreamError(res.status, text)
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let out = ''
  let reason = ''
  let usage = null
  const finish = (text) => {
    const t = String(text || '').trim()
    if (!t) {
      // 上游有时 200 但正文全空 —— 多半是 token 全花在思考上了（hy4free 这类推理模型很常见）。
      // 这里必须报错，不能把空串当成成功往上递，否则上层会当成「模型没说话」继续往下跑。
      const used = usage?.completion_tokens ?? 0
      throw new Error(
        `WorkBuddy：模型没返回正文（这次输出用了 ${used} token，可能全花在思考上）。把 maxTokens 调大再试，或换个模型。`
      )
    }
    return { text: t, model: body.model, reasoning: reason.trim(), raw: { usage } }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') return finish(out)
      try {
        const j = JSON.parse(payload)
        const d = j?.choices?.[0]?.delta
        if (d?.content) out += d.content
        if (d?.reasoning_content) reason += d.reasoning_content
        if (j?.usage) usage = j.usage
      } catch {
        /* 半包/心跳，跳过 */
      }
    }
  }
  return finish(out)
}


/** 余额：返回 {remain, size, cycleEnd, packages}。 */
export async function quota(account, region) {
  const R = WB_REGIONS[region]
  const pad = n => String(n).padStart(2, '0')
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const now = new Date()
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: fmt(now),
    PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 365 * 24 * 3600 * 1000)),
  })
  const paths = region === 'global' ? [R.billingPath, '/v2/billing/meter/get-user-resource'] : [R.billingPath]
  let last = 0
  let lastText = ''
  for (const p of paths) {
    const res = await fetch(`${R.billingBase}${p}`, {
      method: 'POST',
      headers: commonHeaders(account, region),
      body,
      signal: AbortSignal.timeout(30000),
    })
    last = res.status
    if (!res.ok) {
      lastText = await res.text().catch(() => '')
      if (res.status === 404 || res.status === 405) continue
      throw upstreamError(res.status, lastText)
    }
    const j = await res.json()
    const d = j?.data?.Response?.Data ?? j?.data ?? {}
    const rows = Array.isArray(d?.Accounts) ? d.Accounts : []
    const num = (v, fb) => {
      const n = Number(v)
      return Number.isFinite(n) ? n : fb
    }
    let remain = 0
    let size = 0
    let cycleEnd = ''
    const packages = []
    for (const a of rows) {
      const r = num(a.CycleCapacityRemainPrecise, num(a.CycleCapacityRemain, num(a.CapacityRemain, 0)))
      const s = num(a.CycleCapacitySizePrecise, num(a.CycleCapacitySize, num(a.CapacitySize, 0)))
      remain += r
      size += s
      if (!cycleEnd && a.CycleEndTime) cycleEnd = a.CycleEndTime
      packages.push({ name: a.PackageName || 'package', remain: r, size: s, cycleEnd: a.CycleEndTime || '', type: a.CapacityType ?? null, start: a.PackageStartTime || a.CycleStartTime || '', end: a.PackageEndTime || '' })
    }
    return { remain: Math.round(remain * 100) / 100, size: Math.round(size * 100) / 100, cycleEnd, packages }
  }
  throw upstreamError(last, lastText || 'billing endpoint failed')
}

/* ------------------------------------------------------------ 账号读取 */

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

/** 读 credentials.yaml 里两个前缀的账号记录。 */
export function readYamlAccounts() {
  if (!existsSync(credFile())) return {}
  const py = pyWithYaml()
  if (!py.exe) return {}
  const posix = credFile().split(String.fromCharCode(92)).join('/')
  const code = [
    'import yaml, json, sys, io',
    'sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")',
    `d = yaml.safe_load(open(r'${posix}', encoding='utf-8'))`,
    "refs = d.get('refs', {})",
    'out = {}',
    'for k, v in refs.items():',
    '    if "BUDDY_ACCOUNT" not in k and "WORKBUDDY_ACCOUNT" not in k: continue',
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

function readPluginAccount(region) {
  const f = join(PLUGIN_DIR, WB_REGIONS[region].authFile)
  if (!existsSync(f)) return null
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const a = j.auth ?? j
    const acc = j.account ?? {}
    if (!a.accessToken) return null
    const raw = Number(a.expiresAt ?? 0)
    return {
      ref: `plugin:${region}`,
      region,
      uid: acc.uid ?? '',
      nickname: acc.nickname ?? '',
      domain: a.domain ?? '',
      enterpriseId: acc.enterpriseId ?? '',
      accessToken: a.accessToken,
      refreshToken: a.refreshToken ?? '',
      expiresAt: raw > 1e12 ? raw : raw * 1000,
      source: 'plugin',
    }
  } catch {
    return null
  }
}

/** 合并两处账号，按 uid 去重（yaml 优先）。 */
export function listAccounts() {
  const yaml = readYamlAccounts()
  const out = []
  const seen = new Set()
  for (const [ref, r] of Object.entries(yaml)) {
    const region = ref.startsWith('WORKBUDDY_ACCOUNT') ? 'global' : 'cn'
    const acc = {
      ref,
      region,
      uid: r.user_id ?? '',
      nickname: r.nickname ?? '',
      domain: r.domain ?? '',
      enterpriseId: r.enterprise_id ?? '',
      accessToken: r.access_token ?? '',
      refreshToken: r.refresh_token ?? '',
      expiresAt: Number(r.expires_at ?? 0),
      source: 'yaml',
    }
    if (acc.uid) seen.add(acc.uid)
    out.push(acc)
  }
  for (const region of ['cn', 'global']) {
    const p = readPluginAccount(region)
    if (p && !seen.has(p.uid)) out.push(p)
  }
  return out
}

export function accountsOf(region) {
  return listAccounts().filter(a => a.region === region)
}

/* ------------------------------------------------------------ 账号增删 */

function backupCred() {
  try {
    const bak = `${credFile()}.bak-workbuddy-${Date.now()}`
    copyFileSync(credFile(), bak)
    return bak
  } catch {
    return ''
  }
}

/** 往 credentials.yaml 的 refs 下追加一条账号记录。 */
export function saveAccount({ region, accessToken, refreshToken, expiresAt, domain, uid, nickname, enterpriseId }) {
  const R = WB_REGIONS[region]
  if (!R) throw new Error('未知的 WorkBuddy 区域')
  if (!accessToken) throw new Error('没有拿到 access_token，登录没完成')
  const key = `${R.prefix}_${randomBytes(4).toString('hex').toUpperCase()}`
  const record = {
    access_token: accessToken,
    refresh_token: refreshToken || '',
    expires_at: Number(expiresAt || 0),
    refresh_expires_at: Number(expiresAt || 0),
    token_type: 'Bearer',
    scope: 'openid profile offline_access email',
    domain: domain || (region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
    user_id: uid || '',
    nickname: nickname || '',
    enterprise_id: enterpriseId || '',
    account_type: 'personal',
  }
  const line = `  ${key}: '${JSON.stringify(record).replace(/'/g, "''")}'`
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(nl)
  const i = lines.findIndex(l => /^refs:\s*$/.test(l))
  if (i < 0) throw new Error('credentials.yaml 里找不到 refs: 段，没法写入')
  lines.splice(i + 1, 0, line)
  backupCred()
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { ref: key, region }
}

/** 把插件自带的账号复制一份到本软件自己的凭据文件，之后就能独立保存、删除。 */
export function importAccount(region, uid) {
  const p = readPluginAccount(region)
  if (!p) throw new Error('插件的登录文件里没有这个账号')
  const want = String(uid || '').trim()
  if (want && p.uid && p.uid !== want) throw new Error('插件的登录文件已经变了，这个账号不在了')
  for (const [ref, r] of Object.entries(readYamlAccounts())) {
    if (p.uid && String(r.user_id || '') === p.uid) return { ref, region, already: true }
  }
  const r = saveAccount({
    region,
    accessToken: p.accessToken,
    refreshToken: p.refreshToken,
    expiresAt: p.expiresAt,
    domain: p.domain,
    uid: p.uid,
    nickname: p.nickname,
    enterpriseId: p.enterpriseId,
  })
  return { ref: r.ref, region, already: false }
}

/** 从 credentials.yaml 删掉一条账号记录（只允许删我们自己写的）。 */
export function deleteAccount(ref) {
  if (!/^(BUDDY_ACCOUNT|WORKBUDDY_ACCOUNT)_/.test(String(ref))) {
    throw new Error('插件自带的账号不能直接删 —— 先点「导入」复制一份到本软件，再删那份')
  }
  const text = readFileSync(credFile(), 'utf8')
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(nl)
  const i = lines.findIndex(l => l.startsWith(`  ${ref}:`))
  if (i < 0) throw new Error('这条账号已经不在了')
  lines.splice(i, 1)
  backupCred()
  ensureCredDir()
  writeCredFileSync(lines.join(nl), 'utf8')
  return { removed: ref }
}

/* ------------------------------------------------------------ 设备码登录 */

/** 极简 cookie jar：登录轮询要带上首包种下的 cookie。 */
export class CookieJar {
  constructor() {
    this.map = new Map()
  }
  absorb(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const c of list) {
      const [pair] = String(c).split(';')
      const eq = pair.indexOf('=')
      if (eq > 0) this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
  header() {
    if (!this.map.size) return ''
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }
}

const jars = new Map()

function loginHeaders(region, jar) {
  const R = WB_REGIONS[region]
  const cookie = jar?.header()
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': R.origin,
    'Referer': `${R.origin}/`,
    'User-Agent': UA_CLI,
    ...(cookie ? { 'Cookie': cookie } : {}),
  }
}

/** 发起一次登录：拿到用户要在浏览器里打开的 authUrl。 */
export async function beginLogin(region) {
  const R = WB_REGIONS[region]
  if (!R) throw new Error('未知的 WorkBuddy 区域')
  const jar = new CookieJar()
  const res = await fetch(`${R.loginBase}/v2/plugin/auth/state?platform=CLI`, {
    method: 'POST',
    headers: loginHeaders(region, jar),
    body: '{}',
    signal: AbortSignal.timeout(30000),
  })
  jar.absorb(res)
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw upstreamError(res.status, text)
  }
  if (!res.ok || (j.code ?? 0) !== 0) throw upstreamError(res.status, text)
  const state = j?.data?.state
  const authUrl = j?.data?.authUrl
  if (!state || !authUrl) throw new Error('WorkBuddy 登录：服务端没给 state 或 authUrl')
  jars.set(state, jar)
  return { state, authUrl, region }
}

/** 轮询一次。返回 {status:'pending'} 或 {status:'complete', tokens, account}。 */
export async function pollLogin(region, state) {
  const R = WB_REGIONS[region]
  if (!R) throw new Error('未知的 WorkBuddy 区域')
  const jar = jars.get(state)
  const res = await fetch(`${R.loginBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    method: 'GET',
    headers: loginHeaders(region, jar),
    signal: AbortSignal.timeout(30000),
  })
  jar?.absorb(res)
  if (res.status >= 500) throw new Error(`WorkBuddy 登录：令牌端点 HTTP ${res.status}`)
  if (res.status >= 400) return { status: 'pending' }
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch {
    return { status: 'pending' }
  }
  if ((j.code ?? 0) === 11217) return { status: 'pending' }
  if ((j.code ?? 0) !== 0) return { status: 'pending' }
  const d = j.data ?? {}
  if (!d.accessToken) return { status: 'pending' }
  const tokens = {
    accessToken: d.accessToken,
    refreshToken: d.refreshToken ?? '',
    expiresInSec: Number(d.expiresIn ?? 0),
    domain: d.domain ?? '',
  }
  let account = { uid: '', nickname: '', enterpriseId: '' }
  try {
    const r2 = await fetch(`${R.loginBase}/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
      method: 'GET',
      headers: { ...loginHeaders(region, jar), 'Authorization': `Bearer ${tokens.accessToken}` },
      signal: AbortSignal.timeout(30000),
    })
    jar?.absorb(r2)
    if (r2.ok) {
      const j2 = await r2.json()
      const d2 = j2.data ?? {}
      account = { uid: d2.uid ?? '', nickname: d2.nickname ?? '', enterpriseId: d2.enterpriseId ?? '' }
    }
  } catch {
    /* 身份只是锦上添花，拿不到不影响账号可用 */
  }
  jars.delete(state)
  return { status: 'complete', tokens, account }
}

export function forgetLogin(state) {
  jars.delete(state)
}
