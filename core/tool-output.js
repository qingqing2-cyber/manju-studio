/**
 * 大工具结果存档 —— 对应 DSH 里 billion-context 的 CCR（`.content-store.json`）。
 *
 * 为什么需要：工具结果直接拼进 feed，一个 `settings_get` 就能吐出 1.4 万字符，
 * 几轮下来上下文就被工具输出占满。硬截是不行的：截在 JSON 中间模型根本读不懂，
 * 还会以为列表就那么长（实测「阶跃之后被截断」就是这个原因）。
 *
 * 做法跟 CCR 一样：超过阈值的明细原文存盘（永不设上限、永不逐出），
 * feed 里只留摘要 + id，模型要看全文就调 `tool_read({id})`。
 * 小结果不存档，直接全文进 feed —— 别为了机制增加无谓的一跳。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from './store.js'
import { TOOL_SPILL_CHARS, TOOL_PREVIEW_CHARS } from './context-window.js'

const FILE = '.agent-tool-outputs.json'

function fileOf(projectId) {
  return path.join(projectPath(projectId), FILE)
}

function readAll(projectId) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(projectId), 'utf8'))
    return Array.isArray(j?.items) ? j.items : []
  } catch {
    return []
  }
}

function writeAll(projectId, items) {
  const dest = fileOf(projectId)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 1), 'utf8')
  fs.renameSync(tmp, dest)
}

/** 存一个大明细，返回 id。id 带工具名前缀，模型看一眼就知道是什么。 */
export function save(projectId, toolName, text) {
  const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const item = { id, tool: String(toolName || 'tool'), at: Date.now(), chars: String(text).length, text: String(text) }
  writeAll(projectId, [...readAll(projectId), item])
  return id
}

/** 按 id（前缀也行）取回全文。 */
export function get(projectId, id) {
  const list = readAll(projectId)
  const s = String(id || '')
  return list.find((x) => x.id === s) || list.find((x) => x.id.startsWith(s)) || null
}

export function list(projectId) {
  return readAll(projectId).map(({ text, ...meta }) => meta)
}

export function clear(projectId) {
  try {
    fs.rmSync(fileOf(projectId), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 把 detail 拼成 feed：小的全文给，大的存盘 + 留预览 + 告诉模型怎么取回。
 *
 * 返回 `{ feed, spill }`；spill 为 null 表示没折。
 */
export function feedOf(projectId, toolName, summary, detail, { limit = TOOL_SPILL_CHARS } = {}) {
  const head = summary || '（没给结果）'
  const json = detail && Object.keys(detail).length ? JSON.stringify(detail) : ''
  if (!json) return { feed: head, spill: null }
  if (json.length <= limit) return { feed: `${head}\n明细：${json}`, spill: null }

  const id = save(projectId, toolName, json)
  const preview = json.slice(0, TOOL_PREVIEW_CHARS)
  const feed =
    `${head}\n明细：${preview}…\n` +
    `【明细共 ${json.length} 字符，已完整存档，id=${id}。要看后面被省略的部分用 tool_read({id:"${id}"})；` +
    `这是完整原文，不是被截断的坏 JSON。】`
  return { feed, spill: { id, tool: toolName, chars: json.length } }
}
