/**
 * P3 的验收：方案模式真切换（工具集白名单）+ 审批三档 + 判据只有一份。
 *
 * 为什么这条重要：
 *   改之前方案模式靠 hook 拦，新增工具忘了挂拦截就漏 —— 用户以为「只给方案」，
 *   文件已经被改了。这里断言的是「工具表里根本没有它」，漏拦在结构上不可能。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const policy = await import('../core/agent/policy.js')
const sandbox = await import('../core/agent/sandbox.js')

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshpol-'))
  // store.dataRoot() 认的是这个环境变量；只 mkdtemp 不设它，工具表读的会是真实 userdata。
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

// ── 判据（纯函数） ────────────────────────────────────────────────────

test('P3-1 isWriteTool：text/gen 算写，read 不算，三个记忆工具算写', () => {
  assert.equal(policy.isWriteTool({ name: 'patch_chapter', kind: 'text' }), true)
  assert.equal(policy.isWriteTool({ name: 'gen_shot_image', kind: 'gen' }), true)
  assert.equal(policy.isWriteTool({ name: 'read_manual', kind: 'read' }), false)
  assert.equal(policy.isWriteTool({ name: 'memory_save', kind: 'read' }), true)
  assert.equal(policy.isWriteTool({ name: 'dsh_plan_exit', kind: 'text' }), false, '出口必须放行')
  assert.equal(policy.isWriteTool({ name: 'set_progress', kind: 'read' }), false)
  assert.equal(policy.isWriteTool(null), false)
})

test('P3-2 normalizeLevel：full 是 never 的旧名字，不认识的值退回 step', () => {
  assert.equal(policy.normalizeLevel('full'), 'never')
  assert.equal(policy.normalizeLevel('never'), 'never')
  assert.equal(policy.normalizeLevel('auto'), 'auto')
  assert.equal(policy.normalizeLevel('step'), 'step')
  assert.equal(policy.normalizeLevel('乱写'), 'step')
  assert.equal(policy.normalizeLevel(undefined), 'step')
})

test('P3-3 shouldAsk：三档 × 三种 kind 的完整矩阵', () => {
  const read = { name: 'read_manual', kind: 'read' }
  const text = { name: 'patch_chapter', kind: 'text' }
  const gen = { name: 'gen_shot_image', kind: 'gen' }
  assert.deepEqual(
    ['never', 'auto', 'step'].map((lv) => [lv, policy.shouldAsk(lv, read), policy.shouldAsk(lv, text), policy.shouldAsk(lv, gen)]),
    [
      ['never', false, false, false],
      ['auto', false, false, true],
      ['step', false, true, true],
    ],
  )
  // 旧名字走同一条路
  assert.equal(policy.shouldAsk('full', gen), false)
})

test('P3-4 describeLevel 说人话', () => {
  assert.match(policy.describeLevel('never'), /全自动/)
  assert.match(policy.describeLevel('auto'), /出片/)
  assert.match(policy.describeLevel('step'), /每步/)
})

// ── 方案模式：工具集真的换了 ───────────────────────────────────────────

test('P3-5 方案模式一开，写工具在表里就不存在；只读与出口仍在', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const state = await import('../core/dsh-lite/state.js')
    const tools = await import('../core/agent/tools.js')

    const has = (name, mode = 'novel') => Boolean(tools.toolByName(name, mode))
    const listed = (mode = 'novel') => new Set(tools.toolsForMode(mode).map((t) => t.name))

    assert.equal(has('patch_chapter'), true, '默认写工具应该在')
    assert.ok(listed().has('patch_chapter'))

    state.patchBundle(root, 'plan-mode', { config: { on: true } })

    assert.equal(has('patch_chapter'), false, '方案模式下写工具必须不存在')
    assert.equal(listed().has('patch_chapter'), false, '工具表里也不该出现')
    assert.equal(has('read_manual'), true, '只读工具要留着')
    assert.equal(has('set_progress'), true, '进度工具要留着，否则模型没法记进度')
    assert.equal(has('dsh_plan_exit'), true, '出口必须留着，否则把自己锁死')

    state.patchBundle(root, 'plan-mode', { config: { on: false } })
    assert.equal(has('patch_chapter'), true, '退出方案模式后必须回来')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P3-6 方案模式不影响维护者那张表（装插件是维护者的活）', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const state = await import('../core/dsh-lite/state.js')
    const tools = await import('../core/agent/tools.js')
    state.patchBundle(root, 'plan-mode', { config: { on: true } })
    // 维护者表里只有 install_* / fs_* / cap_* —— 它们里没有 text 类写工具，
    // 所以「方案模式下维护者照样能装」这件事应当成立。
    const names = tools.toolsForMode('maintain').map((t) => t.name)
    assert.ok(names.length > 0, '维护者表不该被清空')
    assert.ok(names.includes('dsh_cap_list'), '能力工具仍在')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 审批档位：存在能力层，能读能切 ─────────────────────────────────────

test('P3-7 审批档位默认 inherit，切一轮回到 inherit', async () => {
  const root = freshHome()
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(root)
    const api = (m, ...a) => capIndex.call(root, 'approval', m, ...a)

    assert.equal(await api('level'), 'inherit', '默认必须跟项目')
    assert.equal((await api('setLevel', 'never')).level, 'never')
    assert.equal(await api('level'), 'never')
    // 不传参 = 往后循环一格
    assert.equal((await api('setLevel')).level, 'inherit')
    // 乱传 = 循环一格，不会把档位写成垃圾值
    await api('setLevel', 'auto')
    const junk = await api('setLevel', '随便写')
    assert.ok(['inherit', 'step', 'auto', 'never'].includes(junk.level))
    const d = await api('detail')
    assert.ok(Array.isArray(d.levels) && d.levels[0] === 'inherit')
    assert.match(d.levelText, /跟项目|自动|逐步|出片/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 路径沙箱 ──────────────────────────────────────────────────────────

test('P3-8 looksAbsolute：认盘符/UNC/POSIX，不认 URL 和相对路径', () => {
  assert.equal(sandbox.looksAbsolute('D:\\a\\b.txt'), true)
  assert.equal(sandbox.looksAbsolute('/home/x/a.txt'), true)
  assert.equal(sandbox.looksAbsolute('\\\\server\\share\\a'), true)
  assert.equal(sandbox.looksAbsolute('https://x.com/a'), false, 'URL 不是本地路径')
  assert.equal(sandbox.looksAbsolute('shots/01.png'), false)
  assert.equal(sandbox.looksAbsolute(''), false)
})

test('P3-9 isInside：前缀不等于包含（D:/a 不能匹配 D:/ab）', () => {
  assert.equal(sandbox.isInside('D:/work/p/a.txt', 'D:/work/p'), true)
  assert.equal(sandbox.isInside('D:/work/p', 'D:/work/p'), true)
  assert.equal(sandbox.isInside('D:/work/pb/a.txt', 'D:/work/p'), false)
  assert.equal(sandbox.isInside('C:/elsewhere/a.txt', 'D:/work/p'), false)
})

test('P3-10 collectPaths：嵌套对象、数组都能挖出来，URL 不算', () => {
  const got = sandbox.collectPaths({
    shotId: 'S01',
    patch: { visualEn: 'D:\\evil\\x.txt', note: 'http://a/b' },
    list: ['/etc/passwd', 'shots/a.png'],
    deep: { a: { b: { c: 'C:\\Windows\\x' } } },
  })
  const vals = got.map((x) => x.value)
  assert.ok(vals.includes('D:\\evil\\x.txt'))
  assert.ok(vals.includes('/etc/passwd'))
  assert.ok(vals.includes('C:\\Windows\\x'))
  assert.ok(!vals.some((v) => v.startsWith('http')))
  assert.ok(!vals.includes('shots/a.png'))
})

test('P3-11 checkPaths：越界才报，根内放行；没给根就放行', () => {
  const root = 'D:/proj'
  assert.equal(sandbox.checkPaths({ file: 'D:/proj/shots/a.png' }, [root]).ok, true)
  const bad = sandbox.checkPaths({ file: 'D:/other/a.png' }, [root])
  assert.equal(bad.ok, false)
  assert.match(sandbox.explain(bad.bad), /不在允许的目录/)
  assert.equal(sandbox.checkPaths({ file: 'D:/other/a.png' }, []).ok, true, '根没配好时放行')
})
