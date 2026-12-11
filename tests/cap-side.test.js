/**
 * 侧栏能力卡（renderer/cap-side.js）的 Node 层验收。
 *
 * 为什么要有：这一块全是「六张卡该不该出现、出现几行、点了有没有反应」，
 * 而它在 Electron 里夹在 Agent 状态栏和对话流之间，要造出「有目标、有子任务、
 * 有清单」的状态才能看到 —— 手工点一遍成本很高，且容易忘。
 *
 * 数据一律用真的能力包（capIndex），不手搓 fixture：
 * 手搓的 fixture 只证明「我按我以为的形状画了」，证明不了「包真给的形状能画」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeDom } from './dom-stub.mjs'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-capside-'))
process.env.MANJU_STUDIO_HOME = HOME

const store = await import('../core/store.js')
const capIndex = await import('../core/dsh-lite/index.js')
const registry = await import('../core/dsh-lite/registry.js')
const capSide = await import('../renderer/cap-side.js')

capIndex.init(store.dataRoot())

/** 把 cap-side 用到的那几个桥函数接到真能力层上（形状跟 main.js 的 handle 一致）。 */
function makeApi(dom) {
  const calls = []
  return {
    calls,
    async capList() {
      return { ok: true, data: capIndex.list(store.dataRoot()) }
    },
    async capCall(id, method, ...args) {
      calls.push([id, method])
      try {
        return { ok: true, data: await capIndex.call(store.dataRoot(), id, method, ...args) }
      } catch (e) {
        return { ok: false, error: String(e?.message || e) }
      }
    },
    onCapChanged() {
      return () => {}
    },
  }
}

/** 每张卡都带 .cap-side-card，数它就知道画了几张。 */
const cards = (dom) => dom.byClass('cap-side-card')

function mount(api, dom) {
  globalThis.document = dom
  const box = dom.mount('cap-side')
  const m = capSide.mountCapSide({
    api,
    el: dom.el,
    toast: () => {},
    root: box,
    projectId: () => '',
    project: () => null,
  })
  return { box, m }
}

/** refresh 是 async 的，挂载时那次不等；这里等它落地。 */
const settle = () => new Promise((r) => setTimeout(r, 60))

test('一个能力都没开时整块收起，不留空壳', async () => {
  // 造一个干净的 root，只留 base（它不可关）
  const root = store.dataRoot()
  for (const b of capIndex.list(root).bundles) {
    if (b.removable === false) continue
    capIndex.setEnabled(root, b.id, false)
  }
  const dom = makeDom()
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  assert.equal(cards(dom).length, 0, '没有开任何包时不该画出卡')
  assert.equal(box.hidden, true, '一张卡都没有时整块要收起')
  m.dispose()
})

test('开了目标包、设了目标 → 画一张目标卡，带轮次与剩余', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'goal', true)
  const g = registry.getBundle('goal')
  const r = await g.tools.find((t) => t.name === 'dsh_goal_create').run({}, { objective: '把前 20 章拆完', maxRounds: 10 })
  assert.equal(r.ok, true, r.summary)

  const dom = makeDom()
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  assert.equal(box.hidden, false)
  const text = dom.text(box)
  assert.match(text, /把前 20 章拆完/)
  // 2026-12-08：轮数上限已被用户取消（m36879），maxRounds 传什么都不记，恒为 0。
  // 卡片改成只报「已跑 N 轮」；这里断言文案与实现同步，而不是继续钉住旧的 0/10。
  assert.match(text, /已跑 0 轮/)
  assert.equal(cards(dom).length, 1, '只开了目标，就该只有一张卡')
  m.dispose()
})

test('换人重跑没跑过时不画卡（画一行「没跑过」是噪音）', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'ralph', true)
  const dom = makeDom()
  const api = makeApi(dom)
  const { m } = mount(api, dom)
  await settle()
  assert.doesNotMatch(dom.text(dom.body), /换人重跑/)
  m.dispose()
})

test('子任务：排队中的排前面，按 depth 缩进，结束的只留两条', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'subagent', true)
  // 直接写任务文件：走工具需要 runner，这里要的是「列表怎么画」
  const dir = path.join(root, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  const mk = (id, state, depth, task) =>
    fs.writeFileSync(
      path.join(dir, `${id}.json`),
      JSON.stringify({ id, task, depth, state, steps: 40, createdAt: '2026-12-04T00:00:00.000Z' }),
      'utf8',
    )
  mk('sub-a', 'running', 1, '查第 3 章的伏笔')
  mk('sub-b', 'done', 1, '整理角色表')
  mk('sub-c', 'done', 2, '整理场景表')
  mk('sub-d', 'done', 1, '整理道具表')

  const dom = makeDom()
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  const text = dom.text(box)
  assert.match(text, /子任务/)
  assert.match(text, /查第 3 章的伏笔/)
  // 结束的三条只留两条（按 doneAt 排序，这里 doneAt 都空 → 稳定留两条）
  const doneRows = dom.byClass('cap-side-subrow').filter((n) => dom.text(n).includes('整理'))
  assert.equal(doneRows.length, 2, `结束的应只留两条，实际 ${doneRows.length}`)
  m.dispose()
})

test('清单：只显示没做完的，最多三条，多的折成「还有 N 条」', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'tool-todo', true)
  const p = store.createProject({ title: '清单用例', mode: 'novel' })
  const todo = registry.getBundle('tool-todo')
  const r = await todo.tools.find((t) => t.name === 'dsh_todo_write').run(
    { projectId: p.id },
    { action: 'set', items: ['读原文', '拉大纲', '写第一章', '回头改标题', '收尾'] },
  )
  assert.equal(r.ok, true, r.summary)
  await todo.tools.find((t) => t.name === 'dsh_todo_write').run(
    { projectId: p.id },
    { action: 'update', id: 't1', state: 'done' },
  )

  const dom = makeDom()
  const api = makeApi(dom)
  const box = dom.mount('cap-side')
  const m = capSide.mountCapSide({
    api,
    el: dom.el,
    toast: () => {},
    root: box,
    projectId: () => p.id,
    project: () => store.readProject(p.id),
  })
  await settle()
  const text = dom.text(box)
  assert.match(text, /清单/)
  assert.doesNotMatch(text, /读原文/, '做完的那条不该出现')
  assert.match(text, /还有 1 条/, '五条里做完一条、显示三条，剩一条要折起来')
  m.dispose()
})

test('清单全部做完 → 自动清空，不把一列 ☑ 一直挂在侧栏', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'tool-todo', true)
  const p = store.createProject({ title: '清单清空用例', mode: 'novel' })
  const todo = registry.getBundle('tool-todo')
  const run = (args) => todo.tools.find((t) => t.name === 'dsh_todo_write').run({ projectId: p.id }, args)
  await run({ action: 'set', items: ['补角色卡', '补设定条目', '补资料库'] })
  for (const id of ['t1', 't2', 't3']) await run({ action: 'update', id, state: 'done' })

  const dom = makeDom()
  const api = makeApi(dom)
  const box = dom.mount('cap-side')
  const m = capSide.mountCapSide({
    api,
    el: dom.el,
    toast: () => {},
    root: box,
    projectId: () => p.id,
    project: () => store.readProject(p.id),
  })
  await settle()
  assert.match(dom.text(box), /清单是空的/, '全部做完后不该再显示那几条已完成')
  assert.deepEqual(todo.api.read(p.id), [], '盘上也要真的清掉，不只是界面不画')
  m.dispose()
})

test('下一步建议：最多三条，点一下填进输入框而不是直接发', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'recommendations', true)
  const p = store.createProject({ title: '建议用例', mode: 'novel' })
  const dom = makeDom()
  const api = makeApi(dom)
  const box = dom.mount('cap-side')
  const input = dom.mount('input', 'textarea')
  const filled = []
  const m = capSide.mountCapSide({
    api,
    el: dom.el,
    toast: () => {},
    root: box,
    projectId: () => p.id,
    project: () => store.readProject(p.id),
    fillInput: (t) => filled.push(t),
  })
  await settle()
  const rows = dom.byClass('cap-side-recrow')
  assert.ok(rows.length >= 1, '新项目应该至少有一条建议')
  assert.ok(rows.length <= 3, `最多三条，实际 ${rows.length}`)
  rows[0].onclick()
  assert.equal(filled.length, 1, '点一下要填进输入框')
  assert.equal(input.value, '', '不该自己塞进 DOM 的输入框（那是没有 fillInput 时的兜底）')
  m.dispose()
})

test('用量徽标：没用量时不画；有量时画出来，点开看分项', async () => {
  const root = store.dataRoot()
  capIndex.setEnabled(root, 'token-meter', true)
  const dom = makeDom()
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  assert.doesNotMatch(dom.text(box), /用量/, '一次都没记过就不该有这张卡')

  await capIndex.call(root, 'token-meter', 'record', { prompt_tokens: 1200, completion_tokens: 800 }, { project: 'p1' })
  await m.refresh()
  await settle()
  assert.match(dom.text(box), /用量/)
  // fmt() 只在 >=1e4 才缩写，2000 就显示 2000 —— 断言只要求「看得出用了多少」
  assert.match(dom.text(box), /2000|2k|2\.0k/, `徽标要显示量，实际：${dom.text(box)}`)

  const tok = dom.byClass('cap-side-tok')[0]
  tok.onclick()
  await settle()
  const text = dom.text(box)
  assert.match(text, /入 1\.2k|入 1200/)
  m.dispose()
})

test('包被关掉后卡片立刻消失（每轮重读清单，不缓存）', async () => {
  const root = store.dataRoot()
  const dom = makeDom()
  globalThis.document = dom
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  assert.match(dom.text(box), /目标/, '前提：目标卡在')

  capIndex.setEnabled(root, 'goal', false)
  await m.refresh()
  await settle()
  assert.doesNotMatch(dom.text(box), /把前 20 章拆完/, '关掉之后不该还挂着旧目标')
  m.dispose()
})

test('dispose 之后不再画、也不再读盘', async () => {
  const dom = makeDom()
  const api = makeApi(dom)
  const { box, m } = mount(api, dom)
  await settle()
  const before = api.calls.length
  m.dispose()
  const n = box.children.length
  await m.refresh()
  assert.equal(box.children.length, n, 'dispose 后 refresh 不该再动 DOM')
  assert.equal(api.calls.length, before, 'dispose 后不该再发 IPC')
})
