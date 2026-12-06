/**
 * 能力对照表：15 个 bundle id ↔ DSH 能力名。
 *
 * 为什么要一个 JSON 而不是散在代码里：
 *   这张表同时被三处读 —— 设置页（显示「和 DSH 差在哪」）、体检（报未接入项）、
 *   文档（docs/独立DSH改造方案.md 的表格）。散成三份必然会漂。放一份，其余读它。
 *
 * 为什么 level 要分 A/B/C：
 *   只有 B 才会「用起来不一样」。A 只是叫法不同，改它等于白改；C 是本地独有，
 *   不该拿 DSH 的标准要求它。分清楚，才不会为了对齐而对齐。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TABLE_FILE = path.resolve(HERE, '../../docs/能力对照表.json')

/** 读一次缓存一份：这张表是随代码发布的，运行期不会变。 */
let cache = null

export function table() {
  if (cache) return cache
  try {
    cache = JSON.parse(fs.readFileSync(TABLE_FILE, 'utf8'))
  } catch {
    cache = { version: 0, items: [], error: `读不到 ${TABLE_FILE}` }
  }
  return cache
}

export function items() {
  const t = table()
  return Array.isArray(t.items) ? t.items : []
}

export function entry(id) {
  const key = String(id ?? '')
  return items().find((x) => x.id === key) || null
}

/**
 * 还差着的项：会出功能差异（level B）**且没改完**。
 *
 * 为什么带 status 判断：改造完成后这张表里 B 类不会消失（差异是结构性的，
 * 写进 gap 里说清就行），但「还差几项」必须归零 —— 否则界面上永远挂着
 * 「11 项语义差异」，等于告诉用户「一直没修好」。
 */
export function gaps() {
  return items().filter((x) => x.level === 'B' && x.status !== 'done')
}

/** 还危险的项：改之前长任务就是在带隐患跑。 */
export function risks() {
  return items().filter((x) => x.risk === true)
}

/**
 * 注册表里有、对照表里没有的 id。
 *
 * 这条断言比「表里写了几条」有用得多：新增一个 bundle 忘了写映射，
 * 设置页不会报错，只会「少一行差异说明」，没人会发现。
 */
export function unmapped(registryIds = []) {
  const known = new Set(items().map((x) => x.id))
  return registryIds.map(String).filter((id) => !known.has(id))
}

/** 对照表里有、注册表里已经没有的 id（bundle 被删了但表没清）。 */
export function orphans(registryIds = []) {
  const live = new Set(registryIds.map(String))
  return items().map((x) => x.id).filter((id) => !live.has(id))
}

/** 设置页一行摘要用：'B · 待改造' / 'A · 已对齐'。 */
export function badge(id) {
  const e = entry(id)
  if (!e) return ''
  const done = e.status === 'done'
  return `${e.level}${e.risk ? '!' : ''} · ${done ? '已对齐' : '待改造'}`
}
