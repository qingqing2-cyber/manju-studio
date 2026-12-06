/**
 * 上下文压缩（许愿台自己的那一层，对应 DSH 里 billion-context 干的事）。
 *
 * 两条路，按「代理活着没有」自动选，不是二选一的设计题：
 *
 *   A. **bili 活着** → 交给 bili。它的压缩发生在**线上**：我们把 history 拆成一条条
 *      messages 发给上游（不是拍平成一段文本），bili 按 messages 切 ref
 *      （m00001..m00008 这种），到 75% 窗口自己折叠，后续请求自动换成摘要。
 *      这条路的好处是 bili 有账本、有 ref、能 expand，比我们自己写摘要更细。
 *      代价是**必须发多消息** —— 拍平成一整段 user 文本时 bili 切不出区间，
 *      实测 14 轮仍是 `compressibleRanges: 0`，永远 `Total compressible content too small`。
 *
 *   B. **bili 没起来 / 关掉开关** → 走本地压缩（下面这套）。把较早的一半交给项目
 *      自己的模型写成摘要，摘要与原始区间一起存进 `<project>/.agent-compact.json`。
 *
 * 两层同时跑没有意义：本地压完，发出去的东西已经小了，bili 永远到不了 75% 窗口，
 * 它的账本只会显示 `blocks: 0`。所以 bili 在场时本地这一层**让位**（见 delegated 分支），
 * bili 不在场时本地这一层**接管**。谁是当前那一层，日志里会说清楚。
 *
 * 本地这一层的三条设计判断：
 *   1. **压缩必须有损可查**。摘要替代原文，但原文一个字都不能丢 —— 存进
 *      compact 文件，Agent 用 context_expand 能调回来。丢掉就等于「它忘了」。
 *   2. **模型挂了也要能压**。写摘要要调模型，调不通就退回确定性摘要
 *      （谁、调了什么工具、结果开头）。宁可粗糙也不能让这一轮卡死在压缩上。
 *   3. **按项目存，不按模式存**。一个项目只属于一个模式，项目级存储天然隔离，
 *      不需要再分一份目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from './store.js'

/** 超过这个字符数就该压了。40000 字符约 1.6 万汉字，够模型跑十几步不出事。 */
export const DEFAULT_BUDGET = 40000

/** 压缩后至少留这么多条原文（正在做的事要看全）。 */
const KEEP_RECENT = 12

/** 一次最多存多少个压缩块（防止 compact 文件无限长）。 */
const MAX_BLOCKS = 40

const FILE = '.agent-compact.json'

function fileOf(projectId) {
  return path.join(projectPath(projectId), FILE)
}

/** 读压缩块。文件坏了当空 —— 压缩记录丢了不该让 Agent 起不来。 */
export function blocks(projectId) {
  try {
    const raw = fs.readFileSync(fileOf(projectId), 'utf8')
    const j = JSON.parse(raw)
    return Array.isArray(j?.blocks) ? j.blocks : []
  } catch {
    return []
  }
}

function writeBlocks(projectId, list) {
  const keep = list.slice(-MAX_BLOCKS)
  const dest = fileOf(projectId)
  // 项目目录可能还没建（新项目第一次压缩就是这种情况）。不建目录的话
  // 写盘会 ENOENT，而调用方只打一行日志 —— 结果是「压了但展不开」，
  // 事后想调回原文才发现根本没有。所以这里自己建。
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, blocks: keep }, null, 1), 'utf8')
  fs.renameSync(tmp, dest)
  return keep
}

const plain = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cut = (s, n) => {
  const t = plain(s)
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 一条 history 的一行确定性描述。模型写摘要失败时用它。 */
function lineOf(m) {
  if (m.role === 'user') return `- 人要求：${cut(m.text, 160)}`
  if (m.role === 'assistant') {
    if (m.tool) return `- 我决定：${cut(m.text, 80)} → 调 ${m.tool}`
    return `- 我回话：${cut(m.text, 160)}`
  }
  return `- ${m.ok === false ? '失败' : '做完了'}：${m.tool || '系统'} —— ${cut(m.feed || m.text, 160)}`
}

/**
 * 从历史里挑出「决定了什么」。
 *
 * 为什么单独拎出来：摘要最容易丢的就是这一类 —— 它是「一句话」，
 * 夹在几十条工具结果里毫不起眼，但它恰恰是后面几十步都在遵守的那个约定
 * （选了哪条路、定了什么名字、放弃了什么方案）。丢了它，模型会重新决定一遍，
 * 而且往往决定成另一个。
 */
export function decisionsOf(items) {
  const out = []
  for (const m of Array.isArray(items) ? items : []) {
    if (m?.role === 'assistant' && m.tool && m.text) {
      out.push(`- ${cut(m.text, 100)}（→ ${m.tool}）`)
    }
  }
  // 同一条决定重复出现只留最后一次：模型常把同一个理由说三遍。
  const seen = new Set()
  const uniq = []
  for (const line of out.reverse()) {
    const key = line.slice(0, 40)
    if (seen.has(key)) continue
    seen.add(key)
    uniq.push(line)
  }
  return uniq.reverse().slice(-6)
}

/**
 * 「还没做完的」：最后一次失败、以及还没被后续步骤覆盖的待办。
 *
 * 判据刻意简单：最后 20 条里失败的工具调用 + 最后一条 compact 之前没成功的那个工具。
 * 复杂判据在这个场景里没必要 —— 摘要是给人看的一眼，不是账本。
 */
export function unfinishedOf(items) {
  const list = Array.isArray(items) ? items : []
  const tail = list.slice(-20)
  const fails = tail
    .filter((m) => m?.role === 'tool' && m.ok === false)
    .slice(-3)
    .map((m) => `- 失败：${m.tool || '工具'} —— ${cut(m.feed || m.text, 120)}`)
  return fails
}

/** 确定性摘要：不调模型，永远可用。 */
function digestOf(items) {
  const head = items.slice(0, 6).map(lineOf)
  const tools = new Map()
  for (const m of items) {
    if (m.role === 'tool' && m.tool) tools.set(m.tool, (tools.get(m.tool) || 0) + 1)
  }
  const tail = items.slice(-6).map(lineOf)
  const toolLine = tools.size ? `- 期间用过的工具：${[...tools].map(([k, v]) => `${k}×${v}`).join('、')}` : ''
  const mid = items.length > 12 ? `- （中间 ${items.length - 12} 条略）` : ''
  const decisions = decisionsOf(items)
  const unfinished = unfinishedOf(items)
  return [
    head.join('\n'),
    mid,
    toolLines(toolLine),
    decisions.length ? `【已经定下的】\n${decisions.join('\n')}` : '',
    unfinished.length ? `【还没成的】\n${unfinished.join('\n')}` : '',
    tail.join('\n'),
  ]
    .filter(Boolean)
    .join('\n')
}

function toolLines(s) {
  return s || ''
}

/**
 * 让模型写一段摘要。写不出来就返回空串，交给 digestOf 兜底。
 *
 * 这里刻意**不**把整段原文原样塞回去让它「总结自己」—— 那是把上下文再撑大一遍。
 * 只给每条的确定性一行，让它把这些行组织成叙事：它要做的是「理出一条线索」，
 * 不是「重新读一遍」。
 */
export async function modelDigest(items, { llm, signal, chat }) {
  if (typeof chat !== 'function') return ''
  const outline = items.map(lineOf).join('\n')
  if (outline.length < 200) return ''
  try {
    const res = await chat({
      messages: [
        {
          role: 'system',
          content:
            '你在压缩一段制作过程的历史记录。要求：' +
            '① 只写发生过什么、决定了什么、还没做什么；' +
            '② 不评价、不总结方法论、不写「通过这次实践我认识到」；' +
            '③ 保留具体的东西（章号、镜号、人物名、失败原因），删掉客套与重复；' +
            '④ 300 字以内，用短句分行，每条一行，行首用「- 」。',
        },
        { role: 'user', content: outline.slice(0, 20000) },
      ],
      llm,
      signal,
    })
    const text = plain(res?.text || res?.content || '')
    return text.length >= 40 ? text.slice(0, 2000) : ''
  } catch (e) {
    console.error('[compact] 模型摘要失败，退回确定性摘要：', e?.message || e)
    return ''
  }
}

/**
 * 判断要不要压，要压就压掉较早的那一半。
 *
 * 返回 `{ history, block }`：
 *   - `history` 是替换后的数组（压过的话第一项是 `role:'compact'` 的摘要）；
 *   - `block` 是这次的压缩记录（没压就是 null）。
 */
export async function maybeCompact(projectId, history, { budget = DEFAULT_BUDGET, growth = 0, llm, signal, chat } = {}) {
  const list = Array.isArray(history) ? history : []
  const total = list.reduce((n, m) => n + String(m?.feed || m?.text || '').length, 0)

  // 两层触发（对齐 billion-context）：
  //   压力层 total > budget —— 快到窗口了，立刻压；
  //   增长层 距上次压缩涨了 growth 字符 —— 没到窗口也压一次，摊薄成本。
  // growth 为 0 时退回老行为（只看 budget），测试和不传 llm 的路径都走这条。
  const prev = blocks(projectId)
  const last = prev[prev.length - 1]
  const grew = growth > 0 && last ? total - (last.afterChars || 0) : 0
  if (total <= budget && grew < growth) return { history: list, block: null }

  // 压掉前面这部分，留下的条数不超过 KEEP_RECENT。
  const keep = Math.min(KEEP_RECENT, Math.max(4, Math.floor(list.length / 3)))
  const oldItems = list.slice(0, list.length - keep)
  const recent = list.slice(list.length - keep)
  if (oldItems.length < 2) return { history: list, block: null }

  const byModel = await modelDigest(oldItems, { llm, signal, chat })
  const summary = byModel || digestOf(oldItems)
  const block = {
    id: `c${Date.now().toString(36)}`,
    at: Date.now(),
    items: oldItems.length,
    chars: total,
    by: byModel ? 'model' : 'rule',
    summary,
    original: oldItems,
  }

  const head = {
    role: 'compact',
    blockId: block.id,
    text: `（前面 ${oldItems.length} 条历史已压缩成摘要，原文可用 context_expand({id:"${block.id}"}) 调回来）\n${summary}`,
    at: Date.now(),
  }
  // 压完之后的实际大小：增长层下次从这里算增量，不是从压缩前的 total。
  block.afterChars = [head, ...recent].reduce((n, m) => n + String(m?.text || m?.feed || '').length, 0)

  let all = []
  try {
    all = blocks(projectId)
  } catch {
    all = []
  }
  try {
    writeBlocks(projectId, [...all, block])
  } catch (e) {
    console.error('[compact] 存压缩块失败（继续，只是不能展开）：', e?.message || e)
  }

  return { history: [head, ...recent], block }
}

/** 展开一个压缩块（给工具用）。 */
export function expand(projectId, id) {
  const list = blocks(projectId)
  const b = list.find((x) => x.id === id) || list.find((x) => x.id.startsWith(String(id || '')))
  if (!b) return null
  return b
}

/** 状态：压了几次、省了多少、最近一次是什么时候。 */
export function status(projectId) {
  const list = blocks(projectId)
  const saved = list.reduce((n, b) => n + Math.max(0, (b.chars || 0) - (b.summary || '').length), 0)
  return {
    count: list.length,
    savedChars: saved,
    lastAt: list.length ? list[list.length - 1].at : 0,
    items: list.map((b) => ({
      id: b.id,
      at: b.at,
      items: b.items,
      by: b.by,
      chars: b.chars,
      summary: cut(b.summary, 120),
    })),
  }
}

/** 在压缩块里搜（原文也在里面，所以能搜到被压掉的内容）。 */
export function search(projectId, query, { limit = 10 } = {}) {
  const q = plain(query).toLowerCase()
  if (!q) return []
  const terms = q.split(/\s+/).filter(Boolean)
  const out = []
  for (const b of blocks(projectId)) {
    const hay = `${b.summary}\n${(b.original || []).map((m) => `${m.text || ''} ${m.feed || ''}`).join('\n')}`.toLowerCase()
    let score = 0
    for (const t of terms) {
      if (hay.includes(t)) score += t.length >= 2 ? 3 : 1
    }
    if (score > 0) out.push({ id: b.id, at: b.at, items: b.items, score, summary: cut(b.summary, 200) })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** 清空（设置页「清掉压缩记录」用；不影响 project.json 里的 history）。 */
export function clear(projectId) {
  try {
    fs.rmSync(fileOf(projectId), { force: true })
    return true
  } catch {
    return false
  }
}
