/**
 * Agent 轨迹落盘 —— Agent Lightning 那条线里唯一值得抄的东西。
 *
 * 不训权重（这软件没权重可训），只把「模型每轮看见了什么、决定调哪个工具、
 * 调完回了什么」按天写成 jsonl。攒够轨迹才能回放、才能挑出哪一档停法老出错、
 * 才能给以后任何 RL / 评测 / 复盘提供真实样本。
 *
 * 挂点：core/agent/index.js:448-456 已经攒好了一个调试对象
 * （toolCatalog / historyText / messages），recordAgentTurn 直接吃它。
 *
 * 硬规矩：落盘前抹密钥。sk-xxx / Bearer xxx / token 字段一律 [REDACTED]，
 * 轨迹是给人看、给以后拿去跑的，不能变成凭据泄漏口。
 * 纯本地、零网络、零模型。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

// 数据根走 core/data-root.js：轨迹也要跟着「软件目录可写就就地、不可写退 %APPDATA%」，
// 否则安装版（装进 Program Files）写轨迹会 EACCES。
import { dataRoot } from '../data-root.js'
const root = () => dataRoot()
const traceDir = () => path.join(root(), 'traces')

/** 抹掉凭据。对象递归、字符串正则，返回新值不改入参。 */
export function redact(v) {
  if (typeof v === 'string') {
    return v
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
      .replace(/(api[_-]?key["'\s:=]+)[^\s"',}]+/gi, '$1[REDACTED]')
  }
  if (Array.isArray(v)) return v.map(redact)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      if (/^(token|apiKey|api_key|authorization|password|secret|cookie)$/i.test(k)) out[k] = '[REDACTED]'
      else out[k] = redact(val)
    }
    return out
  }
  return v
}

/** 当天文件名 YYYY-MM-DD.jsonl（本地时区）。 */
export function traceFile(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at)
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return path.join(traceDir(), `${ymd}.jsonl`)
}

/** 追加一条轨迹。写盘失败吞掉 —— 轨迹永远不能拖垮主流程。 */
export function appendTrace(entry, { at } = {}) {
  const row = redact({
    at: (at ? new Date(at) : new Date()).toISOString(),
    ...(entry && typeof entry === 'object' ? entry : { value: entry }),
  })
  try {
    fs.mkdirSync(traceDir(), { recursive: true })
    fs.appendFileSync(traceFile(at), `${JSON.stringify(row)}\n`, 'utf8')
    return row
  } catch {
    return row // 内存里这轮照样能用
  }
}

/**
 * 把 core/agent/index.js:448-456 那个调试对象收成一行轨迹。
 * 只存摘要与长度，不把整段 system prompt / 全量 messages 原样灌进 jsonl。
 */
export function recordAgentTurn(projectId, debug, extra = {}) {
  const d = debug && typeof debug === 'object' ? debug : {}
  const messages = Array.isArray(d.messages) ? d.messages : []
  const history = String(d.historyText || '')
  const tools = Array.isArray(d.toolCatalog) ? d.toolCatalog : []
  return appendTrace({
    kind: 'agent-turn',
    projectId: String(projectId || ''),
    systemChars: String(d.system || '').length,
    userChars: String(d.user || '').length,
    historyChars: history.length,
    messageCount: messages.length,
    toolCount: tools.length,
    toolNames: tools.slice(0, 40).map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean),
    lastMessageRole: messages.length ? messages[messages.length - 1]?.role ?? null : null,
    decision: d.decision ?? null,
    ...redact(extra),
  })
}

/** 读回轨迹。limit 倒序取最近 N 条；day 不传就读当天。 */
export function readTraces({ day, limit = 200 } = {}) {
  const file = traceFile(day ? new Date(`${day}T00:00:00`) : new Date())
  let lines
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return [] }
  const rows = []
  for (const line of lines) {
    try { rows.push(JSON.parse(line)) } catch { /* 半行/坏行跳过 */ }
  }
  return rows.slice(-Math.max(1, limit))
}

/** 统计：总轮数 / 按 kind / 按项目 / 工具调用频次。 */
export function traceSummary({ day } = {}) {
  const rows = readTraces({ day, limit: 100000 })
  const byKind = {}
  const byProject = {}
  const tools = {}
  for (const r of rows) {
    const k = String(r.kind || 'unknown')
    byKind[k] = (byKind[k] || 0) + 1
    if (r.projectId) byProject[r.projectId] = (byProject[r.projectId] || 0) + 1
    if (Array.isArray(r.toolNames)) for (const t of r.toolNames) tools[t] = (tools[t] || 0) + 1
  }
  return {
    total: rows.length,
    byKind,
    byProject,
    topTools: Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count })),
    firstAt: rows[0]?.at ?? null,
    lastAt: rows[rows.length - 1]?.at ?? null,
  }
}
