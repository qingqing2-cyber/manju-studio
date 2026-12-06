/**
 * 三栏布局自证离线 —— 静态读原文断言，不启动 Electron。
 *
 * 为什么必须有这一条：三栏换位靠的是 `style.css` 里五条 `grid-column`
 * 加上 `app.js` 里那套栏宽逻辑，两边任何一边单独改动都不会报错，
 * 只会「悄悄退回两栏」或者「拖右栏结果中间被挤没」——
 * 这类问题肉眼要拖半天才看得出来，所以在这里钉死。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const css = fs.readFileSync(path.join(HERE, 'style.css'), 'utf8')
const html = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8')
const app = fs.readFileSync(path.join(HERE, 'app.js'), 'utf8')
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
const store = fs.readFileSync(path.join(ROOT, 'core', 'store.js'), 'utf8')

/**
 * 抓 `#app { ... }` 那段声明块。
 *
 * 注意 CSS 里还有一条 `html, body, #app { height: 100% }`，
 * 只按选择器抓会抓到它（里面没有 grid 声明）。所以抓全部同名块，
 * 取真正带 `grid-template-columns` 的那一个 —— 那才是三栏定义。
 */
function appBlock() {
  const blocks = [...css.matchAll(/#app\s*\{([\s\S]*?)\}/g)].map((m) => m[1])
  const hit = blocks.find((b) => b.includes('grid-template-columns'))
  assert.ok(hit, 'style.css 里必须有一个带 grid-template-columns 的 #app 块')
  return hit
}

test('[1] #app 是三栏：左项目栏 | 中卡牌区 | 右 Agent', () => {
  const block = appBlock()
  assert.match(block, /grid-template-columns/, '#app 必须是 grid 三栏')
  // 左栏：可拖的项目栏
  assert.match(block, /var\(--rail-width/, '左栏宽度要读 --rail-width')
  // 中栏：吃掉剩余空间，且下限与 app.js 的 CARDS_MIN 对齐
  assert.match(block, /minmax\(420px,\s*1fr\)/, '中栏必须是 minmax(420px, 1fr)')
  // 右栏：可拖的 Agent 区
  assert.match(block, /var\(--chat-width/, '右栏宽度要读 --chat-width')
  // 老变量名不能再回来：它已经没有任何地方读写了（注释里提一嘴不算，只看声明）
  assert.ok(!/--cards-width\s*:/.test(css), 'style.css 里不该再声明 --cards-width')
})

test('[2] 五个子元素各归其列，DOM 顺序不动', () => {
  // 用显式 grid-column + grid-row 换位，而不是搬 DOM —— 搬 DOM 是纯风险。
  // grid-row: 1 一个都不能少：只写 column 时，自动放置会因为 DOM 顺序
  // 与视觉列序不一致（rail→chat→cards vs 1→3→5）把 cards 挤到第二行。
  for (const [sel, col] of [
    ['#rail', 1],
    ['#rail-resizer', 2],
    ['#cards-pane', 3],
    ['#resizer', 4],
    ['#chat-pane', 5],
  ]) {
    const re = new RegExp(`${sel}\\s*\\{[^}]*grid-column:\\s*${col}\\s*;[^}]*grid-row:\\s*1\\s*;?[^}]*\\}`)
    assert.match(css, re, `${sel} 必须显式落在第 ${col} 列、第 1 行`)
  }
  // DOM 里 rail 在最前、chat-pane 在 cards-pane 之前（只换视觉位置，不搬结构）
  const iRail = html.indexOf('id="rail"')
  const iChat = html.indexOf('id="chat-pane"')
  const iCards = html.indexOf('id="cards-pane"')
  assert.ok(iRail > 0 && iChat > iRail && iCards > iChat, 'DOM 顺序必须仍是 rail → chat → cards')
})

test('[3] 栏宽逻辑认的是 chatWidth，不是 cardsWidth', () => {
  assert.match(app, /function chatWidth\(\)/, 'app.js 要有 chatWidth()')
  assert.match(app, /function clampChatWidth\(/, 'app.js 要有 clampChatWidth()')
  assert.match(app, /function applyChatWidth\(/, 'app.js 要有 applyChatWidth()')
  assert.match(app, /let savedChat = CHAT_FALLBACK/, '要存「用户想要的」右栏宽')
  assert.match(app, /setProperty\('--chat-width'/, '落盘要写 --chat-width')
  // 中间那道是 1fr，不该再有谁去给它算宽度
  assert.ok(!/function clampCardsWidth\(/.test(app), 'clampCardsWidth 应该已经被 clampChatWidth 取代')
  assert.ok(!/setProperty\('--cards-width'/.test(app), '不该再写 --cards-width')
})

test('[4] 夹宽度时两边都给中栏留够 CARDS_MIN', () => {
  // 左栏：窗口宽 - 右栏 - 两条拖拽条 - 中栏下限
  assert.match(app, /const room = window\.innerWidth - \(chatW \+ GUTTER \* 2 \+ CARDS_MIN\)/)
  // 右栏：窗口宽 - 左栏 - 两条拖拽条 - 中栏下限
  assert.match(app, /const room = window\.innerWidth - \(railW \+ GUTTER \* 2 \+ CARDS_MIN\)/)
  // 常量要和 CSS 的 minmax(420px,1fr) 对上，不然夹出来的值比 CSS 还小
  const m = app.match(/const CARDS_MIN = (\d+)/)
  assert.ok(m, 'app.js 要有 CARDS_MIN')
  assert.equal(Number(m[1]), 420, 'CARDS_MIN 必须等于 style.css 里 minmax 的下限 420')
})

test('[5] 保存/还原走 chatWidth，老配置当兜底', () => {
  assert.match(app, /chatWidth: savedChat/, '保存时字段名是 chatWidth')
  assert.match(app, /Number\(r\.data\.chatWidth\)/, '读配置先认 chatWidth')
  assert.match(app, /cw = Number\(r\.data\.cardsWidth\)/, '老配置的 cardsWidth 要当兜底读')
  assert.match(app, /localStorage\.getItem\('chatPaneWidth'\)/, 'localStorage 兜底也要认新 key')
  // 主进程白名单必须放行 chatWidth，否则保存上去就丢了
  // 2026-12-02 起是「只写传过来的键」，所以断言认这一行
  assert.match(main, /if \('chatWidth' in src\) next\.chatWidth = num\(src\.chatWidth\)/, 'main.js 的 ui:save 白名单要加 chatWidth')
  // 出厂默认值也要有这一项
  assert.match(store, /chatWidth: null/, 'core/store.js 的 ui 默认值要加 chatWidth')
})

test('[6] 八个 tab 一个不少', () => {
  const tabs = ['chapters', 'characters', 'script', 'lines', 'image', 'video', 'edit', 'suggest']
  for (const t of tabs) {
    assert.ok(html.includes(`data-tab="${t}"`), `index.html 缺 tab: ${t}`)
    assert.ok(app.includes(`'${t}'`), `app.js 的 TABS 里缺: ${t}`)
  }
})
