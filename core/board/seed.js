/**
 * 章板初始内容 —— 「第一次进入这一章，自动把出场的角色卡 / 台词卡 / 分镜描述卡导入」。
 *
 * 三条取舍：
 *   ① 只导入**这一章**出场的：角色取这一章所有镜头的 people ∪ refCharacters。
 *      不导全书 153 个角色 —— 一进画布满屏都是没在这一章出现的人，等于没有画布。
 *   ② 分镜按 chapter.shotIds 的顺序摆（那是用户排好的镜序），不是按 shots 数组顺序。
 *   ③ 台词卡一镜一条：一个镜头里两个人说话就是两张卡，连到音频卡上才知道念的是哪句。
 *
 * 2026-11-27 增补（用户 m12106）：**已经出过图 / 视频 / 音频的镜，生成卡也一起导进来**。
 * 原来一进画布只有素材卡，想看一眼上一轮已经出好的图，还得先点「生成图片」造一张空卡、
 * 再点圆点连线 —— 已经存在的产物不该让人重新搭一遍。现在这些卡直接带着绑定字段落板。
 *
 * 纯函数，不写盘、不碰模型。
 */
import { CARD_SIZE, cardIdOf } from './store.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

const GAP_X = 40
const GAP_Y = 28
const ORIGIN_X = 60
const ORIGIN_Y = 60
/** 六列：角色 / 分镜 / 台词 / 图片 / 视频 / 音频。 */
const COL_X = { character: 0, shot: 1, line: 2, image: 3, video: 4, audio: 5 }

/** seed 的版本号。改一次 seed 的产出就把这个 +1，老章会自动补一遍新卡（不动已摆位置）。 */
export const SEED_VERSION = 2

/**
 * 一张产物卡的当前文件（相对项目根），没有就空串。
 *
 * 这里不 import core/cards.js 的 currentFile：seed 是纯数据模块，cards.js 里那套
 * ensureCard 会就地改对象，混进来会让「纯函数」这条不再成立。逻辑就三行，抄一遍更安全。
 */
export function curFileOfCard(card) {
  const vs = arr(card?.versions)
  if (!vs.length) return ''
  const cur = vs.find((v) => Number(v.n) === Number(card.current)) || vs[vs.length - 1]
  return s(cur?.file)
}

/** 这一镜第 i 句台词的音频文件：优先逐句，再退整镜音频（老数据只有一条）。 */
export function lineAudioFile(shot, index) {
  const one = arr(shot?.audio?.lines)[Number(index) || 0]
  const own = s(one?.file)
  if (own) return own
  return Number(index) > 0 ? '' : curFileOfCard(shot?.audio)
}


/** 台词卡的 ref 形如 `C01-S01#0`：镜号 + 句号。 */
export function lineRefOf(shotId, index) {
  return `${s(shotId)}#${Math.max(0, Math.round(Number(index) || 0))}`
}

export function parseLineRef(ref) {
  const raw = s(ref)
  const i = raw.lastIndexOf('#')
  if (i < 0) return { shotId: raw, index: 0 }
  return { shotId: raw.slice(0, i), index: Math.max(0, Math.round(Number(raw.slice(i + 1)) || 0)) }
}

/** 这一章有哪些镜头（按 chapter.shotIds 顺序；shotIds 缺失时退回按 chapterId 过滤）。 */
export function shotsOfChapter(project, chapterId) {
  const cid = s(chapterId)
  const ch = arr(project?.chapters).find((c) => s(c.id) === cid)
  const byId = new Map(arr(project?.shots).map((sh) => [s(sh?.id), sh]))
  const ordered = arr(ch?.shotIds).map((id) => byId.get(s(id))).filter(Boolean)
  if (ordered.length) return ordered
  return arr(project?.shots).filter((sh) => s(sh?.chapterId) === cid)
}

/** 这一章出场的角色名（保持镜头里的出现顺序，去重）。 */
export function castOfChapter(project, chapterId) {
  const out = []
  const seen = new Set()
  for (const sh of shotsOfChapter(project, chapterId)) {
    const names = arr(sh?.people).length ? arr(sh.people) : arr(sh?.refCharacters)
    for (const n of names) {
      const name = s(n).trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

/** 角色卡标题：名字 + 形态（同名多形态时能分开看）。 */
function characterTitle(ch) {
  const name = s(ch?.name)
  const form = s(ch?.form)
  return form ? `${name}（${form}）` : name
}

function shotTitle(sh) {
  const name = s(sh?.name).trim()
  const visual = s(sh?.visualZh).trim()
  const base = name || visual || s(sh?.id)
  return base.length > 60 ? `${base.slice(0, 60)}…` : base
}

function lineTitle(line) {
  const who = s(line?.who).trim()
  const text = s(line?.text).trim()
  const short = text.length > 28 ? `${text.slice(0, 28)}…` : text
  return who ? `${who}：${short}` : short || '（空台词）'
}

/** 一张产物卡落板的 ref：直接用镜号，这样重新导入时 id 稳定、不会越导越多。 */
function genRefOf(kind, shotId, index) {
  if (kind === 'audio') return lineRefOf(shotId, index)
  return s(shotId)
}

/**
 * 这一镜出场的角色名（people 优先，退 refCharacters），只留项目里真有的。
 * 用途：给自动导入的图片卡补「参照了谁」，让 rebind 之后 refs 不会凭空消失。
 */
function castOfShot(project, sh) {
  const names = arr(sh?.people).length ? arr(sh.people) : arr(sh?.refCharacters)
  const known = new Set(arr(project?.characters).map((c) => s(c?.name)))
  const out = []
  for (const n of names) {
    const name = s(n).trim()
    if (name && known.has(name) && !out.includes(name)) out.push(name)
  }
  return out
}

/**
 * 生成一章的初始板。
 *
 * @param {object} project  readProject 的结果
 * @param {string} chapterId
 * @param {object} opts  { keepPositions?: Record<cardId, {x,y}> } —— 重新导入时保留用户摆过的位置
 * @returns {{nodes: Array, edges: Array}}
 */
export function seedChapter(project, chapterId, opts = {}) {
  const keep = opts.keepPositions && typeof opts.keepPositions === 'object' ? opts.keepPositions : {}
  const nodes = []
  const edges = []
  const cursor = { character: 0, shot: 0, line: 0, image: 0, video: 0, audio: 0 }

  const place = (kind) => {
    const { w, h } = CARD_SIZE[kind]
    const col = COL_X[kind] ?? 0
    const row = cursor[kind]++
    return {
      x: ORIGIN_X + col * (240 + GAP_X),
      y: ORIGIN_Y + row * (h + GAP_Y),
      w,
      h,
    }
  }

  /** 加一张卡：位置优先用 keep 里记着的（用户摆过），否则用列位。 */
  const push = (card, box) => {
    const pos = keep[card.id]
    nodes.push({
      ...card,
      x: Number.isFinite(Number(pos?.x)) ? Math.round(Number(pos.x)) : box.x,
      y: Number.isFinite(Number(pos?.y)) ? Math.round(Number(pos.y)) : box.y,
      w: box.w,
      h: box.h,
    })
  }

  const link = (from, to) => {
    const id = `${from}->${to}`
    if (!edges.some((e) => e.id === id)) edges.push({ id, from, to })
  }

  // ---------- 角色 ----------
  const byName = new Map(arr(project?.characters).map((c) => [s(c?.name), c]))
  for (const name of castOfChapter(project, chapterId)) {
    const ch = byName.get(name)
    push({ id: cardIdOf('character', name), kind: 'character', ref: name, title: characterTitle(ch || { name }) }, place('character'))
  }

  // ---------- 分镜 ----------
  const shots = shotsOfChapter(project, chapterId)
  for (const sh of shots) {
    const shotId = s(sh?.id)
    push({ id: cardIdOf('shot', shotId), kind: 'shot', ref: shotId, title: shotTitle(sh) }, place('shot'))
  }

  // ---------- 台词 ----------
  for (const sh of shots) {
    arr(sh?.lines).forEach((line, i) => {
      if (!s(line?.text).trim()) return
      const ref = lineRefOf(s(sh?.id), i)
      push({ id: cardIdOf('line', ref), kind: 'line', ref, title: lineTitle(line) }, place('line'))
    })
  }

  // ---------- 已出过图 / 视频 / 音频的镜：生成卡直接落板 ----------
  // 这一段是 2026-11-27 加的（用户 m12106）。之前一进画布只有素材卡，想看上一轮已经
  // 出好的图，得先点「生成图片」造空卡再连线 —— 已经存在的产物不该让人重搭一遍。
  // 卡上直接写好 shotId / refs / seq，并把「分镜 → 图 → 视频」「台词 → 音频」的线一起
  // 铺好：线不只是好看，rebind 之后 refs 是从线重算的，不铺线就等于把绑定存了个假象。
  for (const sh of shots) {
    const shotId = s(sh?.id)
    if (!shotId) continue
    const shotCardId = cardIdOf('shot', shotId)
    const shotLabel = shotTitle(sh)
    const cast = castOfShot(project, sh)
    const castCardIds = cast.map((n) => cardIdOf('character', n))

    if (curFileOfCard(sh?.image)) {
      const id = cardIdOf('image', genRefOf('image', shotId))
      push({ id, kind: 'image', ref: genRefOf('image', shotId), title: `${shotLabel}-1`, shotId, refs: cast, seq: 1 }, place('image'))
      link(shotCardId, id)
      for (const c of castCardIds) link(c, id)
    }

    if (curFileOfCard(sh?.video)) {
      const id = cardIdOf('video', genRefOf('video', shotId))
      push({ id, kind: 'video', ref: genRefOf('video', shotId), title: `${shotLabel}-1`, shotId, refs: cast, seq: 1 }, place('video'))
      link(shotCardId, id)
      // 视频卡要一张图片卡当首帧：这一镜有图就连上，没图就只连分镜卡（界面上会提示缺件）。
      if (curFileOfCard(sh?.image)) link(cardIdOf('image', genRefOf('image', shotId)), id)
      for (const c of castCardIds) link(c, id)
    }

    arr(sh?.lines).forEach((line, i) => {
      if (!s(line?.text).trim()) return
      if (!lineAudioFile(sh, i)) return
      const ref = lineRefOf(shotId, i)
      const id = cardIdOf('audio', ref)
      push({ id, kind: 'audio', ref, title: `${shotLabel}-${i + 1}`, shotId, lineIndex: i, refs: cast, seq: i + 1 }, place('audio'))
      link(cardIdOf('line', ref), id)
      for (const c of castCardIds) link(c, id)
    })
  }

  // 线只留两端都在的（比如视频卡连的图片卡这一镜其实没图）
  const alive = new Set(nodes.map((n) => n.id))
  return { nodes, edges: edges.filter((e) => alive.has(e.from) && alive.has(e.to)) }
}

export default { lineRefOf, parseLineRef, shotsOfChapter, castOfChapter, seedChapter, curFileOfCard, lineAudioFile, SEED_VERSION }
