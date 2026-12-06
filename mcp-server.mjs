/**
 * 把漫剧工坊开成一个 stdio MCP server（只读）。
 *
 * 用法：
 *   node mcp-server.mjs [projectId]
 *   npm run mcp -- [projectId]
 *
 * 外部客户端（Claude Code / Codex / 任意 stdio MCP client）这样配：
 *   { "command": "node", "args": ["<绝对路径>/mcp-server.mjs", "<projectId>"] }
 *
 * 硬约束（对着「不要动我的余额」）：
 *   · 只暴露 core/agent/tools.js 里 kind==='read' 的工具，
 *     外加 manju_list_skills / manju_read_skill 两个技能读取工具。
 *   · 写 / 出图 / 出片 / 外部 mcp_call 一律不注册，外部客户端碰不到付费动作。
 *   · stdout 只走 JSON-RPC 行，所有日志走 stderr。
 */
import { buildDefaultServer, serveStdio } from './core/mcp/server.js'

const projectId = String(process.argv[2] || '').trim()
const server = await buildDefaultServer(projectId)
const { close } = await serveStdio({ server, log: true })

let closing = false
const bye = () => {
  if (closing) return
  closing = true
  try { close() } catch { /* 已经关了就算了 */ }
  process.exit(0)
}
process.on('SIGINT', bye)
process.on('SIGTERM', bye)
process.stdin.on('close', bye)
