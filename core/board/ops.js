/**
 * 章板的「编辑算子」—— 分组、副本、粘贴、整理。
 *
 * 和 bind.js 的分工：bind.js 管「连线即绑定」那条主线（连上就改卡片字段），
 * 这里管**结构和排版**：谁和谁一组、复制一份、重新摆整齐。两者都是纯函数，
 * 入参 chapter 深拷贝后再改，不原地动。
 *
 * 分组的存法：节点上一个 `group` 字符串（组 id）。不用单独一张 groups 表 ——
 * 组没有名字、没有颜色、没有属性，只有「谁和谁是一伙的」这一个事实，
 * 存在节点上就不会出现「组表里有一组但板上一个成员都没有」这种半截状态。
 * 组的包围盒按成员实时算，成员挪了框自己跟着走。
 */
import { CARD_SIZE, cardIdOf } from './store.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

const GEN = Object.freeze(['image', 'video', 'audio'])
const SOURCE = Object.freeze(['character', 'line', 'shot'])

/** 和 bind.js 一样的深拷贝（两处各自持有一份，避免循环 import）。 */
export function cloneChapter(ch) {
  return {
    nodes: arr(ch?.nodes).map((n) => ({ ...n, refs: Array.isArray(n.refs) ? [...n.refs] : n.refs })),
    edges: arr(ch?.edges).map((e) => ({ ...e })),
    viewport: { ...(ch?.viewport || { x: 0, y: 0, k: 1 }) },
    seeded: Boolean(ch?.seeded),
    seedVersion: Number(ch?.seedVersion) || 0,
  }
}

export function nodeOf(chapter, id) {
  return arr(chapter?.nodes).find((n) => s(n.id) === s(id)) || null
}

/** 组 id：`g1`、`g2`…，取第一个没被占的。 */
function nextGroupId(ch) {
  const used = new Set(arr(ch.nodes).map((n) => s(n.group)).filter(Boolean))
  let i = 1
  while (used.has(`g${i}`)) i += 1
  return `g${i}`
}

/**
 * 成组：给选中的卡打上同一个组 id。
 *
 * 已经被分到别的组的卡会被**拉过来**（而不是拒绝）—— 用户框选了几张、
 * 其中两张原本属于另一组，他的意思显然是「这些现在是一组」。
 * 原来那组如果因此空了，自然就消失了（组只存在于成员身上）。
 */
export function groupCards(chapter, ids) {
  const ch = cloneChapter(chapter)
  const want = new Set(arr(ids).map(s).filter(Boolean))
  const members = ch.nodes.filter((n) => want.has(s(n.id)))
  if (members.length < 2) return { ok: false, chapter: ch, say: '至少选两张卡才能成组' }
  const gid = nextGroupId(ch)
  for (const n of members) n.group = gid
  return { ok: true, chapter: ch, say: `成组：${members.length} 张卡`, group: gid }
}

/**
 * 合并分组：把选中的卡所在的**所有组**并成一个。
 * 选中的卡本身不属于任何组时，就当成一次普通的成组。
 */
export function mergeGroups(chapter, ids) {
  const ch = cloneChapter(chapter)
  const want = new Set(arr(ids).map(s).filter(Boolean))
  const hit = ch.nodes.filter((n) => want.has(s(n.id)))
  if (!hit.length) return { ok: false, chapter: ch, say: '没有选中卡片' }
  const groups = new Set(hit.map((n) => s(n.group)).filter(Boolean))
  if (groups.size < 2) {
    // 只碰上一个组（或一个组都没有）—— 退回普通成组，语义一致
    return groupCards(chapter, ids)
  }
  // 保留先出现的那个组 id，把其余组的成员全搬过来
  const keep = [...groups][0]
  let moved = 0
  for (const n of ch.nodes) {
    if (!groups.has(s(n.group)) || s(n.group) === keep) continue
    n.group = keep
    moved += 1
  }
  return { ok: true, chapter: ch, say: `合并了 ${groups.size} 个组（${moved} 张卡换了组）`, group: keep }
}

/** 解组：把选中卡身上的组标记去掉。整组都去掉的话，这个组就不存在了。 */
export function ungroupCards(chapter, ids) {
  const ch = cloneChapter(chapter)
  const want = new Set(arr(ids).map(s).filter(Boolean))
  let n = 0
  for (const node of ch.nodes) {
    if (!want.has(s(node.id)) || !node.group) continue
    delete node.group
    n += 1
  }
  if (!n) return { ok: false, chapter: ch, say: '选中的卡没有在组里' }
  return { ok: true, chapter: ch, say: `解组：${n} 张卡` }
}

/** 同一组里的所有卡（给「拖一张带动整组」用）。 */
export function groupMembers(chapter, groupId) {
  const gid = s(groupId)
  if (!gid) return []
  return arr(chapter?.nodes).filter((n) => s(n.group) === gid)
}

/** 一组卡的包围盒。空组回 null。 */
export function groupBox(chapter, groupId) {
  const ms = groupMembers(chapter, groupId)
  if (!ms.length) return null
  const x = Math.min(...ms.map((n) => n.x))
  const y = Math.min(...ms.map((n) => n.y))
  const r = Math.max(...ms.map((n) => n.x + n.w))
  const b = Math.max(...ms.map((n) => n.y + n.h))
  return { x, y, w: r - x, h: b - y, count: ms.length }
}

/** 整组平移：把组里每张卡都挪 (dx, dy)。 */
export function moveGroup(chapter, groupId, dx, dy) {
  const ch = cloneChapter(chapter)
  const ms = groupMembers(ch, groupId)
  if (!ms.length) return { ok: false, chapter: ch, say: '这一组没有成员' }
  const ddx = Math.round(Number(dx) || 0)
  const ddy = Math.round(Number(dy) || 0)
  const ids = new Set(ms.map((n) => s(n.id)))
  for (const n of ch.nodes) {
    if (!ids.has(s(n.id))) continue
    n.x = Math.round(n.x + ddx)
    n.y = Math.round(n.y + ddy)
  }
  return { ok: true, chapter: ch, say: '' }
}

/**
 * 生成卡的副本 id。
 *
 * 素材卡的 id 是 `kind:ref`，ref 是资产库里的真标识，天然唯一，所以不能复制
 * （同一张角色卡在板上只该有一张）。生成卡的 id 是 `kind:<n>`，n 只是个序号，
 * 复制时换一个没被占的就行。
 */
function freeRefFor(ch, kind) {
  let n = 1
  while (ch.nodes.some((x) => s(x.id) === cardIdOf(kind, String(n)))) n += 1
  return String(n)
}

/**
 * 创建副本（Ctrl+Alt 拖 / `duplicate`）。
 *
 * 只复制**生成卡** —— 素材卡在板上是「资产库里的东西的影子」，复制出两张
 * 一模一样的角色卡没有任何意义（而且 id 会撞）。复制出的卡连同「它们之间的线」
 * 一起搬，并整体偏移一点，免得正好盖在原件上让人以为没反应。
 *
 * @param {object} chapter
 * @param {string[]} ids 要复制的卡
 * @param {{dx?:number, dy?:number}} at 偏移量，默认 (24, 24)
 */
export function duplicateCards(chapter, ids, at = {}) {
  const ch = cloneChapter(chapter)
  const want = new Set(arr(ids).map(s).filter(Boolean))
  const src = ch.nodes.filter((n) => want.has(s(n.id)) && GEN.includes(n.kind))
  if (!src.length) {
    const anySel = ch.nodes.some((n) => want.has(s(n.id)))
    return {
      ok: false,
      chapter: ch,
      say: anySel ? '只能复制图片 / 视频 / 音频卡（素材卡是资产库里的东西，板上留一张就够）' : '没有选中卡片',
    }
  }
  const dx = Number.isFinite(Number(at.dx)) ? Number(at.dx) : 24
  const dy = Number.isFinite(Number(at.dy)) ? Number(at.dy) : 24
  const idMap = new Map()
  const made = []
  for (const n of src) {
    const ref = freeRefFor(ch, n.kind)
    const id = cardIdOf(n.kind, ref)
    idMap.set(s(n.id), id)
    const copy = { ...n, id, ref, x: Math.round(n.x + dx), y: Math.round(n.y + dy) }
    copy.refs = Array.isArray(n.refs) ? [...n.refs] : n.refs
    delete copy.group
    ch.nodes.push(copy)
    made.push(id)
  }
  // 副本之间原来就有的线也复制一份（比如「图片卡 → 视频卡」）
  for (const e of arr(chapter?.edges)) {
    const from = idMap.get(s(e.from))
    const to = idMap.get(s(e.to))
    if (!from || !to) continue
    const id = `${from}->${to}`
    if (!ch.edges.some((x) => s(x.id) === id)) ch.edges.push({ id, from, to })
  }
  return { ok: true, chapter: ch, say: `复制了 ${made.length} 张卡`, cardIds: made }
}

/**
 * 复制到剪贴板（`copy`）。只收生成卡，理由同 duplicateCards。
 * 返回的是可以 JSON 序列化的数据，调用方自己存着。
 */
export function copyCards(chapter, ids) {
  const want = new Set(arr(ids).map(s).filter(Boolean))
  const picked = arr(chapter?.nodes).filter((n) => want.has(s(n.id)) && GEN.includes(n.kind))
  if (!picked.length) return { ok: false, say: '只能复制图片 / 视频 / 音频卡', clip: null }
  const keep = new Set(picked.map((n) => s(n.id)))
  const edges = arr(chapter?.edges).filter((e) => keep.has(s(e.from)) && keep.has(s(e.to)))
  return {
    ok: true,
    say: `复制了 ${picked.length} 张卡`,
    clip: { schema: 1, nodes: picked.map((n) => ({ ...n })), edges: edges.map((e) => ({ ...e })) },
  }
}

/**
 * 粘贴（`paste`）。
 *
 * 剪贴板里的卡重新分配 id（`kind:<n>` 按当前板上占用情况），位置整体平移到
 * 落点附近；卡与卡之间的线照搬。粘进来的卡不继承原来的组 —— 那是另一处的
 * 分组关系，搬过来只会让两个组的成员混在一起。
 */
export function pasteCards(chapter, clip, at = {}) {
  const ch = cloneChapter(chapter)
  const nodes = arr(clip?.nodes).filter((n) => n && GEN.includes(s(n.kind)))
  if (!nodes.length) return { ok: false, chapter: ch, say: '剪贴板里没有可粘贴的卡' }
  // 落点：给了就用，没给就贴在原坐标右下 24px
  const dx = Number.isFinite(Number(at.dx)) ? Number(at.dx) : 24
  const dy = Number.isFinite(Number(at.dy)) ? Number(at.dy) : 24
  const idMap = new Map()
  const made = []
  for (const n of nodes) {
    const kind = s(n.kind)
    const ref = freeRefFor(ch, kind)
    const id = cardIdOf(kind, ref)
    idMap.set(s(n.id), id)
    const size = CARD_SIZE[kind] || { w: 224, h: 200 }
    const copy = {
      ...n,
      id,
      kind,
      ref,
      title: s(n.title) || `${kind}-${ref}`,
      x: Math.round((Number(n.x) || 0) + dx),
      y: Math.round((Number(n.y) || 0) + dy),
      w: Number(n.w) || size.w,
      h: Number(n.h) || size.h,
    }
    copy.refs = Array.isArray(n.refs) ? [...n.refs] : n.refs
    delete copy.group
    ch.nodes.push(copy)
    made.push(id)
  }
  for (const e of arr(clip?.edges)) {
    const from = idMap.get(s(e.from))
    const to = idMap.get(s(e.to))
    if (!from || !to) continue
    const id = `${from}->${to}`
    if (!ch.edges.some((x) => s(x.id) === id)) ch.edges.push({ id, from, to })
  }
  return { ok: true, chapter: ch, say: `粘贴了 ${made.length} 张卡`, cardIds: made }
}

/**
 * 整理画布（`tidy`）。
 *
 * 规则是「按卡的种类分列、列内按现在的纵向顺序排」——
 *   左三列：角色 / 分镜 / 台词（素材，喂数据的一方）
 *   右三列：图片 / 视频 / 音频（产物，被喂的一方）
 * 这样整理完，视线从左到右正好是「谁决定谁」，线也不会绕回来交叉。
 *
 * **只挪生成卡和素材卡的位置，不动任何绑定字段**，所以整理完连线还是原来那些。
 * 组内的卡整体跟着组走：先算每张卡的目标位置，再把同组的按组包围盒左上角对齐。
 */
export function tidyLayout(chapter, opts = {}) {
  const ch = cloneChapter(chapter)
  if (!ch.nodes.length) return { ok: false, chapter: ch, say: '板上没有卡片' }
  const gapX = Number.isFinite(Number(opts.gapX)) ? Number(opts.gapX) : 48
  const gapY = Number.isFinite(Number(opts.gapY)) ? Number(opts.gapY) : 28
  const originX = Number.isFinite(Number(opts.x)) ? Number(opts.x) : 60
  const originY = Number.isFinite(Number(opts.y)) ? Number(opts.y) : 60

  const COLUMNS = [...SOURCE, ...GEN]
  const byKind = new Map(COLUMNS.map((k) => [k, []]))
  for (const n of ch.nodes) {
    if (!byKind.has(n.kind)) byKind.set(n.kind, [])
    byKind.get(n.kind).push(n)
  }
  // 列内顺序：先按现在的位置（从上到下），位置一样再按标题 —— 这样「整理」
  // 是可重复的，不会每点一次顺序都变。
  for (const list of byKind.values()) {
    list.sort((a, b) => (a.y - b.y) || (a.x - b.x) || s(a.title).localeCompare(s(b.title), 'zh'))
  }

  const before = new Map(ch.nodes.map((n) => [s(n.id), { x: n.x, y: n.y }]))
  let x = originX
  for (const kind of COLUMNS) {
    const list = byKind.get(kind) || []
    if (!list.length) continue
    const width = Math.max(...list.map((n) => Number(n.w) || 200))
    let y = originY
    for (const n of list) {
      n.x = Math.round(x)
      n.y = Math.round(y)
      y += (Number(n.h) || 100) + gapY
    }
    x += width + gapX
  }
  // 不认识的 kind（理论上没有）兜底排在最右，别让它们叠在原点
  const others = byKind.get('') || []
  if (others.length) {
    let y = originY
    for (const n of others) {
      n.x = Math.round(x)
      n.y = Math.round(y)
      y += (Number(n.h) || 100) + gapY
    }
  }

  // 组：按「组内第一张卡的位移」整组一起挪，保持组内相对关系
  const groups = new Map()
  for (const n of ch.nodes) {
    const g = s(n.group)
    if (!g) continue
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g).push(n)
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const head = list[0]
    const was = before.get(s(head.id))
    if (!was) continue
    const dx = head.x - was.x
    const dy = head.y - was.y
    if (!dx && !dy) continue
    for (const n of list.slice(1)) {
      n.x = Math.round(n.x + dx)
      n.y = Math.round(n.y + dy)
    }
  }

  const moved = ch.nodes.filter((n) => {
    const was = before.get(s(n.id))
    return was && (was.x !== n.x || was.y !== n.y)
  }).length
  if (!moved) return { ok: true, chapter: ch, say: '本来就整齐，没动' }
  return { ok: true, chapter: ch, say: `整理了 ${moved} 张卡` }
}

/**
 * 画布节点搜索（`search`）。按标题 / ref / 分组 id 模糊匹配，返回命中的卡 id。
 * 匹配不区分大小写，`C01` 这种镜号也按子串找。
 */
export function searchNodes(chapter, query) {
  const q = s(query).trim().toLowerCase()
  if (!q) return []
  return arr(chapter?.nodes)
    .filter((n) => {
      const hay = [s(n.title), s(n.ref), s(n.shotId), s(n.group), s(n.kind)].join('\u0001').toLowerCase()
      return hay.includes(q)
    })
    .map((n) => s(n.id))
}

export default {
  cloneChapter,
  nodeOf,
  groupCards,
  mergeGroups,
  ungroupCards,
  groupMembers,
  groupBox,
  moveGroup,
  duplicateCards,
  copyCards,
  pasteCards,
  tidyLayout,
  searchNodes,
}
