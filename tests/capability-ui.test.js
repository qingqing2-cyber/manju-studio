/**
 * 能力页 UI 的渲染验收（§9.4-17 与 §7-1/2 的「看得见」那一半）。
 *
 * 为什么要单独一个文件：
 *   acceptance.test.js 验的是数据层（registry / 工具表 / 流水），它能证明「关掉会话
 *   检索后工具消失」，但证明不了「设置页上那 15 行真的画出来了」。这一页 600 多行
 *   纯 DOM 逻辑，此前一次都没被执行过 —— 打错一个变量名，只有用户点进去才发现。
 *
 * 做法：极简 DOM 桩（tests/dom-stub.mjs）+ 假 api，把 bindCapabilityCat 真跑一遍，
 * 然后数行数、点按钮、看它有没有真的调 IPC。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { makeDom } from './dom-stub.mjs'

// ── 先造一份真数据：直接用真注册表，不手搓 fixture，否则 UI 改了字段这里照样绿
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capui-'))
process.env.MANJU_STUDIO_HOME = home
const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(home)

const { bindCapabilityCat } = await import('../renderer/capability-ui.js')

const tick = () => new Promise((r) => setTimeout(r, 5))

/** 造一个绑定好的页面：DOM 骨架 + 假 api + 记录所有调用。 */
function mountPage() {
  const dom = makeDom()
  globalThis.document = dom
  // Node 26 的 globalThis.navigator 是只读访问器，直接赋值抛 TypeError。
  // 用 defineProperty 覆盖，测试结束后不再还原（一个进程里全是测试，无所谓）。
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => {} } },
    configurable: true,
    writable: true,
  })

  const boxes = {
    list: dom.mount('cap-list'),
    status: dom.mount('cap-status'),
    diag: dom.mount('cap-diagnose', 'div', { hidden: true }),
  }
  // 2026-12-04：页面底部那个 #cap-detail 块已经删了 —— 详情现在挂在各自那一行下面。
  // 这两个直达按钮是「用量没地方看 / 审批没有开关」的修法，节点必须在，否则 on() 静默跳过。
  for (const id of [
    'btn-cap-diagnose',
    'btn-cap-export',
    'btn-cap-reset',
    'btn-cap-usage',
    'btn-cap-approval',
  ]) dom.mount(id, 'button')

  const calls = []
  const api = {
    capList: async () => {
      calls.push(['list'])
      return { ok: true, data: capIndex.list(home) }
    },
    capDetail: async (id) => {
      calls.push(['detail', id])
      return { ok: true, data: capIndex.detail(home, id) }
    },
    capSetEnabled: async (id, on) => {
      calls.push(['setEnabled', id, on])
      return { ok: true, data: capIndex.setEnabled(home, id, on) }
    },
    capSetRemoved: async (id, rm) => {
      calls.push(['setRemoved', id, rm])
      return { ok: true, data: capIndex.setRemoved(home, id, rm) }
    },
    capConfig: async (id, patch) => {
      calls.push(['config', id, patch])
      return { ok: true, data: patch ? capIndex.setConfig(home, id, patch) : capIndex.getConfig(home, id) }
    },
    capDiagnose: async () => {
      calls.push(['diagnose'])
      return { ok: true, data: capIndex.diagnose(home) }
    },
    capReset: async () => {
      calls.push(['reset'])
      return { ok: true, data: capIndex.resetAll(home) }
    },
    capRowAction: async (ipc) => {
      calls.push(['rowAction', ipc])
      return { ok: true, data: { running: false } }
    },
    // 详情里的「当前状态」走 bundle 自己的 api（preload 的 capCall → cap:call）。
    // 少这一条，点开任何一行的详情都会抛 TypeError。
    capCall: async (id, method, ...args) => {
      calls.push(['call', id, method])
      return { ok: true, data: await capIndex.callApi(home, id, method, ...args) }
    },
    capExportDiagnostic: async () => ({ ok: true, data: { file: 'x.json' } }),
    onCapChanged: (fn) => {
      api._push = fn
      return () => {
        api._push = null
      }
    },
    showItem: async () => {},
  }

  const toasts = []
  const page = bindCapabilityCat({
    api,
    el: dom.el,
    toast: (t, k) => toasts.push([String(t), k || '']),
    friendly: (e) => String(e?.message || e),
  })

  return { dom, boxes, calls, toasts, api, page }
}

/**
 * 在一行里按文字找按钮。
 *
 * 为什么不能只看 row.children：按钮不是 row 的直接子节点，它包在 .pl-tools 里。
 * 直接子节点上那个 div 的 textContent 也包含「关掉」，很容易误把它当按钮
 * （它的 onclick 是 null，点下去什么也不会发生，测试却以为点过了）。
 */
function btn(dom, node, text) {
  return dom.byClass('btn', node).find((b) => String(b.textContent || '').includes(text)) || null
}

/**
 * 展开某一组（默认只展开「基础能力」，其余两组的行根本没画进 DOM）。
 *
 * 必须 await：组头的 onclick 里调的是 renderList()，那是异步的（要先 await
 * capList），同步返回时 DOM 还没重画，紧接着 find 行就会拿到 null。
 */
async function expandGroup(dom, name) {
  const head = dom.byClass('cap-group-head').find((h) => dom.text(h).includes(name))
  if (!head) throw new Error(`找不到分组「${name}」的组头`)
  if (!dom.text(head).includes('▸')) return
  await head.onclick()
  await tick()
}

test('§9.4-17 能力页真的画得出来：三组齐全、默认只展开基础能力（6 行）、状态条有数字', async () => {
  const { dom, boxes, page } = mountPage()
  await page.open()

  // 默认折叠「Agent 核心」「界面与推荐」：基础能力组现在 6 个包
  // （base / inspector-profile / session-search / token-meter / skill-catalog / mcp-catalog）
  const rows = dom.byClass('plugin-row')
  assert.equal(rows.length, 6, `默认该画 6 行，实际 ${rows.length}`)

  const text = dom.text(boxes.list)
  for (const name of ['基础能力', 'Agent 核心', '界面与推荐']) {
    assert.match(text, new RegExp(name), `分组「${name}」没画出来`)
  }
  // 折叠的组也要显示「几个」，否则用户不知道里面有没有东西
  assert.match(text, /Agent 核心 · 7 个/)
  assert.match(text, /界面与推荐 · 2 个/)

  const names = rows.map((r) => dom.text(r))
  assert.ok(names.some((t) => t.includes('会话检索')), '基础能力组的「会话检索」没画出来')
  assert.ok(!names.some((t) => t.includes('子任务')), '「Agent 核心」默认该是折着的，却把行画出来了')

  // 状态条：15 个里几个在跑
  assert.match(String(boxes.status.textContent), /^\d+\/15 个能力在跑/)
})

test('§9.4-17 点组头能展开，再点能折回去', async () => {
  const { dom, boxes, page } = mountPage()
  await page.open()

  const head = dom.byClass('cap-group-head').find((h) => dom.text(h).includes('Agent 核心'))
  assert.ok(head, '找不到「Agent 核心」的组头')

  head.onclick()
  await tick()
  let rows = dom.byClass('plugin-row')
  assert.equal(rows.length, 13, `展开 Agent 核心后该 6+7=13 行，实际 ${rows.length}`)
  assert.ok(rows.some((r) => dom.text(r).includes('子任务')), '展开后没看到「子任务」这一行')

  const head2 = dom.byClass('cap-group-head').find((h) => dom.text(h).includes('Agent 核心'))
  head2.onclick()
  await tick()
  rows = dom.byClass('plugin-row')
  assert.equal(rows.length, 6, `折回去该回到 6 行，实际 ${rows.length}`)
})

test('§9.2-10 搜索能按工具名找到包，且强制展开、清空后复原', async () => {
  const { dom, boxes, page } = mountPage()
  await page.open()

  const inp = dom.byClass('cap-search')[0]
  assert.ok(inp, '工具条里没有搜索框')

  inp.value = 'dsh_todo_write'
  inp.oninput()
  await new Promise((r) => setTimeout(r, 260)) // 180ms 防抖

  const rows = dom.byClass('plugin-row')
  assert.equal(rows.length, 1, `搜 dsh_todo_write 该只命中 1 行，实际 ${rows.length}`)
  assert.ok(dom.text(rows[0]).includes('任务清单'), `搜 dsh_todo_write 该命中「任务清单」，实际画的是：${dom.text(rows[0])}`)
  assert.match(dom.text(boxes.list), /命中 1/, '组头没显示命中数')

  // 清空搜索词 → 回到完整清单（折叠状态也复原）
  const inp2 = dom.byClass('cap-search')[0]
  inp2.value = ''
  inp2.oninput()
  await new Promise((r) => setTimeout(r, 260))
  assert.equal(dom.byClass('plugin-row').length, 6, '清空搜索后没回到默认折叠的 6 行')
})

test('§7-3 点「关掉」真的调了 IPC，并且这一行变灰', async () => {
  const { dom, boxes, calls, page } = mountPage()
  await page.open()

  const row = dom.byClass('plugin-row').find((r) => dom.text(r).includes('会话检索'))
  assert.ok(row, '找不到「会话检索」这一行')
  const off = btn(dom, row, '关掉')
  assert.ok(off, '「会话检索」这一行没有「关掉」按钮')

  off.onclick()
  await tick()
  await tick()

  const hit = calls.find((c) => c[0] === 'setEnabled')
  assert.deepEqual(hit, ['setEnabled', 'session-search', false], `没调对 IPC：${JSON.stringify(hit)}`)

  // 重画后这一行该带 off class
  const again = dom.byClass('plugin-row').find((r) => dom.text(r).includes('会话检索'))
  assert.ok(String(again.className).includes('off'), '关掉后这一行没变灰')

  // 恢复原状，别影响后面的用例
  capIndex.setEnabled(home, 'session-search', true)
})

test('§7-1/2 基础能力不给开关，按钮是禁用的', async () => {
  const { dom, page } = mountPage()
  await page.open()
  const row = dom.byClass('plugin-row').find((r) => dom.text(r).includes('能力总览'))
  assert.ok(row, '找不到 base 包（能力总览）那一行')
  const lock = btn(dom, row, '常开')
  assert.ok(lock, 'base 包该显示「常开」而不是开关')
  assert.equal(lock.disabled, true, '「常开」按钮该是禁用的')
})

/**
 * 取某一行自己的详情容器。
 *
 * 2026-12-04 起详情不再是页面底部那个 `#cap-detail`，而是挂在每行下面
 * （`div.cap-item` = 行 + `div.cap-detail-inline`）。所以要从行往上找父节点，
 * 再在父节点里找那个容器 —— 直接全局找会拿到别的那一行。
 */
function detailOf(dom, row) {
  const wrap = row.parentNode
  assert.ok(wrap, '这一行没有父节点，结构不对')
  const box = dom.byClass('cap-detail-inline', wrap)[0]
  assert.ok(box, '这一行下面没有详情容器（cap-detail-inline）')
  return box
}

test('§9.4-17 点开详情：列出它提供的工具名', async () => {
  const { dom, page } = mountPage()
  await page.open()
  // 「任务清单」在 Agent 核心组里，默认折叠 —— 先展开（这也是在验折叠真的生效）
  await expandGroup(dom, 'Agent 核心')

  const row = dom.byClass('plugin-row').find((r) => dom.text(r).includes('任务清单'))
  const open = btn(dom, row, '详情')
  open.onclick()
  await tick()
  await tick()

  const det = detailOf(dom, row)
  assert.equal(det.hidden, false, '详情没展开在这一行下面')
  const text = dom.text(det)
  assert.match(text, /dsh_todo_write/, '详情里没列出它提供的工具')
  assert.match(text, /它提供的工具 · 1 个/)

  // 再点一次「详情」该收起（同一行，不是全局开关）
  const again = dom.byClass('plugin-row').find((r) => dom.text(r).includes('任务清单'))
  btn(dom, again, '详情').onclick()
  await tick()
  assert.equal(detailOf(dom, again).hidden, true, '再点一次没收起')
})

test('§9.4-17 同时只展开一个：点第二行，第一行的详情自动收起', async () => {
  // 详情搬进行内之后最容易犯的错：每行各开一个，点五下页面上挂五个。
  const { dom, page } = mountPage()
  await page.open()
  await expandGroup(dom, 'Agent 核心')

  const rowA = dom.byClass('plugin-row').find((r) => dom.text(r).includes('任务清单'))
  btn(dom, rowA, '详情').onclick()
  await tick()
  await tick()

  const rowB = dom.byClass('plugin-row').find((r) => dom.text(r).includes('方案模式'))
  assert.ok(rowB, '找不到「方案模式」这一行')
  btn(dom, rowB, '详情').onclick()
  await tick()
  await tick()

  assert.equal(detailOf(dom, rowB).hidden, false, '第二行的详情没打开')
  assert.equal(detailOf(dom, rowA).hidden, true, '第一行的详情没跟着收起')
})

test('§7-4 卸载 → 行仍在但标「已卸载」，按钮变「恢复」', async () => {
  const { dom, calls, page } = mountPage()
  await page.open()
  await expandGroup(dom, 'Agent 核心')

  const row = dom.byClass('plugin-row').find((r) => dom.text(r).includes('任务清单'))
  btn(dom, row, '详情').onclick()
  await tick()
  await tick()

  const un = btn(dom, detailOf(dom, row), '卸载')
  assert.ok(un, '详情里没有「卸载」按钮')
  un.onclick()
  await tick()
  await tick()

  assert.ok(calls.some((c) => c[0] === 'setRemoved' && c[2] === true), '没调 capSetRemoved(true)')
  const again = dom.byClass('plugin-row').find((r) => dom.text(r).includes('任务清单'))
  assert.match(dom.text(again), /已卸载/, '卸载后这一行没标「已卸载」')

  capIndex.setRemoved(home, 'tool-todo', false)
})

test('§9.2-10「全部启用」要两步：第一次只警告，第二次才真开', async () => {
  const { dom, boxes, calls, page } = mountPage()
  await page.open()

  const all = dom.byClass('btn').find((b) => String(b.textContent || '').includes('全部启用'))
  assert.ok(all, '工具条里没有「全部启用」按钮')

  all.onclick()
  await tick()
  assert.equal(calls.filter((c) => c[0] === 'setEnabled').length, 0, '第一次点就开了，没给警告')
  assert.match(dom.text(boxes.list), /确认启用/, '第一次点后按钮没变成确认态')
  assert.match(String(boxes.status.textContent), /会花钱/, '状态条没写出代价')

  all.onclick()
  await tick()
  await tick()
  assert.ok(calls.filter((c) => c[0] === 'setEnabled').length >= 5, '第二次点没有真的开')

  capIndex.resetAll(home)
})

test('§9.2-8 另一个窗口改开关 → 收到推送会重画（且 debounce 成一次）', async () => {
  const { dom, calls, api, page } = mountPage()
  await page.open()
  const before = calls.filter((c) => c[0] === 'list').length

  // 连发 7 个（模拟「全部启用」）
  for (let i = 0; i < 7; i += 1) api._push({ action: 'enabled', id: `x${i}` })
  await new Promise((r) => setTimeout(r, 200))

  const after = calls.filter((c) => c[0] === 'list').length
  assert.equal(after - before, 1, `7 个推送该合并成 1 次重画，实际 ${after - before} 次`)
})

test('§9.2-8 页面没显示时不白拉 IPC', async () => {
  const { dom, boxes, calls, api, page } = mountPage()
  await page.open()
  boxes.list.offsetParent = null // 模拟「设置页没打开」
  const before = calls.filter((c) => c[0] === 'list').length
  api._push({ action: 'disabled', id: 'goal' })
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(calls.filter((c) => c[0] === 'list').length, before, '页面没显示还在拉 IPC')
})

test('§9.4-17 诊断面板画得出路径与汇总', async () => {
  const { dom, boxes, page } = mountPage()
  await page.open()
  await page.render()

  const btn = dom.querySelector('#btn-cap-diagnose')
  btn.onclick()
  await tick()
  await tick()

  assert.equal(boxes.diag.hidden, false, '诊断面板没打开')
  const text = dom.text(boxes.diag)
  assert.match(text, /能力层诊断/)
  assert.match(text, /capability-state\.json/, '诊断里没显示状态文件路径')
  assert.match(text, /共 15 个/)
})

// 2026-12-05 用户原话：「你是一个按键什么的都没有做啊，你自己先检查一遍，没有做按键的都做上」。
// 这条守的是「每一项详情里至少有一个能按的键」—— 不允许出现点开只有工具名和 api 名的空壳。
// 用源码切片而不是点 DOM：opsOf 是同步返回数组的纯函数，切片断言更稳，不会卡在 IPC 上。
test('§9.4-18 15 项能力在 opsOf 里都有操作分支（不留只有「详情」的空壳）', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'renderer/capability-ui.js'), 'utf8')
  const a = src.indexOf('function opsOf(')
  const b = src.indexOf('function statusOf(')
  assert.ok(a > 0 && b > a, '找不到 opsOf / statusOf 边界，源码结构变了')
  const body = src.slice(a, b)

  const ids = capIndex.list(home).bundles.map((x) => x.id)
  assert.equal(ids.length, 15, `能力包数量变了：${ids.join(',')}`)

  const missing = ids.filter((id) => !body.includes(`id === '${id}'`))
  assert.deepEqual(missing, [], `这些能力详情里没有可点的操作：${missing.join(', ')}`)
})
