/**
 * 漫剧工坊 —— 小说模式：线索板（伏笔 / 长线）
 *
 * 一本长篇会同时开着几十条线：玉佩的假货、掌柜袖口的袖箭、父亲当年到底去了哪。
 * 人的脑子记不住第几条该在哪一章收，这就是这块板子唯一的职责。
 *
 * 三条规则决定了它的形状：
 *
 * 1. **不手填表**。线索从两个地方长出来：蓝图里「要回收的伏笔」那几行，以及
 *    正文里被手动标成伏笔的句子。手填只在「想补一条」时用。
 * 2. **章号是序数不是 id**。章会插队、会重排，用 id 当锚点一插入就错位；
 *    序数是「这本书第几章」，重排之后仍然是对的（代价：整卷移动章时线索要跟着改，
 *    所以界面上留了「按当前章序重算」的一个按钮，不做自动挪动）。
 * 3. **状态是算出来的不是填的**。人只填「打算第几章收」，剩下（到期 / 逾期 /
 *    休眠）全部由当前写到第几章推出来 —— 让人维护一个状态字段，三天后就会不准。
 */

import fs from 'node:fs'
import path from 'node:path'
import { threadsDir } from './novel-fs.js'
import { blueprintThreadNames } from './blueprint.js'

/** 线索板落在 线索/线索.json：跟大纲、角色一样占一个自己的子文件夹。 */
const FILE = '线索.json'

/** 逾期多久算「忘了它」。3 章是 Pagekin 的阈值，这里照用：连续三章没碰就进休眠。 */
export const SLEEP_CHAPTERS = 3

/** 状态 → 界面上的样子。tone 给 CSS 用。 */
export const THREAD_STATES = Object.freeze({
  closed: { label: '已收', tone: 'dim' },
  overdue: { label: '逾期', tone: 'bad' },
  sleeping: { label: '休眠', tone: 'warn' },
  due: { label: '本章到期', tone: 'on' },
  open: { label: '未定', tone: 'dim' },
  later: { label: '在后面', tone: '' },
})

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function text(v, max = 400) {
  return String(v ?? '').slice(0, max)
}

export function normalizeThread(raw, index = 0) {
  const it = raw && typeof raw === 'object' ? raw : {}
  return {
    id: text(it.id, 40) || `T${String(index + 1).padStart(2, '0')}`,
    name: text(it.name, 120).trim() || '未命名线索',
    note: text(it.note, 2000),
    planted: num(it.planted),
    due: num(it.due),
    done: it.done === true,
    source: ['blueprint', 'manual', 'chapter'].includes(it.source) ? it.source : 'manual',
    updatedAt: Number(it.updatedAt) || 0,
  }
}

function file(projectId) {
  return path.join(threadsDir(projectId), FILE)
}

export function readThreads(projectId) {
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(file(projectId), 'utf8'))
  } catch {
    raw = null
  }
  const src = raw && typeof raw === 'object' ? raw : {}
  const items = Array.isArray(src.items) ? src.items.map((x, i) => normalizeThread(x, i)) : []
  return { schema: 1, items, updatedAt: Number(src.updatedAt) || 0 }
}

export function writeThreads(projectId, all) {
  const src = all && typeof all === 'object' ? all : {}
  const seen = new Set()
  const items = []
  for (const [i, raw] of (Array.isArray(src.items) ? src.items : []).entries()) {
    const it = normalizeThread(raw, i)
    if (seen.has(it.id)) continue // 同一个 id 出现两次会让界面上两行抢一个「删」
    seen.add(it.id)
    items.push(it)
  }
  const out = { schema: 1, items, updatedAt: Date.now() }
  const f = file(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return out
}

function nextId(items) {
  let max = 0
  for (const it of items) {
    const m = /^T(\d+)$/.exec(it.id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `T${String(max + 1).padStart(2, '0')}`
}

export function addThread(projectId, patch = {}) {
  const all = readThreads(projectId)
  const it = normalizeThread({ ...patch, id: nextId(all.items), updatedAt: Date.now() })
  all.items.push(it)
  writeThreads(projectId, all)
  return it
}

export function patchThread(projectId, id, patch = {}) {
  const all = readThreads(projectId)
  const at = all.items.findIndex((x) => x.id === id)
  if (at < 0) throw new Error('这条线索已经不在了')
  all.items[at] = normalizeThread({ ...all.items[at], ...patch, id, updatedAt: Date.now() }, at)
  writeThreads(projectId, all)
  return all.items[at]
}

export function removeThread(projectId, id) {
  const all = readThreads(projectId)
  all.items = all.items.filter((x) => x.id !== id)
  return writeThreads(projectId, all)
}

/**
 * 一条线现在什么状态。`cur` 是当前写到第几章（0 = 还没开始写）。
 * 逾期优先于休眠：已经过期的线不该再被说成「只是睡着了」。
 */
export function threadState(it, cur = 0) {
  if (it.done) return 'closed'
  if (!it.due) return 'open'
  if (cur && it.due < cur) {
    return cur - it.due >= SLEEP_CHAPTERS ? 'sleeping' : 'overdue'
  }
  if (cur && it.due === cur) return 'due'
  return 'later'
}

const ORDER = { overdue: 0, sleeping: 1, due: 2, open: 3, later: 4, closed: 5 }

/** 排好序的一份，界面直接画。`cur` 决定「本章到期」落在谁头上。 */
export function threadsView(projectId, cur = 0) {
  const all = readThreads(projectId)
  const rows = all.items.map((it) => {
    const state = threadState(it, cur)
    return { ...it, state, stateLabel: THREAD_STATES[state].label, tone: THREAD_STATES[state].tone }
  })
  rows.sort((a, b) => {
    const d = ORDER[a.state] - ORDER[b.state]
    if (d) return d
    // 同类里：快到期的在前，都没定期的按埋设章序
    const ad = a.due || 9999
    const bd = b.due || 9999
    if (ad !== bd) return ad - bd
    return (a.planted || 9999) - (b.planted || 9999)
  })
  const counts = { open: 0, due: 0, overdue: 0, sleeping: 0, later: 0, closed: 0 }
  for (const r of rows) counts[r.state] = (counts[r.state] || 0) + 1
  return { items: rows, counts, cur }
}

/**
 * 把蓝图里的「要回收的伏笔」同步进板子。
 *
 * 只**新增**、不改已有、不删。理由：蓝图那几行是写作时的草稿，人在板子上可能
 * 已经把同一条线改过名字或定了回收章 —— 同步要是覆盖过去，等于替人做决定。
 * 同名（去空白后完全相同）视为同一条。
 *
 * @param {Array<{id:string, title:string, bp:object}>} chapters 章纲条目（已带蓝图）
 * @returns {{added:number, items:Array}} added>0 时界面提示一句「新增了几条」
 */
export function syncFromBlueprint(projectId, chapters = []) {
  const all = readThreads(projectId)
  const have = new Set(all.items.map((x) => x.name.replace(/\s+/g, '')))
  let added = 0
  for (const [i, ch] of (Array.isArray(chapters) ? chapters : []).entries()) {
    for (const name of blueprintThreadNames(ch.bp)) {
      const key = name.replace(/\s+/g, '')
      if (!key || have.has(key)) continue
      have.add(key)
      all.items.push(
        normalizeThread({
          id: nextId(all.items),
          name,
          planted: i + 1,
          due: 0,
          source: 'blueprint',
          note: `蓝图：${ch.title || `第 ${i + 1} 章`}`,
          updatedAt: Date.now(),
        }),
      )
      added++
    }
  }
  if (added) writeThreads(projectId, all)
  return { added, items: all.items }
}