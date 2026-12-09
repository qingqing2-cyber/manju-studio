/**
 * 能力层（core/dsh-lite）的回归测试。
 *
 * 只测「能被单独测、且坏掉会静默失效」的部分：
 *   · 15 个能力包有没有真的注册上 —— 漏注册不会报错，只会让设置页凭空少几项；
 *   · 基础能力能不能被关 —— 关掉 Agent 主循环就停了；
 *   · 卸载是「标记」还是「删除」—— 卸载后工具必须从工具表里消失，但源码还在；
 *   · 关掉一个能力后，它的工具是不是真的从 toolsForMode 里没了。
 *
 * 跑法：npm test（= node --test tests/）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 每个用例一个独立 home：能力状态是落盘的，共用会互相污染。 */
function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-cap-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const capIndex = await import('../core/dsh-lite/index.js')
const registry = await import('../core/dsh-lite/registry.js')

test('15 个能力包全部注册，分三组，默认 8 开 7 关', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const d = capIndex.diagnose(root)
    assert.equal(d.total, 15, `应当注册 15 个能力包，实际 ${d.total}`)
    assert.equal(d.removed, 0)
    assert.equal(d.on, 8, `默认应当 8 个开着，实际 ${d.on}`)

    const groups = registry.groupOrder()
    assert.deepEqual(groups, ['基础能力', 'Agent 核心', '界面与推荐'])

    const ids = registry.listBundles(root).map((b) => b.id).sort()
    assert.deepEqual(ids, [
      'approval', 'auto-review', 'base', 'goal', 'inspector-profile',
      'mcp-catalog', 'plan-mode', 'ralph', 'recommendations', 'session-search',
      'skill-catalog', 'subagent', 'token-meter', 'tool-todo', 'web-app',
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('基础能力关不掉：base 会抛中文错，状态不变', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    assert.throws(
      () => capIndex.setEnabled(root, 'base', false),
      /基础能力/,
      'base 是基础能力，关它必须抛错',
    )
    const d = capIndex.diagnose(root)
    assert.equal(d.bundles.find((b) => b.id === 'base').enabled, true, '抛错之后 base 仍应当是开着的')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('关掉 subagent 后它的工具从工具表里消失，再打开又回来', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const tools = await import('../core/agent/tools.js')
    // 2026-12-08：子智能体属于制作/写作 Agent，维护者表里**明确不给**
    // （用户 m37571 划的边界：维护者只改软件，不接子任务/目标/todo）。
    // 所以这条用例查 drama 那张表。
    const names = () => new Set(tools.toolsForMode('drama').map((t) => t.name))

    // subagent 默认是关的 —— 所以默认工具表里就不该有它。
    assert.equal(names().has('dsh_subagent_spawn'), false, 'subagent 默认关着，工具表里不该有它的工具')

    capIndex.setEnabled(root, 'subagent', true)
    assert.equal(names().has('dsh_subagent_spawn'), true, '打开之后应当在')

    capIndex.setEnabled(root, 'subagent', false)
    assert.equal(names().has('dsh_subagent_spawn'), false, '关掉之后必须消失')
    assert.equal(tools.toolByName('dsh_subagent_spawn', 'drama'), null, 'toolByName 也必须拦下')

    capIndex.setEnabled(root, 'subagent', true)
    assert.equal(names().has('dsh_subagent_spawn'), true, '再打开要能回来')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('子任务能力挂出了 cancel：跑偏了能叫停，不用等它自己结束', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const b = registry.getBundle('subagent')
    assert.equal(typeof b?.api?.cancel, 'function', 'subagent 必须暴露 cancel')
    // 不存在的 id 要明确拒绝，而不是假装停成功
    const r = b.api.cancel('sub-不存在')
    assert.equal(r.ok, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('卸载只做标记：源码留着，能恢复，状态文件里记了 removed', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setRemoved(root, 'web-app', true)

    const d = capIndex.diagnose(root)
    const b = d.bundles.find((x) => x.id === 'web-app')
    assert.equal(b.removed, true, 'removed 标记应当写进状态')
    assert.equal(d.total, 15, '卸载不减少包的数量（只是标记）')

    // 源码还在：能 import 就说明文件没被删
    const mod = await import('../core/dsh-lite/bundles/web-app.js')
    assert.ok(mod, '卸载后 bundle 源码必须还在')

    capIndex.setRemoved(root, 'web-app', false)
    assert.equal(capIndex.diagnose(root).bundles.find((x) => x.id === 'web-app').removed, false, '要能恢复')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reset 把状态清回默认：8 开 7 关、无卸载', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'subagent', true)
    capIndex.setEnabled(root, 'base', true) // base 本来开着，重复设置不该出错
    capIndex.setRemoved(root, 'goal', true)

    capIndex.resetAll(root)
    const d = capIndex.diagnose(root)
    assert.equal(d.on, 8)
    assert.equal(d.removed, 0)
    assert.equal(d.bundles.find((b) => b.id === 'subagent').enabled, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('钩子在没有任何能力开启时也不抛错（Agent 主循环靠它）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const hooks = await import('../core/dsh-lite/hooks.js')
    assert.doesNotThrow(() => hooks.preTool(root, { tool: { name: 'x', kind: 'read' }, args: {}, mustAsk: false, mode: 'step' }))
    const note = await hooks.preRound(root, { projectId: 'p', round: 1, roundsUsed: 0, toolMode: 'maintain' })
    assert.equal(typeof note, 'string')
    await hooks.postTool(root, { projectId: 'p', tool: 'x', args: {}, res: { ok: true }, round: 1, roundsUsed: 0 })
    const carry = await hooks.postRound(root, { projectId: 'p', round: 1, roundsUsed: 0, reason: 'limit', action: 'reply' })
    assert.equal(typeof carry, 'string')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('row 自己声明的 action 会透传到设置页（不透传 = 按钮永远不出现）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const web = registry.getBundle('web-app')
    assert.ok(web?.rows?.length, 'web-app 应当有 row')
    const decl = web.rows.find((r) => r.action?.ipc)
    assert.ok(decl, 'web-app 的 row 应当声明 action.ipc')

    const row = registry
      .listBundles(root)
      .find((b) => b.id === 'web-app')
      .rows.find((r) => r.id === decl.id)
    assert.equal(row.action.ipc, 'cap:web-toggle', 'action.ipc 必须透传到清单里')
    assert.equal(typeof row.action.label, 'string')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('老插件不再进能力清单，但 legacyRows 仍然读得到（诊断与迁移日志要用）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    // 没注入：15 个，分组三档
    assert.equal(registry.listBundles(root).length, 15)
    assert.deepEqual(registry.groupOrder(), ['基础能力', 'Agent 核心', '界面与推荐'])

    // 注入一个假的 lister（真实现是 core/plugins.js 的 listPlugins）
    registry.setLegacyLister(() => [
      { type: 'tool', name: 'old-tool', enabled: true, displayName: '老工具', version: '1.0.0' },
      { type: 'node', name: 'old-node', enabled: false, displayName: '老节点' },
    ])
    try {
      // 2026-12-04 用户实测后改的规矩：能力页只放「随软件发布、能在这里开/关」的能力包。
      // 老插件的启停和卸载都在「插件」页，摆在这里既开不了也卸不掉，用户会以为坏了。
      const all = registry.listBundles(root)
      assert.equal(all.length, 15, '注入 lister 也不该多出 legacy 这一档')
      assert.equal(all.some((b) => b.id === 'legacy'), false, '能力清单里不该再有 legacy')
      assert.deepEqual(registry.groupOrder(), ['基础能力', 'Agent 核心', '界面与推荐'], '分组里不该再有「老插件」')

      // 但读取能力本身要留着：迁移日志、诊断包都还在用 legacyRows
      const rows = registry.legacyRows(root)
      assert.equal(rows.length, 2)
      assert.deepEqual(rows.map((r) => r.kind).sort(), ['tool', 'ui.node'])
      assert.equal(rows[0].legacy.type, 'tool', '原始类型要留着')

      // 老插件从来不该进 summary 统计（15 个能力包，不能变 16）
      const d = capIndex.diagnose(root)
      assert.equal(d.total, 15, '老插件是虚拟档，不能算进能力包总数')
    } finally {
      registry.setLegacyLister(null)
    }

    // 摘掉之后还是 15 个
    assert.equal(registry.listBundles(root).length, 15)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('老插件目录读不出来时不影响能力页（吞掉错误）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    registry.setLegacyLister(() => {
      throw new Error('EACCES: permission denied')
    })
    try {
      assert.equal(registry.listBundles(root).length, 15)
      // 读炸了也只是空数组，不抛
      assert.deepEqual(registry.legacyRows(root), [])
      assert.deepEqual(registry.groupOrder(), ['基础能力', 'Agent 核心', '界面与推荐'])
    } finally {
      registry.setLegacyLister(null)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
