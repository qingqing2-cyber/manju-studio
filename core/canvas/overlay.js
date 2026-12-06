/**
 * 画布覆盖层（canvas.json）—— 只存「人摆出来的东西」，不存业务数据。
 *
 * 为什么分成两段（照 docs/plans/canvas-fusion.md §3.1）：
 *   业务数据（章节 / 镜头 / 角色 / 台词 / 图 / 视频）**只**在 project.json 里，
 *   画布只是它的一个视图。所以画布文件里绝不放 label、不放 mediaTask、不放任何
 *   业务字段 —— 只放「这个节点摆在哪、折没折、有没有钉住」和用户自己加的
 *   便签 / 分组。
 *
 * 这条边界带来两个好处：
 *   ① 主界面改了数据，画布重开自动就是新的，不需要同步逻辑；
 *   ② 画布怎么折腾都改不坏项目 —— 最坏情况是删掉 canvas.json 重来。
 *
 * 纯本地：只读写项目目录下的一个 json，零网络零模型。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from '../store.js'

export const CANVAS_SCHEMA = 1
export const OVERLAY_FILE = 'canvas.json'

/** 便签的四种颜色，与 style.css 的语义色对齐，不新增颜色变量。 */
export const NOTE_TONES = Object.freeze(['accent', 'ok', 'warn', 'err'])

const s = (v) => (v == null ? '' : String(v))
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)

/** 空覆盖层。所有字段都给默认值，读的时候不用到处判空。 */
export function emptyOverlay() {
  return {
    schema: CANVAS_SCHEMA,
    viewport: { x: 0, y: 0, k: 1 },
    nodes: {},
    notes: [],
    groups: [],
  }
}

export function overlayPath(projectId) {
  const id = s(projectId).trim()
  if (!id) throw new Error('没有项目 id，读不了画布')
  return path.join(projectPath(id), OVERLAY_FILE)
}

/** 视口缩放夹在 0.2 ~ 3 之间：太小看不清、太大一屏只有一个节点。 */
function clampViewport(v) {
  const o = v && typeof v === 'object' ? v : {}
  const k = Math.min(3, Math.max(0.2, num(o.k, 1) || 1))
  return { x: Math.round(num(o.x, 0)), y: Math.round(num(o.y, 0)), k: Math.round(k * 1000) / 1000 }
}

/** 一个节点坐标记录。x/y 必须有限，否则当没摆过。 */
function normNodePos(raw) {
  const o = raw && typeof raw === 'object' ? raw : null
  if (!o) return null
  const x = Number(o.x)
  const y = Number(o.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return {
    x: Math.round(x),
    y: Math.round(y),
    pinned: o.pinned === true,
    collapsed: o.collapsed === true,
  }
}

/**
 * 把磁盘上读到的任意 json 收成合法覆盖层。
 * 坏字段一律丢弃而不是抛错 —— 画布坏了不该让窗口打不开。
 */
export function normalizeOverlay(raw) {
  const base = emptyOverlay()
  const o = raw && typeof raw === 'object' ? raw : {}

  base.viewport = clampViewport(o.viewport)

  if (o.nodes && typeof o.nodes === 'object' && !Array.isArray(o.nodes)) {
    for (const [id, val] of Object.entries(o.nodes)) {
      const key = s(id).trim()
      if (!key) continue
      const pos = normNodePos(val)
      if (pos) base.nodes[key] = pos
    }
  }

  if (Array.isArray(o.notes)) {
    for (const n of o.notes) {
      const item = n && typeof n === 'object' ? n : null
      if (!item) continue
      const id = s(item.id).trim()
      const x = Number(item.x)
      const y = Number(item.y)
      if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue
      base.notes.push({
        id,
        x: Math.round(x),
        y: Math.round(y),
        w: Math.max(120, Math.round(num(item.w, 200))),
        h: Math.max(80, Math.round(num(item.h, 120))),
        text: s(item.text).slice(0, 2000),
        tone: NOTE_TONES.includes(s(item.tone)) ? s(item.tone) : 'accent',
      })
    }
  }

  if (Array.isArray(o.groups)) {
    for (const g of o.groups) {
      const item = g && typeof g === 'object' ? g : null
      if (!item) continue
      const id = s(item.id).trim()
      const x = Number(item.x)
      const y = Number(item.y)
      if (!id || !Number.isFinite(x) || !Number.isFinite(y)) continue
      base.groups.push({
        id,
        x: Math.round(x),
        y: Math.round(y),
        w: Math.max(160, Math.round(num(item.w, 320))),
        h: Math.max(120, Math.round(num(item.h, 220))),
        label: s(item.label).slice(0, 80),
        members: Array.isArray(item.members) ? item.members.map((m) => s(m)).filter(Boolean) : [],
      })
    }
  }

  return base
}

/** 读覆盖层。文件不存在 = 全新画布（不是错误）。 */
export function readOverlay(projectId) {
  const f = overlayPath(projectId)
  if (!fs.existsSync(f)) return { ok: true, existed: false, overlay: emptyOverlay() }
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'))
    return { ok: true, existed: true, overlay: normalizeOverlay(raw) }
  } catch (e) {
    // 写坏了就当新画布，但把原因带回去，界面上可以提示一句。
    return { ok: true, existed: true, broken: true, error: s(e.message), overlay: emptyOverlay() }
  }
}

/** 写覆盖层。只动 canvas.json，绝不碰 project.json。 */
export function writeOverlay(projectId, overlay) {
  const f = overlayPath(projectId)
  const clean = normalizeOverlay(overlay)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(clean, null, 2), 'utf8')
  return { ok: true, file: f, overlay: clean }
}

/** 只改某个节点的位置，其余原样保留。 */
export function patchNodePos(overlay, nodeId, patch = {}) {
  const base = normalizeOverlay(overlay)
  const id = s(nodeId).trim()
  if (!id) return base
  const p = patch && typeof patch === 'object' ? patch : {}
  const prev = base.nodes[id] || { x: 0, y: 0, pinned: false, collapsed: false }
  const next = {
    x: Number.isFinite(Number(p.x)) ? Math.round(Number(p.x)) : prev.x,
    y: Number.isFinite(Number(p.y)) ? Math.round(Number(p.y)) : prev.y,
    pinned: p.pinned === undefined ? prev.pinned : p.pinned === true,
    collapsed: p.collapsed === undefined ? prev.collapsed : p.collapsed === true,
  }
  base.nodes[id] = next
  return base
}

let seq = 0
function newId(prefix) {
  seq = (seq + 1) % 100000
  return `${prefix}-${Date.now().toString(36)}${seq.toString(36)}`
}

export function addNote(overlay, note = {}) {
  const base = normalizeOverlay(overlay)
  const n = note && typeof note === 'object' ? note : {}
  base.notes.push({
    id: newId('note'),
    x: Math.round(num(n.x, 0)),
    y: Math.round(num(n.y, 0)),
    w: Math.max(120, Math.round(num(n.w, 200))),
    h: Math.max(80, Math.round(num(n.h, 120))),
    text: s(n.text).slice(0, 2000),
    tone: NOTE_TONES.includes(s(n.tone)) ? s(n.tone) : 'accent',
  })
  return base
}

export function addGroup(overlay, group = {}) {
  const base = normalizeOverlay(overlay)
  const g = group && typeof group === 'object' ? group : {}
  base.groups.push({
    id: newId('group'),
    x: Math.round(num(g.x, 0)),
    y: Math.round(num(g.y, 0)),
    w: Math.max(160, Math.round(num(g.w, 320))),
    h: Math.max(120, Math.round(num(g.h, 220))),
    label: s(g.label).slice(0, 80),
    members: Array.isArray(g.members) ? g.members.map((m) => s(m)).filter(Boolean) : [],
  })
  return base
}

/**
 * 删便签 / 分组。
 * 业务节点（project/chapter/shot/character）**不在可删范围**——那是项目数据，
 * 要删得回主界面删，画布不提供这条路径。
 */
export function removeItem(overlay, itemId) {
  const base = normalizeOverlay(overlay)
  const id = s(itemId).trim()
  if (!id) return { ok: false, overlay: base, error: '没有给 id' }
  const n = base.notes.length
  const g = base.groups.length
  base.notes = base.notes.filter((x) => x.id !== id)
  base.groups = base.groups.filter((x) => x.id !== id)
  const removed = base.notes.length !== n || base.groups.length !== g
  if (!removed) {
    return { ok: false, overlay: base, error: '画布上只能删便签和分组；章节、镜头、角色请回主界面删。' }
  }
  return { ok: true, overlay: base }
}

export default {
  CANVAS_SCHEMA,
  OVERLAY_FILE,
  NOTE_TONES,
  emptyOverlay,
  overlayPath,
  normalizeOverlay,
  readOverlay,
  writeOverlay,
  patchNodePos,
  addNote,
  addGroup,
  removeItem,
}
