/**
 * 思考强度（reasoning effort）—— 照抄 DSH 的模式：模型自带能力表，不靠猜通道。
 *
 * ── DSH 怎么做 ────────────────────────────────────────────────
 * DSH 导入一个模型时，pi-ai 目录里每条模型自带三样东西：
 *   ① reasoning: true/false              这个模型思不思考
 *   ② thinkingLevelMap: {档:线值}         档位→发给 API 的字符串；null=不支持
 *   ③ compat.thinkingFormat + .supportsReasoningEffort
 *                                         这一档该塞进哪个字段
 * 下拉档位来自 getSupportedThinkingLevels()（dsh-llm-pi-ai/lib/index.js:780）：
 *   reasoning 模型 → off/minimal/low/medium/high 默认都算支持，
 *                    xhigh/max 要 map 里显式非 null 才算（DSH 的默认不对称）。
 * 所以「一导入就出现档位」——是模型条目自己带的，不是测出来的。
 *
 * 我们照抄这条链路：core/model-efforts.json 由 tools/gen-model-efforts.mjs
 * 从同一份 pi-ai 目录生成，每条 {r,l,w,f,e,a}：
 *   r reasoning / l 档位 / w 线值 / f thinkingFormat / e supportsEffort / a api
 *
 * ── 优先级 ────────────────────────────────────────────────────
 *   ① config.modelTraits[通道|模型].efforts   本机实测（core/effort-probe.js 写）
 *   ② model-efforts.json                      DSH 目录（装了就有）
 *   ③ SUPPORT                                 通道名兜底（目录查不到时）
 *   ④ ['default']                             什么都不塞，最安全
 *
 * ── 发什么字段 ────────────────────────────────────────────────
 * 抄 pi-ai/dist/api/openai-completions.js:619-721 的 thinkingFormat 分派：
 *   zai      thinking:{type:'enabled'|'disabled'} + reasoning_effort
 *   deepseek thinking:{type:'enabled'|'disabled'} + reasoning_effort
 *   qwen     enable_thinking + reasoning_effort
 *   openrouter / ant-ling   reasoning:{effort}
 *   together reasoning:{enabled} + reasoning_effort
 *   string-thinking  thinking:<线值>
 *   openai / 空       reasoning_effort（标准 OpenAI 兼容）
 * 目录查不到 thinkingFormat 时，才退回按 providerId 猜（老的 switch）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 下拉里的选项。顺序 = 从「不想」到「想最深」。 */
export const EFFORTS = [
  { id: 'default', label: '默认（跟随模型）' },
  { id: 'none', label: '关 · 不思考' },
  { id: 'low', label: '低 · 想一下' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'max', label: '最高 · 想到底' },
]

/**
 * 通道名兜底表 —— 只在目录查不到这个模型时用。
 * 'default' 永远可用（什么都不塞）。
 */
export const SUPPORT = {
  zhipu: ['default', 'none', 'low', 'high', 'max'],
  deepseek: ['default', 'none', 'low', 'medium', 'high', 'max'],
  qwen: ['default', 'none', 'low', 'medium', 'high'],
  ark: ['default', 'none', 'low', 'medium', 'high'],
  openai: ['default', 'none', 'low', 'medium', 'high'],
  magpie: ['default', 'none', 'low', 'medium', 'high', 'max'],
  openrouter: ['default', 'none', 'low', 'medium', 'high'],
  'workbuddy-acct': ['default', 'none'],
  'workbuddy-global-acct': ['default', 'none'],
}

/* ────────────────────── ② DSH 模型目录 ────────────────────── */

const CATALOG = (() => {
  try {
    const raw = fs.readFileSync(path.join(HERE, 'model-efforts.json'), 'utf8')
    const j = JSON.parse(raw)
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
})()

/* ────────────────────── ⓪ DSH 手写声明 ────────────────────── */

/**
 * DSH 的 settings.yaml 里每个模型可以手写 reasoningEfforts。
 * dsh-llm-pi-ai 的 resolveModelReasoning（lib/index.js:594）：
 *   entry.reasoningEfforts 一旦声明，就**优先于** pi-ai 目录的 base。
 *
 * group/group、tencent-cloud/hy4 这些网关私有 id 目录里根本没有，
 * 全靠这层声明才出现档位 —— 这就是「DSH 一导入就有档位」的另一半真相，
 * 之前只抄了 pi-ai 目录，漏了这一层。
 *
 * 固化的是本机 <DSH_HOME>/settings.yaml 的 64 条声明。
 */
const DECLARED = (() => {
  try {
    const raw = fs.readFileSync(path.join(HERE, 'dsh-declared.json'), 'utf8')
    const j = JSON.parse(raw)
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
})()

/** DSH 档位名 → 我们的档位 id。我们没有 minimal/xhigh，就近并。 */
const DSH_LEVEL = { off: 'none', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'max', max: 'max' }

/** 精确查声明（不归一化：group/group 这种 id 归一化会撞车）。 */
function declaredEntry(model) {
  const raw = String(model || '').trim()
  if (!raw) return null
  if (Object.prototype.hasOwnProperty.call(DECLARED, raw)) return DECLARED[raw]
  const low = raw.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(DECLARED, low)) return DECLARED[low]
  return null
}

/** 声明里这个模型认哪几档（含 default）。查不到返回 null。 */
function declaredEfforts(model) {
  const e = declaredEntry(model)
  if (!e) return null
  const ids = ['default']
  for (const [k, v] of Object.entries(e)) {
    if (v === null || v === undefined) continue // DSH 用 null 表示这一档不支持
    const id = DSH_LEVEL[k]
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids.length > 1 ? ids : null
}

/** 声明里这一档的线值（发给 API 的字符串）。 */
function declaredWireOf(model, effort) {
  const e = declaredEntry(model)
  if (!e) return null
  for (const [k, v] of Object.entries(e)) {
    if (DSH_LEVEL[k] !== effort || v === null || v === undefined) continue
    return typeof v === 'string' && v ? v : effort
  }
  return null
}

/** 归一化：必须和 tools/gen-model-efforts.mjs 的 normId 完全一致。 */
function normModelId(id) {
  let s = String(id || '').toLowerCase().trim()
  if (!s) return ''
  const slash = s.indexOf('/')
  if (slash > 0 && !s.slice(0, slash).includes('.')) s = s.slice(slash + 1)
  s = s.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  s = s.replace(/-\d{6}$/, '')
  s = s.replace(/-\d{4}$/, '')
  return s
}

/** 目录里这个模型的条目（精确 → 小写 → 归一化）。 */
export function catalogEntry(model) {
  const raw = String(model || '').trim()
  if (!raw) return null
  if (Object.prototype.hasOwnProperty.call(CATALOG, raw)) return CATALOG[raw]
  const low = raw.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(CATALOG, low)) return CATALOG[low]
  const n = normModelId(low)
  if (n && Object.prototype.hasOwnProperty.call(CATALOG, n)) return CATALOG[n]
  return null
}

/** 目录里这个模型认哪几档（含 default）。查不到返回 null。 */
function catalogEfforts(model) {
  const e = catalogEntry(model)
  if (!e || !Array.isArray(e.l)) return null
  return ['default', ...e.l]
}

/**
 * 目录查不到时，按模型名猜一档能力。
 *
 * 为什么要猜：DSH 的模型列表**就是从目录来的**，所以它天然 100% 命中。
 * 我们让用户填的各家 API 原始模型名（qwen-max / glm-4v / ernie-5.0…）
 * pi-ai 目录只收了一半。这些模型大多确实有思考档，只给 default 太亏。
 *
 * 只按名字给「有没有 + 关不关」这类保守结论，不吹具体档位细节 ——
 * 猜错了最坏是该模型忽略这个参数（OpenAI 兼容通道普遍如此），
 * 且在「模型名 → 目录」命中后立刻被覆盖。
 */
function guessEfforts(model) {
  const s = String(model || '').toLowerCase()
  if (!s) return null
  // 明确不思考的模型家族（纯视觉 / 翻译 / 嵌入 / 老款 / 明确标 non-reasoning）
  if (/non[-_]?reasoning|non[-_]?thinking|-vl[-_]|vision|embedding|tts|whisper|image|flash[-_]?lite|translation|hy[-_]?mt|judge|role[-_]?latest/.test(s)) {
    return ['default', 'none']
  }
  // 已知会思考的家族：给全套，让用户自己选/实测。
  // 覆盖 pi-ai 目录没收全的国内厂商新版命名（qwen-max / ernie-5 / hunyuan-a13b…）。
  if (/(gpt-5|o[134]-|kimi|glm|deepseek|qwen|qwq|r1|claude|gemini|grok|ernie|minimax[-_]?m|step[-_]?[35]|doubao|nemotron|hy[-_]?a\d|hunyuan[-_]?a\d|spark[-_]?x|think|reasoning|reasoner|lfm[-_]?3|solar[-_]?mini)/.test(s)) {
    return ['default', 'none', 'low', 'medium', 'high', 'max']
  }
  return null
}

/* ────────────────────── ① 本机实测 ────────────────────── */

function measuredEfforts(providerId, model) {
  if (!providerId || !model) return null
  let cfg
  try { cfg = loadConfig() } catch { return null }
  const t = cfg?.modelTraits?.[`${providerId}|${model}`]
  if (!t || !t.efforts || typeof t.efforts !== 'object') return null
  const ids = Object.keys(t.efforts).filter((k) => t.efforts[k] === 'ok')
  return ['default', ...ids.filter((id) => id !== 'default')]
}

/* ────────────────────── 对外：能选哪几档 ────────────────────── */

export function effortsFor(providerId, model) {
  const list = measuredEfforts(providerId, model)
    || declaredEfforts(model)               // DSH settings.yaml 手写声明（比目录还优先）
    || catalogEfforts(model)
    || guessEfforts(model)
    || SUPPORT[providerId]
    || ['default']
  return EFFORTS.filter((e) => list.includes(e.id))
}

export function supportsEffort(providerId, effort, model) {
  if (!effort || effort === 'default') return true
  const measured = measuredEfforts(providerId, model)
  if (measured) return measured.includes(effort)
  const declared = declaredEfforts(model)
  if (declared) return declared.includes(effort)
  const cat = catalogEfforts(model)
  if (cat) return cat.includes(effort)
  const guess = guessEfforts(model)
  if (guess) return guess.includes(effort)
  return (SUPPORT[providerId] || []).includes(effort)
}

export function hasMeasured(providerId, model) {
  return Boolean(measuredEfforts(providerId, model))
}

export function hasCatalog(model) {
  return Boolean(catalogEfforts(model))
}

export function measuredMap() {
  let cfg
  try { cfg = loadConfig() } catch { return {} }
  const traits = cfg?.modelTraits
  if (!traits || typeof traits !== 'object') return {}
  const out = {}
  for (const [key, t] of Object.entries(traits)) {
    if (!t?.efforts || typeof t.efforts !== 'object') continue
    const ids = Object.keys(t.efforts).filter((k) => t.efforts[k] === 'ok')
    out[key] = ['default', ...ids.filter((id) => id !== 'default')]
  }
  return out
}

/**
 * 目录 + 按名字猜的结果，压成界面能用的形状。
 *
 * 前端下拉读的就是这张表。只发目录会让那一半没被 pi-ai 收录的模型
 * （qwen-max / glm-4v / ernie-5.0…）只有 default —— 明明 DSH 里它们
 * 都有档位。把猜层也吐出来，前端不用懂任何能力表。
 *
 * 返回 {模型名: ['default',...]}，键是配置里出现的真实模型名，
 * 这样前端 normModelForCatalog 之前就能精确命中。
 */
export function catalogMapForUI() {
  // ① DSH settings.yaml 手写声明 —— 和后端 effortsFor 同款最高优先级
  const out = {}
  for (const [id, e] of Object.entries(DECLARED)) {
    if (!e || typeof e !== 'object') continue
    const ids = ['default']
    for (const [k, v] of Object.entries(e)) {
      if (v === null || v === undefined) continue
      const our = DSH_LEVEL[k]
      if (our && !ids.includes(our)) ids.push(our)
    }
    if (ids.length > 1) out[id] = ids
  }
  // ② pi-ai 目录
  for (const [k, v] of Object.entries(catalogMap())) {
    if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = v
  }
  // ③ 目录 + 声明都没有的，按名字猜
  let cfg
  try { cfg = loadConfig() } catch { /* 用空表 */ }
  const seen = new Set()
  for (const p of Object.values(cfg?.llm?.providers || {})) {
    for (const m of (p?.models || [])) {
      const name = String(m || '').trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      // 声明 / 目录已有精确条目就别覆盖
      if (Object.prototype.hasOwnProperty.call(out, name) || catalogEntry(name)) continue
      const guess = guessEfforts(name)
      if (guess) out[name] = guess
    }
  }
  return out
}

/** 目录全表 → {模型id: ['default',...]}，跟着 llm:reasoningEfforts 一次性发给界面。 */
export function catalogMap() {
  const out = {}
  for (const [k, v] of Object.entries(CATALOG)) {
    if (!v || !Array.isArray(v.l)) continue
    out[k] = ['default', ...v.l]
  }
  return out
}

/* ────────────────────── 当前档位 ────────────────────── */

export function effortOf(llm) {
  const e = String(llm?.reasoningEffort || '')
  if (e) return e
  return llm?.thinkingOff ? 'none' : 'default'
}

/* ────────────────────── 发什么字段 ────────────────────── */

/** 线值：DSH 声明 > 目录 > 档位名（没给就用档位名本身）。 */
function wireOf(model, effort) {
  const declared = declaredWireOf(model, effort)
  if (declared) return declared
  const e = catalogEntry(model)
  const w = e && e.w && e.w[effort]
  return typeof w === 'string' && w ? w : effort
}

/** 实测记下来的写法。 */
function measuredStyleOf(providerId, model, effort) {
  if (!providerId || !model || !effort) return ''
  let cfg
  try { cfg = loadConfig() } catch { return '' }
  return String(cfg?.modelTraits?.[`${providerId}|${model}`]?.effortStyles?.[effort] || '')
}

/** 按实测写法还原请求体。 */
function bodyFromStyle(style, e, wire) {
  switch (style) {
    case 'reasoning_effort': return { reasoning_effort: wire }
    case 'thinking.type': return e === 'none' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' } }
    case 'thinking.type+reasoning_effort': return { thinking: { type: 'enabled' }, reasoning_effort: wire }
    case 'enable_thinking': return { enable_thinking: e !== 'none' }
    case 'enable_thinking+thinking_budget': return { enable_thinking: true, thinking_budget: BUDGET[e] || 4096 }
    default: return {}
  }
}

const BUDGET = { low: 1024, medium: 4096, high: 16384, max: 32768 }

/**
 * 按 pi-ai 的 thinkingFormat 分派字段 —— 这是 DSH 能做对的关键。
 * 抄自 openai-completions.js:619-721。
 */
function bodyByFormat(fmt, e, wire, entry) {
  const isOff = e === 'none'
  // 非推理模型（r:0）选关：本来就不思考，不发任何参数
  if (entry && entry.r === 0) return {}
  switch (fmt) {
    case 'zai':
      return isOff
        ? { thinking: { type: 'disabled' } }
        : { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: wire }
    case 'deepseek':
      return isOff
        ? { thinking: { type: 'disabled' } }
        : { thinking: { type: 'enabled' }, reasoning_effort: wire }
    case 'qwen':
      return isOff
        ? { enable_thinking: false }
        : { enable_thinking: true, reasoning_effort: wire }
    case 'qwen-chat-template':
    case 'chat-template':
      return isOff
        ? { chat_template_kwargs: { enable_thinking: false } }
        : { chat_template_kwargs: { enable_thinking: true, reasoning_effort: wire } }
    case 'baseten':
      return isOff
        ? { reasoning_effort: wire }
        : { reasoning_effort: wire }
    case 'openrouter':
    case 'ant-ling':
      return { reasoning: { effort: wire } }
    case 'together':
      return isOff
        ? { reasoning: { enabled: false } }
        : { reasoning: { enabled: true }, reasoning_effort: wire }
    case 'string-thinking':
      return { thinking: wire }
    case 'openai':
    default:
      return { reasoning_effort: wire }
  }
}

/** 目录查不到 thinkingFormat 时，按 providerId 猜（老逻辑兜底）。 */
function bodyByProvider(providerId, e, wire) {
  const isOff = e === 'none'
  switch (providerId) {
    case 'zhipu':
    case 'deepseek':
    case 'ark':
      return isOff ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: wire }
    case 'qwen':
      return isOff ? { enable_thinking: false } : { enable_thinking: true, thinking_budget: BUDGET[e] || 4096 }
    case 'anthropic':
      return {}
    case 'openrouter':
      return { reasoning: { effort: wire } }
    default:
      return { reasoning_effort: wire }
  }
}

export function reasoningBody(providerId, effort, model) {
  const e = effort || 'default'
  if (e === 'default') return {}
  if (!supportsEffort(providerId, e, model)) return {}

  // 实测优先：用真测出来的那套字段
  const measuredStyle = measuredStyleOf(providerId, model, e)
  if (measuredStyle) return bodyFromStyle(measuredStyle, e, wireOf(model, e))

  const wire = wireOf(model, e)
  const entry = catalogEntry(model)
  // 目录带 thinkingFormat → 按模型自己的格式发（DSH 模式）
  if (entry && entry.f) return bodyByFormat(entry.f, e, wire, entry)
  // 否则按通道猜
  return bodyByProvider(providerId, e, wire)
}

/**
 * 账号型通道只有一个布尔开关。返回 null = 这家没这个开关。
 */
export function reasoningOffOf(providerId, effort, model) {
  if (!supportsEffort(providerId, effort, model)) return null
  if (effort === 'none') return true
  if (effort === 'default') return null
  return false
}
