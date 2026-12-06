/**
 * Agent 区收起 / 展开（Task 3.2）。
 *
 * 这条功能最容易坏在「收起后忘了还原宽度」：把 --chat-width 设 0 很简单，
 * 但展开时若从 CSS 变量读回来就是 0，右栏再也回不到用户拖过的 520。
 * 所以断言的重点是 savedChat 与 --chat-width 是两回事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('renderer/index.html')
const app = read('renderer/app.js')
const css = read('renderer/style.css')
const main = read('main.js')
const store = read('core/store.js')

test('[1] 两个把手：右栏头部一个「收起」，卡牌区一个「展开」', () => {
  assert.match(html, /id="btn-fold-chat"/)
  assert.match(html, /id="btn-unfold-chat"/)
  // 展开把手必须在 #cards-pane 里（右栏都 display:none 了，只能挂在中栏）
  const cardsAt = html.indexOf('id="cards-pane"')
  const unfoldAt = html.indexOf('id="btn-unfold-chat"')
  assert.ok(cardsAt > 0 && unfoldAt > cardsAt, '展开把手要挂在卡牌区里')
  // 默认藏起来，只有收起后才出现
  assert.match(html, /id="btn-unfold-chat"[^>]*hidden/)
})

test('[2] 收起 = 加 class + 把 --chat-width 设 0，不 display:none 网格列', () => {
  assert.match(app, /let chatCollapsed = false/)
  assert.match(app, /app\.classList\.toggle\('chat-folded', chatCollapsed\)/)
  assert.match(app, /setProperty\('--chat-width', chatCollapsed \? '0px'/)
  // CSS 里收起时右栏和拖拽条一起让位（只 display:none 这一栏的话，中间会留 380px 空白）
  assert.match(css, /#app\.chat-folded #resizer,\s*\n#app\.chat-folded #chat-pane \{ display: none; \}/)
})

test('[3] savedChat 不被收起污染：展开要回到用户拖过的宽度', () => {
  // 关键：applyChatFold 只读 savedChat，绝不写它
  const fold = app.slice(app.indexOf('function applyChatFold()'), app.indexOf('function setChatCollapsed('))
  assert.ok(!/savedChat\s*=/.test(fold), '收起不能改 savedChat')
  // 展开时按 savedChat 夹一遍再写回去
  assert.match(fold, /clampChatWidth\(savedChat, savedRail\)/)
})

test('[4] 收起状态存 config.ui.agentCollapsed，读回能还原', () => {
  // 2026-12-02 起 ui:save 只写传过来的键（小说模式保存时不能把短剧的栏宽清掉），
  // 所以断言跟着改成「这个键在条件里被写」而不是「无条件写」
  assert.match(main, /if \('agentCollapsed' in src\) next\.agentCollapsed = Boolean\(src\.agentCollapsed\)/)
  assert.match(store, /agentCollapsed: false/)
  assert.match(app, /agentCollapsed: chatCollapsed/)
  assert.match(app, /collapsed = Boolean\(r\.data\.agentCollapsed\)/)
  assert.match(app, /chatCollapsed = collapsed/)
})

test('[5] 收起时窗口 resize 不会把右栏宽度算回来', () => {
  // applyLayoutNow 在收起态必须短路：否则 resize 一次就按 savedChat 写回 380，
  // 视觉上右栏明明 display:none，变量却是 380，展开/收起的判断会自相矛盾
  const fn = app.slice(app.indexOf('function applyLayoutNow()'), app.indexOf('async function restorePaneWidth()'))
  assert.match(fn, /if \(chatCollapsed\) \{/)
  assert.match(fn, /setProperty\('--chat-width', '0px'\)[\s\S]{0,40}return/)
})

test('[6] 两个按钮都接上了（只改内存，落盘等「保存界面」）', () => {
  assert.match(app, /\$\('#btn-fold-chat'\)\.onclick = \(\) => setChatCollapsed\(!chatCollapsed\)/)
  assert.match(app, /\$\('#btn-unfold-chat'\)\.onclick = \(\) => setChatCollapsed\(false\)/)
})
