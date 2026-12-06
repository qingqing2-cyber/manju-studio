#!/usr/bin/env node
/**
 * dv.mjs —— 国际版即梦 Dreamina 无限免费账号工具
 *
 * 用法：
 *   node dv.mjs box                                造一个 mail.tm 临时邮箱
 *   node dv.mjs code --address A --password P      等验证码（默认 120s）
 *   node dv.mjs register [--port N] [--year 1995 --month 3 --day 5] [--keep]
 *                                                  全自动注册一个新账号并入账号库
 *   node dv.mjs accounts                           列出账号库
 *   node dv.mjs whoami [--port N]                  读浏览器当前登录 uid
 *   node dv.mjs cookies [--port N]                 导出当前登录 cookie
 *   node dv.mjs gen --prompt "..." [--ratio 1:1] [--out x.png] [--dump]
 *                                                  用当前登录账号在首页出图
 *
 * 环境：需要一个开着 CDP 的 Chromium（本机 ego 浏览器的端口在
 *   %LOCALAPPDATA%\ego-lite-linux\profile\DevToolsActivePort 第一行）。
 *   --port 省略时自动读这个文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------- CDP 基础 ----------
let WS_IMPL = typeof WebSocket !== 'undefined' ? WebSocket : null
async function wsImpl() {
  if (WS_IMPL) return WS_IMPL
  try {
    const mod = await import('undici')
    if (typeof mod.WebSocket === 'function') { WS_IMPL = mod.WebSocket; return WS_IMPL }
  } catch { /* fallthrough */ }
  throw new Error('没有可用的 WebSocket 实现（需要 Node 22+ 或 undici）')
}

function autoPort() {
  const p = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ego-lite-linux', 'profile', 'DevToolsActivePort')
  try {
    const first = fs.readFileSync(p, 'utf8').split('\n')[0].trim()
    if (/^\d+$/.test(first)) return Number(first)
  } catch { /* ignore */ }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 默认代理：国内 IP 会被 Dreamina 判为不支持地区（踢回营销页 + Join the waitlist），必须走海外出口
const DEFAULT_PROXY = process.env.DREAMINA_PROXY || 'http://127.0.0.1:7897'

// ---- Clash Verge 节点切换（走命名管道，Node 直连 HTTP）----
// 教程关键一步：填完生日后「关闭节点」（GLOBAL 切 DIRECT）→ 本地 IP 完成账号落库 → 才有每日免费积分
const CLASH_PIPE = process.env.CLASH_PIPE || '\\\\.\\pipe\\verge-mihomo'
function dechunkClash(rawBuf) {
  const raw = rawBuf
  const i = raw.indexOf('\r\n\r\n')
  if (i < 0) return raw
  const h = raw.slice(0, i).toString('latin1').toLowerCase()
  let b = raw.slice(i + 4)
  if (!h.includes('chunked')) return b
  const out = []
  let p = 0
  while (p < b.length) {
    const nl = b.indexOf('\r\n', p)
    if (nl < 0) break
    const sz = parseInt(b.slice(p, nl).toString(), 16)
    if (!sz || isNaN(sz)) break
    out.push(b.slice(nl + 2, nl + 2 + sz))
    p = nl + 2 + sz + 2
  }
  return Buffer.concat(out)
}
async function clashSet(name) {
  const net = await import('node:net')
  return new Promise((resolve) => {
    const s = net.connect(CLASH_PIPE)
    const payload = JSON.stringify({ name })
    let done = false
    const finish = (v) => { if (done) return; done = true; try { s.destroy() } catch { /* ignore */ } ; resolve(v) }
    s.on('connect', () => s.write('PUT /proxies/GLOBAL HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(payload) + '\r\nConnection: close\r\n\r\n' + payload))
    // 204 常带 keep-alive，'end' 不会触发 → 收到第一个数据块就判成功
    s.on('data', (d) => finish(d.toString('latin1').split('\r\n')[0].trim()))
    s.on('end', () => finish('END'))
    s.on('error', (e) => finish('ERR ' + e.message))
    setTimeout(() => finish('TIMEOUT'), 5000)
  })
}

// 新开一个走代理的无痕上下文（cookie/storage 全新 → 每次注册都是独立 uid）
async function connectProxied(portIn, { proxy = DEFAULT_PROXY, cookies = null } = {}) {
  const port = portIn || autoPort()
  if (!port) throw new Error('找不到 CDP 端口：请显式传 --port（ego 浏览器见 DevToolsActivePort）')
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })).json()
  const WS = await wsImpl()
  const ws = await new Promise((res, rej) => {
    const w = new WS(ver.webSocketDebuggerUrl)
    const t = setTimeout(() => rej(new Error('连接 CDP 超时')), 8000)
    w.addEventListener('open', () => { clearTimeout(t); res(w) })
    w.addEventListener('error', (e) => { clearTimeout(t); rej(new Error('CDP 连接失败: ' + (e?.message || e))) })
  })
  let id = 0
  const evs = []
  ws.addEventListener('message', (ev) => { try { const m = JSON.parse(ev.data); if (m && m.method) evs.push(m) } catch { /* ignore */ } })
  const raw = (method, params = {}, sessionId, ms = 30000) => new Promise((res, rej) => {
    const i = ++id
    const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); rej(new Error('CDP ' + method + ' 超时')) }, ms)
    const onMsg = (ev) => {
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      if (m.id !== i) return
      ws.removeEventListener('message', onMsg)
      clearTimeout(timer)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  const ctxParams = { disposeOnDetach: false }
  if (proxy && proxy !== 'none') ctxParams.proxyServer = proxy
  const { browserContextId } = await raw('Target.createBrowserContext', ctxParams)
  const { targetId } = await raw('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true })
  const call = (method, params = {}, ms = 30000) => raw(method, params, sessionId, ms)
  await call('Page.enable').catch(() => {})
  await call('Network.enable').catch(() => {})
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {})
  if (cookies && cookies.length) {
    const cs = cookies.map((k) => ({ name: k.name, value: k.value, domain: k.domain, path: k.path || '/', secure: !!k.secure, httpOnly: !!k.httpOnly, sameSite: k.sameSite, expires: k.expires > 0 ? k.expires : undefined }))
    await call('Network.setCookies', { cookies: cs }).catch(() => {})
  }
  const evaluate = async (expr, ms = 30000) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ms)
    if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result?.value
  }
  const js = async (fn, ...args) => evaluate(`(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`)
  const mouse = async (x, y, wait = 900) => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    await sleep(wait)
  }
  const type = async (text) => { await call('Input.insertText', { text }); await sleep(400) }
  const close = async (keep = false) => {
    if (!keep) {
      try { await raw('Target.closeTarget', { targetId }) } catch { /* ignore */ }
      try { await raw('Target.disposeBrowserContext', { browserContextId }) } catch { /* ignore */ }
    }
    try { ws.close() } catch { /* ignore */ }
  }
  return { port, target: { id: targetId }, browserContextId, proxied: true, evs, call, evaluate, js, mouse, type, close }
}

async function connect(portIn, { match = /dreamina\.capcut\.com/ } = {}) {
  const port = portIn || autoPort()
  if (!port) throw new Error('找不到 CDP 端口：请显式传 --port（ego 浏览器见 DevToolsActivePort）')
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  const target = pages.find((t) => match.test(t.url))
    || pages.find((t) => /dreamina|capcut/.test(t.url))
    || pages[0]
  if (!target) throw new Error(`CDP ${port} 上没有页面`)
  const WS = await wsImpl()
  const ws = await new Promise((res, rej) => {
    let w
    try { w = new WS(target.webSocketDebuggerUrl) } catch (e) { rej(e); return }
    const t = setTimeout(() => rej(new Error('连接 CDP 超时')), 8000)
    w.addEventListener('open', () => { clearTimeout(t); res(w) })
    w.addEventListener('error', (e) => { clearTimeout(t); rej(new Error('CDP 连接失败: ' + (e?.message || e))) })
  })
  let id = 0
  const call = (method, params = {}, ms = 30000) => new Promise((res, rej) => {
    const i = ++id
    const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); rej(new Error('CDP ' + method + ' 超时')) }, ms)
    const onMsg = (ev) => {
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      if (m.id !== i) return
      ws.removeEventListener('message', onMsg)
      clearTimeout(timer)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id: i, method, params }))
  })
  const evaluate = async (expr, ms = 30000) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ms)
    if (r.exceptionDetails) throw new Error('页面脚本出错：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result?.value
  }
  const js = async (fn, ...args) => evaluate(`(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`)
  const mouse = async (x, y, wait = 900) => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    await sleep(wait)
  }
  const type = async (text) => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => {})
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => {})
    await call('Input.insertText', { text })
    await sleep(400)
  }
  const close = () => { try { ws.close() } catch { /* ignore */ } }
  return { port, target, call, evaluate, js, mouse, type, close }
}

// ---------- mail.tm ----------
const MAIL = 'https://api.mail.tm'
async function boxCreate() {
  const dom = await (await fetch(`${MAIL}/domains`)).json()
  const domain = dom['hydra:member'][0].domain
  const tag = 'jm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
  const address = `${tag}@${domain}`
  const password = 'Kk' + tag + '!9a'
  const r = await fetch(`${MAIL}/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address, password }) })
  if (r.status !== 201 && r.status !== 200) throw new Error('建邮箱失败 HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200))
  const t = await (await fetch(`${MAIL}/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address, password }) })).json()
  return { address, password, token: t.token }
}
async function mailToken(address, password) {
  const t = await (await fetch(`${MAIL}/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address, password }) })).json()
  if (!t.token) throw new Error('mail.tm 登录失败：' + JSON.stringify(t).slice(0, 200))
  return t.token
}
function pickCode(text) {
  const s = String(text || '').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  const m = s.match(/verification code[^A-Za-z0-9]{0,20}([A-Za-z0-9]{4,10})/i)
    || s.match(/\b([A-Z0-9]{6})\b/)
  return m ? m[1] : ''
}
async function jfetch(url, opts) {
  const r = await fetch(url, opts)
  const txt = await r.text()
  if (!txt) throw new Error('空响应 HTTP ' + r.status + ' ' + url.replace(/\?.*$/, ''))
  try { return JSON.parse(txt) } catch { throw new Error('非 JSON 响应 HTTP ' + r.status + '：' + txt.slice(0, 160)) }
}

async function mailWaitCode(address, password, { timeoutMs = 120000, intervalMs = 5000 } = {}) {
  const token = await mailToken(address, password)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let list = null
    try {
      list = await jfetch(`${MAIL}/messages`, { headers: { authorization: 'Bearer ' + token } })
    } catch (e) {
      await sleep(intervalMs)
      continue
    }
    const total = list['hydra:totalItems'] || 0
    if (total > 0) {
      for (const item of list['hydra:member']) {
        let msg = null
        try { msg = await jfetch(`${MAIL}/messages/${item.id}`, { headers: { authorization: 'Bearer ' + token } }) } catch { continue }
        const html = Array.isArray(msg.html) ? msg.html.join(' ') : String(msg.html || '')
        const code = pickCode(msg.subject) || pickCode(html.replace(/<[^>]+>/g, ' ')) || pickCode(msg.text)
        if (code) return { code, subject: msg.subject }
      }
    }
    await sleep(intervalMs)
  }
  throw new Error('等验证码超时（' + Math.round(timeoutMs / 1000) + 's）')
}

// ---------- 账号库 ----------
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STORE = path.join(HOME, 'dreamina-accounts.json')
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE, 'utf8')) } catch { return { accounts: [] } }
}
function saveStore(s) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true })
  fs.writeFileSync(STORE, JSON.stringify(s, null, 2))
}

// ---------- 页面动作 ----------
const rectOfText = function (text, maxY) {
  const els = Array.from(document.querySelectorAll('a,span,div,button,[role=button]'))
  const el = els.find((e) => (e.innerText || '').trim() === text && e.children.length === 0
    && (maxY == null || e.getBoundingClientRect().y <= maxY))
  if (!el) return null
  const r = el.getBoundingClientRect()
  return r.width ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null
}
const rectOfSel = function (sel) {
  const e = document.querySelector(sel)
  if (!e) return null
  const r = e.getBoundingClientRect()
  return r.width ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null
}
const optionRects = function (re) {
  return Array.from(document.querySelectorAll('[class*=option]'))
    .map((e) => {
      const r = e.getBoundingClientRect()
      return { t: (e.innerText || '').trim(), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })
    .filter((o) => o.t && new RegExp(re).test(o.t))
}

async function nav(c, url) {
  try {
    await c.call('Page.navigate', { url }, 20000)
  } catch {
    try { await c.evaluate('location.href=' + JSON.stringify(url) + ';1') } catch { /* ignore */ }
  }
}

async function resetSession(c) {
  try { await c.call('Network.clearBrowserCookies', {}, 10000) } catch { /* ignore */ }
  try { await c.call('Storage.clearDataForOrigin', { origin: 'https://dreamina.capcut.com', storageTypes: 'all' }, 10000) } catch { /* ignore */ }
  await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
  await sleep(10000)
  try { await c.evaluate('localStorage.clear();sessionStorage.clear();1') } catch { /* ignore */ }
  try { await c.call('Page.reload', { ignoreCache: true }, 15000) } catch { /* ignore */ }
  await sleep(10000)
}

async function closeAdModals(c) {
  // 营销弹窗的关闭按钮靠真实鼠标点不动（会被 mask 吃掉），必须用 DOM click
  for (let i = 0; i < 3; i++) {
    const n = await c.evaluate(`(()=>{let k=0;document.querySelectorAll('.lv-modal-close-icon').forEach(e=>{const m=e.closest('.lv-modal');if(m&&!/Sign in|Sign up|birthday|verification/i.test(m.innerText||'')){e.click();k++}});return k})()`).catch(() => 0)
    await sleep(1500)
    const left = await c.evaluate(`document.querySelectorAll('.lv-modal-mask').length`).catch(() => 0)
    if (!left || !n) break
  }
  // 促销弹窗（New user deal / Upgrade / countdown）有时关不掉，直接把它的遮罩与容器摘掉；
  // 只摘明确是促销的，不碰登录/生日/验证弹窗。
  await c.evaluate(`(()=>{
    let k=0
    document.querySelectorAll('.lv-modal-wrapper,.lv-modal,.lv-modal-mask').forEach((m)=>{
      const t=(m.innerText||'')
      if(/New user deal|Upgrade from|Get offer|% off|Limited time|countdown/i.test(t) && !/Sign in|Sign up|birthday|verification/i.test(t)){ m.remove(); k++ }
    })
    return k
  })()`).catch(() => 0)
  await sleep(600)
  // 模板预览弹窗（Natural Skin Portrait / Try it 这类）会盖住编辑器，也要关。
  // 它的关闭按钮是 React 组件，DOM click 无效 → 必须真实鼠标点它的矩形中心。
  for (let i = 0; i < 4; i++) {
    const btn = await c.js(function () {
      const bad = /Sign in|Sign up|birthday|verification|age/i
      const hits = []
      document.querySelectorAll('button,div,span,i').forEach((e) => {
        const cls = (e.className || '').toString()
        if (!/close-button|close-icon|close-btn/i.test(cls)) return
        const r = e.getBoundingClientRect()
        if (r.width < 8 || r.height < 8) return
        let host = e, t = ''
        for (let j = 0; j < 6 && host; j++) { t = (host.innerText || '').slice(0, 300); if (t) break; host = host.parentElement }
        if (bad.test(t)) return
        hits.push({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) })
      })
      return hits[0] || null
    })
    if (!btn) break
    await c.mouse(btn.x, btn.y, 900)
  }
  // 兜底：还有遮挡层且不是登录/生日/验证 → 真实鼠标点它的右上角（实测关闭按钮固定在 top+27/right-27）
  for (let i = 0; i < 3; i++) {
    const corner = await c.js(function () {
      const bad = /Sign in|Sign up|birthday|verification|age/i
      const wraps = Array.from(document.querySelectorAll('.lv-modal-wrapper, [class*=modal-wrapper], [class*=modalWrapper]'))
      for (const w of wraps) {
        const t = (w.innerText || '').slice(0, 300)
        if (!t || bad.test(t)) continue
        const r = w.getBoundingClientRect()
        if (r.width < 200 || r.height < 150) continue
        return { x: Math.round(r.right - 27), y: Math.round(r.top + 27) }
      }
      return null
    })
    if (!corner) break
    await c.mouse(corner.x, corner.y, 900)
  }
}

async function openSignup(c, { signup = true } = {}) {
  // 未登录时 /ai-tool/home 会被踢回营销首页（https://dreamina.capcut.com/），两页都有 Sign in，都可走
  for (let i = 0; i < 3; i++) {
    // need_login=true 是营销首页 Sign in 链接的真实目标，会直接拉起登录弹窗
    await nav(c, 'https://dreamina.capcut.com/ai-tool/home?need_login=true&enter_from=landing_page&lang=en')
    await sleep(11000)
    if (await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]')) break
    const st = await c.evaluate(`JSON.stringify({u:location.href,w:/not available in your region|Join the waitlist/i.test(document.body?.innerText||''),b:!!document.querySelector('[class*=login-button]')})`).catch(() => '{}')
    const o = JSON.parse(st || '{}')
    if (o.w || /from_page=dreamina_workbench/.test(o.u || '')) {
      throw new Error('Dreamina 判定当前出口 IP 地区不支持（被踢回营销页 / Join the waitlist）。请确认代理可用：--proxy http://127.0.0.1:7897，或设 DREAMINA_PROXY；当前 url=' + o.u)
    }
    if (o.b) break
  }
  await closeAdModals(c)
  let mail = null
  for (let round = 0; round < 8 && !mail; round++) {
    await closeAdModals(c)
    // 优先 DOM click（真实鼠标会被残留 mask 吃掉）
    await c.evaluate(`(()=>{
      const b=document.querySelector('[class*=login-button]');
      if(b){b.click();return 1}
      const el=[...document.querySelectorAll('div,span,a,button')].find(e=>(e.innerText||'').trim()==='Sign in'&&e.getBoundingClientRect().width>0);
      if(el){el.click();return 2}
      return 0
    })()`).catch(() => {})
    await sleep(3000)
    // 弹窗 3 种形态（实测 2026-11-25）：
    //  ① 只有 Continue with Google/Apple（无 email 输入框）
    //  ② Continue with Google/Apple + **email 单框**（"Sign in to Dreamina" 营销版）
    //  ③ Sign in 欢迎页（email+password）+ "Don't have an account? Sign up"
    // ①②都要点 "Continue with email" 或直接可用；注册必须最终停在 ③ 的 Sign up 态。
    for (let i = 0; i < 4 && !mail; i++) {
      mail = await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]')
      if (mail) break
      const clicked = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper')||document;
        const el=[...w.querySelectorAll('div,span,a,button,li')].find(e=>/^continue with email$/i.test((e.innerText||'').trim())&&e.getBoundingClientRect().width>0);
        if(!el)return 0; el.click(); return 1})()`).catch(() => 0)
      if (clicked) { await sleep(2800); mail = await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]'); if (mail) break }
      const cw = await c.js(rectOfText, 'Continue with email', null)
      if (cw) await c.mouse(cw.x, cw.y, 2800)
      await sleep(1800)
      mail = await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]')
    }
    // 变体（续）：如果拿到的是 Sign in Welcome back（登录态），必须先切到 Sign up 注册态，
    // 否则新邮箱会被拿去登录并报 "Enter a valid email or password"（_reg9 实测）。
    // 但切过去之后不要两格一起填：fillSignup 的两阶段提交（先邮箱→Continue→密码→Continue）才点得动 Continue（_reg7 实测）。
    if (signup && mail) {
      const t0 = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""').catch(() => '')
      const hasPass = await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]')
      if (/welcome back/i.test(t0) || !hasPass) {
        for (let i = 0; i < 4; i++) {
          const clicked = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper')||document;
            const el=[...w.querySelectorAll('a,button,span,div')].find(e=>/^sign up$/i.test((e.innerText||'').trim())&&e.getBoundingClientRect().width>0);
            if(!el)return 0; el.click(); return 1})()`).catch(() => 0)
          if (!clicked) {
            const up = await c.js(rectOfText, 'Sign up', null)
            if (!up) break
            await c.mouse(up.x, up.y, 2500)
          }
          await sleep(2200)
          const t = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""').catch(() => '')
          if (/create an account/i.test(t) && !/welcome back/i.test(t)) { console.log('已切到 Sign up 注册态'); await sleep(600); return }
          if (await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]')) { await sleep(600); return }
        }
      }
    }
  }
  if (!mail) {
    const diag = await c.evaluate('JSON.stringify({url:location.href,wrappers:document.querySelectorAll(".lv-modal-wrapper").length,masks:document.querySelectorAll(".lv-modal-mask").length,txt:(document.body.innerText||"").replace(/\\s+/g," ").slice(0,160)})').catch(() => 'diag失败')
    throw new Error('登录弹窗没出来（找不到邮箱输入框）· ' + diag)
  }
  // 变体 A 需要显式切到 Sign up；变体 B 没有这个链接，填新邮箱后自动进入注册。
  // 2026-11-25 实测：提前切注册态会让 Continue 点不动，这里不再主动切，交给 fillSignup。
  if (!signup) return
}

async function clickContinue(c) {
  // 注意：不要把 "Sign in Welcome back" 算进 ALREADY——那只是登录/注册表单页，
  // 新流程正是要在这一页点 Continue 推进；算进去会导致一次都不点就直接返回。
  const ALREADY = /Confirm your Email|verification code|Enter your birthday/i
  const readBtn = () => c.js(function () {
    const w = document.querySelector('.lv-modal-wrapper') || document
    const b = Array.from(w.querySelectorAll('button')).find((x) => /^(continue|sign up|next)$/i.test((x.innerText || '').trim()))
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dis: !!b.disabled, aria: b.getAttribute('aria-disabled') }
  })
  const state = () => c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""').catch(() => '')
  // 失败取证：Continue 找不到/点不动时把整页状态落盘，避免只靠 120 字符猜
  const failDump = async (tag, err) => {
    const d = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper');
      const btns=[...document.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect();
        return {t:(b.innerText||'').trim().slice(0,40),d:!!b.disabled,ar:b.getAttribute('aria-disabled'),w:Math.round(r.width),h:Math.round(r.height),y:Math.round(r.y)}}).filter(b=>b.w>0)
      return JSON.stringify({url:location.href,
        modalExists:!!w,
        modalTxt:(w?.innerText||document.body?.innerText||'').replace(/\\s+/g,' ').slice(0,600),
        modalHtml:(w?.outerHTML||'').replace(/\\s+/g,' ').slice(0,3000),
        buttons:btns,
        inputs:[...document.querySelectorAll('input')].map(e=>({type:e.type,ph:e.placeholder||'',v:(e.value||'').slice(0,60),cls:(e.className||'').toString().slice(0,40)})),
        masks:document.querySelectorAll('.lv-modal-mask').length})})()`).catch((e) => 'dumpErr ' + e.message)
    let dir = process.env.DV_DUMP_DIR || (fs.existsSync(path.join(process.cwd(), '_wk')) ? path.join(process.cwd(), '_wk') : os.tmpdir())
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'dv-fail-dump.json'), JSON.stringify({ tag, err: String(err && err.message || err), at: new Date().toISOString(), dump: typeof d === 'string' ? d : JSON.stringify(d) }, null, 2))
    } catch { /* ignore */ }
    return d
  }
  // 实测（2026-11-25）：Sign up 注册态的 Continue 只有真实鼠标点得动（DOM .click() 会被 React 拦掉）；
  // 而邮箱单框那一步反过来（真实鼠标被残留 mask 吃掉，DOM click 才行）。
  // 三种手段按序全试，每次前重新读坐标（React 重渲染后按钮会移位）。
  for (let attempt = 0; attempt < 3; attempt++) {
    if (ALREADY.test(await state())) return
    const btn = await readBtn()
    if (!btn) {
      const d = await failDump('clickContinue:no-btn', '找不到 Continue 按钮')
      throw new Error('找不到 Continue 按钮 · ' + String(d).slice(0, 120))
    }
    // 「营销版邮箱单框」的 Continue 常态是禁用的（邮箱没通过校验/未跑到可点状态），
    // 别急着实锤抛错——先等它启用，同时说明它在等什么。
    if (btn.dis || btn.aria === 'true' || btn.aria === true) {
      const why = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper');
        return JSON.stringify({emailV:(w?.querySelector('input[type=email]')?.value||''),
          passV:w?.querySelector('input[type=password]')?.value||'',
          txt:(w?.innerText||'').replace(/\\s+/g,' ').slice(0,160)})})()`).catch(() => '{}')
      console.log('Continue 禁用，等待启用 ' + why)
      for (let w = 0; w < 20; w++) {
        await sleep(700)
        const b2 = await readBtn()
        if (b2 && !b2.dis && b2.aria !== 'true' && b2.aria !== true) break
      }
      const b3 = await readBtn()
      if (!b3 || b3.dis || b3.aria === 'true' || b3.aria === true) {
        const d = await failDump('clickContinue:disabled', 'Continue disabled')
        throw new Error('Continue 一直是禁用的（表单未填完或邮箱没过校验）· ' + why + ' · dump ' + String(d).slice(0, 120))
      }
    }
    if (attempt === 0) {
      await c.mouse(btn.x, btn.y, 2500)
      await sleep(1200)
      const btn2 = await readBtn()
      if (btn2 && (Math.abs(btn2.x - btn.x) > 4 || Math.abs(btn2.y - btn.y) > 4)) {
        console.log('按钮移位了，补点一次 @' + btn2.x + ',' + btn2.y)
        await c.mouse(btn2.x, btn2.y, 2500)
      }
    } else if (attempt === 1) {
      const r = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper')||document;
        const b=Array.from(w.querySelectorAll('button')).find(x=>/^(continue|sign up|next)$/i.test((x.innerText||'').trim()));
        if(!b)return 'no-btn'; b.focus(); b.click(); return 'dom-clicked'})()`).catch((e) => 'err ' + e.message)
      console.log('DOM click 兜底：' + r)
      await sleep(2500)
    } else {
      // 最后手段：React 受控组件只认「原生 setter + input 事件」这条路，
      // 直接在委托根上派发完整 pointer/mouse 序列，绕开 focus/DOM .click() 都被吞的问题。
      const r = await c.evaluate(`(()=>{try{
        const w=document.querySelector('.lv-modal-wrapper')||document;
        const b=Array.from(w.querySelectorAll('button')).find(x=>/^(continue|sign up|next)$/i.test((x.innerText||'').trim()));
        if(!b)return 'no-btn';
        b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
        b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
        b.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
        b.dispatchEvent(new MouseEvent('click',{bubbles:true}));
        return 'pointer+clicked'
      }catch(err){return 'err '+err.message}})()`).catch((e) => 'err ' + e.message)
      console.log('PointerEvent 兜底：' + r)
      await sleep(4000)
    }
    if (ALREADY.test(await state())) return
  }
}

async function fillSignup(c, address, password) {
  // 实测（2026-11-25）注册链路：
  //   ① 点 Sign in → 弹窗有时是「只有 Google/Apple」的变体（没有邮箱框），有时直接是邮箱单框
  //   ② 有邮箱框：填邮箱 → Continue → 变成 Sign up 页（邮箱+密码同屏）
  //   ③ 补密码 → Continue → 「Confirm your Email」验证码页
  // 坑：真实鼠标点在「邮箱单框」那一步会被残留遮罩吃掉 → 用 DOM focus + insertText 填；
  //     Continue 用 DOM click 推进。没有邮箱框时先点「Continue with email」，没有就关弹窗重开。
  const hasEmail = async () => !!(await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]'))
  const ensureEmailForm = async () => {
    if (await hasEmail()) return true
    // 变体里可能有 "Continue with email"
    const cw = await c.js(rectOfText, 'Continue with email', null)
    if (cw) { await c.mouse(cw.x, cw.y, 2500); if (await hasEmail()) return true }
    // 再试一次：点弹窗里的 Sign up 链接（Sign in 变体有）
    const up = await c.js(rectOfText, 'Sign up', null)
    if (up) { await c.mouse(up.x, up.y, 2500); if (await hasEmail()) return true }
    return await hasEmail()
  }
  // DOM 聚焦 + insertText：绕开被遮罩吃掉的真实鼠标
  const setField = async (sel, val) => {
    const ok = await c.evaluate(`(()=>{const e=document.querySelector('.lv-modal-wrapper ${sel}');if(!e)return 0;e.focus();return document.activeElement===e?1:0})()`).catch(() => 0)
    if (!ok) {
      const box = await c.js(rectOfSel, '.lv-modal-wrapper ' + sel)
      if (!box) return false
      await c.mouse(box.x, box.y, 400)
    }
    await c.type(val)
    await sleep(350)
    const v = await c.evaluate(`document.querySelector('.lv-modal-wrapper ${sel}')?.value || ''`).catch(() => '')
    return !!v
  }
  // 弹窗外的报错（toast / notice / 表单下方的红字）——Continue 点了不换页时，原因多半在这里
  const dumpToasts = async (tag) => {
    const t = await c.evaluate(`(()=>{
      const out=[];
      document.querySelectorAll('[class*=toast],[class*=Toast],[class*=notice],[class*=Notice],[class*=error],[class*=Error],[role=alert]').forEach(e=>{
        const s=(e.innerText||'').replace(/\\s+/g,' ').trim();
        if(s && s.length<300 && e.getBoundingClientRect().width>0) out.push(s);
      });
      const w=document.querySelector('.lv-modal-wrapper');
      return JSON.stringify({toasts:[...new Set(out)].slice(0,6),modal:(w?.innerText||'').replace(/\\s+/g,' ').slice(0,160)})
    })()`).catch((e) => 'toastErr ' + e.message)
    console.log(tag + '：' + t)
  }
  let lastTxt = ''
  for (let attempt = 0; attempt < 5; attempt++) {
    await ensureEmailForm()
    if (!(await hasEmail())) {
      // 弹窗还停在无邮箱框的变体：关掉重开
      await c.evaluate(`(()=>{const b=document.querySelector('.lv-modal-wrapper [class*=close]');if(b){b.click();return 1}return 0})()`).catch(() => 0)
      await sleep(1200)
      await c.evaluate(`(()=>{const b=document.querySelector('[class*=login-button]');if(b){b.click();return 1}
        const el=[...document.querySelectorAll('div,span,a,button')].find(e=>(e.innerText||'').trim()==='Sign in'&&e.getBoundingClientRect().width>0);
        if(el){el.click();return 2}return 0})()`).catch(() => 0)
      await sleep(3000)
      continue
    }
    // ★ 严格复刻 2026-11-25 手动成功顺序：先只填邮箱 → Continue → 出现密码框再填密码 → Continue。
    // 不要两格一起填好再点（实测那样 Continue 点不动）。
    const ev0 = await c.evaluate(`document.querySelector('.lv-modal-wrapper input[type=email]')?.value || ''`).catch(() => '')
    if (!ev0) await setField('input[type=email]', address)
    console.log('第' + (attempt + 1) + '轮：邮箱已填，先点 Continue（暂不填密码）')
    await clickContinue(c)
    await sleep(4000)
    await dumpToasts('邮箱 Continue 之后')
    lastTxt = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""')
    if (/Confirm your Email|verification code/i.test(lastTxt)) return
    // 密码框出现了 → 这次才填密码再点
    if (await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]')) {
      const pv0 = await c.evaluate(`document.querySelector('.lv-modal-wrapper input[type=password]')?.value || ''`).catch(() => '')
      if (!pv0) await setField('input[type=password]', password)
      const filled = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper');if(!w)return 'no-modal';
        const e=w.querySelector('input[type=email]'), p=w.querySelector('input[type=password]');
        return JSON.stringify({email:e?e.value:'-',pass:p?(p.value?'***':''):'-'})})()`)
      console.log('表单状态：' + filled)
      await clickContinue(c)
      await sleep(4500)
      await dumpToasts('密码 Continue 之后')
      lastTxt = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""')
      if (/Confirm your Email|verification code/i.test(lastTxt)) return
      continue
    }
    if (!/can.t be empty/i.test(lastTxt) && !(await hasEmail())) break
  }
  const fd = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper');
    const btns=[...document.querySelectorAll('button')].map(b=>({t:(b.innerText||'').trim().slice(0,40),d:!!b.disabled,w:Math.round(b.getBoundingClientRect().width)})).filter(b=>b.w>0)
    return JSON.stringify({url:location.href,modalTxt:(w?.innerText||document.body?.innerText||'').replace(/\\s+/g,' ').slice(0,600),buttons:btns,inputs:[...document.querySelectorAll('input')].map(e=>({type:e.type,ph:e.placeholder||'',v:(e.value||'').slice(0,60)}))})})()`).catch((e) => 'dumpErr ' + e.message)
    console.log('失败现场全量 dump：' + fd)
    throw new Error('提交后没进入验证码页：' + String(lastTxt).replace(/\s+/g, ' ').slice(0, 200) + ' · ' + String(fd).slice(0, 600))
}

async function enterCode(c, code) {
  let input = null
  for (let i = 0; i < 6 && !input; i++) {
    input = await c.js(function () {
      const root = document.querySelector('.lv-modal-wrapper') || document
      const cands = [
        root.querySelector('[class*=verification-code-input]'),
        root.querySelector('[class*=code-input] input'),
        root.querySelector('input[autocomplete=one-time-code]'),
        ...Array.from(root.querySelectorAll('input')).filter((x) => !/email|password/.test(x.type)),
        root.querySelector('[class*=verification-code-box]'),
        root.querySelector('[class*=code-box]'),
      ].filter(Boolean)
      for (const e of cands) {
        const r = e.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) return { x: Math.round(r.x + Math.min(r.width / 2, 30)), y: Math.round(r.y + r.height / 2) }
      }
      return null
    })
    if (!input) await sleep(2000)
  }
  if (!input) {
    const dump = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper');return JSON.stringify({url:location.href,txt:(w?.innerText||document.body.innerText||'').replace(/\\s+/g,' ').slice(0,300),inputs:[...document.querySelectorAll('input')].map(e=>e.type+'|'+(e.className||'').toString().slice(0,40)+'|'+Math.round(e.getBoundingClientRect().width)),html:(w?.innerHTML||'').replace(/\\s+/g,' ').slice(0,1500)})})()`).catch(() => 'dump失败')
    throw new Error('找不到验证码输入框 · ' + dump)
  }
  await c.mouse(input.x, input.y, 700)
  await c.type(code)
  await sleep(9000)
}

async function fillBirthday(c, year, monthName, day, opts = {}) {
  const txt = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""')
  if (!/birthday/i.test(txt)) return false
  const state = () => c.evaluate(`JSON.stringify([...document.querySelectorAll('.lv-modal-wrapper input')].map(e=>({p:e.placeholder,v:e.value,t:e.type})).concat([...document.querySelectorAll('.lv-modal-wrapper .lv-select-view-value,.lv-modal-wrapper [class*=select-view-value]')].map(e=>({p:'sel',v:(e.innerText||'').trim()}))))`).then((s) => JSON.parse(s || '[]')).catch(() => [])
  const filled = async (ph, want) => {
    const st = await state()
    const hit = st.find((x) => x.p === ph)
    if (hit && hit.v && (!want || new RegExp(want, 'i').test(hit.v))) return true
    return st.some((x) => x.p === 'sel' && want && new RegExp('^' + want, 'i').test(x.v))
  }
  // 年：文本框（DOM 聚焦优先，真实鼠标常被残留 mask 吃掉）
  const yOk = await c.evaluate(`(()=>{const e=document.querySelector('.lv-modal-wrapper input[placeholder="Year"]');if(!e)return 0;e.focus();return document.activeElement===e?1:0})()`).catch(() => 0)
  if (!yOk) {
    const y = await c.js(rectOfSel, 'input[placeholder="Year"]')
    if (!y) throw new Error('生日页没有 Year 输入框')
    await c.mouse(y.x, y.y, 400)
  }
  await c.type(String(year))
  await sleep(500)
  console.log('生日 Year 填后：' + JSON.stringify(await state()))
  // 下拉选择：点开 → 在弹层里滚到目标项 → 点 → 校验。
  // 实测（2026-11-25）真实鼠标点 Continue 经常被吞，这里每轮换一种打开方式（DOM click / 真实鼠标 / pointer 序列）。
  const pickFrom = async (ph, re, label) => {
    let lastDiag = ''
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await filled(ph, label)) return
      // ① 打开下拉
      if (attempt % 2 === 0) {
        await c.evaluate(`(()=>{const i=document.querySelector('.lv-modal-wrapper input[placeholder="${ph}"]');if(!i)return 0;
          const host=i.closest('[class*=select]')||i;
          const view=host.querySelector('[class*=select-view]')||host;
          view.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
          view.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
          view.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
          view.dispatchEvent(new MouseEvent('click',{bubbles:true}));
          view.click&&view.click(); i.focus&&i.focus(); return 1})()`).catch(() => 0)
      } else {
        const box = await c.js(function (p) {
          const i = document.querySelector('.lv-modal-wrapper input[placeholder="' + p + '"]')
          const host = i && (i.closest('[class*=select]') || i)
          if (!host) return null
          const r = host.getBoundingClientRect()
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
        }, ph)
        if (box) await c.mouse(box.x, box.y, 900)
      }
      await sleep(1100)
      // ② 找选项（先弹层，找不到就全文档兜底）
      const pos = await c.js(function (src) {
        const re = new RegExp(src, 'i')
        const pops = Array.from(document.querySelectorAll('.lv-select-popup,[class*=select-popup],[class*=trigger-popup],[class*=dropdown]')).filter((p) => p.getBoundingClientRect().height > 0)
        const pool = pops.length ? pops : [document]
        for (const pop of pool) {
          const o = Array.from(pop.querySelectorAll('li,[class*=option]')).find((e) => re.test((e.innerText || '').trim()) && (e.innerText || '').trim().length < 24)
          if (o) {
            o.scrollIntoView({ block: 'center' })
            const r = o.getBoundingClientRect()
            if (r.width < 4 || r.height < 4) continue
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
          }
        }
        return null
      }, re)
      if (!pos) {
        lastDiag = await c.evaluate(`(()=>{const pops=[...document.querySelectorAll('[class*=popup],[class*=dropdown]')].filter(p=>p.getBoundingClientRect().height>0);
          return JSON.stringify({pops:pops.map(p=>({cls:(p.className||'').toString().slice(0,60),txt:(p.innerText||'').replace(/\\s+/g,' ').slice(0,120)})).slice(0,4)})})()`).catch(() => '{}')
        console.log('生日 ' + ph + ' 第' + (attempt + 1) + '轮没找到选项：' + lastDiag)
        continue
      }
      await sleep(400)
      // ③ 点选项：DOM click 优先，不行再真实鼠标
      const clicked = await c.evaluate(`(()=>{const re=new RegExp(${JSON.stringify(re)},'i');
        const pops=[...document.querySelectorAll('.lv-select-popup,[class*=select-popup],[class*=trigger-popup],[class*=dropdown]')].filter(p=>p.getBoundingClientRect().height>0);
        const pool=pops.length?pops:[document];
        for(const pop of pool){
          const o=[...pop.querySelectorAll('li,[class*=option]')].find(e=>re.test((e.innerText||'').trim())&&(e.innerText||'').trim().length<24);
          if(!o)continue;
          o.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
          o.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
          o.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
          o.dispatchEvent(new MouseEvent('click',{bubbles:true}));
          o.click&&o.click(); return 1
        } return 0})()`).catch(() => 0)
      if (!clicked) await c.mouse(pos.x, pos.y, 900)
      await sleep(900)
      if (await filled(ph, label)) { console.log('生日 ' + ph + ' 已选：' + label); return }
      // 只有弹层还开着才补真实鼠标；弹层已关说明选项已生效，
      // 盲目在原坐标补点会点到弹层下面的 Continue（2026-11-25 实测踩过：选完 Day 直接提交了）。
      const stillOpen = await c.evaluate(`!![...document.querySelectorAll('.lv-select-popup,[class*=select-popup],[class*=trigger-popup]')].find(p=>p.getBoundingClientRect().height>0)`).catch(() => false)
      if (stillOpen) {
        await c.mouse(pos.x, pos.y, 900)
        await sleep(700)
        if (await filled(ph, label)) { console.log('生日 ' + ph + ' 已选（真实鼠标）：' + label); return }
      }
    }
    throw new Error('生日 ' + ph + ' 没选上：' + JSON.stringify(await state()) + ' 弹层：' + lastDiag)
  }
  await pickFrom('Month', '^' + monthName.slice(0, 3), monthName.slice(0, 3))
  await pickFrom('Day', '^' + day + '$', '^' + day + '$')
  if (!(await filled('Year', String(year)))) throw new Error('生日 Year 没填上：' + JSON.stringify(await state()))
  // 教程关键一步：生日填完后「关闭节点」（GLOBAL→DIRECT，本地 IP 完成落库）→ 才有每日免费积分
  if (opts.closeNode) {
    const r = await clashSet('DIRECT')
    console.log('已关闭节点（GLOBAL→DIRECT）: ' + r)
    await sleep(2500)
  }
  // 选完 Day 弹窗可能已经自己提交并关闭（实测踩过），这时直接去读 uid，别再找 Continue
  const modalTxt = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""').catch(() => '')
  if (!/birthday/i.test(modalTxt)) {
    console.log('生日弹窗已关闭（已自动提交），跳过往 Continue：' + modalTxt.replace(/\s+/g, ' ').slice(0, 80))
    await sleep(4000)
    return true
  }
  await clickContinue(c)
  await sleep(6000)
  return true
}

async function readUid(c) {
  return c.evaluate('(()=>{try{const s=localStorage.getItem("__lvweb_user_status");return s?JSON.parse(s).uid:""}catch(e){return ""}})()')
}

async function dumpCookies(c) {
  const r = await c.call('Network.getAllCookies', {})
  return (r.cookies || []).filter((x) => /capcut|byteintl|dreamina/i.test(x.domain + x.name))
}

// ---------- 命令 ----------
const argv = process.argv.slice(2)
const cmd = argv[0]
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
const flag = (k) => argv.includes('--' + k)

// 结构化失败：给上层（core/dreamina-accounts.js）一个能判定的 code，避免靠中文文案正则
function failGen(code, message) {
  process.stdout.write('\n' + JSON.stringify({ ok: false, code, message }) + '\n')
  const e = new Error(message)
  e.genCode = code
  e.genReported = true
  throw e
}

async function main() {
  if (cmd === 'box') {
    const b = await boxCreate()
    console.log(JSON.stringify(b, null, 2))
    return
  }
  if (cmd === 'code') {
    const r = await mailWaitCode(arg('address'), arg('password'), { timeoutMs: Number(arg('timeout', 120000)) })
    console.log(JSON.stringify(r))
    return
  }
  if (cmd === 'accounts') {
    const s = loadStore()
    if (!s.accounts.length) { console.log('账号库为空：' + STORE); return }
    for (const a of s.accounts) console.log([a.address, a.uid || '-', a.createdAt, a.note || ''].join('\t'))
    return
  }

  const port = arg('port') ? Number(arg('port')) : undefined
  const proxy = arg('proxy', DEFAULT_PROXY)
  // 按地址取账号库里的号（gen/whoami 用它的 cookie 恢复登录态）
  const pickAccount = () => {
    const s = loadStore()
    const want = arg('account')
    const list = s.accounts.filter((a) => a.uid && a.cookies && a.cookies.length)
    if (want) return list.find((a) => a.address === want || a.uid === want) || null
    return list.find((a) => !a.exhaustedAt || Date.now() - Date.parse(a.exhaustedAt) > 20 * 3600 * 1000) || list[0] || null
  }

  if (cmd === 'whoami') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
      await sleep(10000)
      const uid = await readUid(c)
      const url = await c.evaluate('location.href').catch(() => '')
      console.log(JSON.stringify({ port: c.port, account: acc?.address || null, uid, loggedIn: !!uid, url }))
    } finally { await c.close() }
    return
  }

  if (cmd === 'credits') {
    const acc = pickAccount()
    if (!acc && !flag('main')) throw new Error('账号库里没有带 cookie 的号')
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
      await sleep(9000)
      const out = await c.evaluate(`(async()=>{
        const g = async (u) => { try { const r = await fetch(u, { credentials: 'include' }); return (await r.text()).slice(0, 800) } catch (e) { return 'ERR ' + e.message } };
        const uid = (()=>{try{return JSON.parse(localStorage.getItem('__lvweb_user_status')||'{}').uid||''}catch(e){return ''}})();
        return JSON.stringify({
          account: ${JSON.stringify(acc?.address || null)},
          uid,
          url: location.href,
          credit: await g('https://commerce-api-sg.capcut.com/commerce/v1/benefits/user_credit'),
          history: await g('https://commerce-api-sg.capcut.com/commerce/v1/benefits/user_credit_history'),
          receive: await g('https://commerce-api-sg.capcut.com/commerce/v1/benefits/credit_receive'),
          creditBar: (document.querySelector('[class*=credit-container]')?.innerText || '').replace(/\\s+/g, ' ')
        })
      })()`)
      console.log(out)
    } finally { await c.close() }
    return
  }

  if (cmd === 'shot') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, arg('url', 'https://dreamina.capcut.com/ai-tool/home?lang=en'))
      await sleep(Number(arg('wait', 10000)))
      const want = arg('click')
      if (want) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const box = await c.js(function (w) {
            const cands = Array.from(document.querySelectorAll('*')).filter((e) => e.children.length === 0 && (e.innerText || '').trim() === w && e.getBoundingClientRect().width > 8 && e.getBoundingClientRect().height > 8)
            if (!cands.length) return null
            cands.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)
            const r = cands[0].getBoundingClientRect()
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), n: cands.length }
          }, want)
          if (box) { await c.mouse(box.x, box.y, 1500); break }
          await sleep(900)
        }
        await sleep(Number(arg('wait2', 6000)))
      }
      const out = arg('out', path.join(HOME, '_dvshot.png'))
      const r = await c.call('Page.captureScreenshot', { format: 'png' })
      fs.writeFileSync(out, Buffer.from(r.data, 'base64'))
      const txt = await c.evaluate('document.body.innerText.replace(/\\s+/g," ").slice(0,' + Number(arg('textlen', 4000)) + ')')
      console.log(JSON.stringify({ out, url: await c.evaluate('location.href'), text: txt }))
    } finally { await c.close() }
    return
  }

  if (cmd === 'net') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    const re = new RegExp(arg('match', 'credit|benefit|quota|user_info|permission'), 'i')
    try {
      await c.call('Network.enable')
      await nav(c, arg('url', 'https://dreamina.capcut.com/ai-tool/home?lang=en'))
      await sleep(Number(arg('wait', 12000)))
      try { await c.call('Runtime.evaluate', { expression: "document.querySelector('[class*=credit-container]')?.scrollIntoView()" }) } catch { /* ignore */ }
      const seen = new Set()
      const hits = []
      for (const e of c.evs) {
        if (e.method !== 'Network.responseReceived') continue
        const r = e.params?.response
        if (!r || !re.test(r.url) || seen.has(r.url)) continue
        seen.add(r.url)
        let body = ''
        try {
          const b = await c.call('Network.getResponseBody', { requestId: e.params.requestId }, 15000)
          body = (b.body || '').slice(0, 1200)
        } catch (err) { body = 'ERR ' + err.message }
        hits.push({ url: r.url.slice(0, 220), status: r.status, body })
      }
      console.log(JSON.stringify({ account: acc?.address || null, count: hits.length, hits }, null, 2))
    } finally { await c.close() }
    return
  }

  if (cmd === 'netfetch') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    const re = new RegExp(arg('match', 'benefit|credit|quota'), 'i')
    const handled = new Set()
    const hits = []
    try {
      await c.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] })
      await nav(c, arg('url', 'https://dreamina.capcut.com/ai-tool/home?lang=en'))
      const t0 = Date.now()
      const budget = Number(arg('wait', 18000))
      let lastNav = 0
      while (Date.now() - t0 < budget) {
        const pauses = c.evs.filter((e) => e.method === 'Fetch.requestPaused' && !handled.has(e.params.requestId))
        for (const p of pauses) {
          handled.add(p.params.requestId)
          const url = (p.params.request && p.params.request.url) || ''
          if (re.test(url)) {
            let body = ''
            try {
              const b = await c.call('Fetch.getResponseBody', { requestId: p.params.requestId }, 8000)
              body = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body
            } catch (err) { body = 'ERR ' + err.message }
            hits.push({ url: url.slice(0, 200), body: String(body).slice(0, 1500) })
          }
          try { await c.call('Fetch.continueResponse', { requestId: p.params.requestId }, 5000) }
          catch { try { await c.call('Fetch.continueRequest', { requestId: p.params.requestId }, 5000) } catch { /* ignore */ } }
        }
        // 触发一次「生成」页以便额度接口再取一次
        if (!lastNav && Date.now() - t0 > 8000 && !hits.length) {
          lastNav = Date.now()
          await nav(c, 'https://dreamina.capcut.com/ai-tool/generate?lang=en').catch(() => {})
        }
        await sleep(400)
      }
      console.log(JSON.stringify({ account: acc?.address || null, count: hits.length, hits }, null, 2))
    } finally { try { await c.call('Fetch.disable') } catch { /* ignore */ } ; await c.close() }
    return
  }

  if (cmd === 'ui') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, arg('url', 'https://dreamina.capcut.com/ai-tool/home?lang=en'))
      await sleep(Number(arg('wait', 12000)))
      const out = await c.evaluate(`(() => {
        const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.x >= -20 && r.y >= -20 }
        const inputs = Array.from(document.querySelectorAll('input,textarea,[contenteditable=true]'))
          .filter(vis).slice(0, 25).map((e) => ({ tag: e.tagName, type: e.type || '', ph: (e.placeholder || '').slice(0, 60), ce: e.isContentEditable, cls: (e.className || '').toString().slice(0, 80), rect: (r = e.getBoundingClientRect(), [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]) }))
        const btns = Array.from(document.querySelectorAll('button,[role=button],.lv-btn-primary,div[class*=btn]'))
          .filter(vis).filter((e) => (e.innerText || '').trim().length > 0 && (e.innerText || '').trim().length < 40).slice(0, 60)
          .map((e) => ({ t: (e.innerText || '').trim().slice(0, 40), cls: (e.className || '').toString().slice(0, 60), dis: !!e.disabled, rect: (r = e.getBoundingClientRect(), [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]) }))
        const cred = Array.from(document.querySelectorAll('[class*=credit],[class*=Credit],[class*=quota],[class*=Quota]')).filter(vis).slice(0, 20)
          .map((e) => ({ cls: (e.className || '').toString().slice(0, 80), t: (e.innerText || '').trim().slice(0, 80) }))
        return JSON.stringify({ inputs, btns, cred, scroll: { w: innerWidth, h: innerHeight }, topText: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 600) })
      })()`)
      console.log(out)
    } finally { await c.close() }
    return
  }

  if (cmd === 'cookies') {
    const c = await connect(port)
    try {
      const ck = await dumpCookies(c)
      const out = arg('out') || path.join(HOME, 'dreamina-cookies.json')
      fs.writeFileSync(out, JSON.stringify(ck, null, 2))
      console.log(JSON.stringify({ count: ck.length, out }))
    } finally { c.close() }
    return
  }

  if (cmd === 'login') {
    const address = arg('address')
    const password = arg('password')
    if (!address || !password) throw new Error('用法：login --address A --password P')
    const c = await connectProxied(port, { proxy })
    try {
      await openSignup(c, { signup: false })
      const e = await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]')
      await c.mouse(e.x, e.y, 400); await c.type(address)
      let p = await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]')
      if (!p) { await clickContinue(c); p = await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]') }
      if (!p) throw new Error('登录表单没有密码框')
      await c.mouse(p.x, p.y, 400); await c.type(password)
      await clickContinue(c)
      await sleep(5000)
      const uid = await readUid(c)
      if (uid) {
        const s = loadStore()
        const a = s.accounts.find((x) => x.address === address)
        const cookies = await dumpCookies(c)
        if (a) { a.uid = uid; a.cookies = cookies; a.loginAt = new Date().toISOString() } else s.accounts.push({ address, password, uid, createdAt: new Date().toISOString(), cookies, note: 'login' })
        saveStore(s)
      }
      console.log(JSON.stringify({ ok: !!uid, uid }))
    } finally { await c.close() }
    return
  }

  if (cmd === 'register') {
    const year = Number(arg('year', 1995))
    const month = arg('month', 'March')
    const day = Number(arg('day', 5))
    const box = await boxCreate()
    console.log('邮箱：' + box.address)
    // 每次注册都用全新的走代理上下文：cookie/storage 天然隔离 → uid 不会复用
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy })
    let uid = ''
    try {
      if (flag('main') && !flag('keep')) await resetSession(c)
      await openSignup(c)
      await fillSignup(c, box.address, box.password)
      console.log('已提交注册，等验证码…')
      const { code, subject } = await mailWaitCode(box.address, box.password, { timeoutMs: Number(arg('timeout', 150000)) })
      console.log('验证码：' + code + '（' + subject + '）')
      await enterCode(c, code)
      await fillBirthday(c, year, month, day, { closeNode: flag('closenode') })
      await sleep(3000)
      uid = await readUid(c)
      if (!uid) {
        const t = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""')
        throw new Error('注册没完成，弹窗仍在：' + t.replace(/\s+/g, ' ').slice(0, 220))
      }
      const cookies = await dumpCookies(c)
      const s = loadStore()
      if (s.accounts.some((a) => a.uid === uid)) throw new Error('注册拿到的 uid ' + uid + ' 已在账号库里（会话没隔离），本号作废')
      s.accounts.push({ address: box.address, password: box.password, uid, createdAt: new Date().toISOString(), cookies, note: '' })
      saveStore(s)
      console.log(JSON.stringify({ ok: true, address: box.address, password: box.password, uid, cookies: cookies.length, store: STORE }, null, 2))
    } finally {
      if (flag('closenode')) { const r = await clashSet(process.env.CLASH_RESTORE || '♻️ 自动选择'); console.log('已恢复节点: ' + r) }
      await c.close()
    }
    return
  }

  if (cmd === 'gen') {
    const prompt = arg('prompt')
    if (!prompt) throw new Error('用法：gen --prompt "..." [--ratio 1:1] [--out x.png]')
    const acc = pickAccount()
    if (!acc && !flag('main')) throw new Error('账号库里没有带 cookie 的号：先 node dv.mjs register')
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc.cookies })
    if (acc) console.log('使用账号：' + acc.address + '（uid ' + acc.uid + '）')
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
      await sleep(10000)
      let uid2 = ''
      for (let i = 0; i < 10 && !uid2; i++) { uid2 = await readUid(c); if (!uid2) await sleep(3000) }
      if (!uid2) {
        // 每次跑都是全新 BrowserContext，localStorage 是空的；uid 字段可能稍后才写入。
        // 只要页面没弹登录框，就按已登录继续（真正的鉴权失败会在提交时暴露）。
        const modal = await c.evaluate('document.querySelector(".lv-modal-wrapper")?.innerText || ""').catch(() => '')
        if (/sign in|log in|login|register/i.test(modal)) throw new Error('cookie 恢复登录失败（弹了登录框）：用 login --address --password 重新登录')
        console.log('警告：读不到 __lvweb_user_status（localStorage 未写入），按已登录继续')
      }
      await closeAdModals(c)
      // 新版首页输入框：实测是 div.tiptap.ProseMirror（contenteditable），不是 textarea；两者都要认
      let box = null
      const findBox = async () => c.js(function () {
        const els = Array.from(document.querySelectorAll(
          'textarea.lv-textarea, .lv-textarea, textarea, .tiptap.ProseMirror[contenteditable=true], [contenteditable=true]'
        ))
        // 优先有实际尺寸的编辑器：textarea 最稳，其次 ProseMirror（首页主输入框）
        const cands = els.filter((e) => {
          const r = e.getBoundingClientRect()
          return r.width > 100 && r.height > 12
        })
        const el = (cands.find((e) => e.tagName === 'TEXTAREA')) || (cands.find((e) => /tiptap/i.test((e.className || '').toString()))) || cands[0]
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) }
      })
      for (let i = 0; i < 8 && !box; i++) {
        box = await findBox()
        if (!box) await sleep(3000)
      }
      if (!box) {
        await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en').catch(() => {})
        await sleep(8000)
        for (let i = 0; i < 6 && !box; i++) {
          box = await findBox()
          if (!box) await sleep(3000)
        }
      }
      const pageTxt = await c.evaluate('document.body.innerText.replace(/\\s+/g," ").slice(0,200)').catch(() => '')
      if (!box) throw new Error('找不到首页输入框（textarea.lv-textarea / .tiptap）。页面现在是：' + pageTxt)
      // 关键：首页默认停在「AI Agent」模式，提交只会跑 agent 不出图；必须先切到「AI Image」标签
      const tab = await c.js(function () {
        const cands = Array.from(document.querySelectorAll('button, [role=button], [class*=tab]'))
          .filter((e) => {
            const t = (e.innerText || '').trim()
            if (t !== 'AI Image') return false
            const r = e.getBoundingClientRect()
            return r.width > 30 && r.height > 14 && r.y < 400
          })
        if (!cands.length) return null
        const r = cands[0].getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })
      if (tab) {
        await c.mouse(tab.x, tab.y, 2500)
        console.log('已点 AI Image 标签 @' + tab.x + ',' + tab.y)
        await closeAdModals(c)
        const nb = await findBox()
        if (nb) box = nb
        console.log('切模式后输入框：' + JSON.stringify(box) + ' url=' + await c.evaluate('location.href'))
        await c.mouse(box.x, box.y, 700)
      } else {
        console.log('没找到 AI Image 标签，直接在首页输入框里打')
        await c.mouse(box.x, box.y, 600)
      }
      await c.type(prompt)
      await sleep(900)
      const typed = await c.evaluate('((document.activeElement&&(document.activeElement.value||document.activeElement.innerText||document.activeElement.textContent))||"").trim()')
      if (!typed) throw new Error('提示词没输进去（焦点不在编辑器）')
      // 提交按钮：文字就是「Generate」的主按钮；找不到再退回第一个 lv-btn-primary
      const sub = await c.js(function () {
        // 真正的提交是输入框右侧那个圆形主按钮（lv-btn-primary lv-btn-shape-circle），
        // 顶部的「Generate」只是 Generate/Canvas 模式切换，不是提交。
        const circles = Array.from(document.querySelectorAll('button.lv-btn-primary.lv-btn-shape-circle, button[class*=shape-circle]'))
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 20 && r.width < 80 })
        let b = circles[circles.length - 1]
        if (!b) {
          const all = Array.from(document.querySelectorAll('button, [role=button]'))
          b = all.find((x) => /^(Generate|Send|Create)$/.test((x.innerText || '').trim()) && x.getBoundingClientRect().x > 900)
        }
        if (!b) return null
        const r = b.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dis: !!b.disabled, t: (b.innerText || '').trim().slice(0, 20), cls: (b.className || '').toString().slice(0, 60) }
      })
      if (!sub) {
        const inv = await c.evaluate(`JSON.stringify([...document.querySelectorAll('button,[role=button]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>8&&r.height>8}).slice(0,40).map(e=>(e.innerText||'').trim().slice(0,30)+'|'+(e.className||'').toString().slice(0,40)))`).catch(() => '')
        throw new Error('找不到提交按钮（输入框右侧圆形主按钮）：' + inv)
      }
      if (sub.dis) failGen('QUOTA', '提交按钮是禁用的（额度不足或提示词为空）')
      const before = JSON.parse(await c.evaluate('JSON.stringify([...document.images].map(i=>i.src))') || '[]')
      await c.mouse(sub.x, sub.y, 5000)
      if (flag('dump')) {
        await sleep(Number(arg('wait', 60000)))
        const dump = await c.evaluate(`JSON.stringify({
          url: location.href,
          text: document.body.innerText.replace(/\\s+/g,' ').slice(0,900),
          imgs: [...document.images].map(i=>{const r=i.getBoundingClientRect();return {src:i.src.slice(0,120),nw:i.naturalWidth,nh:i.naturalHeight,w:Math.round(r.width),h:Math.round(r.height),cls:(i.className||'').slice(0,60),par:(i.parentElement?.className||'').slice(0,60)}}).filter(x=>x.w>=200||x.nw>=400)
        })`)
        console.log(dump)
        return
      }
      // 结果：跳到 /ai-tool/generate 页，出现新的大图；失败时显示 "Couldn't generate" / "Not enough credits"
      const deadline = Date.now() + Number(arg('timeout', 180000))
      const tStart = Date.now()
      let urls = []
      let fail = ''
      let failCode = ''
      let clicks = 1
      let lastClick = Date.now()
      let lastTxt = ''
      const findSubmit = async () => c.js(function () {
        const circles = Array.from(document.querySelectorAll('button.lv-btn-primary.lv-btn-shape-circle, button[class*=shape-circle]'))
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 20 && r.width < 80 })
        const b = circles[circles.length - 1]
        if (!b) return null
        const r = b.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dis: !!b.disabled, t: (b.innerText || '').trim().slice(0, 20) }
      })
      while (Date.now() < deadline) {
        // 点一次没反应 → 页面文本完全没变化时补点一次；已有生成进度就别再点，避免把任务顶掉
        if (clicks < 2 && Date.now() - lastClick > 30000 && lastTxt) {
          const again = await findSubmit()
          if (again && !again.dis) { await c.mouse(again.x, again.y, 2000); lastClick = Date.now(); clicks++ }
        }
        const st = JSON.parse(await c.evaluate(`JSON.stringify({
          imgs:[...document.images].filter(i=>{
            const s=i.src||''
            const cls=(i.className||'')+' '+(i.parentElement?.className||'')
            if(!/^https:\\/\\/p[0-9]-dreamina-sign\\.|capcutcdn|dreamina-sign/.test(s)) return false
            if(/avatar|logo|icon|banner|img-oqxeG9/i.test(cls)) return false
            const r=i.getBoundingClientRect()
            if(i.naturalWidth<512) return false
            return r.width>=256 && r.height>=256   // 预加载的推荐图是 w=0，只有真正渲染出来的结果才有尺寸
          }).map(i=>i.src),
          txt:(document.body.innerText||'').replace(/\\s+/g,' '),
          cred:(document.querySelector('[class*=credit-container]')?.innerText||'').replace(/\\s+/g,' '),
          url:location.href
        })`) || '{}')
        urls = (st.imgs || []).filter((s) => !before.includes(s))
        if (urls.length) break
        const txt = String(st.txt || '')
        const credNums = String(st.cred || '').match(/\d+/g) || []
        const creditZero = credNums.length > 0 && credNums.every((n) => Number(n) === 0)
        const quotaText = /Not enough credits|Insufficient credits|not enough credits|credit balance/i.test(txt)
        const hardFail = (txt.match(/Couldn.t generate[^\\n]{0,60}|violat[^\\n]{0,60}|Try again later/i) || [''])[0]
        if (quotaText) { fail = '额度不足'; failCode = 'QUOTA'; break }
        if (hardFail) {
          // 页面只写「Couldn't generate」时，用积分栏是否为 0 来区分「没额度」和「内容/网络失败」
          if (creditZero) { fail = hardFail + '（积分 0）'; failCode = 'QUOTA' } else { fail = hardFail; failCode = 'FAILED' }
          break
        }
        // 提交后长时间没新图、页面也没有任何进行中的状态 → 判定提交没生效，别干等
        if (Date.now() - tStart > 40000 && !/\/ai-tool\/generate|generat|generating|loading|processing|working/i.test(String(st.url || '') + ' ' + txt)) {
          fail = '提交后没有出现生成进度（' + String(st.url || '').slice(0, 80) + '）'; failCode = 'SUBMIT'; break
        }
        await sleep(4000)
      }
      if (fail) {
        if (failCode === 'QUOTA') {
          const s = loadStore()
          const a = s.accounts.find((x) => x.address === acc?.address)
          if (a) { a.exhaustedAt = new Date().toISOString(); saveStore(s) }
        }
        failGen(failCode || 'FAILED', '生成失败：' + fail + (failCode === 'QUOTA' ? '（已标记该号额度用尽，下次自动换号）' : ''))
      }
      if (!urls.length) failGen('TIMEOUT', '等出图超时')
      console.log(JSON.stringify({ ok: true, account: acc?.address, images: urls }, null, 2))
      if (arg('out')) {
        const out = arg('out')
        const ext = path.extname(out) || '.png'
        const base = out.slice(0, out.length - ext.length)
        for (let i = 0; i < urls.length; i++) {
          const b64 = await c.evaluate(`(async()=>{const r=await fetch(${JSON.stringify(urls[i])});const ab=await r.arrayBuffer();const u=new Uint8Array(ab);let s="";const CH=0x8000;for(let i=0;i<u.length;i+=CH)s+=String.fromCharCode.apply(null,u.subarray(i,i+CH));return btoa(s)})()`, 60000)
          const f = urls.length === 1 ? out : `${base}-${i + 1}${ext}`
          fs.writeFileSync(f, Buffer.from(b64, 'base64'))
          console.log('已保存：' + f)
        }
      }
    } finally { await c.close() }
    return
  }

  if (cmd === 'signupdump') {
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy })
    const dumpModal = async (tag) => {
      const d = await c.evaluate(`(()=>{try{
        const q=(s)=>document.querySelector(s)
        const w=q('.lv-modal-wrapper')||q('[class*=modal-wrapper]')
        const bodyTxt=((document.body&&document.body.innerText)||'').replace(/\\s+/g,' ')
        if(!w) return JSON.stringify({none:true,url:location.href,txt:bodyTxt.slice(0,200)})
        const rt=(e)=>{try{const r=e.getBoundingClientRect();return [Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height)]}catch(_){return [0,0,0,0]}}
        return JSON.stringify({
          txt:((w.innerText)||'').replace(/\\s+/g,' ').slice(0,400),
          inputs:[...w.querySelectorAll('input')].map(e=>({t:e.type,ph:e.placeholder,cls:String(e.className||'').slice(0,40)})),
          btns:[...w.querySelectorAll('button,[role=button],a')].map(e=>({t:(e.innerText||'').trim().slice(0,40),cls:String(e.className||'').slice(0,40),r:rt(e)})).filter(x=>x.r[2]>0&&x.r[3]>0)
        })
      }catch(err){return JSON.stringify({err:String(err&&err.message)})}})()`).catch((e) => 'dump调用失败 ' + e.message)
      console.log('=== ' + tag + ' ===\n' + d)
    }
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?need_login=true&enter_from=landing_page&lang=en')
      await sleep(11000)
      await closeAdModals(c)
      await dumpModal('closeAdModals 之后')
      // 点 Sign in
      await c.evaluate(`(()=>{const b=document.querySelector('[class*=login-button]');if(b){b.click();return 1}
        const el=[...document.querySelectorAll('div,span,a,button')].find(e=>(e.innerText||'').trim()==='Sign in'&&e.getBoundingClientRect().width>0);
        if(el){el.click();return 2}return 0})()`).catch(() => {})
      await sleep(3500)
      await dumpModal('点 Sign in 之后')
      // 若有 Continue with email 就点
      const cw = await c.js(rectOfText, 'Continue with email', null)
      if (cw) { await c.mouse(cw.x, cw.y, 3000); await dumpModal('点 Continue with email 之后') }
      const sg = await c.js(rectOfText, 'Sign up', null)
      if (sg) { await c.mouse(sg.x, sg.y, 3000); await dumpModal('点 Sign up 之后') }
      // 用真实邮箱走一遍：填邮箱 → Continue → dump（每步都 dump，定位卡在哪）
      const probeMail = arg('email')
      if (probeMail) {
        const e1 = await c.js(rectOfSel, '.lv-modal-wrapper input[type=email]')
        console.log('邮箱输入框：' + JSON.stringify(e1))
        if (e1) {
          await c.mouse(e1.x, e1.y, 500)
          await c.type(probeMail)
          await sleep(800)
          const val = await c.evaluate(`document.querySelector('.lv-modal-wrapper input[type=email]')?.value || ''`)
          console.log('输入后的值：' + JSON.stringify(val))
          // 点之前先看按钮是否真的可用（避免点了无效按钮却以为提交了）
          const sub = await c.js(function () {
            const w = document.querySelector('.lv-modal-wrapper') || document
            const b = Array.from(w.querySelectorAll('button')).find((x) => /^continue$/i.test((x.innerText || '').trim()))
            if (!b) return null
            const r = b.getBoundingClientRect()
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dis: !!b.disabled, cls: String(b.className || '').slice(0, 60), aria: b.getAttribute('aria-disabled') }
          })
          console.log('Continue 按钮：' + JSON.stringify(sub))
          // 提交前后抓网络：判断注册请求到底发出去了没有、服务端返回什么
          await c.call('Network.enable').catch(() => {})
          c.evs = []
          const domClicked = await c.evaluate(`(()=>{const w=document.querySelector('.lv-modal-wrapper')||document;
            const b=Array.from(w.querySelectorAll('button')).find(x=>/^continue$/i.test((x.innerText||'').trim()));
            if(!b)return 'no-btn'; b.focus(); b.click(); return 'clicked'})()`).catch((e) => 'err ' + e.message)
          console.log('DOM click Continue：' + domClicked)
          await sleep(4000)
          const after1 = await c.evaluate(`JSON.stringify({hasPass:!!document.querySelector('.lv-modal-wrapper input[type=password]'),txt:(document.querySelector('.lv-modal-wrapper')?.innerText||'').replace(/\\s+/g,' ').slice(0,160)})`).catch(() => '{}')
          console.log('DOM click 之后：' + after1)
          const after1o = JSON.parse(after1 || '{}')
          if (!after1o.hasPass && !/Confirm your Email|verification code/i.test(after1o.txt || '')) {
            const sub2 = await c.js(function () {
              const w = document.querySelector('.lv-modal-wrapper') || document
              const b = Array.from(w.querySelectorAll('button')).find((x) => /^continue$/i.test((x.innerText || '').trim()))
              if (!b) return null
              const r = b.getBoundingClientRect()
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
            })
            console.log('重取 Continue 坐标：' + JSON.stringify(sub2))
            if (sub2) { await c.mouse(sub2.x, sub2.y, 1500) }
            await sleep(4000)
            const after2 = await c.evaluate(`JSON.stringify({hasPass:!!document.querySelector('.lv-modal-wrapper input[type=password]'),txt:(document.querySelector('.lv-modal-wrapper')?.innerText||'').replace(/\\s+/g,' ').slice(0,160)})`).catch(() => '{}')
            console.log('真实鼠标之后：' + after2)
          }
          const netHits = []
          const seen = new Set()
          for (const e of c.evs) {
            if (e.method !== 'Network.responseReceived') continue
            const r = e.params?.response
            if (!r || seen.has(r.url)) continue
            seen.add(r.url)
            if (!/passport|auth|signup|register|user|login|verify|email/i.test(r.url)) continue
            let body = ''
            try { const b = await c.call('Network.getResponseBody', { requestId: e.params.requestId }, 12000); body = (b.body || '').slice(0, 900) } catch (err) { body = 'ERR ' + err.message }
            netHits.push({ url: r.url.slice(0, 200), status: r.status, body })
          }
          console.log('提交时抓到的请求：' + JSON.stringify(netHits, null, 1))
          await dumpModal('点 Continue 之后')
          const toast = await c.evaluate(`JSON.stringify((document.body.innerText||'').replace(/\\s+/g,' ').slice(-400))`).catch(() => '')
          console.log('页面尾部文本：' + toast)
          if (arg('pass')) {
            const p1 = await c.js(rectOfSel, '.lv-modal-wrapper input[type=password]')
            console.log('密码框：' + JSON.stringify(p1))
            if (p1) {
              await c.mouse(p1.x, p1.y, 500)
              await c.type(arg('pass'))
              await sleep(600)
              await clickContinue(c)
              await sleep(5000)
              await dumpModal('填密码 + Continue 之后')
            }
          }
        }
      }
      if (arg('out')) {
        const r = await c.call('Page.captureScreenshot', { format: 'png' })
        fs.writeFileSync(arg('out'), Buffer.from(r.data, 'base64'))
        console.log('已截图：' + arg('out'))
      }
    } finally { await c.close() }
    return
  }

  if (cmd === 'modal') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, arg('url', 'https://dreamina.capcut.com/ai-tool/home?need_login=true&enter_from=landing_page&lang=en'))
      await sleep(Number(arg('wait', 11000)))
      const d = await c.evaluate(`(()=>{
        const ws=[...document.querySelectorAll('.lv-modal-wrapper')]
        return JSON.stringify({
          url: location.href,
          wrappers: ws.length,
          modals: ws.map(w=>({
            txt:(w.innerText||'').replace(/\\s+/g,' ').slice(0,300),
            inputs:[...w.querySelectorAll('input')].map(e=>({t:e.type,ph:e.placeholder,cls:(e.className||'').toString().slice(0,40),r:Math.round(e.getBoundingClientRect().x)+','+Math.round(e.getBoundingClientRect().y)+' '+Math.round(e.getBoundingClientRect().width)+'x'+Math.round(e.getBoundingClientRect().height)})),
            btns:[...w.querySelectorAll('button,[role=button],a')].map(e=>({t:(e.innerText||'').trim().slice(0,40),cls:(e.className||'').toString().slice(0,50),r:Math.round(e.getBoundingClientRect().x)+','+Math.round(e.getBoundingClientRect().y)+' '+Math.round(e.getBoundingClientRect().width)+'x'+Math.round(e.getBoundingClientRect().height)})).filter(x=>x.r.split(' ')[1]!=='0x0')
          }))
        })})()`)
      console.log(d)
      if (arg('out')) {
        const r = await c.call('Page.captureScreenshot', { format: 'png' })
        fs.writeFileSync(arg('out'), Buffer.from(r.data, 'base64'))
        console.log('已截图：' + arg('out'))
      }
    } finally { await c.close() }
    return
  }

  if (cmd === 'dom') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
      await sleep(Number(arg('wait', 12000)))
      await closeAdModals(c)
      const d = await c.evaluate(`JSON.stringify({
        url: location.href,
        tas: [...document.querySelectorAll('textarea,input,[contenteditable=true]')].map(e=>({tag:e.tagName,cls:(e.className||'').toString().slice(0,50),ph:e.placeholder||'',ce:e.contentEditable,r:e.getBoundingClientRect().width+'x'+e.getBoundingClientRect().height})),
        modals: [...document.querySelectorAll('[class*=lv-modal],[class*=lv-mask],[class*=dialog]')].map(e=>({cls:(e.className||'').toString().slice(0,60),vis:e.getBoundingClientRect().width+'x'+e.getBoundingClientRect().height,txt:(e.innerText||'').slice(0,60)})).slice(0,20),
        top: document.body.innerText.replace(/\\s+/g,' ').slice(0,300)
      })`)
      console.log(d)
      if (arg('out')) {
        const r = await c.call('Page.captureScreenshot', { format: 'png' })
        fs.writeFileSync(arg('out'), Buffer.from(r.data, 'base64'))
        console.log('已截图：' + arg('out'))
      }
      const btns = await c.evaluate(`JSON.stringify([...document.querySelectorAll('button,[role=button]')].filter(e=>{const r=e.getBoundingClientRect();return r.width>10&&r.height>8}).map(e=>({t:(e.innerText||'').trim().slice(0,30),c:(e.className||'').toString().slice(0,60),r:[Math.round(e.getBoundingClientRect().x),Math.round(e.getBoundingClientRect().y),Math.round(e.getBoundingClientRect().width),Math.round(e.getBoundingClientRect().height)],dis:!!e.disabled})).slice(0,60))`)
      console.log('BUTTONS:' + btns)
    } finally { await c.close() }
    return
  }

  if (cmd === 'probe') {
    const acc = pickAccount()
    const c = flag('main') ? await connect(port) : await connectProxied(port, { proxy, cookies: acc?.cookies })
    try {
      await nav(c, 'https://dreamina.capcut.com/ai-tool/home?lang=en')
      await sleep(Number(arg('wait', 12000)))
      await closeAdModals(c)
      await closeAdModals(c)
      const box0 = await c.js(function () {
        const els = Array.from(document.querySelectorAll('textarea.lv-textarea, textarea, .tiptap.ProseMirror[contenteditable=true], [contenteditable=true]'))
        const cands = els.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 100 && r.height > 12 })
        const el = cands.find((e) => e.tagName === 'TEXTAREA') || cands.find((e) => /tiptap/i.test((e.className || '').toString())) || cands[0]
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), tag: el.tagName }
      })
      let box = box0
      console.log('输入框：' + JSON.stringify(box))
      if (!box) return
      // 首页默认「AI Agent」模式 → 先切 AI Image
      const tab = await c.js(function () {
        const cands = Array.from(document.querySelectorAll('button, [role=button], [class*=tab]'))
          .filter((e) => {
            const t = (e.innerText || '').trim()
            if (t !== 'AI Image') return false
            const r = e.getBoundingClientRect()
            return r.width > 30 && r.height > 14 && r.y < 400
          })
        if (!cands.length) return null
        const r = cands[0].getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })
      if (tab) { await c.mouse(tab.x, tab.y, 2500); console.log('已切到 AI Image') } else { console.log('没找到 AI Image 标签') }
      await closeAdModals(c)
      // 关弹窗后布局会变，输入框坐标必须重算
      const box2 = await c.js(function () {
        const els = Array.from(document.querySelectorAll('textarea.lv-textarea, textarea, .tiptap.ProseMirror[contenteditable=true], [contenteditable=true]'))
        const cands = els.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 100 && r.height > 12 })
        const el = cands.find((e) => e.tagName === 'TEXTAREA') || cands.find((e) => /tiptap/i.test((e.className || '').toString())) || cands[0]
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), tag: el.tagName }
      })
      if (box2) box = box2
      console.log('关弹窗后输入框：' + JSON.stringify(box))
      await c.mouse(box.x, box.y, 800)
      await c.type(arg('prompt', 'a red apple on a wooden table'))
      await sleep(1200)
      const after = await c.evaluate(`JSON.stringify({
        act: document.activeElement?.tagName + '.' + (document.activeElement?.className||'').toString().slice(0,40),
        txt: (document.activeElement?.innerText || document.activeElement?.value || '').slice(0,120),
        bodyHas: document.body.innerText.includes(${JSON.stringify(String(arg('prompt', 'a red apple')).slice(0, 20))})
      })`)
      console.log('输入后：' + after)
      const sub = await c.js(function () {
        const circles = Array.from(document.querySelectorAll('button.lv-btn-primary.lv-btn-shape-circle, button[class*=shape-circle]'))
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 20 && r.width < 80 })
        const b = circles[circles.length - 1]
        if (!b) return null
        const r = b.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dis: !!b.disabled, t: (b.innerText || '').trim().slice(0, 20), cls: (b.className || '').toString().slice(0, 60) }
      })
      console.log('提交按钮：' + JSON.stringify(sub))
      if (sub && !sub.dis) {
        await c.mouse(sub.x, sub.y, 3000)
        for (let i = 0; i < 5; i++) {
          const st = await c.evaluate(`JSON.stringify({u:location.href,t:document.body.innerText.replace(/\\s+/g,' ').slice(0,200)})`)
          console.log(`t+${(i + 1) * 3}s：` + st)
          await sleep(3000)
        }
      }
      if (arg('out')) {
        const r = await c.call('Page.captureScreenshot', { format: 'png' })
        fs.writeFileSync(arg('out'), Buffer.from(r.data, 'base64'))
        console.log('已截图：' + arg('out'))
      }
    } finally { await c.close() }
    return
  }

  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n/, ''))
  process.exit(cmd ? 1 : 0)
}

main().catch((e) => {
  if (!e?.genReported) console.error('出错：' + (e?.message || e))
  process.exit(1)
})
