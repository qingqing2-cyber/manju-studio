/**
 * 预演台页面自证离线 —— 静态读原文断言，不启动浏览器。
 *
 * 为什么必须有这一条：白模预演台是本软件里**唯一一个跑 3D 的页面**。
 * 一旦有人在 stage.js 里写了 fetch('http://…')、或者从 CDN 引 three、
 * 或者把 bundle 换成一个远程地址，「零网络、零余额」立刻变成口号，
 * 而且运行时完全看不出来 —— WebGL 画面照样出来，只是悄悄联了网。
 *
 * 照 renderer/canvas.test.mjs 的范式：读原文，断言字符串在不在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const html = fs.readFileSync(path.join(HERE, 'stage.html'), 'utf8')
const js = fs.readFileSync(path.join(HERE, 'stage.js'), 'utf8')
const css = fs.readFileSync(path.join(HERE, 'stage.css'), 'utf8')

test('[1] 预演台页面有自己的 CSP，且 script-src 只允许 self', () => {
  assert.match(html, /http-equiv="Content-Security-Policy"/i, 'stage.html 必须有 CSP meta')
  const m = html.match(/content="([^"]*Content-Security-Policy[^"]*|default-src[^"]*)"/i)
  assert.ok(m, 'CSP content 要能读出来')
  const csp = m[1]
  assert.match(csp, /default-src 'self'/)
  assert.match(csp, /script-src 'self'/)
  // 不允许内联脚本或 eval —— 一旦放开，CSP 就形同虚设
  assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'script-src 不能带 unsafe-inline')
  assert.ok(!/script-src[^;]*unsafe-eval/.test(csp), 'script-src 不能带 unsafe-eval')
})

test('[2] 页面不引任何外部地址，three 只能是本地 bundle', () => {
  assert.ok(!/https?:\/\//.test(html), 'stage.html 里不能出现 http(s) 地址')
  assert.ok(!/https?:\/\//.test(css), 'stage.css 里不能出现 http(s) 地址')
  // js 里允许 http://www.w3.org/2000/svg 这类命名空间常量（不是网络请求）
  const jsNoNs = js.replace(/http:\/\/www\.w3\.org\/[^'"]*/g, '')
  assert.ok(!/https?:\/\//.test(jsNoNs), 'stage.js 里不能出现外部地址')
  // three 必须来自本地打好的 bundle，不能是 CDN 的 module 地址
  assert.match(js, /from\s+['"]\.\/vendor\/stage\.bundle\.js['"]/, '必须从 ./vendor/stage.bundle.js 引 three')
})

test('[3] 预演台脚本不发网络请求', () => {
  for (const bad of ['fetch(', 'XMLHttpRequest', 'new WebSocket', 'EventSource', 'navigator.sendBeacon']) {
    assert.ok(!js.includes(bad), `stage.js 里不能出现 ${bad}`)
  }
  // 动态 import 也要拦：它能把任意地址拉进来
  assert.ok(!/\bimport\s*\(/.test(js), 'stage.js 不能有动态 import()')
})

test('[4] 只通过 window.manju 的本地 IPC 拿数据', () => {
  assert.match(js, /window\.manju/, '必须走 window.manju')
  for (const ch of ['stageLoad', 'stageSave', 'stageShot', 'stageEncode']) {
    assert.match(js, new RegExp(ch), `要调 ${ch}`)
  }
  // 不能绕过 preload 直接 require / 用 node
  assert.ok(!/\brequire\s*\(/.test(js), 'stage.js 不能 require')
  assert.ok(!/process\./.test(js), 'stage.js 不能碰 process')
})

test('[5] 页面自带可滚动约束，不靠主界面样式兜底', () => {
  assert.match(css, /html,\s*body\s*\{[^}]*overflow:\s*hidden/, 'body 必须 overflow:hidden（预演台是定高布局）')
  assert.match(css, /\.st-stage\s*\{[^}]*overflow:\s*hidden/, '.st-stage 要自己裁切')
  // 3D 画布必须由页面自己定尺寸，不能让 canvas 撑破布局
  assert.match(css, /#st-canvas\s*\{[^}]*display:\s*block/, '#st-canvas 要是 block')
})

test('[6] 页面里写清了它是本地窗口，零余额', () => {
  assert.match(html, /本地\s*·\s*零余额/, '顶栏要有「本地 · 零余额」标记')
})

test('[7] 出片走 WebCodecs，不退回 MediaRecorder', () => {
  // MediaRecorder 的三个硬伤（窗口隐藏即停、耗时等于时长、100 MB 上限）
  // 决定了它只能当兜底，不能当主路径。
  assert.ok(!js.includes('MediaRecorder'), 'stage.js 不能直接调 MediaRecorder')
  assert.match(js, /renderVideo/, '出片要调 renderVideo（内部走 WebCodecs）')
})
