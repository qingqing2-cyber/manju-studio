/**
 * 画布数据层 —— 把「项目结构」和「人摆的位置」合成一张可画的图。
 *
 * 两段式数据（照 docs/plans/canvas-fusion.md §3.1）：
 *   ① 业务段：project.json → readCanvas() 投影成 nodes/edges（只读，不复制业务字段）
 *   ② 覆盖段：<项目>/canvas.json → 位置 / 折叠 / 便签 / 分组
 *
 * 这里只做合并与校验，不碰 Electron、不画图、不联网。画在 renderer/canvas.js。
 */
import { readProject } from '../store.js'
import { readCanvas } from '../flow/toonflow-local.js'
import { layoutCanvas, boundsOf, sizeOf } from './layout.js'
import { readOverlay, normalizeOverlay, emptyOverlay } from './overlay.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

/**
 * 合成画布。
 *
 * @param {object} project  project.json 对象（可为 null，测试用）
 * @param {object} overlay  canvas.json 对象（可为 null）
 * @param {object} opts     { limit }
 * @returns 画布视图模型
 */
export function buildCanvas(project, overlay, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const ov = normalizeOverlay(overlay || emptyOverlay())

  // readCanvas 单页最多 200 个节点（它自己夹的），所以这里要翻页把所有节点收全。
  // 画布必须一次看到全部结构：只画前 200 个，用户会以为项目丢了东西。
  const nodes = []
  const edges = []
  let cursor = 0
  for (let guard = 0; guard < 200; guard++) {
    const page = readCanvas(project, { limit: 200, cursor })
    nodes.push(...arr(page.nodes))
    edges.push(...arr(page.edges))
    if (!page.hasMore || page.nextCursor == null) break
    cursor = page.nextCursor
  }
  // 边随每页返回全图，翻页会重复，按 id 去重。
  const edgeSeen = new Set()
  const uniqEdges = edges.filter((e) => {
    const id = s(e?.id)
    if (!id || edgeSeen.has(id)) return false
    edgeSeen.add(id)
    return true
  })
  void o

  const { positions, layerOf, stats } = layoutCanvas(nodes, ov)
  const bounds = boundsOf(nodes, positions)

  const viewNodes = nodes.map((n) => {
    const id = s(n.id)
    const p = positions[id] || { x: 0, y: 0 }
    const size = sizeOf(s(n.type))
    const rec = ov.nodes[id] || {}
    return {
      id,
      type: s(n.type),
      label: s(n.label),
      data: n.data && typeof n.data === 'object' ? n.data : {},
      x: p.x,
      y: p.y,
      w: size.w,
      h: size.h,
      layer: layerOf[id] || s(n.type),
      pinned: rec.pinned === true,
      collapsed: rec.collapsed === true,
    }
  })

  // 边的两端必须都在节点集合里，否则画出来是一条通向虚空的线。
  const idSet = new Set(viewNodes.map((n) => n.id))
  const viewEdges = uniqEdges
    .filter((e) => idSet.has(s(e.source)) && idSet.has(s(e.target)))
    .map((e) => ({ id: s(e.id), type: s(e.type), source: s(e.source), target: s(e.target) }))

  return {
    ok: true,
    projectId: s(project?.id),
    title: s(project?.title),
    stage: s(project?.stage),
    counts: {
      chapters: arr(project?.chapters).length,
      shots: arr(project?.shots).length,
      characters: arr(project?.characters).length,
      nodes: viewNodes.length,
      edges: viewEdges.length,
    },
    nodes: viewNodes,
    edges: viewEdges,
    notes: ov.notes.map((n) => ({ ...n })),
    groups: ov.groups.map((g) => ({ ...g })),
    viewport: { ...ov.viewport },
    bounds,
    layoutStats: stats,
    overlayExisted: false,
  }
}

/** 给 IPC 用的完整入口：读项目 + 读覆盖层 + 合成。 */
export async function loadCanvas(projectId, opts = {}) {
  const id = s(projectId).trim()
  if (!id) throw new Error('没有项目 id，打不开画布')
  const project = await readProject(id)
  const ovRes = readOverlay(id)
  const view = buildCanvas(project, ovRes.overlay, opts)
  view.overlayExisted = ovRes.existed
  if (ovRes.broken) view.overlayBroken = true
  view.offline = true
  view.networkCalled = false
  view.modelCalled = false
  view.balanceUsed = false
  return view
}

export default { buildCanvas, loadCanvas }
