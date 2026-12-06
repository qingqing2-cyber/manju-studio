/**
 * P1 的验收：工具协议层。
 *
 * 三件事必须钉住：
 *   ① 每个工具都能翻成合法的 function schema（name 非空、parameters 是 object）；
 *   ② provider 回来的脏 tool_calls 不会把整轮搞崩（坏 JSON / 对象 / 空参）；
 *   ③ 多个调用转成动作时顺序不能乱 —— 顺序就是模型给它们的顺序。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshproto-'))
process.env.MANJU_STUDIO_HOME = dir
const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(dir)

const protocol = await import('../core/agent/protocol.js')
const { toolsForMode } = await import('../core/agent/tools.js')

test('P1-1 paramSchema：简写当 string，详写认 type / enum / default / items', () => {
  assert.deepEqual(protocol.paramSchema('主题：分镜'), { type: 'string', description: '主题：分镜' })
  assert.deepEqual(protocol.paramSchema({ type: 'number', desc: '几条' }), { type: 'number', description: '几条' })
  const e = protocol.paramSchema({ type: 'string', enum: ['a', 'b'] })
  assert.deepEqual(e.enum, ['a', 'b'])
  const arr = protocol.paramSchema({ type: 'array', desc: '列表' })
  assert.deepEqual(arr.items, { type: 'string' })
  // 乱写 type 退回 string，不产生非法 schema
  assert.equal(protocol.paramSchema({ type: '啥' }).type, 'string')
})

test('P1-2 每个工具都能翻成合法 schema（drama / novel / maintain 三张表）', () => {
  for (const mode of ['drama', 'novel', 'maintain']) {
    const list = protocol.nativeTools(mode)
    assert.ok(list.length > 0, `${mode} 表是空的`)
    for (const t of list) {
      assert.equal(t.type, 'function')
      assert.match(t.function.name, /^[a-zA-Z0-9_-]+$/, `工具名不合法：${t.function.name}`)
      assert.equal(t.function.parameters.type, 'object')
      assert.equal(typeof t.function.parameters.properties, 'object')
      assert.ok(t.function.description.length > 0, `${t.function.name} 没有说明`)
    }
  }
})

test('P1-3 schema 的 properties 和工具声明的参数一一对应', () => {
  const tool = toolsForMode('drama').find((t) => t.name === 'read_manual')
  assert.ok(tool, 'read_manual 应该在短剧表里')
  const s = protocol.toolSchema(tool)
  assert.deepEqual(Object.keys(s.function.parameters.properties), Object.keys(tool.params))
})

test('P1-4 parseNativeToolCalls：标准 JSON 串、已解对象、坏 JSON、缺 name 都能接住', () => {
  const got = protocol.parseNativeToolCalls([
    { id: 'c1', function: { name: 'read_manual', arguments: '{"topic":"分镜"}' } },
    { id: 'c2', function: { name: 'list_shots', arguments: { chapterId: 'C1' } } },
    { id: 'c3', function: { name: 'write_chapter', arguments: '{坏掉的' } },
    { id: 'c4', function: { arguments: '{}' } },
    { id: 'c5', function: { name: 'no_args', arguments: '' } },
  ])
  assert.equal(got.length, 4, '缺 name 的那条要丢掉')
  assert.deepEqual(got[0], { id: 'c1', name: 'read_manual', args: { topic: '分镜' } })
  assert.deepEqual(got[1].args, { chapterId: 'C1' })
  assert.deepEqual(got[2].args, {}, '坏 JSON 当空参数，不抛')
  assert.deepEqual(got[3].args, {})
})

test('P1-5 nativeToAction：第一个执行，其余按原顺序排队', () => {
  const { action, rest } = protocol.nativeToAction([
    { function: { name: 'a', arguments: '{"x":1}' } },
    { function: { name: 'b', arguments: '{}' } },
    { function: { name: 'c', arguments: '{}' } },
  ])
  assert.equal(action.tool, 'a')
  assert.deepEqual(action.args, { x: 1 })
  assert.equal(action.via, 'native')
  assert.deepEqual(rest.map((r) => r.tool), ['b', 'c'])
})

test('P1-6 nativeToAction：空数组给 null，不产生半个动作', () => {
  const r = protocol.nativeToAction([])
  assert.equal(r.action, null)
  assert.deepEqual(r.rest, [])
})

test('P1-7 nativeToolsEnabled：默认关，环境变量或设置能打开', () => {
  const old = process.env.MANJU_NATIVE_TOOLS
  delete process.env.MANJU_NATIVE_TOOLS
  assert.equal(protocol.nativeToolsEnabled({}), false, '默认必须是关的')
  assert.equal(protocol.nativeToolsEnabled({ agent: { nativeTools: true } }), true)
  process.env.MANJU_NATIVE_TOOLS = '1'
  assert.equal(protocol.nativeToolsEnabled({}), true)
  if (old === undefined) delete process.env.MANJU_NATIVE_TOOLS
  else process.env.MANJU_NATIVE_TOOLS = old
})
