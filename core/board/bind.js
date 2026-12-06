/**
 * 连线即绑定 —— 章板的核心交互。
 *
 * 用户的规则（m04074 第 5 条，原话）：
 *   「点击生成图片按键就会生成一张空白的图片卡片，然后把角色卡（单张或多张）和分镜卡
 *     连线连接到这个空白的角色卡片上，这个卡片就会自动按照分镜卡的名字重命名为这个
 *     分镜的名字和序号，然后点击这个空白卡片右下角的生成，就会自动参照角色卡上的角色
 *     参考图和分镜描述生成这一个分镜的图片」
 *
 * 所以一条线不只是画着好看，它得**改卡片自己的字段**：
 *   分镜卡  → 决定这一镜是哪一镜（shotId）
 *   角色卡  → 决定参照谁的脸（refs）
 *   图片卡  → 视频卡用它当首帧（跟着它的 shotId 走）
 *   台词卡  → 决定音频卡念哪一句（lineIndex）
 *
 * 纯函数：入参 chapter 会被深拷贝一份再改，不原地动。不 import 任何模型/网络模块。
 */
import { CARD_SIZE, GEN_REQUIRES, cardIdOf, parseCardId } from './store.js'
import { parseLineRef } from './seed.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])
const GEN = Object.freeze(['image', 'video', 'audio'])
const GEN_LABEL = Object.freeze({ image: '图片', video: '视频', audio: '音频' })
const KIND_LABEL = Object.freeze({ shot: '分镜卡', line: '台词卡', image: '图片卡', character: '角色卡' })

function cloneChapter(ch) {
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

/** 连到某张卡上的所有源卡（按 kind 分组）。 */
export function sourcesOf(chapter, targetId) {
  const out = { character: [], shot: [], line: [], image: [], video: [], audio: [] }
  for (const e of arr(chapter?.edges)) {
    if (s(e.to) !== s(targetId)) continue
    const n = nodeOf(chapter, e.from)
    if (!n) continue
    ;(out[n.kind] || (out[n.kind] = [])).push(n)
  }
  return out
}

/** 从某张卡出发连到的所有目标卡。 */
export function targetsOf(chapter, sourceId) {
  const out = []
  for (const e of arr(chapter?.edges)) {
    if (s(e.from) !== s(sourceId)) continue
    const n = nodeOf(chapter, e.to)
    if (n) out.push(n)
  }
  return out
}

/** 分镜卡标题 —— 生成卡改名要用它。 */
function shotTitleOf(chapter, shotId) {
  const n = arr(chapter?.nodes).find((x) => x.kind === 'shot' && s(x.ref) === s(shotId))
  return s(n?.title) || s(shotId)
}

/**
 * 把某张生成卡按它连到的卡重算一遍：shotId / refs / lineIndex / title。
 * 标题规则：`<分镜名>-<序号>`，序号 = 同一镜里同种生成卡的排位（从 1 开始，按节点顺序，稳定）。
 */
export function rebind(chapter, cardId) {
  const ch = cloneChapter(chapter)
  const card = nodeOf(ch, cardId)
  if (!card || !GEN.includes(card.kind)) return { ok: false, chapter: ch, say: '只有图片/视频/音频卡需要绑定。' }

  const src = sourcesOf(ch, cardId)
  let shotId = ''
  if (src.shot.length) shotId = s(src.shot[0].ref)
  // 音频卡常只连台词卡：台词卡的 ref 里带着镜号，跟它走。
  if (!shotId && card.kind === 'audio' && src.line.length) shotId = parseLineRef(src.line[0].ref).shotId
  // 视频卡连图片卡：图片卡自己绑在哪一镜，视频就跟到哪一镜。
  if (!shotId && card.kind === 'video' && src.image.length) shotId = s(src.image[0].shotId)

  const refs = [...new Set(src.character.map((c) => s(c.ref)).filter(Boolean))]

  if (shotId) card.shotId = shotId
  else delete card.shotId
  card.refs = refs

  if (card.kind === 'audio') {
    if (src.line.length) card.lineIndex = parseLineRef(src.line[0].ref).index
    else delete card.lineIndex
  }

  if (shotId) {
    const same = ch.nodes.filter((n) => n.kind === card.kind && s(n.shotId) === shotId)
    const seq = same.findIndex((n) => n.id === card.id) + 1
    card.seq = seq > 0 ? seq : 1
    card.title = `${shotTitleOf(ch, shotId)}-${card.seq}`
  }
  return { ok: true, chapter: ch, say: '' }
}

/**
 * 一条新连线进来后：先记线，再重算这条线目标卡的绑定。
 *
 * 只允许「素材卡 → 生成卡」方向。反过来直接拒 —— 否则同一对卡能连出两条方向相反的线，
 * 重算时到底谁绑谁就说不清了。
 */
export function applyConnect(chapter, fromId, toId) {
  const ch = cloneChapter(chapter)
  const from = nodeOf(ch, fromId)
  const to = nodeOf(ch, toId)
  if (!from) return { ok: false, chapter: ch, say: '起点卡片不在这一章里。' }
  if (!to) return { ok: false, chapter: ch, say: '终点卡片不在这一章里。' }
  if (!GEN.includes(to.kind)) {
    return { ok: false, chapter: ch, say: '线要连到「图片 / 视频 / 音频」卡上，那才是要生成的东西。' }
  }
  if (GEN.includes(from.kind)) {
    // 只有「图片卡 → 视频卡」这一种生成卡之间的线有意义（图生视频）。
    if (!(to.kind === 'video' && from.kind === 'image')) {
      return { ok: false, chapter: ch, say: '生成卡之间只有「图片卡 → 视频卡」能连。' }
    }
  }
  if (from.kind === to.kind) return { ok: false, chapter: ch, say: '同种卡片之间连线没有意义。' }
  const id = `${s(fromId)}->${s(toId)}`
  if (!ch.edges.some((e) => s(e.id) === id)) ch.edges.push({ id, from: s(fromId), to: s(toId) })
  const r = rebind(ch, toId)
  return { ok: true, chapter: r.chapter, say: '' }
}

/** 删一条线（按线 id），删完同样重算目标卡（它可能因此不再满足生成条件）。 */
export function applyDisconnect(chapter, edgeId) {
  const ch = cloneChapter(chapter)
  const e = ch.edges.find((x) => s(x.id) === s(edgeId))
  if (!e) return { ok: false, chapter: ch, say: '没有这条线。' }
  ch.edges = ch.edges.filter((x) => s(x.id) !== s(edgeId))
  const r = rebind(ch, e.to)
  return { ok: true, chapter: r.chapter, say: '' }
}

/** 删一张卡时把它身上的线一起带走，并重算受影响的生成卡。 */
export function removeCard(chapter, cardId) {
  const ch = cloneChapter(chapter)
  const id = s(cardId)
  const card = nodeOf(ch, id)
  if (!card) return { ok: false, chapter: ch, say: '没有这张卡。' }
  ch.nodes = ch.nodes.filter((n) => s(n.id) !== id)
  const touched = new Set()
  ch.edges = ch.edges.filter((e) => {
    if (s(e.from) === id) { touched.add(s(e.to)); return false }
    if (s(e.to) === id) return false
    return true
  })
  let out = ch
  for (const t of touched) {
    const r = rebind(out, t)
    if (r.ok) out = r.chapter
  }
  return { ok: true, chapter: out, say: '删掉了这张卡。' }
}

/** 摆位置。 */
export function moveCard(chapter, cardId, x, y) {
  const ch = cloneChapter(chapter)
  const card = nodeOf(ch, cardId)
  if (!card) return { ok: false, chapter: ch, say: '没有这张卡。' }
  if (Number.isFinite(Number(x))) card.x = Math.round(Number(x))
  if (Number.isFinite(Number(y))) card.y = Math.round(Number(y))
  return { ok: true, chapter: ch, say: '' }
}

/**
 * 这张生成卡现在能不能点「生成」。
 *
 * @returns {{ready:boolean, missing:string[], shotId:string, refs:string[], lineIndex?:number, why:string}}
 */
export function readinessOf(chapter, cardId) {
  const card = nodeOf(chapter, cardId)
  if (!card) return { ready: false, missing: ['卡片不存在'], shotId: '', refs: [], why: '卡片不存在' }
  const rule = GEN_REQUIRES[card.kind]
  if (!rule) return { ready: false, missing: ['这不是生成卡'], shotId: '', refs: [], why: '这不是生成卡' }
  const src = sourcesOf(chapter, cardId)
  const missing = []
  for (const need of rule.need) {
    const got = need === 'shot' ? (s(card.shotId) ? 1 : 0)
      : need === 'image' ? src.image.length
        : need === 'line' ? src.line.length
          : need === 'character' ? src.character.length : 0
    if (!got) missing.push(need)
  }
  return {
    ready: missing.length === 0,
    missing: missing.map((m) => KIND_LABEL[m] || m),
    shotId: s(card.shotId),
    refs: arr(card.refs).map(s).filter(Boolean),
    ...(card.kind === 'audio' && Number.isFinite(Number(card.lineIndex)) ? { lineIndex: Number(card.lineIndex) } : {}),
    why: missing.length ? `还缺：${missing.map((m) => KIND_LABEL[m] || m).join('、')}。${rule.what}` : '',
  }
}

/** 空白生成卡落点：避开已有卡片，往右下找一个空位。 */
function freeSpot(chapter, w, h) {
  const nodes = arr(chapter?.nodes)
  const cols = 4
  const stepX = 260
  const stepY = 220
  const baseX = 900
  const baseY = 60
  for (let row = 0; row < 20; row++) {
    for (let col = 0; col < cols; col++) {
      const x = baseX + col * stepX
      const y = baseY + row * stepY
      const clash = nodes.some((n) => Math.abs(n.x - x) < w && Math.abs(n.y - y) < h)
      if (!clash) return { x, y }
    }
  }
  return { x: baseX, y: baseY + nodes.length * 30 }
}

/**
 * 「生成图片 / 生成视频 / 生成音频」按钮：造一张空白生成卡。
 * 造出来还没有 shotId / refs —— 等用户连线时才绑定、才改名。
 */
export function addGenCard(chapter, kind, at = {}) {
  const ch = cloneChapter(chapter)
  if (!GEN.includes(kind)) return { ok: false, chapter: ch, say: '只能加图片 / 视频 / 音频卡。' }
  // 编号接着往下排：id 是 `<kind>:<n>`，n 取第一个没被占的
  let n = 1
  while (ch.nodes.some((x) => s(x.id) === cardIdOf(kind, String(n)))) n += 1
  const { w, h } = CARD_SIZE[kind] || { w: 224, h: 200 }
  const spot = freeSpot(ch, w, h)
  const card = {
    id: cardIdOf(kind, String(n)),
    kind,
    ref: String(n),
    title: `未绑定${GEN_LABEL[kind]}卡 ${n}`,
    x: Math.round(Number.isFinite(Number(at.x)) ? Number(at.x) : spot.x),
    y: Math.round(Number.isFinite(Number(at.y)) ? Number(at.y) : spot.y),
    w,
    h,
    // 空白卡：没有 shotId、没有 refs，等用户连线时由 rebind 填。
    refs: [],
  }
  ch.nodes.push(card)
  return { ok: true, chapter: ch, say: '', cardId: card.id }
}

/** 从资产库挑卡片导入（用户弹窗点「确定」时逐张走这里）。 */
export function addSourceCard(chapter, kind, ref, title, at = {}) {
  const ch = cloneChapter(chapter)
  const id = cardIdOf(kind, ref)
  if (ch.nodes.some((n) => s(n.id) === id)) return { ok: false, chapter: ch, say: '这张卡已经在画板上了。' }
  const { w, h } = CARD_SIZE[kind] || { w: 200, h: 100 }
  const colX = { character: 60, shot: 340, line: 620 }[kind] ?? 60
  const rowY = 60 + ch.nodes.filter((n) => n.kind === kind).length * (h + 28)
  ch.nodes.push({
    id,
    kind,
    ref: s(ref),
    title: s(title).slice(0, 120) || s(ref),
    x: Math.round(Number.isFinite(Number(at.x)) ? Number(at.x) : colX),
    y: Math.round(Number.isFinite(Number(at.y)) ? Number(at.y) : rowY),
    w,
    h,
  })
  return { ok: true, chapter: ch, say: '', cardId: id }
}

/**
 * 导入一张「已经有产物」的生成卡（用户 m12106）。
 *
 * 和 `addGenCard` 的区别：那张是空白卡，等连线才绑定；这张生下来就带着 shotId /
 * refs / lineIndex / seq —— 因为项目里这一镜的图/视频/音频已经出好了，卡只是把
 * 既有产物摆到板上。所以它不需要用户再连一遍线。
 *
 * 顺手补线：板上要是有这一镜的分镜卡 / 角色卡 / 台词卡，就把线一起铺上 ——
 * 线是给人看「这张卡归谁管」的，不铺的话卡片看着是孤零零一张，rebind 之后
 * refs 也会被重算成空。
 */
export function addBoundGenCard(chapter, kind, ref, title, extra = {}, at = {}) {
  const ch = cloneChapter(chapter)
  if (!GEN.includes(kind)) return { ok: false, chapter: ch, say: '只能导入图片 / 视频 / 音频卡。' }
  const id = cardIdOf(kind, ref)
  if (ch.nodes.some((n) => s(n.id) === id)) return { ok: false, chapter: ch, say: '这张卡已经在画板上了。' }
  const { w, h } = CARD_SIZE[kind] || { w: 224, h: 200 }
  const colX = { image: 900, video: 1160, audio: 1420 }[kind] ?? 900
  const rowY = 60 + ch.nodes.filter((n) => n.kind === kind).length * (h + 28)
  const shotId = s(extra.shotId)
  const refs = arr(extra.refs).map(s).filter(Boolean)
  const card = {
    id,
    kind,
    ref: s(ref),
    title: s(title).slice(0, 120) || s(ref),
    x: Math.round(Number.isFinite(Number(at.x)) ? Number(at.x) : colX),
    y: Math.round(Number.isFinite(Number(at.y)) ? Number(at.y) : rowY),
    w,
    h,
    refs,
  }
  if (shotId) card.shotId = shotId
  if (kind === 'audio' && Number.isFinite(Number(extra.lineIndex))) card.lineIndex = Math.max(0, Math.round(Number(extra.lineIndex)))
  if (kind !== 'audio') card.seq = Math.max(1, Math.round(Number(extra.seq) || 1))
  ch.nodes.push(card)

  // 补线：只连板上已经存在的源卡，不存在的不硬造
  const has = (nid) => ch.nodes.some((n) => s(n.id) === nid)
  const addEdge = (from, to) => {
    const eid = `${from}->${to}`
    if (has(from) && has(to) && !ch.edges.some((e) => s(e.id) === eid)) ch.edges.push({ id: eid, from, to })
  }
  if (kind === 'audio') {
    addEdge(cardIdOf('line', s(ref)), id)
  } else if (shotId) {
    addEdge(cardIdOf('shot', shotId), id)
  }
  for (const name of refs) addEdge(cardIdOf('character', name), id)
  // 视频卡还要首帧：这一镜的图片卡要是在板上，连上它
  if (kind === 'video' && shotId) addEdge(cardIdOf('image', shotId), id)

  return { ok: true, chapter: ch, say: '', cardId: id }
}

export default {
  nodeOf,
  sourcesOf,
  targetsOf,
  rebind,
  applyConnect,
  applyDisconnect,
  removeCard,
  moveCard,
  readinessOf,
  addGenCard,
  addSourceCard,
  addBoundGenCard,
}
