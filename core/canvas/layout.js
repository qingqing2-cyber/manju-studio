/**
 * 画布自动布局 —— 四层分层：项目 → 章节 → 镜头 → 角色。
 *
 * 为什么不用力导向（force-directed）：
 *   force 布局每次跑结果都不一样，用户摆好一版、重开就全乱了。分镜这种
 *   「一章一批镜头」的数据本身就是分层结构，按层排是最容易读懂也最稳定的。
 *
 * 两条硬规则（照 docs/plans/canvas-fusion.md §3.1）：
 *   ① 已经被用户拖过或 pinned 的节点**不参与布局**，坐标原样保留；
 *   ② 同层节点垂直均分，两两 AABB 不相交。
 *
 * 纯函数：入参不修改，全部新建对象。
 */

export const LAYER_ORDER = Object.freeze(['project', 'chapter', 'shot', 'character'])

/** 每种节点的尺寸。画布上节点框是固定大小，布局要按它算间距。 */
export const NODE_SIZE = Object.freeze({
  project: { w: 200, h: 76 },
  chapter: { w: 190, h: 64 },
  shot: { w: 168, h: 58 },
  character: { w: 168, h: 58 },
  note: { w: 200, h: 120 },
  group: { w: 320, h: 220 },
})

export const GAP_X = 260
export const GAP_Y = 34
export const ORIGIN_X = 80
export const ORIGIN_Y = 80

const s = (v) => (v == null ? '' : String(v))

export function sizeOf(type) {
  return NODE_SIZE[s(type)] || { w: 168, h: 58 }
}

/**
 * 按类型把节点分桶，并保持输入顺序（章节 / 镜头在 project.json 里本来就是顺序的，
 * 打乱会让「第 3 镜跑到第 1 镜上面」）。
 */
function bucketByLayer(nodes) {
  const buckets = { project: [], chapter: [], shot: [], character: [] }
  for (const n of nodes) {
    const t = s(n?.type)
    if (buckets[t]) buckets[t].push(n)
  }
  return buckets
}

/**
 * 计算布局。
 *
 * @param {Array} nodes  readCanvas 返回的节点（含 id / type）
 * @param {object} overlay 覆盖层；overlay.nodes[id] 里已有的位置视为「用户摆过的」
 * @returns {{positions: Record<string,{x:number,y:number}>, layerOf: Record<string,string>, stats: object}}
 */
export function layoutCanvas(nodes, overlay = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const pinned = (overlay && typeof overlay === 'object' && overlay.nodes) || {}
  const buckets = bucketByLayer(list)

  const positions = {}
  const layerOf = {}
  let keptCount = 0
  let laidCount = 0

  for (const layer of LAYER_ORDER) {
    const items = buckets[layer]
    const colX = ORIGIN_X + LAYER_ORDER.indexOf(layer) * GAP_X
    const { h } = sizeOf(layer)
    const stepY = h + GAP_Y

    // 已被用户摆过的先挑出来：它们的坐标不动，也不占布局槽位。
    const free = []
    for (const n of items) {
      const id = s(n?.id)
      if (!id) continue
      layerOf[id] = layer
      const p = pinned[id]
      if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
        positions[id] = { x: Math.round(Number(p.x)), y: Math.round(Number(p.y)) }
        keptCount++
      } else {
        free.push(id)
      }
    }

    // 剩下的一列往下排；超过 60 个就换到右侧下一列，避免一列长到几百屏。
    const PER_COL = 60
    free.forEach((id, i) => {
      const col = Math.floor(i / PER_COL)
      const row = i % PER_COL
      positions[id] = {
        x: colX + col * (sizeOf(layer).w + 40),
        y: ORIGIN_Y + row * stepY,
      }
      laidCount++
    })
  }

  return {
    positions,
    layerOf,
    stats: {
      total: list.length,
      laid: laidCount,
      kept: keptCount,
      perLayer: {
        project: buckets.project.length,
        chapter: buckets.chapter.length,
        shot: buckets.shot.length,
        character: buckets.character.length,
      },
    },
  }
}

/** 两个 AABB 是否相交（贴边不算相交，留 1px 余量避免浮点抖动）。 */
export function aabbOverlap(a, b, pad = 1) {
  if (!a || !b) return false
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  )
}

/**
 * 检查布局结果有没有重叠。测试用它，界面不用（重叠只是难看，不该阻断）。
 * 只比同一层内的节点：不同层横向本来就有 260px 间距。
 */
export function findOverlaps(nodes, positions) {
  const list = Array.isArray(nodes) ? nodes : []
  const pos = positions && typeof positions === 'object' ? positions : {}
  const byLayer = {}
  for (const n of list) {
    const id = s(n?.id)
    const p = pos[id]
    if (!id || !p) continue
    const t = s(n?.type)
    const { w, h } = sizeOf(t)
    ;(byLayer[t] || (byLayer[t] = [])).push({ id, x: p.x, y: p.y, w, h })
  }
  const out = []
  for (const [layer, boxes] of Object.entries(byLayer)) {
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (aabbOverlap(boxes[i], boxes[j])) out.push({ layer, a: boxes[i].id, b: boxes[j].id })
      }
    }
  }
  return out
}

/** 整张图的外接矩形，小地图和「适应窗口」都用它。 */
export function boundsOf(nodes, positions) {
  const list = Array.isArray(nodes) ? nodes : []
  const pos = positions && typeof positions === 'object' ? positions : {}
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of list) {
    const p = pos[s(n?.id)]
    if (!p) continue
    const { w, h } = sizeOf(s(n?.type))
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x + w)
    maxY = Math.max(maxY, p.y + h)
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export default { LAYER_ORDER, NODE_SIZE, GAP_X, GAP_Y, ORIGIN_X, ORIGIN_Y, sizeOf, layoutCanvas, aabbOverlap, findOverlaps, boundsOf }
