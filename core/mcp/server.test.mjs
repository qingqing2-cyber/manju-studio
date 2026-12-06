import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-mcpsrv-'))
process.env.MANJU_STUDIO_HOME = sandbox
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {} })

const m = await import('./server.js')

const line = (obj) => `${JSON.stringify(obj)}\n`
const req = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params })

test('initialize 返回协议版本 / serverInfo / capabilities；通知不回包', async () => {
  const srv = m.createMcpServer({ tools: [], serverInfo: { name: 'x', version: '9' } })
  const r = await srv.handleMessage(req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c' } }))
  assert.equal(r.result.protocolVersion, '2025-06-18', '客户端要老版本就按老版本回')
  assert.equal(r.result.serverInfo.name, 'x')
  assert.ok(r.result.capabilities.tools)
  assert.equal(await srv.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), null)
  assert.equal((await srv.onLine(line({ jsonrpc: '2.0', method: 'notifications/cancelled' }))), null)
  assert.deepEqual((await srv.handleMessage(req(2, 'ping'))).result, {})
})

test('tools/list + tools/call；未知工具 / 不支持方法给标准错误码', async () => {
  const srv = m.createMcpServer({
    tools: [
      { name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, handler: (a) => ({ got: a.x }) },
      { name: 'boom', handler: () => { throw new Error('炸了') } },
    ],
  })
  const list = await srv.handleMessage(req(1, 'tools/list'))
  assert.deepEqual(list.result.tools.map((t) => t.name), ['echo', 'boom'])
  const call = await srv.handleMessage(req(2, 'tools/call', { name: 'echo', arguments: { x: 'hi' } }))
  assert.equal(call.result.isError, false)
  assert.deepEqual(JSON.parse(call.result.content[0].text), { got: 'hi' })
  const crashed = await srv.handleMessage(req(3, 'tools/call', { name: 'boom', arguments: {} }))
  assert.equal(crashed.result.isError, true)
  assert.ok(crashed.result.content[0].text.includes('炸了'))
  assert.equal((await srv.handleMessage(req(4, 'tools/call', { name: 'nope' }))).error.code, -32602)
  assert.equal((await srv.handleMessage(req(5, 'foo/bar'))).error.code, -32601)
})

test('resources/list / resources/read；坏 JSON 给 -32700；批量请求逐条回', async () => {
  const srv = m.createMcpServer({ resources: [
    { uri: 'manju://a', name: 'A', mimeType: 'text/markdown', text: '# 内容' },
    { uri: 'manju://b', name: 'B', read: async () => '动态内容' },
  ] })
  const list = await srv.handleMessage(req(1, 'resources/list'))
  assert.equal(list.result.resources.length, 2)
  const a = await srv.handleMessage(req(2, 'resources/read', { uri: 'manju://a' }))
  assert.equal(a.result.contents[0].text, '# 内容')
  const b = await srv.handleMessage(req(3, 'resources/read', { uri: 'manju://b' }))
  assert.equal(b.result.contents[0].text, '动态内容')
  assert.equal((await srv.onLine('{oops')).error.code, -32700)
  const batch = await srv.onLine(line([req(4, 'ping'), { jsonrpc: '2.0', method: 'notifications/initialized' }, req(5, 'ping')]))
  assert.equal(batch.length, 2)
  assert.deepEqual(batch.map((x) => x.id), [4, 5])
})

test('safeText 抹 sk-/Bearer/token 字段并截 12000 字', () => {
  const t = m.safeText({ token: 'sk-ABCDEFGH12345678', note: 'Bearer SECRET-XYZ', apiKey: 'abc' })
  assert.ok(!t.includes('sk-ABCDEFGH12345678'))
  assert.ok(!t.includes('SECRET-XYZ'))
  assert.ok(t.includes('[REDACTED]'))
  const big = m.safeText('x'.repeat(20000))
  assert.ok(big.includes('已截断'))
  assert.ok(big.length < 13000)
})

test('硬约束：defaultTools 只暴露 kind==="read"，写/生成工具一律不进 MCP', () => {
  const fake = [
    { name: 'project_info', kind: 'read', desc: '读项目', params: {}, run: () => ({}) },
    { name: 'write_shot', kind: 'text', desc: '写镜头', params: {}, run: () => ({}) },
    { name: 'generate_image', kind: 'gen', desc: '出图花钱', params: {}, run: () => ({}) },
    { name: 'mcp_call', kind: 'gen', desc: '外部动手', params: {}, run: () => ({}) },
  ]
  const tools = m.defaultTools(fake)
  const names = tools.map((t) => t.name)
  assert.ok(names.includes('project_info'))
  assert.ok(!names.includes('write_shot'))
  assert.ok(!names.includes('generate_image'))
  assert.ok(!names.includes('mcp_call'), '外部客户端绝不能碰到花钱动作')
  assert.ok(names.includes('manju_list_skills'))
  assert.ok(names.includes('manju_read_skill'))
})

test('buildDefaultServer 真装：工具表全是 read，manju_list_skills 能真跑到 skills.js', async () => {
  const srv = await m.buildDefaultServer('probe-proj')
  const names = [...srv.toolMap.keys()]
  assert.ok(names.length > 10)
  assert.ok(names.includes('manju_list_skills'))
  assert.ok(!names.includes('mcp_call'), 'mcp_call 是 gen，不该出现在反向 server')
  const r = await srv.handleMessage(req(1, 'tools/call', { name: 'manju_list_skills', arguments: {} }))
  assert.equal(r.result.isError, false)
  assert.ok(r.result.content[0].text.includes('toonflow-methods'), '已装的方法论索引 skill 能被外部客户端读到')
  const info = await srv.handleMessage(req(2, 'resources/read', { uri: 'manju://server/info' }))
  assert.ok(info.result.contents[0].text.includes('read-only-mcp'))
})

test('serveStdio 显式启动：stdin 一行 → stdout 一行响应，import 时不自动跑', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let buf = ''
  output.on('data', (c) => { buf += c.toString('utf8') })
  const srv = m.createMcpServer({ tools: [{ name: 'echo', handler: (a) => a }] })
  const { close } = await m.serveStdio({ server: srv, input, output, log: false })
  input.write(line(req(7, 'initialize', { protocolVersion: m.PROTOCOL_VERSION })))
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(buf.trim(), 'stdout 该有一行响应')
  const packet = JSON.parse(buf.trim().split('\n')[0])
  assert.equal(packet.id, 7)
  assert.equal(packet.result.serverInfo.name, 'manju-studio')
  input.write(line(req(8, 'tools/call', { name: 'echo', arguments: { hi: 1 } })))
  await new Promise((r) => setTimeout(r, 60))
  const lines = buf.trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1]).result.isError, false)
  close()
  assert.equal(srv.meta.closed, true)
})
