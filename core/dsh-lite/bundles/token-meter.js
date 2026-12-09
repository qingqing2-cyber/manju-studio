/**
 * ④ token-meter —— 花在哪了。
 *
 * 用户最先问的问题永远不是「这轮用了多少 token」，而是「这个月为什么花了这么多」。
 * 所以这里记的不是单次数字，而是三张能对上的账：
 *   按项目（哪本书/哪部片子最费）· 按天（哪几天在烧）· 按模型（是不是换了贵模型）
 *
 * 数据从哪来：core/llm.js 的 chat() 返回 {text, usage, raw}，但
 * core/agent/index.js:859 的 askModel 只把 text 传出去，usage 当场丢了。
 * 所以这个包对外只暴露 api.record(usage, meta)，由 index.js 在拿到 r 之后
 * 调一次 —— 这一处改动是必须的，不改就永远没有真实数字。
 *
 * 模型没给 usage 时（有些兼容端点不返回）：
 *   记 estimated:true，按字符数粗估（中文 1 字≈1.5 token，英文 4 字符≈1 token）。
 *   估算值单独一栏，绝不混进真实数字 —— 混了以后所有报表都不可信。
 */
import fs from 'node:fs'
import path from 'node:path'
import { registerBundle } from '../registry.js'
import { dataRoot } from '../../store.js'
import { append } from '../log.js'
import { ok, bad, dayKey } from '../util.js'

const FILE = 'token-usage.json'
const KEEP_DAYS = 120

function usagePath(root) {
  return path.join(root, FILE)
}

function emptyUsage() {
  return {
    version: 1,
    totals: { prompt: 0, completion: 0, cached: 0, estimated: 0, calls: 0 },
    byProject: {},
    byDay: {},
    byModel: {},
  }
}

function readUsage(root) {
  try {
    const j = JSON.parse(fs.readFileSync(usagePath(root), 'utf8'))
    if (!j || j.version !== 1) return emptyUsage()
    return { ...emptyUsage(), ...j }
  } catch {
    return emptyUsage()
  }
}

function writeUsage(root, u) {
  const file = usagePath(root)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(u), 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch {
    // rename 失败（比如被占用）：直接覆盖写一次，宁可短暂非原子也不能丢账
    fs.writeFileSync(file, JSON.stringify(u), 'utf8')
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 临时文件删不掉不算错 */
    }
  }
}

/** 从一段文本粗估 token。只用于模型没回 usage 的兜底。 */
export function estimateTokens(text) {
  const s = String(text ?? '')
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length
  const rest = s.length - cjk
  return Math.round(cjk * 1.5 + rest / 4)
}

/**
 * 从各家返回的 usage 里抠出输入/输出两个数。
 *
 * 为什么需要这一层：模型服务商的字段名不统一 ——
 *   OpenAI / DeepSeek 走 `prompt_tokens` / `completion_tokens`
 *   Anthropic 走 `input_tokens` / `output_tokens`
 *   有的中转还夹一层 `usage` 或直接给 `total_tokens`
 * 只认一种的话，换一家供应商 token 表就全是 0，而且**不报错** ——
 * 用户会以为「这轮没花钱」，比报错更糟。
 *
 * 拿不到就返回 null，让调用方去走估算并标 estimated:true，绝不填 0 冒充真实值。
 */
export function extractUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  // 有的中转把真 usage 套一层
  const u = raw.usage && typeof raw.usage === 'object' ? raw.usage : raw
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null)
  const prompt = num(u.prompt_tokens ?? u.promptTokens ?? u.input_tokens ?? u.inputTokens)
  const completion = num(u.completion_tokens ?? u.completionTokens ?? u.output_tokens ?? u.outputTokens)
  /**
   * 缓存命中量。各家字段名不一样，同一个数藏在不同地方：
   *   OpenAI 系  prompt_tokens_details.cached_tokens
   *   Anthropic  cache_read_input_tokens
   *   部分中转   prompt_cache_hit_tokens / cached_tokens
   * 拿不到就是 null —— 不是 0。0 会被算进命中率分母，把「没这个字段」
   * 说成「一次都没命中」，那是两件事。
   */
  const cached = num(
    u.prompt_tokens_details?.cached_tokens ??
      u.cached_tokens ??
      u.cache_read_input_tokens ??
      u.prompt_cache_hit_tokens,
  )
  if (prompt == null && completion == null) {
    // 只剩 total 时把它算进 prompt（宁可记在输入侧，也不丢账）
    const total = num(u.total_tokens ?? u.totalTokens)
    if (total == null) return null
    return { prompt_tokens: total, completion_tokens: 0, cached: cached ?? 0, estimated: false }
  }
  return {
    prompt_tokens: prompt ?? 0,
    completion_tokens: completion ?? 0,
    cached: cached ?? 0,
    cachedKnown: cached != null,
    estimated: false,
  }
}

/** 记一笔。usage 形状照 OpenAI：{prompt_tokens, completion_tokens, total_tokens}。 */
export function record(rawUsage, meta = {}) {
  const root = dataRoot()
  const u = readUsage(root)
  const usage = extractUsage(rawUsage) ?? { prompt_tokens: 0, completion_tokens: 0, cached: 0, estimated: true }
  const prompt = Number(usage?.prompt_tokens ?? usage?.promptTokens ?? 0) || 0
  const completion = Number(usage?.completion_tokens ?? usage?.completionTokens ?? 0) || 0
  const cached = Number(usage?.cached ?? 0) || 0
  const est = usage?.estimated === true
  const project = String(meta.project ?? '') || '（未知项目）'
  const model = String(meta.model ?? '') || '（未知模型）'
  const day = dayKey(meta.at ?? Date.now())

  const bump = (obj, key) => {
    const v = (obj[key] ??= { prompt: 0, completion: 0, cached: 0, calls: 0, estimated: 0 })
    v.prompt += prompt
    v.completion += completion
    v.cached = (v.cached ?? 0) + cached
    v.calls += 1
    if (est) v.estimated += 1
  }
  bump(u.byProject, project)
  bump(u.byDay, day)
  bump(u.byModel, model)
  u.totals.prompt += prompt
  u.totals.completion += completion
  u.totals.cached = (u.totals.cached ?? 0) + cached
  u.totals.calls += 1
  if (est) u.totals.estimated += 1

  // 只留最近 KEEP_DAYS 天，避免文件无界增长
  const days = Object.keys(u.byDay).sort()
  for (const d of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete u.byDay[d]

  writeUsage(root, u)
  append(root, 'token', { project, model, prompt, completion, estimated: est })
  return { prompt, completion, estimated: est }
}

function fmt(n) {
  const v = Number(n) || 0
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return String(v)
}

function top(obj, n = 5) {
  return Object.entries(obj ?? {})
    .map(([k, v]) => ({ key: k, total: (v.prompt ?? 0) + (v.completion ?? 0), calls: v.calls ?? 0 }))
    .sort((a, b) => b.total - a.total)
    .slice(0, n)
}

registerBundle({
  id: 'token-meter',
  name: '用量',
  group: '基础能力',
  note: '按项目 / 按天 / 按模型记 token 账',
  version: '1.0.0',
  defaultEnabled: true,
  rows: [
    {
      id: 'usage',
      kind: 'read',
      label: '用量明细',
      callable: 'dsh_token_usage',
      panel: 'capability-detail',
      // 没有专属按钮：分组头右侧一个「用量」徽标，点了展开 #plugin-detail
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_token_usage',
      kind: 'read',
      label: '看 token 用量',
      desc:
        '看这个软件累计用了多少 token：总数、按项目、按天、按模型。' +
        '用户问「花了多少 / 哪个项目最费 / 今天用了多少」时用它。' +
        '模型端点没返回 usage 的那些调用会被标成估算，别把估算当精确值报给用户。',
      params: { project: '可选。只看一个项目' },
      run: async (_ctx, a) => {
        const root = dataRoot()
        const u = readUsage(root)
        const only = String(a?.project ?? '').trim()
        if (!u.totals.calls) {
          return ok('还没有用量记录 —— 说明还没跑过模型，或者端点没返回 usage', {
            totals: u.totals,
            hint: '跑一轮 Agent 之后再来看',
          })
        }
        const total = u.totals.prompt + u.totals.completion
        const estShare = u.totals.calls ? Math.round((u.totals.estimated / u.totals.calls) * 100) : 0
        // 命中率只在真有缓存字段时才算：没有这个字段的端点，分母填什么都不对。
        const cached = Number(u.totals.cached ?? 0) || 0
        const hitRate = u.totals.prompt > 0 ? Math.round((cached / u.totals.prompt) * 100) : 0
        if (only) {
          const v = u.byProject[only]
          if (!v) return bad(`项目 ${only} 还没有用量记录`)
          const vc = Number(v.cached ?? 0) || 0
          return ok(
            `${only}：输入 ${fmt(v.prompt)} / 输出 ${fmt(v.completion)}，${v.calls} 次调用` +
              (vc ? `，缓存命中 ${fmt(vc)}（${Math.round((vc / Math.max(1, v.prompt)) * 100)}%）` : ''),
            { project: only, ...v, estimatedCalls: v.estimated ?? 0, cached: vc },
          )
        }
        return ok(
          `累计 ${fmt(total)} token（输入 ${fmt(u.totals.prompt)} / 输出 ${fmt(u.totals.completion)}），${u.totals.calls} 次调用` +
            (estShare ? `，其中 ${estShare}% 是估算` : '') +
            (cached ? `；输入里 ${fmt(cached)}（${hitRate}%）是缓存命中，这部分便宜得多` : ''),
          {
            totals: u.totals,
            cached,
            hitRate,
            topProjects: top(u.byProject),
            topModels: top(u.byModel, 3),
            recentDays: Object.entries(u.byDay)
              .sort((a, b) => String(b[0]).localeCompare(String(a[0])))
              .slice(0, 7)
              .map(([d, v]) => ({ day: d, total: (v.prompt ?? 0) + (v.completion ?? 0), calls: v.calls ?? 0 })),
            estimatedShare: estShare,
            hint: cached
              ? ''
              : estShare > 20
                ? '估算占比偏高：说明模型端点大多没返回 usage，这些数字只能看趋势不能对账'
                : '端点没回缓存命中字段，所以看不出「这一轮为什么便宜」',
          },
        )
      },
    },
  ],
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  paramSchema: { badge: { type: 'string' } },
  api: {
    record,
    snapshot() {
      const u = readUsage(dataRoot())
      const total = u.totals.prompt + u.totals.completion
      const cached = Number(u.totals.cached ?? 0) || 0
      const hitRate = u.totals.prompt > 0 ? Math.round((cached / u.totals.prompt) * 100) : 0
      return { total, ...u.totals, cached, hitRate, topProjects: top(u.byProject, 3) }
    },
    /** 分组头徽标用的短串：不点开也能看到「用了多少」。 */
    /**
     * 传了项目 id 就只算这一本的量（2026-12-06 用户 m32585：新项目不该显示
     * 别的书花掉的量）。不传还是全库总量（书架/设置页要那个数）。
     */
    badge(projectId) {
      const u = readUsage(dataRoot())
      const id = String(projectId || '')
      const v = id ? u.byProject?.[id] : null
      // 指定了项目但它还没花过钱 → 「未用量」，别退回全库总量（那正是新项目
      // 显示成 2210 的原因，用户 m32585）
      if (id && !v) return '未用量'
      const prompt = v ? Number(v.prompt ?? 0) || 0 : u.totals.prompt
      const completion = v ? Number(v.completion ?? 0) || 0 : u.totals.completion
      const total = prompt + completion
      if (!total) return '未用量'
      return fmt(total)
    },
  },
})
