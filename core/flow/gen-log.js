/**
 * 统一生成日志 —— 借 Kmeng「生成即归档，prompt + 参数 + seed 进 meta 可复现」。
 *
 * 软件里其实已经散着这种数据：core/project-flow.js 的
 *   made.push({ file, prompt, meta })、pushFileVersion(card,{file,prompt,meta,view})
 * 但它们躺在各镜/各卡自己的版本堆里，没法一把捞出来「照原参数重跑一次」。
 * 这里做纯函数收拢：给 project 对象 → 出一本可导出/可导入/可重跑的账。
 *
 * 纯本地、零模型、零网络。重跑参数只是**数据**，真重跑由接线层决定，
 * 绝不在这里偷偷调模型动余额。
 */
export const GEN_LOG_VERSION = 1

const str = (v, n = 2000) => (typeof v === 'string' ? v.slice(0, n) : v == null ? '' : String(v).slice(0, n))
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** 把任意一条「像生成记录」的对象规范成统一条目。 */
export function normalizeEntry(raw, i = 0) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const meta = r.meta && typeof r.meta === 'object' ? r.meta : {}
  const params = r.params && typeof r.params === 'object' ? r.params : (meta.params && typeof meta.params === 'object' ? meta.params : {})
  return {
    id: str(r.id || r.key || meta.id || `gen-${i + 1}`, 120),
    kind: str(r.kind || r.view || meta.kind || 'unknown', 60),
    file: str(r.file || r.path || meta.file || '', 500),
    shotId: str(r.shotId || meta.shotId || '', 80),
    chapterId: str(r.chapterId || meta.chapterId || '', 80),
    prompt: str(r.prompt || meta.prompt || '', 8000),
    negative: str(r.negative || meta.negative || '', 2000),
    seed: num(r.seed ?? meta.seed ?? params.seed),
    providerId: str(r.providerId || meta.providerId || params.providerId || '', 120),
    model: str(r.model || meta.model || params.model || '', 120),
    params: { ...params },
    meta: { ...meta },
    createdAt: str(r.createdAt || r.at || meta.createdAt || '', 60),
  }
}

/** 宽容扫描：从项目里所有常见容器里捞生成记录，不依赖某个确切字段名。 */
export const LOG_CONTAINERS = ['fileVersions', 'versions', 'generations', 'genLog', 'made', 'assets', 'cards', 'shots', 'chapters']

function looksLikeGen(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false
  const hasPrompt = typeof o.prompt === 'string' && o.prompt.trim()
  const hasFile = typeof (o.file || o.path) === 'string'
  const hasSeed = o.seed != null || (o.meta && o.meta.seed != null)
  const hasProvider = o.providerId || o.model || (o.meta && (o.meta.providerId || o.meta.model))
  return Boolean((hasPrompt && (hasFile || hasSeed || hasProvider)) || (hasFile && hasSeed))
}

function walk(node, out, depth = 0, seen = new Set()) {
  if (depth > 6 || out.length >= 5000 || node == null) return
  if (typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)
  if (looksLikeGen(node)) out.push(node)
  if (Array.isArray(node)) {
    for (const v of node) walk(v, out, depth + 1, seen)
    return
  }
  for (const [k, v] of Object.entries(node)) {
    // 大段正文/提示词文本不当容器钻
    if (/^(prompt|negative|text|script|novel|outline|system|user|historyText|frameEn|visualEn|lookEn|faceEn)$/i.test(k)) continue
    if (v && typeof v === 'object') walk(v, out, depth + 1, seen)
  }
}

/** collectGenLog(project) —— 收一本账。project 只读，不写入参。 */
export function collectGenLog(project, { limit = 5000 } = {}) {
  const p = project && typeof project === 'object' ? project : {}
  const raw = []
  // 优先显式容器，再兜底整棵树
  for (const c of LOG_CONTAINERS) if (p[c] != null) walk(p[c], raw, 0)
  if (!raw.length) walk(p, raw, 0)
  const seen = new Set()
  const entries = []
  for (const r of raw) {
    const e = normalizeEntry(r, entries.length)
    const key = `${e.file}|${e.prompt.slice(0, 120)}|${e.seed}|${e.createdAt}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(e)
    if (entries.length >= limit) break
  }
  return {
    version: GEN_LOG_VERSION,
    projectId: str(p.id || '', 120),
    title: str(p.title || p.name || '', 200),
    collectedAt: new Date().toISOString(),
    entries,
  }
}

/** 按 id 收（接线层用；动态 import 避免测试被迫拉起 Electron 栈）。 */
export async function collectGenLogById(projectId, opts) {
  const store = await import('../store.js')
  const p = store.readProject(projectId)
  return collectGenLog(p, opts)
}

/** 把一条账还原成「可重跑参数」。缺什么直说，不瞎补。 */
export function rerunParams(entry) {
  const e = normalizeEntry(entry)
  const missing = []
  if (!e.prompt.trim()) missing.push('prompt')
  if (e.seed == null) missing.push('seed')
  if (!e.providerId) missing.push('providerId')
  return {
    reusable: missing.length === 0,
    missing,
    params: {
      prompt: e.prompt,
      negative: e.negative,
      seed: e.seed,
      providerId: e.providerId,
      model: e.model,
      ...e.params,
    },
    source: { id: e.id, kind: e.kind, file: e.file, shotId: e.shotId, chapterId: e.chapterId },
  }
}

/** 摘要：总数 / 按种类 / 按供应商 / 有 seed 与可复现比例。 */
export function genLogSummary(log) {
  const entries = Array.isArray(log?.entries) ? log.entries : []
  const byKind = {}, byProvider = {}
  let withSeed = 0, reusable = 0
  for (const raw of entries) {
    const e = normalizeEntry(raw)
    byKind[e.kind] = (byKind[e.kind] || 0) + 1
    const pk = e.providerId || '(未记)'
    byProvider[pk] = (byProvider[pk] || 0) + 1
    if (e.seed != null) withSeed++
    if (rerunParams(e).reusable) reusable++
  }
  const n = entries.length
  return {
    total: n,
    byKind,
    byProvider,
    withSeed,
    seedRate: n ? Math.round((withSeed / n) * 100) : 0,
    reusable,
    reusableRate: n ? Math.round((reusable / n) * 100) : 0,
  }
}

/** 导出成 .json 文本（也可直接落 .mjsp 风格容器）。 */
export function exportGenLog(log) {
  return JSON.stringify({
    format: 'manju-gen-log',
    version: GEN_LOG_VERSION,
    exportedAt: new Date().toISOString(),
    ...log,
  }, null, 2)
}

/** 导入并校验。坏数据直接抛，不静默吞。 */
export function importGenLog(text) {
  let obj = text
  if (typeof text === 'string') { try { obj = JSON.parse(text) } catch { throw new Error('生成日志不是合法 JSON') } }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.entries)) throw new Error('生成日志缺 entries 数组')
  if (obj.format && obj.format !== 'manju-gen-log') throw new Error(`不认的生成日志格式：${obj.format}`)
  return {
    version: GEN_LOG_VERSION,
    projectId: str(obj.projectId, 120),
    title: str(obj.title, 200),
    collectedAt: str(obj.collectedAt, 60) || new Date().toISOString(),
    entries: obj.entries.slice(0, 5000).map((e, i) => normalizeEntry(e, i)),
  }
}
