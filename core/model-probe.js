/**
 * 模型「会不会思考」—— **看 API 自己怎么报，不猜名字**。
 *
 * 走过两条弯路，记下来免得重犯：
 *
 * ① 按模型名正则判（reason / thinking / r1 / o3 …）—— 不可靠。
 *    DeepSeek-V4.1-Flash 名字里一个思考字样都没有，真实任务里照样本先输出
 *    "Let me plan 8 shots..." 的英文推理；反过来 glm-4.6 名字也看不出来。
 *
 * ② 按「回包正文是不是干净 JSON」判 —— 也不可靠。
 *    glm-4.6 正文确实是干净的 ```json 块，看着像不思考，但要了 25-40 秒。
 *    因为推理过程根本不进 text。
 *
 * ③ 现在这条：**推理内容在 API 结构里是单独一个字段**
 *    - OpenAI 兼容端点：`choices[0].message.reasoning_content`（智谱 GLM 就是这样）
 *    - Responses 端点：`output[]` 里 type=reasoning 的那一条（方舟豆包）
 *    有且非空 → 铁板钉钉的思考型；没有 → 再看正文判断是不是「把推理写进正文」那种。
 *
 * 缓存进 config.modelTraits，键 `<通道id>|<模型名>`。换模型要重测，所以键里带模型名。
 */

import { loadConfig, patchConfig } from './store.js'
import { chat } from './llm.js'

/**
 * 探测题：要有一定推理量，否则思考型模型也觉得没必要想。
 * 同时要求输出极短 —— 探测成本只看「思考」，不看它写多少字。
 */
const PROBE = {
  messages: [
    { role: 'system', content: '你只输出 JSON，不要任何解释。' },
    {
      role: 'user',
      content: '某店周一至周五营业，每天 9:00-18:00，中午 12:00-13:00 休息。'
        + '某人在周三 11:40 到店，前面已有 2 人各需 25 分钟。'
        + '问他最早几点能开始被服务？只回 JSON {"answer":"HH:MM"}。',
    },
  ],
}

function cacheKey(providerId, model) {
  return `${providerId}|${model}`
}

/**
 * 从原始回包里抠「推理内容」。
 * 各家字段位置不一样，能认的都认一遍；抠不到返回空串。
 */
export function extractReasoning(raw) {
  if (!raw || typeof raw !== 'object') return ''
  const msg = raw.choices?.[0]?.message

  // OpenAI 兼容：reasoning_content（智谱 / DeepSeek / 部分中转）
  const rc = msg?.reasoning_content ?? msg?.reasoning
  if (typeof rc === 'string' && rc.trim()) return rc
  // 有的把它塞在 content 数组里，带 type
  if (Array.isArray(msg?.content)) {
    const part = msg.content.find((c) => c?.type === 'reasoning' || c?.type === 'thinking')
    const t = part?.text ?? part?.reasoning
    if (typeof t === 'string' && t.trim()) return t
  }

  // Responses 端点：output[] 里单独一条
  if (Array.isArray(raw.output)) {
    const item = raw.output.find((o) => o.type === 'reasoning')
    if (item) {
      const t = typeof item.summary === 'string'
        ? item.summary
        : (Array.isArray(item.summary) ? item.summary.map((s) => s?.text ?? '').join('') : '')
      if (t && t.trim()) return t
      return '(有 reasoning 段，但内容为空)'
    }
  }

  // Anthropic 扩展思考
  if (Array.isArray(raw.content)) {
    const part = raw.content.find((c) => c?.type === 'thinking')
    if (typeof part?.thinking === 'string' && part.thinking.trim()) return part.thinking
  }
  return ''
}

/** 去掉围栏后能不能整体 parse —— 干净就是没有「推理写进正文」。 */
export function isCleanJson(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  const fence = raw.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
  const body = (fence ? fence[1] : raw).trim()
  try {
    const j = JSON.parse(body)
    return Boolean(j) && typeof j === 'object'
  } catch {
    return false
  }
}

/**
 * 判定一条回包。保留给「只有 text、没有 raw」的场景（账号型通道）。
 * raw 拿得到时优先用 classifyReplyFull。
 */
export function classifyReply(text) {
  const raw = String(text || '').trim()
  if (!raw) return 'unknown'
  if (isCleanJson(raw)) return 'direct'
  // 能抠出 JSON 但外面有字，或者压根没 JSON → 把推理写进了正文
  return 'thinking'
}

/** 综合 raw + text 判定，返回 {verdict, evidence}。 */
export function classifyReplyFull(raw, text, ms = 0) {
  const reasoning = extractReasoning(raw)
  if (reasoning) {
    return { verdict: 'thinking', evidence: String(reasoning).replace(/\s+/g, ' ').slice(0, 160) }
  }
  const body = String(text || '').trim()
  if (!body) return { verdict: 'unknown', evidence: '', ms }
  if (isCleanJson(body)) {
    return { verdict: 'direct', evidence: body.replace(/\s+/g, ' ').slice(0, 80), ms }
  }
  // 有正文但不是干净 JSON：推理写进了正文
  return { verdict: 'thinking', evidence: body.replace(/\s+/g, ' ').slice(0, 160), ms }
}

/** 读缓存的判定结果（没测过返回 undefined）。 */
export function cachedTrait(providerId, model) {
  const cfg = loadConfig()
  const t = cfg.modelTraits || {}
  return t[cacheKey(providerId, model)]
}

async function saveTrait(providerId, model, verdict, evidence, ms) {
  const cur = loadConfig()
  const traits = cur.modelTraits && typeof cur.modelTraits === 'object' ? cur.modelTraits : {}
  traits[cacheKey(providerId, model)] = {
    verdict,
    evidence: String(evidence || '').slice(0, 200),
    ms: Number(ms) || 0,
    at: new Date().toISOString(),
  }
  await patchConfig({ modelTraits: traits })
}

/**
 * 实测一个模型会不会思考。
 * 不抛异常（除非通道不存在）—— 测不出来记 unknown，界面上如实说「没测出来」。
 */
export async function probeModelThinking(providerId, model, { signal, timeoutMs = 90000 } = {}) {
  const cfg = loadConfig()
  const p = cfg.llm?.providers?.[providerId]
  if (!p) throw new Error(`没有这个通道：${providerId}`)
  const m = model || p.model
  if (!m) throw new Error('这个通道还没选模型')

  const sig = signal || AbortSignal.timeout(timeoutMs)
  const t0 = Date.now()
  let raw = null, text = ''
  try {
    const r = await chat({
      ...PROBE,
      // 只覆盖这一个模型的配置，别动全局。
      // 给 2000：思考型模型光思考就能吃掉几百上千 token，给太小会把正文饿死。
      llm: { providerId, model: m, maxTokens: 2000, temperature: 0 },
      signal: sig,
    })
    raw = r?.raw ?? null
    text = String(r?.text ?? '')
  } catch (e) {
    const msg = String(e.message || e).slice(0, 160)
    // 这一条报错本身就是铁证：正文为空、额度被「思考」吃光，
    // 说明它确实先写了推理（llm.js 在 finish_reason=length 且 content 为空时抛这个）。
    // 不是失败，是测出来了，只是测出来的方式是「它把 token 用完了」。
    if (/会先「思考」再回答|token 额度被思考用完/.test(msg)) {
      await saveTrait(providerId, m, 'thinking', '思考吃光了 token 额度（正文为空）', Date.now() - t0)
      return { providerId, model: m, verdict: 'thinking', evidence: '思考吃光了 token 额度（正文为空）', ms: Date.now() - t0 }
    }
    await saveTrait(providerId, m, 'unknown', msg, Date.now() - t0)
    return { providerId, model: m, verdict: 'unknown', evidence: msg, ms: Date.now() - t0, error: msg }
  }

  const ms = Date.now() - t0
  const { verdict, evidence } = classifyReplyFull(raw, text, ms)
  await saveTrait(providerId, m, verdict, evidence, ms)
  return { providerId, model: m, verdict, evidence, ms, sample: text.slice(0, 120) }
}

/**
 * 一次测完配置里所有「就绪」的文本通道的**全部模型**（不只是当前选中的那个）。
 * 用户要的是「哪些模型是思考模型」，只测当前选中的不够。
 */
export async function probeProviderModels(providerId, { signal, onProgress } = {}) {
  const cfg = loadConfig()
  const p = cfg.llm?.providers?.[providerId]
  if (!p) throw new Error(`没有这个通道：${providerId}`)
  const list = Array.isArray(p.models) && p.models.length ? p.models : (p.model ? [p.model] : [])
  const out = []
  for (const [i, m] of list.entries()) {
    onProgress?.({ index: i, total: list.length, message: `正在测「${p.label}」的 ${m}…` })
    try {
      out.push(await probeModelThinking(providerId, m, { signal }))
    } catch (e) {
      out.push({ providerId, model: m, verdict: 'unknown', error: String(e.message).slice(0, 120) })
    }
  }
  return out
}

/**
 * 一次测完配置里所有「就绪」通道的当前模型，供设置页一键体检。
 * 只测当前选中的那个，图快；要测全量用 probeProviderModels。
 */
export async function probeAllModels({ signal, onProgress } = {}) {
  const cfg = loadConfig()
  const out = []
  const entries = Object.entries(cfg.llm?.providers ?? {}).filter(([, p]) => p?.model)
  for (const [i, [id, p]] of entries.entries()) {
    onProgress?.({ index: i, total: entries.length, message: `正在测「${p.label}」的 ${p.model}…` })
    try {
      out.push(await probeModelThinking(id, p.model, { signal }))
    } catch (e) {
      out.push({ providerId: id, model: p.model, verdict: 'unknown', error: String(e.message).slice(0, 120) })
    }
  }
  return out
}
