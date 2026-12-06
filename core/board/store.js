/**
 * 章节画板（中栏「画布模式」）的数据层。
 *
 * 为什么另起一个 board.json，而不是塞进 canvas.json：
 *   canvas.json 是「项目画布」的覆盖层（Toonflow 融合来的那一套，四层自动布局 +
 *   便签 + 分组，25 个测试盯着它的 schema）。中栏这个是另一件事 —— 一章一块板，
 *   板上是可以摆的卡片（角色/台词/分镜/图片/视频/音频），连线就是绑定。
 *   两套东西生命周期不同、测试不同，混在一个文件里任何一边改 schema 都会震到另一边。
 *
 * 文件位置：<project>/board.json
 * 形状：
 *   {
 *     schema: 1,
 *     chapters: {
 *       "C01": {
 *         nodes: [{ id, kind, ref, title, x, y, w, h, refs?, shotId?, lineIndex?, status? }],
 *         edges: [{ id, from, to }],        // from = 源卡片（角色/台词/分镜/图片），to = 目标卡（生成卡）
 *         viewport: { x, y, k },
 *         seeded: true                       // 这一章是否已经自动导入过
 *       }
 *     }
 *   }
 *
 * 纯读写 + 纯归一化，不 import 任何模型/网络模块 —— node --test 能直接跑。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from '../store.js'

export const BOARD_SCHEMA = 1
export const BOARD_FILE = 'board.json'

/** 六种卡片。source* 是可以从资产库挑的，gen* 是「生成」按钮造出来的空卡。 */
export const CARD_KINDS = Object.freeze(['character', 'line', 'shot', 'image', 'video', 'audio'])

/** 哪些是资产库里本来就有的（能「添加」），哪些是先造空卡再连线绑定的（能「生成」）。 */
export const SOURCE_KINDS = Object.freeze(['character', 'line', 'shot'])
export const GEN_KINDS = Object.freeze(['image', 'video', 'audio'])

/** 卡片尺寸：生成卡比素材卡大一圈，因为它要放图/放播放器。 */
export const CARD_SIZE = Object.freeze({
  character: { w: 176, h: 96 },
  line: { w: 200, h: 88 },
  shot: { w: 220, h: 104 },
  image: { w: 224, h: 200 },
  video: { w: 224, h: 200 },
  audio: { w: 208, h: 104 },
})

export const KIND_LABEL = Object.freeze({
  character: '角色',
  line: '台词',
  shot: '分镜',
  image: '图片',
  video: '视频',
  audio: '音频',
})

/** 生成卡必须连什么才能「生成」。缺一条就点不动，界面上要说清缺哪条。 */
export const GEN_REQUIRES = Object.freeze({
  image: { need: ['shot'], optional: ['character'], what: '至少要连一张分镜卡（角色卡可选，连了就按角色参考图锁人）' },
  video: { need: ['shot', 'image'], optional: [], what: '要连分镜卡 + 这一镜的图片卡（图生视频）' },
  audio: { need: ['line'], optional: ['character'], what: '至少要连一张台词卡（角色卡可选，连了就用这个角色的音色）' },
})

const s = (v) => (v == null ? '' : String(v))
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
const arr = (v) => (Array.isArray(v) ? v : [])

export function boardPath(projectId) {
  return path.join(projectPath(s(projectId)), BOARD_FILE)
}

export function emptyBoard() {
  return { schema: BOARD_SCHEMA, chapters: {} }
}

export function sizeOf(kind) {
  return CARD_SIZE[s(kind)] || { w: 200, h: 100 }
}

/** 一张空章板。 */
export function emptyChapter() {
  return { nodes: [], edges: [], viewport: { x: 0, y: 0, k: 1 }, seeded: false, seedVersion: 0 }
}

/**
 * 卡片 id：`<kind>:<ref>`，ref 里可能有冒号（镜头 id 形如 C01-S01），所以只按第一个冒号切。
 * 同一章里同一张卡只能出现一次 —— 重复导入不会变两张。
 */
export function cardIdOf(kind, ref) {
  return `${s(kind)}:${s(ref)}`
}

export function parseCardId(id) {
  const raw = s(id)
  const i = raw.indexOf(':')
  if (i < 0) return { kind: '', ref: '' }
  return { kind: raw.slice(0, i), ref: raw.slice(i + 1) }
}

function normNode(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = s(raw.kind)
  if (!CARD_KINDS.includes(kind)) return null
  const ref = s(raw.ref)
  if (!ref) return null
  const { w, h } = sizeOf(kind)
  const node = {
    id: s(raw.id) || cardIdOf(kind, ref),
    kind,
    ref,
    title: s(raw.title).slice(0, 120),
    x: Math.round(num(raw.x, 0)),
    y: Math.round(num(raw.y, 0)),
    w: Math.max(120, Math.round(num(raw.w, w))),
    h: Math.max(60, Math.round(num(raw.h, h))),
  }
  if (kind === 'image' || kind === 'video') {
    // 生成卡记住它绑到了哪一镜、参照了哪些角色 —— 这是「连线即绑定」落盘的地方。
    if (raw.shotId) node.shotId = s(raw.shotId)
    if (Array.isArray(raw.refs)) node.refs = raw.refs.map(s).filter(Boolean)
    node.seq = Math.max(1, Math.round(num(raw.seq, 1)))
  }
  if (kind === 'audio') {
    if (raw.shotId) node.shotId = s(raw.shotId)
    if (Number.isFinite(Number(raw.lineIndex))) node.lineIndex = Math.max(0, Math.round(Number(raw.lineIndex)))
    if (Array.isArray(raw.refs)) node.refs = raw.refs.map(s).filter(Boolean)
  }
  if (raw.status) node.status = s(raw.status)
  // 分组：只有「谁和谁是一伙的」这一个事实，所以就是节点上的一个组 id，
  // 没有单独的 groups 表（那样会出现「表里有一组、板上一个成员都没有」的半截状态）。
  // 注意这里是白名单 —— 不加这一行，groupCards 打完标记写盘就没了。
  const group = s(raw.group).slice(0, 24)
  if (group) node.group = group
  return node
}

export function normalizeChapter(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const nodes = []
  const seen = new Set()
  for (const n of arr(src.nodes)) {
    const node = normNode(n)
    if (!node || seen.has(node.id)) continue
    seen.add(node.id)
    nodes.push(node)
  }
  const edges = []
  const edgeSeen = new Set()
  for (const e of arr(src.edges)) {
    const from = s(e?.from)
    const to = s(e?.to)
    if (!from || !to || from === to) continue
    if (!seen.has(from) || !seen.has(to)) continue // 端点没了的线直接丢，别留悬空
    const id = s(e.id) || `${from}->${to}`
    if (edgeSeen.has(id)) continue
    edgeSeen.add(id)
    edges.push({ id, from, to })
  }
  const vp = src.viewport && typeof src.viewport === 'object' ? src.viewport : {}
  const k = Math.min(3, Math.max(0.2, num(vp.k, 1)))
  return {
    nodes,
    edges,
    viewport: { x: Math.round(num(vp.x, 0)), y: Math.round(num(vp.y, 0)), k: Math.round(k * 1000) / 1000 },
    seeded: Boolean(src.seeded),
    // 这一章的初始卡是按哪一版规则铺的。seed 规则升级后（比如 2026-11-27 加了
    // 「已出过图的镜自动进板」），老章进来时版本号对不上就补一遍新卡，
    // 而不是靠用户手动点「重新导入」——那种升级用户根本不知道要按。
    seedVersion: Math.max(0, Math.round(num(src.seedVersion, 0))),
  }
}

export function normalizeBoard(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = emptyBoard()
  const chs = src.chapters && typeof src.chapters === 'object' ? src.chapters : {}
  for (const [cid, ch] of Object.entries(chs)) {
    const id = s(cid)
    if (!id) continue
    out.chapters[id] = normalizeChapter(ch)
  }
  return out
}

export function readBoard(projectId) {
  const file = boardPath(projectId)
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return { board: normalizeBoard(JSON.parse(raw)), existed: true, file }
  } catch (e) {
    return { board: emptyBoard(), existed: false, file, error: e?.code === 'ENOENT' ? '' : String(e?.message || e) }
  }
}

/** 写盘用「先写临时文件再改名」——画板是实时保存的，中途崩了不能留下半个 JSON。 */
export function writeBoard(projectId, board) {
  const file = boardPath(projectId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(normalizeBoard(board), null, 1), 'utf8')
  fs.renameSync(tmp, file)
  return { ok: true, file }
}

/** 拿某章的板；没有就建一块空的（不写盘，调用方决定写不写）。 */
export function chapterOf(board, chapterId) {
  const id = s(chapterId)
  if (!id) return emptyChapter()
  const b = board && board.chapters ? board : emptyBoard()
  return b.chapters[id] ? normalizeChapter(b.chapters[id]) : emptyChapter()
}

/** 就地替换某章的板。 */
export function setChapter(board, chapterId, chapter) {
  const b = board && board.chapters ? board : emptyBoard()
  const id = s(chapterId)
  if (!id) return b
  b.chapters[id] = normalizeChapter(chapter)
  return b
}

export default {
  BOARD_SCHEMA,
  BOARD_FILE,
  CARD_KINDS,
  SOURCE_KINDS,
  GEN_KINDS,
  CARD_SIZE,
  KIND_LABEL,
  GEN_REQUIRES,
  boardPath,
  emptyBoard,
  emptyChapter,
  sizeOf,
  cardIdOf,
  parseCardId,
  normalizeChapter,
  normalizeBoard,
  readBoard,
  writeBoard,
  chapterOf,
  setChapter,
}
