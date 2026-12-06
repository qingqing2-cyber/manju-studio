/**
 * 动效风格（代码动画施工说明）索引 —— 独立轴，不参与出图。
 *
 * 这是「代码动画风格库」的一条独立轴：
 *   - 上游 code-animation-prompts 的 .md 是写给编码 Agent 的中文施工说明
 *     （Canvas/SVG/CSS 动效怎么做），不是 ComfyUI 的 Danbooru tag。
 *   - core/styles.js 的「画风锁」才是出图用的正向/负向 tag。
 *   两者绝不混用：这里的数据不进 composePrompt、不写进 project.style、不进 STYLES 表。
 *
 * 数据分两层：
 *   - 内置：data/mg-styles.json（AG/M/V/X 四个动效系列；上游空壳条目已剔除），
 *     施工说明原文在 data/mg-style-docs/。这两处只读，升级软件时会被覆盖。
 *   - 用户层：config.json 的 mgStyles 段
 *     { removed: [id], purged: [id], overrides: { id: partial }, added: { id: full } }
 *     自定义的施工说明落在 userdata/mg-style-docs/<id>.md（不进 data/，不污染内置）。
 *
 * 合并顺序：内置 → 去掉 removed/purged → overrides 覆盖 → 追加 added。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot } from './data-root.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_FILE = path.join(__dirname, '..', 'data', 'mg-styles.json')
const DOCS_DIR = path.join(__dirname, '..', 'data', 'mg-style-docs')
/** 用户自定义/覆盖过的施工说明。放数据根下，跟内置的 data/ 分开。
 *  用函数而非常量：数据根要等运行时探测（安装版可能退到 %APPDATA%）。 */
const userDocsDir = () => path.join(dataRoot(), 'mg-style-docs')

let cache = null
/** 用户层，结构同 core/styles.js：{ removed, purged, overrides, added }。 */
let custom = null

// ---------------------------------------------------------------- 内置层

/** 懒加载并缓存内置索引；读不到/坏了就当空库，绝不抛到调用方。 */
function baseRows() {
  if (cache) return cache
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'))
    cache = Array.isArray(parsed) ? parsed : []
  } catch (err) {
    console.error('[mg-styles] 读取索引失败，按空库处理：', err)
    cache = []
  }
  return cache
}

// ---------------------------------------------------------------- 用户层

/** 主进程启动时把 config.mgStyles 灌进来。 */
export function setCustomStyles(map) {
  custom = (map && typeof map === 'object') ? map : null
}

/** 当前生效的用户层（只读副本，给管理页回显）。 */
export function getCustomStyles() {
  const c = custom || {}
  return {
    removed: Array.isArray(c.removed) ? [...c.removed] : [],
    purged: Array.isArray(c.purged) ? [...c.purged] : [],
    overrides: { ...(c.overrides || {}) },
    added: { ...(c.added || {}) },
  }
}

/** 内置原始条目（管理页用来对比「改了哪些字段」）。 */
export function builtinMgStyles() {
  return baseRows().map((e) => brief(e))
}

// ---------------------------------------------------------------- 合并

function brief(e) {
  return {
    id: e.id,
    series: e.series,
    seriesName: e.seriesName,
    name: e.name,
    category: e.category,
    description: e.description,
    fit: e.fit,
    tags: e.tags,
    summary: e.summary,
    doc: e.doc,
    hasStillUpstream: e.hasStillUpstream,
    custom: Boolean(e.custom),
    docCustom: Boolean(e.docCustom),
  }
}

/** 合并出「真正生效」的表（id → 全字段）。 */
function resolved() {
  const c = custom || {}
  const removed = new Set([...(c.removed || []), ...(c.purged || [])])
  const out = new Map()
  for (const e of baseRows()) {
    if (removed.has(e.id)) continue
    out.set(e.id, { ...e })
  }
  for (const [id, patch] of Object.entries(c.overrides || {})) {
    const cur = out.get(id)
    if (!cur) continue
    out.set(id, { ...cur, ...patch, id })
  }
  for (const [id, full] of Object.entries(c.added || {})) {
    out.set(id, {
      id,
      series: 'CUSTOM',
      seriesName: '自定义',
      name: id,
      category: '',
      description: '',
      fit: '',
      tags: [],
      summary: '',
      doc: '',
      hasStillUpstream: false,
      ...full,
      id,
      custom: true,
    })
  }
  return [...out.values()]
}

/** 拼摘要：没手写就用 description + 适合。 */
function summaryOf(e) {
  const s = String(e.summary || '').trim()
  if (s) return s
  const d = String(e.description || '').trim()
  const f = String(e.fit || '').trim()
  if (!d && !f) return ''
  return f ? `${d}${d ? '；' : ''}适合：${f}` : d
}

// ---------------------------------------------------------------- 读

/**
 * 列出动效风格。
 * @param {object} [opts]
 * @param {string} [opts.series] 按系列过滤（AG/M/V/X/CUSTOM），不填=全部
 * @param {string} [opts.q]      关键词，按空格拆词，所有词都要命中 id/name/category/description/fit/tags
 * @param {number} [opts.limit]  最多返回几条，默认 60
 */
export function listMgStyles(opts = {}) {
  const { series, q, limit = 60 } = opts || {}
  let out = resolved().map((e) => brief({ ...e, summary: summaryOf(e) }))
  if (series) {
    const s = String(series).toUpperCase()
    out = out.filter((e) => String(e.series).toUpperCase() === s)
  }
  const query = String(q ?? '').trim().toLowerCase()
  if (query) {
    const terms = query.split(/\s+/).filter(Boolean)
    const hay = (e) => [e.id, e.name, e.category, e.description, e.fit, ...(e.tags || [])]
      .join(' ').toLowerCase()
    out = out.filter((e) => terms.every((t) => hay(e).includes(t)))
    // 精确 id 命中排最前（与上游 scripts/styles.py 一致）
    out.sort((a, b) => (a.id.toLowerCase() === query ? -1 : 0) - (b.id.toLowerCase() === query ? -1 : 0))
  }
  const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 60
  return out.slice(0, n)
}

/** 读一条施工说明原文。自定义的优先从 userdata 读。 */
function readDoc(meta) {
  const id = String(meta.id || '')
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return ''
  // 用户改过/自建的：userdata/mg-style-docs/<id>.md
  if (meta.docCustom) {
    try {
      return fs.readFileSync(path.join(userDocsDir(), `${id}.md`), 'utf-8')
    } catch {
      return ''
    }
  }
  // 内置的：只信任索引里的 doc 字段，并挡目录穿越
  try {
    const rel = String(meta.doc || '')
    const base = path.basename(rel)
    if (rel.startsWith('mg-style-docs/') && base === rel.slice('mg-style-docs/'.length) && base && !base.includes('..')) {
      return fs.readFileSync(path.join(DOCS_DIR, base), 'utf-8')
    }
  } catch (err) {
    console.error('[mg-styles] 读取施工说明失败：', err)
  }
  return ''
}

/**
 * 取一条动效风格 + 施工说明原文。
 * @returns {object|null} {...meta, docText}；找不到返回 null（docText 可能为空串）
 */
export function getMgStyle(id) {
  const key = String(id ?? '').trim()
  const meta = resolved().find((e) => e.id === key)
  if (!meta) return null
  return { ...brief({ ...meta, summary: summaryOf(meta) }), docText: readDoc(meta) }
}

// ---------------------------------------------------------------- 写

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function cleanTags(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).slice(0, 20)
  return String(v ?? '').split(/[,，、]/).map((x) => x.trim()).filter(Boolean).slice(0, 20)
}

function cleanEntry(raw, id, prev) {
  const e = {
    series: String(raw.series ?? prev?.series ?? 'CUSTOM').trim().toUpperCase() || 'CUSTOM',
    seriesName: String(raw.seriesName ?? prev?.seriesName ?? '自定义').trim() || '自定义',
    name: String(raw.name ?? prev?.name ?? id).trim() || id,
    category: String(raw.category ?? prev?.category ?? '').trim(),
    description: String(raw.description ?? prev?.description ?? '').trim(),
    fit: String(raw.fit ?? prev?.fit ?? '').trim(),
    tags: cleanTags(raw.tags ?? prev?.tags ?? []),
    summary: String(raw.summary ?? prev?.summary ?? '').trim(),
  }
  return e
}

/**
 * 保存用户层。会顺手把带 docText 的施工说明写进 userdata/mg-style-docs/，
 * 返回的 map 里不含 docText（只留 docCustom 标记），由调用方写进 config.json。
 *
 * @param {object} map { removed, purged, overrides, added }
 * @returns {{ok:boolean, error?:string, map?:object}}
 */
export function saveCustomStyles(map) {
  const src = map && typeof map === 'object' ? map : {}
  const removed = Array.isArray(src.removed) ? [...new Set(src.removed.map(String))] : []
  const purged = Array.isArray(src.purged) ? [...new Set(src.purged.map(String))] : []

  const overrides = {}
  for (const [id, patch] of Object.entries(src.overrides || {})) {
    if (!ID_RE.test(id)) return { ok: false, error: `风格 id 不合法：${id}（只能用字母数字下划线短横）` }
    const prev = resolved().find((e) => e.id === id)
    if (!prev) continue
    const { docText, ...rest } = patch || {}
    const entry = cleanEntry(rest, id, prev)
    if (typeof docText === 'string') {
      const w = writeDoc(id, docText)
      if (!w.ok) return w
      entry.docCustom = docText.trim() !== ''
    } else if (prev.docCustom) {
      entry.docCustom = true
    }
    overrides[id] = entry
  }

  const added = {}
  for (const [id, full] of Object.entries(src.added || {})) {
    if (!ID_RE.test(id)) return { ok: false, error: `风格 id 不合法：${id}（只能用字母数字下划线短横）` }
    const prev = resolved().find((e) => e.id === id)
    const { docText, ...rest } = full || {}
    const entry = cleanEntry(rest, id, prev)
    if (typeof docText === 'string') {
      const w = writeDoc(id, docText)
      if (!w.ok) return w
      entry.docCustom = docText.trim() !== ''
    } else if (prev?.docCustom) {
      entry.docCustom = true
    }
    added[id] = entry
  }

  // 自定义条目被真删了：连同它的 .md 一起清掉，别留孤儿文件
  const keep = new Set([...Object.keys(added), ...Object.keys(overrides)])
  for (const e of baseRows()) keep.add(e.id)
  try {
    if (fs.existsSync(userDocsDir())) {
      for (const f of fs.readdirSync(userDocsDir())) {
        if (!f.endsWith('.md')) continue
        const id = f.slice(0, -3)
        if (!keep.has(id)) fs.rmSync(path.join(userDocsDir(), f), { force: true })
      }
    }
  } catch {
    /* 清不掉孤儿文件不影响主流程 */
  }

  const out = { removed, purged, overrides, added }
  custom = out
  return { ok: true, map: out }
}

function writeDoc(id, text) {
  try {
    fs.mkdirSync(userDocsDir(), { recursive: true })
    const f = path.join(userDocsDir(), `${id}.md`)
    if (String(text).trim() === '') fs.rmSync(f, { force: true })
    else fs.writeFileSync(f, String(text), 'utf-8')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: `写施工说明失败：${err?.message || err}` }
  }
}

// ---------------------------------------------------------------- 统计

/** 系列清单（给前端下拉用）：[{id, name, count}]。 */
export function mgStyleSeries() {
  const map = new Map()
  for (const e of resolved()) {
    const key = e.series
    if (!map.has(key)) map.set(key, { id: key, name: e.seriesName, count: 0 })
    map.get(key).count++
  }
  return [...map.values()]
}

/** 统计（验收 / 诊断用）：总数、按系列、有上游静帧的条数、自定义条数。 */
export function mgStyleStats() {
  const all = resolved()
  const bySeries = {}
  for (const e of all) bySeries[e.series] = (bySeries[e.series] || 0) + 1
  return {
    total: all.length,
    builtin: baseRows().length,
    custom: all.filter((e) => e.custom).length,
    bySeries,
    withStillUpstream: all.filter((e) => e.hasStillUpstream).length,
    shells: all.filter((e) => /原包此条仅有标题/.test(e.summary || '')).length,
    dataFile: DATA_FILE,
    userDocsDir: userDocsDir(),
  }
}
