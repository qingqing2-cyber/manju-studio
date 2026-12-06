/**
 * 画布页面自证离线 —— 静态读原文断言，不启动浏览器。
 *
 * 为什么必须有这一条：画布窗口是本软件里第一个「自己写 CSP 的新页面」。
 * 一旦有人在 canvas.js 里随手写了 fetch('http://…') 或者从 CDN 引了个库，
 * 「零网络、零余额」就从承诺变成口号，而且运行时完全看不出来。
 *
 * 照 core/workspaces/page.test.mjs 的范式：读原文，断言字符串在不在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const html = fs.readFileSync(path.join(HERE, 'canvas.html'), 'utf8')
const js = fs.readFileSync(path.join(HERE, 'canvas.js'), 'utf8')

test('[1] 画布页面有自己的 CSP，且 script-src 只允许 self', () => {
  assert.match(html, /http-equiv="Content-Security-Policy"/i, 'canvas.html 必须有 CSP meta')
  const m = html.match(/content="([^"]*Content-Security-Policy[^"]*|default-src[^"]*)"/i)
  assert.ok(m, 'CSP content 要能读出来')
  const csp = m[1]
  assert.match(csp, /default-src 'self'/)
  assert.match(csp, /script-src 'self'/)
  // 不允许内联脚本或 eval —— 一旦放开，CSP 就形同虚设
  assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'script-src 不能带 unsafe-inline')
  assert.ok(!/script-src[^;]*unsafe-eval/.test(csp), 'script-src 不能带 unsafe-eval')
})

test('[2] 页面不引任何外部地址', () => {
  assert.ok(!/https?:\/\//.test(html), 'canvas.html 里不能出现 http(s) 地址')
  // js 里允许 http://www.w3.org/2000/svg 这种命名空间常量（不是网络请求）
  const jsNoNs = js.replace(/http:\/\/www\.w3\.org\/[^'"]*/g, '')
  assert.ok(!/https?:\/\//.test(jsNoNs), 'canvas.js 里不能出现外部地址')
})

test('[3] 画布脚本不发网络请求', () => {
  for (const bad of ['fetch(', 'XMLHttpRequest', 'new WebSocket', 'EventSource', 'navigator.sendBeacon']) {
    assert.ok(!js.includes(bad), `canvas.js 里不能出现 ${bad}`)
  }
  // 动态 import 也要拦：它能把任意地址拉进来
  assert.ok(!/\bimport\s*\(/.test(js), 'canvas.js 不能有动态 import()')
})

test('[4] 只通过 window.manju 的本地 IPC 拿数据', () => {
  assert.match(js, /window\.manju/, '必须走 window.manju')
  assert.match(js, /canvasLoad/, '读结构走 canvasLoad')
  assert.match(js, /canvasAct/, '写动作走 canvasAct')
  // 不能绕过 preload 直接 require / 用 node
  assert.ok(!/\brequire\s*\(/.test(js), 'canvas.js 不能 require')
  assert.ok(!/process\./.test(js), 'canvas.js 不能碰 process')
})

test('[5] 页面自带可滚动约束，不靠主界面样式兜底', () => {
  assert.match(html, /overflow:\s*hidden/, 'body 必须 overflow:hidden（画布是定高布局）')
  assert.match(html, /\.cv-stage\s*\{[^}]*overflow:\s*hidden/, '.cv-stage 要自己裁切')
})

test('[6] 页面里写清了它是本地窗口，零余额', () => {
  assert.match(html, /本地\s*·\s*零余额/, '顶栏要有「本地 · 零余额」标记')
})

test('[7] 拖动吸附到网格，且网格只有一处定义', () => {
  // GRID 和 drawGrid 必须同源：分开写死两个 40，改一个忘另一个就会「看着对齐、其实差半格」。
  assert.match(js, /const GRID = 40/, '要有一个 GRID 常量')
  assert.match(js, /const base = GRID/, 'drawGrid 要用同一个 GRID，不能另写一个数')
  assert.match(js, /function snapTo\(/, '要有 snapTo')
  assert.match(js, /snapTo\(minX \+ dx, step\)/, '拖动要按整组左上角吸附')
  assert.match(js, /ev\.altKey \? 0 : GRID/, '按住 Alt 不吸附')
})

test('[8] 多选：selSet 是唯一真相，且和主选中自洽', () => {
  assert.match(js, /selSet: new Set\(\)/, 'state 里要有 selSet')
  assert.match(js, /function setSelection\(ids, primary = ''\)/, '选择变更要走 setSelection 收口')
  // setSelection 里必须同时维护两个字段，只写一个就会出现「高亮了一堆、右栏却空着」
  assert.match(js, /state\.selSet = new Set\(list\)/)
  assert.match(js, /state\.sel = list\.includes\(primary\)/, 'primary 不在集合里时要退回第一个')
  assert.match(js, /ev\.ctrlKey \|\| ev\.metaKey\) && \(ev\.key === 'a'/, 'Ctrl/Cmd+A 全选')
  // 框选改成相交判定：完全包含的话，手一抖就漏掉半截
  assert.match(js, /n\.x < bx && n\.x \+ n\.w > ax/, '框选用相交判定')
  assert.match(js, /const merged = m\.add \?/, 'Shift 框选往已有选中里加')
})

test('[9] 双击节点回主界面，走独立通道不挤 progress', () => {
  assert.match(js, /addEventListener\('dblclick'/, '要有 dblclick 监听')
  assert.match(js, /async function openInMain\(/, '要有 openInMain')
  assert.match(js, /api\.focusMain\(state\.projectId, target\)/, '跳转走 focusMain')
  assert.match(js, /function targetOfNode\(/, '节点要能翻译成主界面的定位参数')
  // 便签/分组没有对应的卡，不能假装能跳
  assert.match(js, /n\.type === 'note' \|\| n\.type === 'group'/, '便签和分组要挡掉')
})
