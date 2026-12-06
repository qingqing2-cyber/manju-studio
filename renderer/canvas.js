/**
 * 项目画布 —— 原生 SVG，不引任何框架。
 *
 * 为什么不用 Vue Flow：renderer/index.html 的 CSP 是 script-src 'self'，
 * 内联 importmap 被禁；而这个窗口的 CSP 也是同一套，所以第三方库进不来。
 * 好在画布需要的九件事（平移/缩放/拖动/连线/吸附/框选/小地图/网格/右键）
 * 用原生 SVG + Pointer Events 写出来大约 600 行，比引框架再加一层适配更省事。
 *
 * 数据分两段（见 core/canvas/model.js）：
 *   业务段 project.json → 只读，通过 window.manju.canvasLoad 拿
 *   覆盖段 canvas.json → 位置/折叠/便签/分组，通过 window.manju.canvasAct 写
 *
 * 本页面不联网、不调模型、不动余额：只用 window.manju 的本地 IPC。
 */

import { askConfirmUi } from './confirm-ui.js'

const api = window.manju || null

// ---------------------------------------------------------------- 小工具

const $ = (sel) => document.querySelector(sel)
const NS = 'http://www.w3.org/2000/svg'

/** 建 SVG 元素。attrs 里 rx/ry 之类直接设属性。 */
function el(tag, attrs = {}, parent = null) {
  const n = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue
    n.setAttribute(k, String(v))
  }
  if (parent) parent.appendChild(n)
  return n
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

/**
 * 世界网格的基准格宽。
 *
 * drawGrid() 画的是这个数（屏幕上太小才翻倍显示），拖动吸附也必须用同一个数，
 * 否则「看起来对齐了网格、松手却差半格」。要改就只改这一处。
 */
const GRID = 40

/** 把世界坐标吸到格子上。step<=0 表示不吸（按住 Alt 时用）。 */
function snapTo(v, step = GRID) {
  return step > 0 ? Math.round(v / step) * step : Math.round(v)
}

function unwrap(res) {
  if (res && typeof res === 'object' && 'ok' in res) {
    if (res.ok) return res.data
    const e = new Error(res.error || '操作失败')
    if (res.code) e.code = res.code
    if (res.detail) e.detail = res.detail
    throw e
  }
  return res
}

/**
 * 取原始字符串（**不转义**）。
 *
 * 名字刻意不叫 esc：这里所有消费方都是 textContent / createTextNode，
 * 走的是文本节点而不是 innerHTML，转义反而会把 &amp; 当成字面量显示出来。
 * 早先这个名字叫 plain() 但实现是空转义，看着像做了防护、实际没有 ——
 * 谁哪天把消费方改成 innerHTML 就会直接踩进去。改名就是为了让这个假设失效时
 * 立刻报错，而不是安静地变成 XSS。
 */
function plain(text) {
  return String(text == null ? '' : text)
}

/** 把长标签按字数截断，避免撑破节点框。 */
function clip(text, max) {
  const t = plain(text)
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

let toastTimer = 0
function toast(msg, bad = false) {
  const box = $('#cv-toast')
  if (!box) return
  box.textContent = plain(msg)
  box.classList.toggle('bad', Boolean(bad))
  box.classList.add('on')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => box.classList.remove('on'), 2600)
}

function initTheme() {
  try {
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  } catch {
    document.documentElement.dataset.theme = 'light'
  }
}

// ---------------------------------------------------------------- 状态

const state = {
  projectId: '',
  view: null,            // canvasLoad 的返回值
  cam: { x: 0, y: 0, k: 1 },   // 世界→屏幕：screen = world*k + (x,y)
  sel: '',               // 主选中的节点 id（右栏详情看它）
  selSet: new Set(),     // 一起选中的节点 id；至少含 sel。框选/Shift 点选都往这里塞
  selEdge: '',           // 选中的边 id
  drag: null,            // { ids:[], start:{x,y}, origin:Map }
  pan: null,             // { sx, sy, ox, oy }
  link: null,            // { from, x, y }
  marquee: null,         // { x0, y0, x1, y1, add }
  dirty: new Map(),      // id → {x,y}  待写盘的坐标
  saveTimer: 0,
  filterChapter: '',     // 左侧点章节时高亮
}

// ---------------------------------------------------------------- 坐标

function screenToWorld(sx, sy) {
  const { x, y, k } = state.cam
  return { x: (sx - x) / k, y: (sy - y) / k }
}

function worldToScreen(wx, wy) {
  const { x, y, k } = state.cam
  return { x: wx * k + x, y: wy * k + y }
}

/** 一组世界坐标 → 屏幕包围盒（画框选用）。 */
function screenBox(a, b) {
  const p1 = worldToScreen(a.x, a.y)
  const p2 = worldToScreen(b.x, b.y)
  return {
    x: Math.min(p1.x, p2.x),
    y: Math.min(p1.y, p2.y),
    w: Math.abs(p2.x - p1.x),
    h: Math.abs(p2.y - p1.y),
  }
}

// ---------------------------------------------------------------- 网格

function drawGrid() {
  const svg = $('#cv-svg')
  let defs = svg.querySelector('defs#cv-defs')
  if (!defs) {
    defs = el('defs', { id: 'cv-defs' }, svg)
  }
  defs.textContent = ''

  // 网格随缩放变密/变疏：世界格 GRID，屏幕上小于 12px 就跳一级。
  const base = GRID
  let step = base
  while (step * state.cam.k < 12) step *= 2
  const g = el('pattern', {
    id: 'cv-grid-pattern',
    width: step * state.cam.k,
    height: step * state.cam.k,
    patternUnits: 'userSpaceOnUse',
    patternTransform: `translate(${state.cam.x % (step * state.cam.k)} ${state.cam.y % (step * state.cam.k)})`,
  }, defs)
  el('path', {
    d: `M ${step * state.cam.k} 0 L 0 0 0 ${step * state.cam.k}`,
    fill: 'none',
    stroke: 'var(--cv-grid)',
    'stroke-width': 1,
    opacity: 0.55,
  }, g)

  let rect = svg.querySelector('rect#cv-grid-rect')
  if (!rect) {
    rect = el('rect', { id: 'cv-grid-rect', x: 0, y: 0, width: '100%', height: '100%' }, svg)
    rect.setAttribute('fill', 'url(#cv-grid-pattern)')
    rect.setAttribute('pointer-events', 'none')
  }
  rect.setAttribute('fill', 'url(#cv-grid-pattern)')
}

// ---------------------------------------------------------------- 渲染

const LAYER_FILL = {
  project: 'var(--accent-soft)',
  chapter: 'var(--bg-3)',
  shot: 'var(--bg-3)',
  character: 'var(--mat)',
}

const LAYER_STROKE = {
  project: 'var(--accent-line)',
  chapter: 'var(--line-2)',
  shot: 'var(--line-2)',
  character: 'var(--line-2)',
}

function nodeById(id) {
  return state.view ? state.view.nodes.find((n) => n.id === id) : null
}

/** 节点右侧连接点（世界坐标）。 */
function portOf(node) {
  return { x: node.x + node.w, y: node.y + node.h / 2 }
}

/** 节点中心（世界坐标）。 */
function centerOf(node) {
  return { x: node.x + node.w / 2, y: node.y + node.h / 2 }
}

/** 三次贝塞尔：从 (x1,y1) 到 (x2,y2)，水平出入。 */
function bezierPath(x1, y1, x2, y2) {
  const dx = Math.max(40, Math.abs(x2 - x1) * 0.45)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

function render() {
  const svg = $('#cv-svg')
  if (!svg || !state.view) return

  // 保留 defs 和 grid，其余重建 —— 节点数量在千级以内，重建比 diff 简单可靠。
  for (const n of Array.from(svg.childNodes)) {
    if (n.nodeName === 'defs' || n.id === 'cv-grid-rect') continue
    svg.removeChild(n)
  }
  drawGrid()

  const root = el('g', { id: 'cv-world' }, svg)
  root.setAttribute('transform', `translate(${state.cam.x} ${state.cam.y}) scale(${state.cam.k})`)

  const view = state.view
  const byId = new Map(view.nodes.map((n) => [n.id, n]))

  // ---------- 分组框（在最底层） ----------
  const gGroups = el('g', { class: 'cv-groups' }, root)
  for (const g of view.groups || []) {
    el('rect', {
      class: 'cv-group',
      x: g.x, y: g.y, width: g.w, height: g.h,
      rx: 14,
      stroke: 'var(--accent-line)',
    }, gGroups)
    const t = el('text', { class: 'cv-group-label', x: g.x + 10, y: g.y + 18 }, gGroups)
    t.textContent = clip(g.label || '分组', 24)
  }

  // ---------- 边（在节点下面） ----------
  const gEdges = el('g', { class: 'cv-edges' }, root)
  for (const e of view.edges) {
    const a = byId.get(e.source)
    const b = byId.get(e.target)
    if (!a || !b) continue
    const p1 = portOf(a)
    const p2 = { x: b.x, y: b.y + b.h / 2 }
    const path = el('path', {
      class: `cv-edge${e.type === 'casts' ? ' casts' : ''}${state.selEdge === e.id ? ' sel' : ''}`,
      d: bezierPath(p1.x, p1.y, p2.x, p2.y),
      'data-edge': e.id,
    }, gEdges)
    path.style.pointerEvents = 'stroke'
    path.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation()
      state.selEdge = e.id
      setSelection([])
      render()
      renderInspect()
    })
  }

  // ---------- 正在拉的连线 ----------
  if (state.link) {
    const a = byId.get(state.link.from)
    if (a) {
      const p1 = portOf(a)
      el('path', {
        d: bezierPath(p1.x, p1.y, state.link.x, state.link.y),
        fill: 'none',
        stroke: 'var(--accent)',
        'stroke-width': 2,
        'stroke-dasharray': '7 5',
      }, root)
    }
  }

  // ---------- 便签 ----------
  const gNotes = el('g', { class: 'cv-notes' }, root)
  for (const n of view.notes || []) {
    const color = n.tone === 'ok' ? 'var(--ok)'
      : n.tone === 'warn' ? 'var(--warn)'
        : n.tone === 'err' ? 'var(--err)' : 'var(--accent)'
    el('rect', {
      class: 'cv-note', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10,
      fill: 'var(--bg-3)', stroke: color,
    }, gNotes)
    const lines = String(n.text || '').split('\n').slice(0, 6)
    lines.forEach((ln, i) => {
      const t = el('text', {
        class: 'cv-note-text', x: n.x + 10, y: n.y + 22 + i * 17,
      }, gNotes)
      t.textContent = clip(ln, Math.floor((n.w - 20) / 11))
    })
  }

  // ---------- 节点 ----------
  const gNodes = el('g', { class: 'cv-nodes' }, root)
  for (const n of view.nodes) {
    const dim = state.filterChapter && n.type === 'shot' && !isShotInChapter(n.id, state.filterChapter)
    const picked = state.selSet.has(n.id)
    const g = el('g', {
      class: `cv-node${picked ? ' sel' : ''}${state.sel === n.id && picked ? ' primary' : ''}${n.pinned ? ' pinned' : ''}`,
      'data-id': n.id,
      opacity: dim ? 0.28 : 1,
    }, gNodes)

    el('rect', {
      class: 'cv-node-box',
      x: n.x, y: n.y, width: n.w, height: n.h, rx: 10,
      fill: LAYER_FILL[n.type] || 'var(--bg-3)',
      stroke: LAYER_STROKE[n.type] || 'var(--line-2)',
    }, g)

    const label = el('text', { class: 'cv-node-label', x: n.x + 10, y: n.y + 22 }, g)
    label.textContent = clip(n.label || n.id, Math.floor((n.w - 20) / 12))

    const sub = el('text', { class: 'cv-node-sub', x: n.x + 10, y: n.y + n.h - 10 }, g)
    sub.textContent = subOf(n)

    // 右侧连接点：拖它出来拉线。
    const p = portOf(n)
    const port = el('circle', {
      class: 'cv-port', cx: p.x, cy: p.y, r: 5, 'data-port': n.id,
    }, g)
    port.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation()
      ev.preventDefault()
      const w = screenToWorld(ev.clientX, ev.clientY)
      state.link = { from: n.id, x: w.x, y: w.y }
      $('#cv-svg').setPointerCapture(ev.pointerId)
      render()
    })

    g.addEventListener('pointerdown', (ev) => onNodeDown(ev, n))
  }

  // ---------- 框选矩形 ----------
  if (state.marquee) {
    const m = state.marquee
    const b = screenBox({ x: m.x0, y: m.y0 }, { x: m.x1, y: m.y1 })
    const inv = 1 / state.cam.k
    el('rect', {
      class: 'cv-marquee',
      x: b.x * inv - state.cam.x * inv, y: b.y * inv - state.cam.y * inv,
      width: b.w * inv, height: b.h * inv,
    }, root)
  }

  renderMini()
  renderStat()
}

function subOf(n) {
  const d = n.data || {}
  if (n.type === 'project') return `${d.chapters ?? 0} 章 · ${d.shots ?? 0} 镜 · ${d.characters ?? 0} 角色`
  if (n.type === 'chapter') return `${d.shots ?? 0} 镜`
  if (n.type === 'shot') return [d.shotSize, d.hasImage ? '有图' : '', d.hasVideo ? '有视频' : ''].filter(Boolean).join(' · ') || '镜头'
  if (n.type === 'character') return d.role || '角色'
  return ''
}

function isShotInChapter(shotId, chapterId) {
  if (!state.view) return true
  const edge = state.view.edges.find((e) => e.type === 'contains' && e.target === shotId)
  return !edge || edge.source === chapterId
}

function renderStat() {
  const v = state.view
  const box = $('#cv-stat')
  if (!box || !v) return
  box.textContent = `${v.counts.chapters} 章 · ${v.counts.shots} 镜 · ${v.counts.characters} 角色`
}

// ---------------------------------------------------------------- 小地图

function renderMini() {
  const svg = $('#cv-mini-svg')
  if (!svg || !state.view) return
  svg.textContent = ''
  const b = state.view.bounds
  if (!b || !b.w || !b.h) return
  const pad = 8
  const scale = Math.min((190 - pad * 2) / b.w, (130 - pad * 2) / b.h)
  const ox = pad + (190 - pad * 2 - b.w * scale) / 2
  const oy = pad + (130 - pad * 2 - b.h * scale) / 2

  const g = el('g', { transform: `translate(${ox} ${oy}) scale(${scale})` }, svg)
  for (const n of state.view.nodes) {
    el('rect', {
      x: n.x, y: n.y, width: n.w, height: n.h, rx: 6,
      fill: LAYER_FILL[n.type] || 'var(--bg-3)',
      stroke: LAYER_STROKE[n.type] || 'var(--line-2)',
      'stroke-width': 2 / scale,
    }, g)
  }

  // 视口框
  const stage = $('#cv-stage')
  if (stage) {
    const w = stage.clientWidth
    const h = stage.clientHeight
    const tl = screenToWorld(0, 0)
    const br = screenToWorld(w, h)
    el('rect', {
      x: tl.x, y: tl.y, width: br.x - tl.x, height: br.y - tl.y,
      fill: 'var(--accent-soft)', stroke: 'var(--accent)',
      'stroke-width': 2 / scale, opacity: 0.5,
    }, g)
  }
}

// ---------------------------------------------------------------- 拖动 / 平移 / 框选

/**
 * 选中的节点集合变更后统一收口。
 *
 * state.sel 是「主选中」（右栏详情看它），state.selSet 是「一起动的那些」。
 * 两者必须始终自洽：selSet 非空时 sel 一定在里面；selSet 空了 sel 也清掉。
 * 只写这两个字段、忘了刷界面，是这类多选最容易出的 bug —— 所以统一走这里。
 */
function setSelection(ids, primary = '') {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean)
  state.selSet = new Set(list)
  state.sel = list.includes(primary) ? primary : (list[0] || '')
}

function onNodeDown(ev, node) {
  ev.stopPropagation()
  ev.preventDefault()
  if (ev.button !== 0) return

  // Shift 点：把这一项加进/移出选中集，不动拖动（想成组拖动就按住 Shift 拖已选中的那一个）。
  if (ev.shiftKey) {
    if (state.selSet.has(node.id)) {
      state.selSet.delete(node.id)
      setSelection([...state.selSet])
    } else {
      setSelection([...state.selSet, node.id], node.id)
    }
    state.selEdge = ''
    render()
    renderInspect()
    return
  }

  // 点在「已经多选中的某一个」上：整组一起拖，不把选择缩成一个。
  // 点在别的节点上：正常单选。
  if (!(state.selSet.has(node.id) && state.selSet.size > 1)) {
    setSelection([node.id], node.id)
  } else {
    state.sel = node.id
  }
  state.selEdge = ''
  render()
  renderInspect()

  const w = screenToWorld(ev.clientX, ev.clientY)
  const ids = [...state.selSet]
  const origin = new Map()
  for (const id of ids) {
    const n = nodeById(id)
    if (n) origin.set(id, { x: n.x, y: n.y })
  }
  state.drag = { ids, start: w, origin }
  $('#cv-svg').setPointerCapture(ev.pointerId)
}

function onPointerMove(ev) {
  const svg = $('#cv-svg')

  // 拉连线
  if (state.link) {
    const w = screenToWorld(ev.clientX, ev.clientY)
    state.link.x = w.x
    state.link.y = w.y
    render()
    return
  }

  // 平移
  if (state.pan) {
    state.cam.x = state.pan.ox + (ev.clientX - state.pan.sx)
    state.cam.y = state.pan.oy + (ev.clientY - state.pan.sy)
    render()
    return
  }

  // 框选
  if (state.marquee) {
    const w = screenToWorld(ev.clientX, ev.clientY)
    state.marquee.x1 = w.x
    state.marquee.y1 = w.y
    render()
    return
  }

  // 拖节点
  if (state.drag) {
    const w = screenToWorld(ev.clientX, ev.clientY)
    const dx = w.x - state.drag.start.x
    const dy = w.y - state.drag.start.y
    // 按住 Alt 不吸附：有时候就是要摆一个「差半格」的错位。
    const step = ev.altKey ? 0 : GRID
    // 多选时按「整组左上角」吸，不按各自原点吸 —— 否则组内相对位置会被拉歪。
    let anchorX = 0
    let anchorY = 0
    if (step > 0) {
      let minX = Infinity
      let minY = Infinity
      for (const id of state.drag.ids) {
        const o = state.drag.origin.get(id)
        if (!o) continue
        if (o.x < minX) minX = o.x
        if (o.y < minY) minY = o.y
      }
      if (Number.isFinite(minX)) {
        anchorX = snapTo(minX + dx, step) - (minX + dx)
        anchorY = snapTo(minY + dy, step) - (minY + dy)
      }
    }
    for (const id of state.drag.ids) {
      const n = nodeById(id)
      const o = state.drag.origin.get(id)
      if (!n || !o) continue
      n.x = Math.round(o.x + dx + anchorX)
      n.y = Math.round(o.y + dy + anchorY)
      state.dirty.set(id, { x: n.x, y: n.y })
    }
    render()
    return
  }

  if (svg) svg.classList.remove('panning')
}

function onPointerUp(ev) {
  const svg = $('#cv-svg')

  if (state.link) {
    // 松手位置落在哪个节点上 → 尝试连线
    const target = hitNodeAt(ev.clientX, ev.clientY)
    const from = state.link.from
    state.link = null
    if (target && target !== from) connect(from, target)
    else render()
    if (svg) svg.releasePointerCapture?.(ev.pointerId)
    return
  }

  if (state.pan) {
    state.pan = null
    if (svg) {
      svg.classList.remove('panning')
      svg.releasePointerCapture?.(ev.pointerId)
    }
    return
  }

  if (state.marquee) {
    const m = state.marquee
    state.marquee = null
    const ids = nodesInBox(m.x0, m.y0, m.x1, m.y1)
    // 按住 Shift 框选 = 往已有选中里加，不替换。
    const merged = m.add ? [...new Set([...state.selSet, ...ids])] : ids
    setSelection(merged)
    render()
    renderInspect()
    if (merged.length) toast(`选中 ${merged.length} 个，可以一起拖`)
    else toast('框选是空的')
    return
  }

  if (state.drag) {
    const drag = state.drag
    state.drag = null
    if (svg) svg.releasePointerCapture?.(ev.pointerId)
    scheduleSave()
    // 镜头被拖到别的章节范围内 → 问一句要不要换章
    for (const id of drag.ids) {
      const n = nodeById(id)
      if (!n || n.type !== 'shot') continue
      const hit = chapterUnderNode(n)
      if (hit) promptMoveShot(n, hit)
    }
    return
  }
}

function hitNodeAt(sx, sy) {
  const w = screenToWorld(sx, sy)
  const list = state.view ? state.view.nodes : []
  for (let i = list.length - 1; i >= 0; i--) {
    const n = list[i]
    if (w.x >= n.x && w.x <= n.x + n.w && w.y >= n.y && w.y <= n.y + n.h) return n.id
  }
  return ''
}

/**
 * 框选：世界矩形与节点矩形「相交」就算选中。
 *
 * 原来是「完全包含」判定，得把框拉得比节点大一圈才算上，手一抖就漏。
 * 相交判定是画布工具的通例（Figma / Figma-like 都一样）。
 */
function nodesInBox(x0, y0, x1, y1) {
  const ax = Math.min(x0, x1)
  const bx = Math.max(x0, x1)
  const ay = Math.min(y0, y1)
  const by = Math.max(y0, y1)
  return (state.view ? state.view.nodes : [])
    .filter((n) => n.x < bx && n.x + n.w > ax && n.y < by && n.y + n.h > ay)
    .map((n) => n.id)
}

/** 镜头中心落在哪个章节框里（只看章节节点）。 */
function chapterUnderNode(node) {
  const c = centerOf(node)
  const chapters = (state.view ? state.view.nodes : []).filter((n) => n.type === 'chapter')
  for (const ch of chapters) {
    if (c.x >= ch.x && c.x <= ch.x + ch.w && c.y >= ch.y && c.y <= ch.y + ch.h) {
      return `chapter:${ch.data?.rawId || ch.id.split(':')[1]}`
    }
  }
  return ''
}

async function promptMoveShot(node, toChapterId) {
  const shotId = node.id.split(':')[1]
  const cur = state.view.edges.find((e) => e.type === 'contains' && e.target === node.id)
  const fromChapter = cur ? cur.source.split(':')[1] : ''
  const toId = toChapterId.split(':')[1]
  if (fromChapter === toId) return

  const chName = nodeById(toChapterId)?.label || toId
  const yes = await askConfirmUi({
    title: `把「${node.label || shotId}」挪到「${chName}」？`,
    body: '这会改项目结构（镜头换章），不只是摆位置。',
    okText: '挪过去',
  })
  if (!yes) {
    // 拒绝就弹回原位
    const cur2 = nodeById(node.id)
    if (cur2 && fromChapter) {
      const ch = nodeById(`chapter:${fromChapter}`)
      if (ch) {
        cur2.x = ch.x + ch.w + 40
        cur2.y = ch.y
      }
    }
    render()
    return
  }
  act({ action: 'dropShot', nodeId: node.id, toChapterId, x: node.x, y: node.y })
}

function scheduleSave() {
  clearTimeout(state.saveTimer)
  state.saveTimer = setTimeout(flushPositions, 400)
}

/** 把攒下的坐标一次写回 canvas.json。 */
async function flushPositions() {
  if (!api || !state.projectId || !state.dirty.size) return
  const entries = Array.from(state.dirty.entries())
  state.dirty.clear()
  try {
    for (const [id, pos] of entries) {
      await api.canvasAct(state.projectId, { action: 'move', nodeId: id, x: pos.x, y: pos.y })
    }
  } catch (e) {
    toast(`位置没存上：${e.message}`, true)
  }
}

// ---------------------------------------------------------------- 连线

async function connect(source, target) {
  try {
    const r = unwrap(await api.canvasAct(state.projectId, { action: 'connect', source, target }))
    if (r && r.ok === false) {
      toast(r.say || '这条线连不上', true)
      render()
      return
    }
    toast(r.say || '连上了')
    if (r && r.view) {
      state.view = r.view
      state.cam = { ...state.view.viewport }
    } else {
      await load()
    }
    render()
    renderInspect()
  } catch (e) {
    toast(e.message, true)
    render()
  }
}

// ---------------------------------------------------------------- 跳主界面

/**
 * 双击节点 → 回到主界面并定位到它。
 *
 * 画布只摆位置，改内容要在主界面做（那里有卡片、有工具栏、有 Agent）。
 * 所以这里不复制编辑能力，只做一件事：告诉主窗口「打开这个项目的这个对象」，
 * 主窗口自己切标签、滚到卡、闪一下。画布窗口不关 —— 人常常是「看两眼再回来」。
 */
async function openInMain(nodeId) {
  const n = nodeById(nodeId)
  if (!n) return
  if (n.type === 'note' || n.type === 'group') {
    toast('便签和分组只在画布上，主界面没有对应的卡')
    return
  }
  const target = targetOfNode(n)
  if (!target) {
    toast('这一项没有对应的主界面卡片')
    return
  }
  if (!api || !api.focusMain) {
    toast('这个版本还不支持跳主界面，请从主窗口手动打开项目', true)
    return
  }
  try {
    const r = await api.focusMain(state.projectId, target)
    const d = r && r.ok === false ? null : (r?.data ?? r)
    if (!d || d.ok === false) {
      toast(d?.error || r?.error || '主界面没能切过去', true)
      return
    }
    toast(d.say || '已切到主界面')
  } catch (e) {
    toast(e.message, true)
  }
}

/**
 * 节点 → 主界面该定位到哪儿。
 *
 * 三种业务节点各有各的去处：章节/镜头都落在「分镜」或「章节」标签页，
 * 角色落在「角色」标签页。id 前缀去掉就是业务 id（见 toonflow-local.readCanvas）。
 */
function targetOfNode(n) {
  const raw = n.id.slice(n.id.indexOf(':') + 1)
  if (n.type === 'project') return { tab: 'chapters' }
  if (n.type === 'chapter') return { tab: 'chapters', chapterId: raw }
  if (n.type === 'shot') return { tab: 'script', shotId: raw, chapterId: n.data?.chapterId || '' }
  if (n.type === 'character') return { tab: 'characters', characterName: n.label || raw }
  return null
}

// ---------------------------------------------------------------- 右键菜单

function closeMenu() {
  const old = document.querySelector('.cv-menu')
  if (old) old.remove()
}

function openMenu(clientX, clientY, nodeId) {
  closeMenu()
  const stage = $('#cv-stage')
  if (!stage) return
  const box = stage.getBoundingClientRect()
  const menu = document.createElement('div')
  menu.className = 'cv-menu'
  menu.style.left = `${clientX - box.left}px`
  menu.style.top = `${clientY - box.top}px`

  const node = nodeId ? nodeById(nodeId) : null

  const mk = (label, fn, disabled = false) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.disabled = disabled
    b.addEventListener('click', () => {
      closeMenu()
      fn()
    })
    menu.appendChild(b)
  }

  if (node) {
    mk(node.pinned ? '取消钉住' : '钉住位置', () => act({
      action: 'move', nodeId: node.id, x: node.x, y: node.y, pinned: !node.pinned,
    }))
    mk('跳到主界面看这一项', () => openInMain(node.id), node.type === 'note' || node.type === 'group')
    if (state.selSet.size > 1) {
      mk(`把选中的 ${state.selSet.size} 个都钉住`, async () => {
        for (const id of state.selSet) {
          const n2 = nodeById(id)
          if (!n2 || n2.pinned) continue
          await act({ action: 'move', nodeId: n2.id, x: n2.x, y: n2.y, pinned: true })
        }
        toast(`钉住了 ${state.selSet.size} 个`)
      })
    }
    menu.appendChild(document.createElement('hr'))
    if (node.type === 'note' || node.type === 'group') {
      mk('删掉它', () => act({ action: 'remove', nodeId: node.id }))
    } else {
      mk('删掉它', () => toast('项目数据不在画布上删；要删请回主界面', true), true)
    }
  } else {
    const w = screenToWorld(clientX, clientY)
    mk('在这里加便签', () => act({ action: 'addNote', x: Math.round(w.x), y: Math.round(w.y), text: '在这里写点什么' }))
    mk('在这里加分组框', () => act({ action: 'addGroup', x: Math.round(w.x), y: Math.round(w.y), label: '新分组' }))
    menu.appendChild(document.createElement('hr'))
    mk('适应窗口', fitView)
    mk('重新排布', resetLayout)
  }

  stage.appendChild(menu)
}

// ---------------------------------------------------------------- 动作

async function act(payload) {
  if (!api || !state.projectId) return
  try {
    const r = unwrap(await api.canvasAct(state.projectId, payload))
    if (r && r.ok === false) {
      toast(r.say || '这个动作没做成', true)
      return
    }
    toast(r.say || '好了')
    if (r && r.view) state.view = r.view
    else await load()
    render()
    renderInspect()
  } catch (e) {
    toast(e.message, true)
  }
}

function fitView() {
  const stage = $('#cv-stage')
  if (!stage || !state.view) return
  const b = state.view.bounds
  const w = stage.clientWidth
  const h = stage.clientHeight
  if (!b || !b.w || !b.h || !w || !h) return
  const pad = 60
  const k = clamp(Math.min((w - pad * 2) / b.w, (h - pad * 2) / b.h), 0.2, 3)
  state.cam = {
    k,
    x: (w - b.w * k) / 2 - b.x * k,
    y: (h - b.h * k) / 2 - b.y * k,
  }
  render()
  saveViewport()
}

async function resetLayout() {
  const yes = await askConfirmUi({
    title: '重新排布？',
    body: '所有节点会摆回自动位置，你自己挪过的位置会丢。',
    okText: '重新排',
  })
  if (!yes) return
  if (!api || !state.projectId) return
  try {
    await api.canvasSave(state.projectId, { schema: 1, viewport: state.view?.viewport || { x: 0, y: 0, k: 1 }, nodes: {}, notes: state.view?.notes || [], groups: state.view?.groups || [] })
    await load()
    fitView()
    toast('排回去了')
  } catch (e) {
    toast(e.message, true)
  }
}

let viewportTimer = 0
function saveViewport() {
  clearTimeout(viewportTimer)
  viewportTimer = setTimeout(async () => {
    if (!api || !state.projectId) return
    try {
      await api.canvasAct(state.projectId, {
        action: 'saveViewport', x: state.cam.x, y: state.cam.y, k: state.cam.k,
      })
    } catch {
      /* 视角存不上不影响用 */
    }
  }, 700)
}

// ---------------------------------------------------------------- 右栏

function renderInspect() {
  const box = $('#cv-inspect')
  if (!box) return
  box.textContent = ''

  if (state.selEdge) {
    const e = state.view ? state.view.edges.find((x) => x.id === state.selEdge) : null
    if (e) {
      const kv = document.createElement('div')
      kv.className = 'cv-kv'
      kv.innerHTML = ''
      const add = (k, v) => {
        const p = document.createElement('div')
        p.innerHTML = ''
        const b = document.createElement('b')
        b.textContent = k
        p.appendChild(b)
        p.appendChild(document.createTextNode(`：${plain(v)}`))
        kv.appendChild(p)
      }
      add('连线类型', e.type === 'casts' ? '镜头 → 角色' : '包含')
      add('起点', nodeById(e.source)?.label || e.source)
      add('终点', nodeById(e.target)?.label || e.target)
      box.className = ''
      box.appendChild(kv)
      return
    }
  }

  const n = state.sel ? nodeById(state.sel) : null
  if (!n) {
    box.className = 'cv-empty'
    box.textContent = '在画布上点一个节点看看。'
    return
  }

  box.className = ''
  const kv = document.createElement('div')
  kv.className = 'cv-kv'
  const add = (k, v) => {
    const p = document.createElement('div')
    const b = document.createElement('b')
    b.textContent = k
    p.appendChild(b)
    p.appendChild(document.createTextNode(`：${plain(v)}`))
    kv.appendChild(p)
  }
  // 多选时先报个数，再说主选中那一个的详情 —— 不然人会以为「只选中了一个」。
  if (state.selSet.size > 1) {
    add('已选中', `${state.selSet.size} 个（拖任意一个都整组动）`)
    const counts = new Map()
    for (const id of state.selSet) {
      const t = nodeById(id)?.type || '?'
      counts.set(t, (counts.get(t) || 0) + 1)
    }
    const name = { project: '项目', chapter: '章节', shot: '镜头', character: '角色', note: '便签', group: '分组' }
    add('构成', [...counts].map(([t, c]) => `${name[t] || t} ${c}`).join(' · '))
  }
  add('类型', { project: '项目', chapter: '章节', shot: '镜头', character: '角色', note: '便签', group: '分组' }[n.type] || n.type)
  add('名称', n.label || n.id)
  add('位置', `${n.x}, ${n.y}`)
  add('尺寸', `${n.w} × ${n.h}`)
  if (n.pinned) add('状态', '已钉住（重新排布不动它）')

  const d = n.data || {}
  if (n.type === 'shot') {
    if (d.shotSize) add('景别', d.shotSize)
    if (d.visualZh) add('画面', clip(d.visualZh, 60))
    if (Array.isArray(d.refCharacters) && d.refCharacters.length) add('出场', d.refCharacters.join('、'))
    add('有分镜图', d.hasImage ? '有' : '还没有')
    add('有视频', d.hasVideo ? '有' : '还没有')
  }
  if (n.type === 'character') {
    if (d.role) add('定位', d.role)
    if (d.look) add('外貌', clip(d.look, 60))
  }
  if (n.type === 'chapter') {
    add('镜头数', d.shots ?? 0)
  }
  box.appendChild(kv)

  const tip = document.createElement('p')
  tip.style.cssText = 'margin:10px 0 0;color:var(--fg-3);font-size:11.5px;line-height:1.7'
  tip.textContent = n.type === 'shot'
    ? '把这一镜拖到别的章节框里，会问你要不要换章。'
    : '拖节点摆位置只写 canvas.json，项目数据一个字节不动。'
  box.appendChild(tip)
}

// ---------------------------------------------------------------- 左侧章节树

function renderTree() {
  const ul = $('#cv-tree')
  if (!ul || !state.view) return
  ul.textContent = ''

  const all = document.createElement('li')
  all.textContent = '全部章节'
  if (!state.filterChapter) all.className = 'on'
  all.addEventListener('click', () => {
    state.filterChapter = ''
    renderTree()
    render()
  })
  ul.appendChild(all)

  const chapters = state.view.nodes.filter((n) => n.type === 'chapter')
  for (const ch of chapters) {
    const li = document.createElement('li')
    li.className = state.filterChapter === ch.id ? 'on' : ''
    const name = document.createElement('span')
    name.textContent = clip(ch.label || ch.id, 14)
    li.appendChild(name)
    const num = document.createElement('span')
    num.className = 'n'
    num.textContent = String(ch.data?.shots ?? '')
    li.appendChild(num)
    li.addEventListener('click', () => {
      state.filterChapter = state.filterChapter === ch.id ? '' : ch.id
      renderTree()
      render()
      // 点章节 → 视野挪到它
      const stage = $('#cv-stage')
      if (stage && state.filterChapter) {
        const c = centerOf(ch)
        state.cam.x = stage.clientWidth / 2 - c.x * state.cam.k
        state.cam.y = stage.clientHeight / 2 - c.y * state.cam.k
        render()
        saveViewport()
      }
    })
    ul.appendChild(li)
  }
}

// ---------------------------------------------------------------- 加载

async function load() {
  if (!api) {
    toast('preload 没加载，画布读不到数据', true)
    return
  }
  const view = unwrap(await api.canvasLoad(state.projectId))
  state.view = view
  state.cam = { ...view.viewport }
  $('#cv-title').textContent = view.title ? `${view.title} · 画布` : '项目画布'
  $('#cv-sub').textContent = `${view.counts.chapters} 章 ${view.counts.shots} 镜 ${view.counts.characters} 角色`

  const chip = $('#cv-state')
  if (chip) {
    chip.textContent = view.overlayExisted ? '本地 · 已存位置' : '本地 · 首次打开'
    chip.className = `cv-chip ${view.overlayBroken ? 'bad' : 'ok'}`
    if (view.overlayBroken) chip.textContent = '本地 · 位置文件坏了，已重排'
  }

  renderTree()
  render()
  renderInspect()

  if (!view.overlayExisted) {
    // 第一次打开：自动适应窗口，省得人一进来看到空白。
    requestAnimationFrame(fitView)
  }
}

// ---------------------------------------------------------------- 事件绑定

function bindEvents() {
  const svg = $('#cv-svg')
  const stage = $('#cv-stage')

  svg.addEventListener('pointerdown', (ev) => {
    if (ev.button === 1 || (ev.button === 0 && ev.altKey)) {
      // 中键 / Alt+左键 = 平移
      state.pan = { sx: ev.clientX, sy: ev.clientY, ox: state.cam.x, oy: state.cam.y }
      svg.classList.add('panning')
      svg.setPointerCapture(ev.pointerId)
      return
    }
    if (ev.button !== 0) return
    // 空白处按下：开始框选（Shift 才框选，否则平移，见下）
    if (ev.shiftKey) {
      const w = screenToWorld(ev.clientX, ev.clientY)
      // add=true：这次框选往已有选中里加，不替换（点节点时也是这个 Shift 语义）
      state.marquee = { x0: w.x, y0: w.y, x1: w.x, y1: w.y, add: true }
      svg.setPointerCapture(ev.pointerId)
      return
    }
    state.pan = { sx: ev.clientX, sy: ev.clientY, ox: state.cam.x, oy: state.cam.y }
    svg.classList.add('panning')
    svg.setPointerCapture(ev.pointerId)
    setSelection([])
    state.selEdge = ''
    render()
    renderInspect()
    closeMenu()
  })

  svg.addEventListener('pointermove', onPointerMove)
  svg.addEventListener('pointerup', onPointerUp)
  svg.addEventListener('pointercancel', onPointerUp)

  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault()
    const rect = svg.getBoundingClientRect()
    const sx = ev.clientX - rect.left
    const sy = ev.clientY - rect.top
    const before = screenToWorld(sx, sy)
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12
    const k = clamp(state.cam.k * factor, 0.2, 3)
    state.cam.k = k
    // 保持鼠标下的世界点不动
    state.cam.x = sx - before.x * k
    state.cam.y = sy - before.y * k
    render()
    saveViewport()
  }, { passive: false })

  svg.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    const id = hitNodeAt(ev.clientX, ev.clientY)
    if (id && !state.selSet.has(id)) {
      // 右键点在没选中的节点上 → 换成只选它。点在已选中的节点上 → 保留整组。
      setSelection([id], id)
      render()
      renderInspect()
    }
    openMenu(ev.clientX, ev.clientY, id)
  })

  // 双击节点 → 回主界面定位到它（章节 / 角色 / 镜头各自跳到对应标签页）。
  svg.addEventListener('dblclick', (ev) => {
    const id = hitNodeAt(ev.clientX, ev.clientY)
    if (id) openInMain(id)
  })

  document.addEventListener('pointerdown', (ev) => {
    if (!ev.target.closest?.('.cv-menu')) closeMenu()
  })

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (state.link) { state.link = null; render() }
      closeMenu()
    }
    // Ctrl/Cmd+A：全选（多选一起拖的前提，不然只能一个个 Shift 点）
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'a' || ev.key === 'A')) {
      if (!state.view) return
      ev.preventDefault()
      setSelection(state.view.nodes.map((n) => n.id))
      render()
      renderInspect()
      toast(`全选 ${state.selSet.size} 个`)
      return
    }
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      // 只删便签和分组；项目数据不在画布上删。
      const ids = [...state.selSet].filter((id) => {
        const n = nodeById(id)
        return n && (n.type === 'note' || n.type === 'group')
      })
      for (const id of ids) act({ action: 'remove', nodeId: id })
      if (!ids.length && state.sel) {
        const n = nodeById(state.sel)
        if (n && n.type !== 'note' && n.type !== 'group') {
          toast('项目数据不在画布上删；要删请回主界面', true)
        }
      }
    }
  })

  stage.addEventListener('dragover', (ev) => ev.preventDefault())

  $('#cv-fit').addEventListener('click', fitView)
  $('#cv-reset').addEventListener('click', resetLayout)
  $('#cv-close').addEventListener('click', () => window.close())

  window.addEventListener('resize', () => render())
  window.addEventListener('beforeunload', () => {
    // 关窗前把没写完的位置刷一次（同步尽力而为）
    if (state.dirty.size) flushPositions()
  })
}

// ---------------------------------------------------------------- 启动

async function init() {
  initTheme()
  const params = new URLSearchParams(location.search)
  state.projectId = params.get('project') || ''
  // 2026-12-06 审计：原来这条早退发生在 bindEvents 之前，于是「关掉窗口」这个
  // 唯一的出路也没绑上 —— 用户被关在一个没有任何反应的窗口里，只能 Alt+F4。
  // 这一条分支上单独把关闭接上；正常路径仍由 bindEvents 统一绑定，不重复挂。
  $('#cv-close')?.addEventListener('click', () => window.close())
  if (!state.projectId) {
    $('#cv-sub').textContent = '没带项目 id，不知道画哪个项目'
    toast('没带项目 id，画布打不开；关掉这个窗口回主界面打开一个项目', true)
    return
  }
  bindEvents()
  try {
    await load()
  } catch (e) {
    $('#cv-sub').textContent = '读不出来'
    toast(e.message, true)
  }
}

init().then(
  () => window.__markBooted?.(),
  () => window.__markBooted?.(),
)
