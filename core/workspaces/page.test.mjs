import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const html = fs.readFileSync(path.join(ROOT, 'renderer', 'workspace.html'), 'utf8')
const js = fs.readFileSync(path.join(ROOT, 'renderer', 'workspace.js'), 'utf8')

test('工作区页面自己滚动：覆盖主界面的 body overflow:hidden', () => {
  assert.match(html, /body\s*\{[^}]*height:\s*auto/s)
  assert.match(html, /body\s*\{[^}]*overflow-y:\s*auto/s)
})

test('结果区可滚动，长内容不拦腰截断', () => {
  assert.match(html, /\.ws-output\s*\{[^}]*max-height:[^}]*overflow:\s*auto/s)
  assert.match(js, /function clip\(text, max = 400000\)/)
})

test('工作区输出走人话渲染，不再把原始 JSON 当结果摊给人看', () => {
  assert.match(js, /from '\.\.\/core\/workspaces\/plain\.js'/)
  assert.match(js, /function plainOf\(/)
  assert.ok(!/JSON\.stringify\(report/.test(js), '不能把整个 report 原样 stringify 输出')
})

test('剪辑决定书工作区不再做第二个剪辑 Agent：只看和改决定书，下指令回主界面找剪辑师', () => {
  // 用户 2026-11-15 的判断：工作区里那个「按这句话排一版剪辑」和主界面剪辑师功能重合，
  // 而且是残废版（不分镜、不看画面、不审片）。收掉，不在两处各放一个剪辑入口。
  assert.ok(!/id="ws-intent"/.test(js), '不该再有自己解析指令的输入框')
  assert.ok(!/按这句话排一版剪辑/.test(js), '不该再有按句子排剪的按钮')
  assert.ok(!/bindIntent/.test(js), '不该再有那套本地排剪逻辑')
  // 但要明确告诉人去哪剪
  assert.match(js, /剪辑师/)
  assert.match(js, /主界面/)
})

test('剪辑决定书工作区能看这一章有哪些镜能剪（只读，不启动外部程序）', () => {
  assert.match(js, /这一章有哪些镜能剪/)
  assert.match(js, /api\.editTimeline/)
})

/* ---------------- 小说 / 短剧工作台（2026-12-05 已删） ----------------
 * m04379 用户判定没什么用：oh-story 平替的只读快览窗，与主界面「章节」页、
 * 小说模式正文/大纲视图 100% 重叠（workbench.js 自己都写着「坏了很久没人点开」）。
 * 入口（index.html / novel-mode.html）与 novel.html / drama.html /
 * workbench.js / workbench.css 一起撤了。这两条断言保证它们不再回来：
 * 新的工作区清单里没有 novel / drama，文件也不再存在。
 */

test('工作区清单不再含 novel / drama，normalizeWorkspaceRequest 会拒绝它们', async () => {
  const model = await import(new URL('./model.js', import.meta.url))
  assert.ok(!model.WORKSPACE_KINDS.includes('novel'), 'novel 工作台已删，不该还在清单里')
  assert.ok(!model.WORKSPACE_KINDS.includes('drama'), 'drama 工作台已删，不该还在清单里')
  assert.ok(!model.WORKSPACE_PAGES.novel && !model.WORKSPACE_PAGES.drama)
  const req = model.normalizeWorkspaceRequest('drama', 'p1')
  assert.equal(req.ok, false)
  assert.ok(model.normalizeWorkspaceRequest('novel', 'p1').ok === false)
})

test('novel / drama 工作台的页面文件已经撤走', () => {
  for (const f of ['novel.html', 'drama.html', 'workbench.js', 'workbench.css']) {
    assert.equal(fs.existsSync(path.join(ROOT, 'renderer', f)), false, `${f} 应已删除`)
  }
  const novelModeHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'novel-mode.html'), 'utf8')
  const indexHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')
  assert.ok(!novelModeHtml.includes('btn-open-workbench'), '小说模式左栏不该再有小说工作台入口')
  assert.ok(!indexHtml.includes('btn-rail-drama') && !indexHtml.includes('btn-open-drama'), '短剧模式不该再有短剧工作台入口')
})
