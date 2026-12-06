/**
 * 章板的撤销 / 重做历史。
 *
 * 为什么单独一个文件、单独一个 json：board.json 是「现在长什么样」，
 * 历史是「之前长什么样」，两者写入频率差一个数量级（拖一次卡就写一次盘，
 * 但只有真正改变结构的那次才该进历史）。混在一个文件里，任何一次视角保存
 * 都会把整份历史重写一遍。
 *
 * 文件位置：<project>/board-history.json
 * 形状：
 *   {
 *     schema: 1,
 *     chapters: {
 *       "C01": {
 *         past:   [ {nodes, edges}, ... ],   // 栈底是旧的
 *         future: [ {nodes, edges}, ... ]    // 撤销出来的，redo 用
 *       }
 *     }
 *   }
 *
 * 只存 nodes + edges —— viewport / seeded / seedVersion 不属于「可撤销的编辑」，
 * 撤销一次视角跳动很莫名。恢复时把它们从当前章上带过来。
 *
 * 纯读写，不 import 任何模型/网络模块，node --test 能直接跑。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from '../store.js'

export const HISTORY_SCHEMA = 1
export const HISTORY_FILE = 'board-history.json'

/**
 * 每章最多留多少步。一张卡约 200 字节，264 张卡的一章一步约 55KB，
 * 30 步 ≈ 1.6MB —— 够用又不至于把工程目录撑起来。
 */
export const MAX_STEPS = 30

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

export function historyPath(projectId) {
  return path.join(projectPath(s(projectId)), HISTORY_FILE)
}

export function emptyHistory() {
  return { schema: HISTORY_SCHEMA, chapters: {} }
}

/** 只留可撤销的部分，并做一次深拷贝（否则后面改 chapter 会把快照一起改掉）。 */
function snapshotOf(chapter) {
  return {
    nodes: arr(chapter?.nodes).map((n) => ({ ...n, refs: Array.isArray(n.refs) ? [...n.refs] : n.refs })),
    edges: arr(chapter?.edges).map((e) => ({ ...e })),
  }
}

/** 两份快照是不是一模一样 —— 一样就别再压栈，免得拖一下卡占掉一格历史。 */
function sameSnapshot(a, b) {
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function chapterHistory(h, cid) {
  const id = s(cid)
  const box = h && h.chapters && typeof h.chapters === 'object' ? h : emptyHistory()
  const one = box.chapters[id]
  if (!one || typeof one !== 'object') return { past: [], future: [] }
  return { past: arr(one.past), future: arr(one.future) }
}

function setChapterHistory(h, cid, one) {
  const id = s(cid)
  if (!id) return h
  if (!h.chapters || typeof h.chapters !== 'object') h.chapters = {}
  h.chapters[id] = { past: arr(one.past).slice(-MAX_STEPS), future: arr(one.future).slice(-MAX_STEPS) }
  return h
}

export function readHistory(projectId) {
  const file = historyPath(projectId)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const src = raw && typeof raw === 'object' ? raw : {}
    const out = emptyHistory()
    const chs = src.chapters && typeof src.chapters === 'object' ? src.chapters : {}
    for (const [cid, one] of Object.entries(chs)) {
      const id = s(cid)
      if (!id) continue
      out.chapters[id] = {
        past: arr(one?.past).slice(-MAX_STEPS),
        future: arr(one?.future).slice(-MAX_STEPS),
      }
    }
    return { history: out, file, error: '' }
  } catch (e) {
    return { history: emptyHistory(), file, error: e?.code === 'ENOENT' ? '' : String(e?.message || e) }
  }
}

/** 先写临时文件再改名 —— 和历史一样，中途崩了不能留半个 JSON。 */
export function writeHistory(projectId, history) {
  const file = historyPath(projectId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  const out = emptyHistory()
  const chs = history?.chapters && typeof history.chapters === 'object' ? history.chapters : {}
  for (const [cid, one] of Object.entries(chs)) {
    const id = s(cid)
    if (!id) continue
    out.chapters[id] = {
      past: arr(one?.past).slice(-MAX_STEPS),
      future: arr(one?.future).slice(-MAX_STEPS),
    }
  }
  fs.writeFileSync(tmp, JSON.stringify(out, null, 0), 'utf8')
  fs.renameSync(tmp, file)
  return { ok: true, file }
}

/**
 * 编辑之前调一次：把「编辑前的样子」压进 past，并清空 future
 * （新动作发生之后，原来的重做链就断了 —— 这是所有编辑器的通行做法）。
 */
export function pushStep(history, chapterId, before) {
  const one = chapterHistory(history, chapterId)
  const snap = snapshotOf(before)
  const top = one.past[one.past.length - 1]
  if (sameSnapshot(top, snap)) return { pushed: false, history }
  one.past = [...one.past, snap].slice(-MAX_STEPS)
  one.future = []
  setChapterHistory(history, chapterId, one)
  return { pushed: true, history }
}

/**
 * 撤销一步。current 是「现在」的样子，会被压进 future。
 * 回的是「该变成的样子」（只有 nodes/edges），调用方负责和现有章合并。
 */
export function undoStep(history, chapterId, current) {
  const one = chapterHistory(history, chapterId)
  if (!one.past.length) return { ok: false, say: '没有可以撤销的了' }
  const prev = one.past[one.past.length - 1]
  one.past = one.past.slice(0, -1)
  one.future = [...one.future, snapshotOf(current)].slice(-MAX_STEPS)
  setChapterHistory(history, chapterId, one)
  return { ok: true, snap: prev, history, left: one.past.length }
}

/** 重做一步。 */
export function redoStep(history, chapterId, current) {
  const one = chapterHistory(history, chapterId)
  if (!one.future.length) return { ok: false, say: '没有可以重做的了' }
  const next = one.future[one.future.length - 1]
  one.future = one.future.slice(0, -1)
  one.past = [...one.past, snapshotOf(current)].slice(-MAX_STEPS)
  setChapterHistory(history, chapterId, one)
  return { ok: true, snap: next, history, left: one.future.length }
}

/** 把快照套回当前章：只换 nodes / edges，视角和 seed 标记保持现状。 */
export function applySnapshot(chapter, snap) {
  return {
    ...chapter,
    nodes: arr(snap?.nodes).map((n) => ({ ...n, refs: Array.isArray(n.refs) ? [...n.refs] : n.refs })),
    edges: arr(snap?.edges).map((e) => ({ ...e })),
  }
}

/** 给界面用：还有几步可撤销 / 可重做。 */
export function depthOf(history, chapterId) {
  const one = chapterHistory(history, chapterId)
  return { undo: one.past.length, redo: one.future.length }
}

export default {
  HISTORY_SCHEMA,
  HISTORY_FILE,
  MAX_STEPS,
  historyPath,
  emptyHistory,
  readHistory,
  writeHistory,
  pushStep,
  undoStep,
  redoStep,
  applySnapshot,
  depthOf,
}
