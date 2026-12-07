/**
 * core/mcp/servers.js + 外部 MCP/Agent 工具/ 参考实现资产 的单元测试。
 *
 * 用 MANJU_STUDIO_HOME 沙盒，绝不碰真实配置。跑法：node core/mcp/servers.test.mjs
 * 覆盖：CRUD、token 脱敏、增量 upsert、7 个 MCP/参考工具、目录穿越防护、方法论索引 skill。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'mju-mcp-test-'))
process.env.MANJU_STUDIO_HOME = HOME

let pass = 0, fail = 0
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ✓ ${name}`) }
  catch (e) { fail++; console.log(`  ✗ ${name}: ${e?.stack || e?.message || e}`) }
}

console.log('\n[1] servers.js：配置 CRUD 与脱敏')
const servers = await import('./servers.js')
await t('导出齐全', () => {
  for (const k of ['listServers', 'upsertServer', 'addToonflow', 'removeServer', 'testServer', 'serverTools', 'serverCall', 'serverResources', 'serverRead'])
    assert.equal(typeof servers[k], 'function', k)
  assert.equal(servers.TOONFLOW_PRESET.id, 'external-canvas')
})
await t('listServers() 默认空数组', async () => {
  assert.ok(Array.isArray(await servers.listServers()))
})
await t('addToonflow 预设 + token 脱敏', async () => {
  await servers.addToonflow()
  const s = (await servers.listServers()).find((x) => x.id === 'external-canvas')
  assert.ok(s, '有 toonflow 预设')
  assert.ok(!('token' in s), '不回明文 token')
  assert.equal(s.hasToken, false)
  assert.equal(s.url, 'http://127.0.0.1:10588/mcp')
})
await t('upsert 增量更新保留 token 且始终不回显', async () => {
  await servers.upsertServer({ id: 'external-canvas', token: 'SECRET123' })
  await servers.upsertServer({ id: 'external-canvas', name: '改个名' })
  const s = (await servers.listServers()).find((x) => x.id === 'external-canvas')
  assert.equal(s.hasToken, true, 'token 被保留')
  assert.equal(s.name, '改个名')
  assert.ok(!('token' in s), '仍不回明文')
})
await t('removeServer 删得掉', async () => {
  await servers.removeServer('external-canvas')
  assert.ok(!(await servers.listServers()).find((x) => x.id === 'external-canvas'))
})

console.log('\n[2] Agent 工具：MCP 调用 + 参考实现方法论资产')
const agentTools = await import('../agent/tools.js')
const byName = (n) => agentTools.TOOLS.find((x) => x.name === n)
await t('TOOLS 含 7 个 MCP/参考工具且名字唯一', () => {
  const names = agentTools.TOOLS.map((x) => x.name)
  for (const n of ['mcp_servers', 'mcp_tools', 'mcp_call', 'mcp_resources', 'mcp_read', 'list_references', 'read_reference'])
    assert.ok(names.includes(n), `缺 ${n}`)
  assert.equal(new Set(names).size, names.length, '工具名不重复')
  assert.equal(byName('mcp_call').kind, 'gen', 'mcp_call 会动手，必须是 gen')
})
await t('list_references 列全参考实现方法论文档', async () => {
  const r = await byName('list_references').run({}, {})
  assert.equal(r.ok, true, r.summary)
  let expected = 0
  const walk = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.name.toLowerCase().endsWith('.md')) expected++
    }
  }
  await walk(path.join(ROOT, 'vendor', 'methods', 'skills'))
  assert.equal(r.files.length, expected, `工具列 ${r.files.length} 篇，磁盘有 ${expected} 篇`)
  assert.ok(expected > 30, `只数到 ${expected} 篇，资产可能没归档全`)
})
await t('read_reference 读到正文', async () => {
  const r = await byName('read_reference').run({}, { path: 'workflow/references/methods/storyDevelopment.md' })
  assert.equal(r.ok, true, r.summary)
  assert.ok(r.text.length > 100)
})
await t('read_reference 挡住 ../ 目录穿越', async () => {
  const r = await byName('read_reference').run({}, { path: '../../../../Windows/win.ini' })
  assert.equal(r.ok, false, '越界路径应被拒')
})

console.log('\n[3] 方法论索引 skill 能被 list_skills 发现')
const skills = await import('../agent/skills.js')
await t('listSkills 发现 methods-index 且 description 是完整块标量', async () => {
  const s = (await skills.listSkills()).find((x) => x.name === 'methods-index')
  assert.ok(s, 'methods-index 在列')
  assert.ok(s.description && s.description.length > 20, `desc=${JSON.stringify(s.description)}`)
})
await t('readSkill 读到索引正文', async () => {
  const s = await skills.readSkill('methods-index')
  assert.ok(s.text.includes('按任务查表'))
})

console.log('\n[4] main.js / preload.mjs 的 mcp: 通道双向配对')
await t('9 个 MCP 通道两边都齐', async () => {
  const main = await fs.readFile(path.join(ROOT, 'main.js'), 'utf8')
  const pre = await fs.readFile(path.join(ROOT, 'preload.mjs'), 'utf8')
  const handled = new Set([...main.matchAll(/handle\(\s*['"](mcp:[^'"]+)['"]/g)].map((m) => m[1]))
  const called = new Set([...pre.matchAll(/call\(\s*['"](mcp:[^'"]+)['"]/g)].map((m) => m[1]))
  assert.ok(handled.size >= 9, `main 只处理 ${handled.size} 个 mcp 通道`)
  assert.ok(called.size >= 9, `preload 只暴露 ${called.size} 个 mcp 通道`)
  for (const c of called) assert.ok(handled.has(c), `preload 调了 ${c} 但 main 没 handle`)
  for (const c of handled) assert.ok(called.has(c), `main handle 了 ${c} 但 preload 没暴露`)
})

console.log(`\n${fail ? '❌' : '✅'}  ${pass} 通过 / ${fail} 失败\n`)
process.exit(fail ? 1 : 0)
