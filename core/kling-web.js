/**
 * 可灵网页通道（Web Channel）
 *
 * 为什么需要它：可灵有**两套互不相通的额度池**
 *   ① MCP/CLI 池：`cli.js -q account` 读的 availableRemainCredits —— 新号恒为 0
 *   ② 网页池：localStorage.user.totalBalance + /api/account/pointAndTicket —— 新号送 6600/30 天
 * 网页赠额只能用网页接口花掉，所以出图 / 出视频必须走这个通道。
 *
 * 通道分工（实测结论，不要混）：
 *   - **提交**：必须在页面里发生。`/api/task/submit` 依赖 `__NS_hxfalcon` 请求签名与
 *     `omniRecognition` 签名参数，二者由页面 JS 生成，Node 侧无法复现（直接 POST 返回
 *     status 500 / MID.S4B）。唯一可靠做法是 CDP 驱动真实页面点 Generate。
 *   - **轮询**：必须走 Node。生成期间页面的 Runtime.evaluate 会 40s 超时挂死，而
 *     `/api/creation/v4/gen_progress`、`/api/creation/v4/projects-assets/feeds`
 *     用同一份 cookie 在 Node 侧稳定返回 200。
 *
 * 账号态：网页登录态 = cookie（klingai.web_st / passToken / userId / teamId ...），
 * 与 CLI 的 OAuth `.credentials` 是两套东西。本模块把 cookie 存进账号目录
 * `<home>/web-session.json`，与 `.credentials` 并列。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const WEB_ORIGIN = 'https://kling.ai'
const WEB_APP = WEB_ORIGIN + '/app'

/** CDP 端口：优先 env（kling-accounts 固定 9224 生成专用 Edge，与注册器 9223 隔离），其次探 9223/9222/9224 */
export async function pickPort() {
  const envPort = Number(process.env.KLING_CDP_PORT) || 0
  if (envPort) {
    try {
      const r = await fetch(`http://127.0.0.1:${envPort}/json/version`, { signal: AbortSignal.timeout(1200) })
      if (r.ok) return envPort
    } catch { /* 专用口没起 → 尝试自动拉起 */ }
    try {
      const { ensureGenEdge } = await import('./kling-gen-edge.js')
      const p = await ensureGenEdge()
      if (p === envPort) return p
    } catch { /* 拉起失败 → 落回探测列表 */ }
  }
  const envs = [process.env.KLING_CDP_PORT, 9223, 9222, 9224].filter(Boolean)
  for (const p of envs) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1200) })
      if (r.ok) return Number(p)
    } catch { /* 下一个 */ }
  }
  throw new Error('没有可用的浏览器调试端口（9223/9222/9224 都不通）。先启动带 --remote-debugging-port 的 Edge。')
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 连一个 kling.ai 的页面 target（没有就新建） */
export async function connectPage(port, { createIfMissing = true } = {}) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(6000) })).json()
  let page = list.find((t) => t.type === 'page' && /kling\.ai/.test(t.url || ''))
  if (!page && createIfMissing) {
    await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(WEB_APP)}`, { method: 'PUT', signal: AbortSignal.timeout(8000) }).catch(() => {})
    await sleep(1500)
    const l2 = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(6000) })).json()
    page = l2.find((t) => t.type === 'page' && /kling\.ai/.test(t.url || ''))
  }
  if (!page) throw new Error('浏览器里没有 kling.ai 页面')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('CDP WebSocket 连接超时')), 12000)
    ws.addEventListener('open', () => { clearTimeout(t); res() })
    ws.addEventListener('error', () => { clearTimeout(t); rej(new Error('CDP WebSocket 连接失败')) })
  })
  let id = 0
  const raw = (method, params = {}, ms = 25000) => new Promise((res, rej) => {
    const i = ++id
    const tm = setTimeout(() => { ws.removeEventListener('message', h); rej(new Error('CDP 超时 ' + method)) }, ms)
    const h = (ev) => {
      let x; try { x = JSON.parse(ev.data) } catch { return }
      if (x.id !== i) return
      ws.removeEventListener('message', h); clearTimeout(tm)
      x.error ? rej(new Error(x.error.message)) : res(x.result)
    }
    ws.addEventListener('message', h)
    try { ws.send(JSON.stringify({ id: i, method, params })) } catch (e) { clearTimeout(tm); rej(e) }
  })
  await raw('Runtime.enable').catch(() => {})
  await raw('Page.enable').catch(() => {})
  await raw('Network.enable').catch(() => {})

  /**
   * CDP 层的请求计数（关键）
   *
   * 踩过的坑：用 `performance.getEntriesByType('resource')` 统计 `/api/task/submit`
   * 永远返回 0 —— 该页面的提交是 fetch/XHR，性能条目里抓不到。
   * 只能挂 CDP 的 Network.requestWillBeSent 自己数。
   */
  const netSeen = { submit: 0, urls: [], intent: 0, panel: 0, price: 0, submitRes: null, submitReqId: '' }
  ws.addEventListener('message', (evt) => {
    let m
    try { m = JSON.parse(evt.data) } catch { return }
    const M = m.method
    const u = String(m.params?.request?.url || m.params?.response?.url || '')
    if (M === 'Network.requestWillBeSent') {
      if (!/\/api\//.test(u)) return
      if (/\/api\/task\/submit/.test(u)) { netSeen.submit++; netSeen.submitReqId = m.params.requestId }
      if (netSeen.urls.length < 200) netSeen.urls.push(u.replace(/[?].*$/, ''))
      return
    }
    // ★ omni 三请求计数：填词后前端会先发这三条，全部返回后按钮才真正可提交。
    //   不等它们就点，只会得到「静默 return、一条 submit 都不发」。
    if (M === 'Network.responseReceived') {
      if (/\/api\/omni\/intent-recognition/.test(u)) netSeen.intent++
      else if (/\/api\/panel\/resolve/.test(u)) netSeen.panel++
      else if (/\/api\/task\/price/.test(u)) netSeen.price++
      else if (/\/api\/task\/submit/.test(u)) netSeen.submitRes = { status: m.params.response?.status, rid: m.params.requestId }
    }
  })

  const ev = async (expr, ms = 25000) => {
    const r = await raw('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ms)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本报错')
    return r.result?.value
  }
  const clickAt = async (x, y) => {
    await raw('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }).catch(() => {})
    await sleep(90)
    await raw('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }).catch(() => {})
    await sleep(70)
    await raw('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }).catch(() => {})
  }
  /** 真实鼠标 + 完整 Pointer/Mouse 事件序列（部分 Vue 组件只认后者） */
  const forceClickAt = async (x, y) => {
    await clickAt(x, y)
    await ev(`(()=>{var e=document.elementFromPoint(${x},${y});if(!e)return 0;
      var o={bubbles:true,cancelable:true,composed:true,clientX:${x},clientY:${y},pointerId:1,pointerType:'mouse',button:0,buttons:1,isPrimary:true};
      e.dispatchEvent(new PointerEvent('pointerdown',o));
      e.dispatchEvent(new MouseEvent('mousedown',o));
      e.dispatchEvent(new PointerEvent('pointerup',Object.assign({},o,{buttons:0})));
      e.dispatchEvent(new MouseEvent('mouseup',Object.assign({},o,{buttons:0})));
      e.dispatchEvent(new MouseEvent('click',Object.assign({},o,{buttons:0})));
      return 1})()`).catch(() => {})
  }
  const typeInto = async (x, y, text) => {
    await clickAt(x, y); await sleep(220)
    await raw('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }).catch(() => {})
    await raw('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }).catch(() => {})
    await sleep(110)
    await raw('Input.insertText', { text }).catch(() => {})
    await sleep(200)
  }
  /**
   * 往 contenteditable（tiptap / ProseMirror）里填字
   *
   * 实测：单靠 `Input.dispatchKeyEvent {type:'char'}` 是**不稳定**的 ——
   *   · 页面里有 `el-dialog`（营销弹窗）抢焦点时，char 事件全部进虚空（innerText 只剩 "\n"）
   *   · 同一页面里 `Input.insertText` 却能一次写入（innerText 立刻变成 "XYZ"）
   *   · 而 insertText 有时只改 DOM 不触发 ProseMirror transaction，Generate 会回
   *     'Please enter content'
   * 所以按「成功率 × 副作用」依次尝试三种，每种都回读 innerText 校验：
   *   A `document.execCommand('insertText')` —— 走浏览器编辑管线，会触发 beforeinput/input，
   *     ProseMirror 能收到；成功率最高
   *   B `Input.insertText` —— CDP 直写，能改 DOM，但可能绕过 transaction
   *   C 逐字符 `Input.dispatchKeyEvent {type:'char'}` —— 最"真"，但依赖窗口焦点
   *
   * 铁律：**绝不能先点鼠标**。真实鼠标点击会把 ProseMirror 的选区/焦点打乱（实测 typedLen=0）。
   * 清空靠 `focus()` + Range 全选 + Backspace。
   */
  const typeIntoEditor = async (selector, text, { verify = true, charDelayMs = 22 } = {}) => {
    const sel = JSON.stringify(selector)
    const str = String(text)
    const minLen = Math.min(20, Math.max(4, str.trim().length))
    const readLen = async () => Number(await ev(`(function(){var e=document.querySelector(${sel});return e?((e.innerText||'').trim().length):-1})()`).catch(() => -1))
    let last = 0
    const tried = []

    for (let attempt = 1; attempt <= 3; attempt++) {
      const ok = await ev(`(function(){var e=document.querySelector(${sel});if(!e)return 0;
        var b=e.getBoundingClientRect();if(b.width<50||b.height<10)return 0;
        e.focus();
        try{var s=window.getSelection();var r=document.createRange();r.selectNodeContents(e);s.removeAllRanges();s.addRange(r)}catch(x){}
        return 1})()`).catch(() => 0)
      if (!ok) return { ok: false, reason: '找不到可见的编辑框 ' + selector }
      await sleep(300)
      await raw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
      await raw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }).catch(() => {})
      await sleep(300)

      // A: execCommand('insertText')
      const a = await ev(`(function(){var e=document.querySelector(${sel});if(!e)return 'no';
        e.focus();
        try{var s=window.getSelection();var r=document.createRange();r.selectNodeContents(e);s.removeAllRanges();s.addRange(r)}catch(x){}
        try{ var d=document.execCommand('insertText',false,${JSON.stringify(str)}); return d?'ok':'false' }catch(x){ return 'err:'+x.message }})()`).catch((e) => 'err:' + e.message)
      tried.push('A=' + a)
      await sleep(700)
      last = await readLen()
      if (!verify) return { ok: true, attempt, via: 'execCommand', got: last }
      if (last >= minLen) return { ok: true, attempt, via: 'execCommand', got: last }

      // B: Input.insertText
      await raw('Input.insertText', { text: str }).catch(() => {})
      tried.push('B')
      await sleep(700)
      last = await readLen()
      if (last >= minLen) return { ok: true, attempt, via: 'insertText', got: last }

      // C: 逐字符 char
      for (const ch of str) {
        await raw('Input.dispatchKeyEvent', { type: 'char', text: ch, key: ch }).catch(() => {})
        await sleep(charDelayMs)
      }
      tried.push('C')
      await sleep(900)
      last = await readLen()
      if (last >= minLen) return { ok: true, attempt, via: 'char', got: last }
      await sleep(1200)
    }
    return { ok: false, reason: `填字 3 轮 × 3 策略都没进编辑框（最后 len=${last}；${tried.join(',')}）`, got: last }
  }
  const cookies = async () => {
    const all = await raw('Network.getAllCookies').catch(() => null)
    return (all?.cookies || []).filter((c) => /kling/i.test(c.domain))
  }
  const cookieHeader = async () => (await cookies()).map((c) => `${c.name}=${c.value}`).join('; ')
  return { ws, raw, ev, clickAt, forceClickAt, typeInto, typeIntoEditor, cookies, cookieHeader, netSeen, url: () => page.url, close: () => { try { ws.close() } catch { /* 已关 */ } } }
}

/** 读页面登录态：{userId, email, name, balance} 或 null */
export async function readUser(c) {
  const r = await c.ev(`(function(){try{var u=JSON.parse(localStorage.getItem('user')||'null');if(!u)return 'null';return JSON.stringify({id:u.userId||u.id,email:u.userEmail||u.email,name:u.userName||u.name,bal:u.totalBalance})}catch(e){return 'null'}})()`).catch(() => 'null')
  if (!r || r === 'null') return null
  try { return JSON.parse(r) } catch { return null }
}

/** 登录面板是否还开着（宽 > 10 就是开着） */
export async function panelOpen(c) {
  const r = await c.ev(`(function(){var p=document.querySelector('.login-container');return !!(p&&p.getBoundingClientRect().width>10)})()`).catch(() => false)
  return r === true
}

// ------------------------------------------------------------------ Node 侧读接口（带 cookie）

function nodeHeaders(cookie) {
  return {
    cookie,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'content-type': 'application/json',
    origin: WEB_ORIGIN,
    referer: WEB_APP,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  }
}

async function apiGet(cookie, path) {
  const r = await fetch(WEB_ORIGIN + path, { headers: nodeHeaders(cookie), signal: AbortSignal.timeout(35000) })
  const t = await r.text()
  let j = null
  try { j = JSON.parse(t) } catch { /* 不是 JSON */ }
  return { status: r.status, json: j, text: t }
}

/**
 * 在**页面内**打可灵接口 —— 这是唯一可靠的路。
 *
 * 2026-11-27 实测（_wk/kling-probe2.json）：
 *   - Node 侧 fetch（带 cookie + 仿浏览器头）对 gen_progress 一律 401 `token value error`，
 *     对 account/info、balance 一律 200 但 body 是 `MID.S4B` 错误壳 —— 服务端要额外的签名头，
 *     这些头由页面自己的 JS 算出来，光有 cookie 补不出来。
 *   - 同一批接口在页面内 `fetch(..., {credentials:'include'})` 全部 200 且有真实数据。
 * 所以凡是「读任务状态/成品地址」，都必须走这个函数，不要再退回 apiGet。
 *
 * @param {object} c  connectPage 返回的连接对象
 * @param {string} path  以 / 开头的接口路径（可带 query）
 * @returns {Promise<{status:number, json:any, text:string}>}
 */
async function pageGet(c, path) {
  const raw = await c.ev(`(async function(){
    try {
      const res = await fetch(${JSON.stringify(path)}, { credentials: 'include' });
      const t = await res.text();
      return JSON.stringify({ s: res.status, t: t });
    } catch (e) { return JSON.stringify({ s: 0, t: '', e: String(e && e.message || e) }); }
  })()`)
  let d = null
  try { d = JSON.parse(raw) } catch { /* 页面返回异常 */ }
  const text = String(d?.t || '')
  let json = null
  try { json = JSON.parse(text) } catch { /* 不是 JSON */ }
  return { status: Number(d?.s) || 0, json, text, err: d?.e || '' }
}

// ------------------------------------------------------------------ 账号的网页会话文件

export function webSessionFile(home) { return join(home, 'web-session.json') }

export function loadWebSession(home) {
  try { return JSON.parse(readFileSync(webSessionFile(home), 'utf8')) } catch { return null }
}

export function saveWebSession(home, data) {
  mkdirSync(home, { recursive: true })
  writeFileSync(webSessionFile(home), JSON.stringify(data, null, 2), 'utf8')
  return data
}

export function hasWebSession(home) {
  return existsSync(webSessionFile(home))
}

// ------------------------------------------------------------------ 核心：出图 / 出视频

/**
 * 网页通道出图
 * @returns {{urls:string[], projectId:string, cost:number, account:object}}
 */
/**
 * 等生成器页面真正就绪（切号后必须调，否则填词/点击全落在即将被替换的 DOM 上）
 *
 * 实测（_wk/diag-init.txt，账号 kl-185193801）：
 *   applyWebSession 注入 cookie 后导航到 /app，**+5s 设计器就出现了**
 *   （trigger 155x32 @340,317，editor 735x96），但 **+25s 它又消失了**
 *   （bodyLen 1987 → 1747）—— 页面在做二次路由/数据加载，设计器被卸载重建。
 *   `applyWebSession` 只要读到 `localStorage.user.id` 就返回（1~3 秒），
 *   于是填词、切模式、点 Generate 全部作用在**马上要被丢弃的 DOM** 上：
 *   按钮读得到、点得着、但 Vue 组件已脱链，点了不发任何请求。
 *   → 这就是「不切号（wgen8）一次成功、切号后 submit=0」的唯一根因。
 *
 * 判据（三条同时成立，连续 3 次采样）：
 *   ① 设计器 trigger 可见（宽>20 高>10）
 *   ② 编辑框可见（宽>50 高>10）
 *   ③ body.innerText 长度与上次采样相同（页面不再重渲染）
 */
export async function waitDesignerReady(c, { timeoutMs = 90000, intervalMs = 3000, stableTimes = 3 } = {}) {
  const snap = `(function(){
    var t=document.querySelector('.designer-type-selector__trigger');
    var tb=t?t.getBoundingClientRect():null;
    var e=document.querySelector('div.tiptap.ProseMirror[contenteditable=true]');
    var eb=e?e.getBoundingClientRect():null;
    return JSON.stringify({
      tw: tb?Math.round(tb.width):0, th: tb?Math.round(tb.height):0,
      ew: eb?Math.round(eb.width):0, eh: eb?Math.round(eb.height):0,
      bl: (document.body.innerText||'').length
    })
  })()`
  const t0 = Date.now()
  let prevLen = -1
  let stable = 0
  while (Date.now() - t0 < timeoutMs) {
    const s = await Promise.race([c.ev(snap).catch(() => ''), sleep(8000).then(() => '')])
    if (s && String(s).startsWith('{')) {
      let o = null
      try { o = JSON.parse(s) } catch { o = null }
      if (o) {
        const designerOk = o.tw > 20 && o.th > 10 && o.ew > 50 && o.eh > 10
        if (designerOk && o.bl === prevLen) stable++
        else stable = designerOk ? 1 : 0
        prevLen = o.bl
        if (stable >= stableTimes) return { ok: true, waitedMs: Date.now() - t0, bodyLen: o.bl }
      }
    }
    await sleep(intervalMs)
  }
  return { ok: false, reason: `等生成器就绪超时（${Math.round((Date.now() - t0) / 1000)}s，最后 bodyLen=${prevLen}）` }
}

export async function submitImageViaWeb(account, opts = {}) {
  const {
    prompt, count = 4, resolution = '2k',
    signal, onProgress, timeoutMs = 900000,
  } = opts
  if (!prompt || !String(prompt).trim()) throw new Error('没有提示词')
  const port = await pickPort()
  const c = await connectPage(port)
  try {
    onProgress?.({ stage: '检查登录态', pct: 5 })
    // 踩过的坑：`c.url` 是 connectPage 时从 /json/list 拿的**静态快照**（url: () => page.url），
    // 页面自己路由后它不会更新。所以绝不能拿它判断「要不要导航」——
    // 之前就是这样在已登录的页面上又 navigate 一次，把 SPA 状态清掉，随后 readUser 读到 null，
    // 抛 auth_dead，然后 withRotation 换下一个号，78 个号全部被判死。
    // 正确做法：先轮询读登录态，读不到才导航一次，导航后再轮询。
    const pollUser = async (times, gapMs) => {
      let u = null
      for (let i = 0; i < times; i++) {
        u = await readUser(c)
        if (u?.id) return u
        await sleep(gapMs)
      }
      return u
    }
    let user = await pollUser(6, 1500)
    if (!user?.id) {
      onProgress?.({ stage: '页面没登录态，导航一次再读', pct: 6 })
      await c.raw('Page.navigate', { url: WEB_APP }).catch(() => {})
      await sleep(9000)
      user = await pollUser(10, 2000)
    }
    // 关键：必须确保浏览器当前登录的就是目标账号。
    // 之前只在「没登录」时才注入，导致点 kl-185199676 实际用的是浏览器里已登录的 kl-1，
    // 白扣了 1600 积分还把结果算到错的号上。
    const want = hasWebSession(account.home) ? loadWebSession(account.home) : null
    const wantUid = Number(want?.userId || 0)
    const curUid = Number(user?.id || 0)
    if (want && wantUid && curUid !== wantUid) {
      onProgress?.({ stage: `切换账号 ${curUid} -> ${wantUid}`, pct: 7 })
      const ap = await applyWebSession(account.home, { port })
      if (!ap.ok) throw Object.assign(new Error('网页会话注入失败：' + (ap.reason || '')), { code: 'auth_dead' })
      user = ap.user
    } else if ((!user?.id || user.id === 0) && hasWebSession(account.home)) {
      onProgress?.({ stage: '注入网页会话', pct: 7 })
      const ap = await applyWebSession(account.home, { port })
      if (!ap.ok) throw Object.assign(new Error('网页会话注入失败：' + (ap.reason || '')), { code: 'auth_dead' })
      user = ap.user
    }
    if (!user?.email || !user?.id) throw Object.assign(new Error('可灵网页未登录'), { code: 'auth_dead' })
    onProgress?.({ stage: `已登录 ${user.email} 余额=${user.bal}`, pct: 10 })

    // 铁律：切号/导航后页面会二次路由，设计器在 +5s 出现、+25s 又被卸载重建。
    // 不等就绪就填词/点击，全部落在即将被丢弃的 DOM 上（点了不发请求）。
    const ready = await waitDesignerReady(c)
    if (!ready.ok) throw new Error('生成器页面没就绪：' + (ready.reason || ''))
    onProgress?.({ stage: `生成器就绪（等 ${Math.round((ready.waitedMs || 0) / 1000)}s）`, pct: 12 })

    // 切到 Image Generation
    const switched = await ensureImageMode(c)
    if (!switched) throw new Error('切不到 Image Generation 模式')

    // 填 prompt（focus + 不点鼠标）。填之前先清遮挡：营销弹窗会抢焦点，
    // 导致 char 键盘事件全部进虚空（实测 innerText 只剩 "\n"）
    await dismissOverlays(c).catch(() => false)
    const typed = await c.typeIntoEditor('div.tiptap.ProseMirror[contenteditable=true]', String(prompt))
    if (!typed.ok) throw new Error('提示词没填进编辑框：' + (typed.reason || ''))
    onProgress?.({ stage: `提示词已填（${typed.via}，len=${typed.got}），等价格计算`, pct: 20 })

    // 点 Generate（内部会先等按钮出现积分前缀）
    const tSubmit = Date.now()
    const submitted = await clickGenerateAndCapture(c, { timeoutMs: 90000, analyzeMs: 60000, onProgress })
    if (!submitted.ok) throw new Error('提交失败：' + (submitted.reason || '没抓到 submit'))
    onProgress?.({ stage: '任务已提交 projectId=' + (submitted.projectId || '?'), pct: 35 })

    // 轮询**必须走页面内 fetch**（pageGet）。Node 侧 apiGet 对 gen_progress 一律 401
    // `token value error`（2026-11-27 实测，_wk/kling-probe2.json），服务端要页面 JS 自己算的
    // 签名头，光有 cookie 补不出来 —— 之前「任务提交成功但永远取不到图」就是这个原因。
    // sinceMs = 提交时刻：feeds 里混着该项目所有历史任务的作品，必须按时间挑出本次那一组
    const cookie = await c.cookieHeader()
    const urls = await pollFeeds(c, { projectId: submitted.projectId, sinceMs: tSubmit, expect: count, timeoutMs, onProgress, signal })
    if (!urls.length) throw new Error('生成完成但没拿到图片地址')
    onProgress?.({ stage: '完成', pct: 100 })
    const bal = await readBalance(cookie).catch(() => null)
    saveWebSession(account.home, { cookie, userId: user.id, email: user.email, name: user.name, balance: bal, at: Date.now() })
    return { urls, projectId: submitted.projectId || '', cost: submitted.cost || 0, account: { id: account.id, email: user.email } }
  } finally {
    c.close()
  }
}

/**
 * 把设计器切到 Image Generation，并且**必须落在标准生成器布局**上
 *
 * ★★ 实测决定性结论（2026-11-26）：**模式由「当前 project」决定，不由 URL query、不由 localStorage、
 *    不由下拉菜单决定。** 正确的三步序列（`_wk/diag-retry.mjs` 第 1 轮即成功）：
 *
 *      1) Page.navigate  https://kling.ai/app/image
 *         → 站点自己 302 到 `/app/creations/grid?taskId=new&project=<PID>`
 *           此时 `readMode() === 'Image Generation'`，但布局是 **grid 小设计器**
 *           （trigger 357,833 / 编辑框 555x88 / Generate 在 884,849）
 *      2) Page.navigate  https://kling.ai/app/image-generation
 *         → 再跳回 `/app`，`readMode()` 仍是 `Image Generation`，
 *           布局变成 **标准设计器**（trigger 340,317 / 编辑框 735x96 / Generate 在 1047,333）
 *
 *    ★ 两步都不能省：
 *      - 只做第 2 步 → project 没换，退回 Video Generation。
 *      - 只做第 1 步（或第 1 步成功就返回）→ 停在 grid 小设计器，模式虽对，
 *        但 Generate 按钮在 (884,849)，**点下去不发 /api/task/submit、余额不减**
 *        （wgen13 实测：12 次采样 submit=0 bal=1000 恒定）。
 *        而标准设计器的 (1047,333) 一次成功（wgen8 实测：扣 1600、4/4、48.4s）。
 *
 *    所以「切成功」的判据必须同时满足：模式是 Image Generation **且**编辑框宽 > 600（标准布局）。
 *
 * 之前所有点击路线全部失败，原因记在这里，别再重试：
 *   ✗ 点 `.designer-type-selector__trigger`（文字 417,333 或箭头 svg 477,333）→ `aria-expanded` 恒 false，
 *     下拉 popper 恒 `display:none`；trigger 上根本没有 click 监听器（click 后 class/aria 全不变）。
 *   ✗ hover / mouseenter / mouseover / mousemove 三路派发 → 不展开；鼠标真实移入还会让设计器整块卸载。
 *   ✗ contextmenu / focus+Enter / ArrowDown / Space → 全部无效（el-dropdown 是受控状态）。
 *   ✗ 强制 popper `display=block` 后点 item → 几何正确（206x233@324,357，5 项各 189x40）但点击不生效。
 *   ✗ `LI[0].click()`（唯一能触发 Vue 逻辑）→ 设计器被卸载且 URL 不变。
 *   ✗ `?type=image` query 参数 → 死参数，最终仍渲染 Video Generation。
 *   ✗ localStorage / cookie 里没有任何模式偏好键。
 *   ✗ 生产构建已剥离 `__vueParentComponent`，无法从 JS 侧调组件方法。
 *   ✗ 点首页工具卡片「Image Generation」(818,525) → 只跳路由不切模式。
 *   ✗ 只导航 `/app/image-generation`（不带 project 切换）→ 会被重定向回 `/app` 且仍是 Video。
 *   ✗ 从 `/app/creations/grid?taskId=new` 出发再进 `/app/image-generation` → 仍退回 Video。
 */
export async function ensureImageMode(c) {
  // 页面在切换/重载期间 evaluate 会挂死，所有 ev 都套超时
  const evT = (expr, ms = 12000) =>
    Promise.race([c.ev(expr).catch(() => ''), sleep(ms).then(() => '')])

  // 读当前模式：`.designer-type-selector__label` 在页面里**有两个节点**（一个 innerText 恒为空，
  // 一个才是真实模式名），`querySelector` 取到的常常是空的那个 —— 必须扫全部取第一个非空值
  const readMode = async () => {
    const s = await evT(`(function(){
      var ns=document.querySelectorAll('.designer-type-selector__label');
      for(var i=0;i<ns.length;i++){var x=(ns[i].innerText||'').trim();if(x)return x}
      var t=document.querySelector('.designer-type-selector__trigger');
      return t?(t.innerText||'').trim():''
    })()`)
    return String(s || '')
  }

  // 一次采样拿齐：trigger 是否可见、编辑框宽度、当前路径
  // ⚠ 判据必须看**可见性**（宽高），不能只看 DOM 存在：作品列表页里设计器 DOM 仍在（隐藏），
  //   `readMode()` 会读到 "Image Generation" 就误判「已在该模式」，编辑框不可见 → 填字全丢（len=0）。
  const probe = async () => {
    const s = await evT(`(function(){
      var t=document.querySelector('.designer-type-selector__trigger');
      var trig=0;
      if(t){var b=t.getBoundingClientRect();if(b.width>20&&b.height>10)trig=1}
      var eds=document.querySelectorAll('div.tiptap.ProseMirror[contenteditable=true]');
      var ew=0;
      for(var i=0;i<eds.length;i++){var r=eds[i].getBoundingClientRect();if(r.width>ew&&r.height>10)ew=Math.round(r.width)}
      return JSON.stringify({trig:trig,ew:ew,path:location.pathname})
    })()`)
    let o = { trig: 0, ew: 0, path: '' }
    try { if (s && String(s).startsWith('{')) o = JSON.parse(s) } catch (e) {}
    return o
  }

  // ★ 切成功的唯一判据：可见设计器 + 模式是 Image Generation + 编辑框宽 > 600（标准布局，非 grid 小设计器）
  const atImageStd = async () => {
    const p = await probe()
    if (!p.trig || p.ew <= 600) return false
    return /Image Generation/i.test(await readMode())
  }

  if (await atImageStd()) return true

  // ★★★ 2026-11-26 最终修正：用**类型选择下拉**切模式，别再靠导航。
  //
  //   历史踩坑（全部作废，都是同一批错误结论）：
  //     ✗ 两步法 `/app/image` → `/app/image-generation`：`/app/image` 现在 302 到
  //       `/app/creations/grid`（作品列表，ew=555 小 grid），再进 image-generation 必掉 Video。
  //     ✗ 「从站点根 `/` 出发直接导航 /app/image-generation 就能进 Image」—— 那是**偶然一次**，
  //       复测全落 Video。实测 `_wk/mprobe-m1.txt`：image-generation 落地后 mode 仍是 Video。
  //     ✗ 「下拉菜单打不开」——**假结论**。当时页面 target 已被冻死（CDP 连上后所有命令超时，
  //       `_wk/cping` 实测 Runtime/Network/Page.enable 各 25s 全超时）。重启 Edge 后同一下拉
  //       一次就开，见 `_wk/msel-s1.txt`：
  //         trigger `.designer-type-selector__trigger` @(340,317) w=155 → DOM click
  //         → 弹出 `el-dropdown-menu`，五项：Image Generation / Video Generation /
  //           Motion Control / Avatar / Agent
  //         → 点「Image Generation」→ `{"mode":"Image Generation","ew":735}` ★切换成功
  //
  //   → 正确做法：**在生成器页里点下拉选项**。这跟导航无关，跟 project-init / localStorage 也无关。
  //     只有在「当前不在生成器页（没有 trigger）」时才需要先导航到 /app 把设计器拉起来。

  /** 点类型下拉里的某一项；返回 true 表示点到了 */
  const pickMode = async (wantRe) => {
    const opened = await evT(`(function(){
      var t=document.querySelector('.designer-type-selector__trigger');
      if(!t)return 'no-trigger';
      t.click();
      return 'clicked'
    })()`)
    if (String(opened) !== 'clicked') return false
    await sleep(1200)
    const picked = await evT(`(function(){
      var want=${JSON.stringify(wantRe.source)};
      var re=new RegExp(want,'i');
      var ns=document.querySelectorAll('.el-dropdown-menu__item');
      for(var i=0;i<ns.length;i++){
        var tx=(ns[i].innerText||'').replace(/\\s+/g,' ').trim();
        var r=ns[i].getBoundingClientRect();
        if(r.width>20&&re.test(tx)){ns[i].click();return 'picked:'+tx}
      }
      return 'not-found'
    })()`)
    return /^picked:/.test(String(picked))
  }

  // 先试两次下拉（不需要任何导航）
  for (let i = 0; i < 2; i++) {
    if (await pickMode(/^Image Generation$/)) {
      for (let j = 0; j < 10; j++) {
        await sleep(1500)
        if (await atImageStd()) return true
      }
    }
    await sleep(1500)
  }

  // 不在生成器页（没有 trigger）→ 先导航到 /app 把设计器拉起来，再点下拉
  for (let round = 0; round < 2; round++) {
    await c.raw('Page.navigate', { url: 'https://kling.ai/app?_r=' + Date.now() }).catch(() => {})
    for (let i = 0; i < 16; i++) {
      await sleep(2500)
      const p = await probe()
      if (p.trig && p.ew > 50) break
    }
    if (await pickMode(/^Image Generation$/)) {
      for (let j = 0; j < 10; j++) {
        await sleep(1500)
        if (await atImageStd()) return true
      }
    }
  }

  // 兜底：导航 /app/image-generation 后立刻点下拉（导航本身进不去，但能把设计器拉起来）
  await c.raw('Page.navigate', { url: 'https://kling.ai/app/image-generation' }).catch(() => {})
  for (let i = 0; i < 14; i++) {
    await sleep(2500)
    const p = await probe()
    if (p.trig && p.ew > 50) break
  }
  if (await pickMode(/^Image Generation$/)) {
    for (let j = 0; j < 10; j++) {
      await sleep(1500)
      if (await atImageStd()) return true
    }
  }
  return false
}







/**
 * 关掉挡在生成器上的营销弹窗
 *
 * 实测：`kling.ai/app/creations/grid` 会弹 `el-dialog.kling-dialog-omni`
 * （"Unified Understanding & Generation Model / Subscribers: 8K Offer"），
 * 外面还有 `.el-overlay.el-modal-dialog` + `.el-overlay-dialog` 两层全屏遮罩
 * （1378x909，覆盖整个视口）。
 *
 * 致命点：**按钮 DOM 状态完全正常**（`16/Generate`、`disabled=false`、
 * `getBoundingClientRect()` 也对），但 `document.elementFromPoint(按钮中心)`
 * 返回的是 `DIV.el-overlay-dialog` —— 真实鼠标点击全落在遮罩上，
 * 表现为「点了没反应、不发 /api/task/submit、余额不变」。
 *
 * 关闭按钮（`.close.all-center` @ 882,252）点了无效，Escape 只让它进 `is-closing`
 * 然后复原。唯一可靠做法是把 overlay 从布局里摘掉（display:none）。
 * ⚠ 但 display:none 会破坏 Vue 状态，可能让 omni 分析卡死 —— 只当最后兜底。
 */
export async function dismissOverlays(c) {
  const evT = (expr, ms = 8000) =>
    Promise.race([c.ev(expr).catch(() => ''), sleep(ms).then(() => '')])

  // ★★ omni 营销弹窗（.kling-dialog-omni）必须 DOM click 它自己的 `.close` 才算真关掉。
  //   踩过的坑（2026-11-26，_wk/kmask6.log、kmask8.log）：
  //     · 它的关闭入口是 `<div class="close all-center">`，**不是** .el-dialog__headerbtn
  //       （那个选择器在 omni 里根本不存在 → 旧代码走 headerbtn 分支恒 nobtn）；
  //     · 用 Escape 只会让 getBoundingClientRect() 变 0x0，Vue 内部 isOpen 仍是 true；
  //     · style.display='none' / remove() 更不行 —— 点击能落到按钮上，但 handler 开头就 return。
  //   表现：一条 /api/task/submit 都不发、余额不动、没有任何报错（这就是 submit=0 的一半根因）。
  //   实测：DOM click `.close` → 弹窗 rect 0x0 → 再点 Generate → submit=1。
  const omni = await evT(`(function(){
    var d=document.querySelector('.kling-dialog-omni');
    if(!d) return 'gone';
    var r=d.getBoundingClientRect();
    if(r.width<10||r.height<10) return 'gone';
    var b=d.querySelector('.close');
    if(!b) return 'noclose';
    b.click();
    return 'clicked';
  })()`)
  if (String(omni) === 'clicked') {
    await sleep(2000)
    const still = await evT(`(function(){var d=document.querySelector('.kling-dialog-omni');if(!d)return 'gone';var r=d.getBoundingClientRect();return (r.width<10)?'gone':'still'})()`)
    if (String(still) !== 'gone') {
      await c.raw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
      await c.raw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
      await sleep(1800)
    }
  }

  // 先试正经关闭（不动 DOM，站点自己的状态才一致）
  const closer = await evT(`(function(){
    var sels=['.el-dialog__headerbtn','.el-dialog__close','[class*=dialog] [class*=close]','[class*=close-btn]'];
    for(var i=0;i<sels.length;i++){
      var ns=document.querySelectorAll(sels[i]);
      for(var j=0;j<ns.length;j++){
        var e=ns[j];var r=e.getBoundingClientRect();
        if(r.width<8||r.height<8)continue;
        var st=getComputedStyle(e);
        if(st.display==='none'||st.visibility==='hidden')continue;
        return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)})
      }
    }
    return ''
  })()`)
  if (closer && String(closer).startsWith('{')) {
    const o = JSON.parse(closer)
    await c.clickAt(o.x, o.y).catch(() => {})
    await sleep(1800)
    if (!(await overlayBlocking(c, evT))) return true
  }

  // Escape
  await c.raw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
  await c.raw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
  await sleep(1800)
  if (!(await overlayBlocking(c, evT))) return true

  // 兜底：把全屏 overlay 摘出布局。只为让点击落到真实按钮上。
  const n = await evT(`(function(){
    var n=0;
    var ovs=document.querySelectorAll('.el-overlay,.el-overlay-dialog,.el-modal-dialog');
    for(var i=0;i<ovs.length;i++){
      var e=ovs[i];var r=e.getBoundingClientRect();
      if(r.width<200||r.height<200)continue;
      e.style.display='none';n++
    }
    return n
  })()`)
  await sleep(1000)
  return Number(n) > 0 && !(await overlayBlocking(c, evT))
}

/** 按钮中心点上盖的是不是遮罩层 */
async function overlayBlocking(c, evT) {
  const r = await evT(`(function(){
    var bs=document.querySelectorAll('button');var tgt=null;
    for(var i=0;i<bs.length;i++){var t=(bs[i].innerText||'').trim();if(/Generate$/i.test(t)&&bs[i].getBoundingClientRect().width>=30){tgt=bs[i];break}}
    if(!tgt)return 'nobtn';
    var r=tgt.getBoundingClientRect();
    var e=document.elementFromPoint(Math.round(r.x+r.width/2),Math.round(r.y+r.height/2));
    if(!e)return 'null';
    var chain=[];var n=e;
    for(var i=0;i<5&&n;i++){chain.push(String(n.className||''));n=n.parentElement}
    var s=chain.join(' ');
    if(/el-overlay|el-modal-dialog/.test(s))return 'blocked';
    return tgt.contains(e)||/button-pay|generic-button/.test(s)?'clear':'other:'+s.slice(0,80)
  })()`)
  return String(r) === 'blocked'
}

/**
 * 读最近一次 /api/task/submit 的响应体
 *
 * 为什么需要它：submit 是 HTTP 200，`status:200, result:1, message:"Success"`，
 * 失败信息藏在 `error` 字段里。只看 HTTP 状态或 submit 请求数，会把
 * 「服务端拒绝」误判成「提交成功」，然后卡在 pollFeeds 拿不到图。
 */
async function readSubmitBody(c) {
  const rid = c?.netSeen?.submitReqId
  if (!rid) return ''
  const r = await c.raw('Network.getResponseBody', { requestId: rid }, 10000).catch(() => null)
  if (!r) return ''
  let body = String(r.body || '')
  if (r.base64Encoded) body = Buffer.from(body, 'base64').toString('utf8')
  return body
}

/**
 * 点 Generate 并等提交结果
 *
 * 实测四条铁律：
 *   ① **点之前必须先清遮挡**（见 dismissOverlays）。营销弹窗盖住按钮时，
 *      按钮 DOM 一切正常、坐标也对，但真实鼠标点全落在 `.el-overlay-dialog` 上，
 *      表现为「点了完全没反应、不发 task/submit、余额不变」—— 最难查的一种。
 *   ② **必须等 omni 分析跑完**。按钮 innerText 会从 `Generate`（宽 120）变成
 *      `16\nGenerate`（宽 134）—— 出现积分前缀 = 价格已算好。
 *      **但价格算好 ≠ 可以点。** 填词后前端会先发三条请求：
 *        POST /api/omni/intent-recognition
 *        POST /api/panel/resolve
 *        POST /api/task/price
 *      三条全部返回后，内部状态才从「分析中」切到「可提交」。
 *      早一秒点，前端静默 return：一条 submit 都不发、余额不变、也没有任何报错
 *      （这是最长一段时间的卡点，浪费了十几轮实验）。
 *      做法：等 `c.netSeen.intent && c.netSeen.panel && c.netSeen.price` 都 > 0 再多等 2s。
 *   ③ **服务端可能拒绝**。submit 会带 `?__NS_hxfalcon=` 签名发出、HTTP 200，
 *      但响应体里可能是
 *        `error.type = "AUTH.RUnauthorized"`
 *        `error.detail = "New tasks cannot be submitted temporarily ...
 *          non-member users cannot submit new tasks temporarily."`
 *      —— 高峰期非会员限流。这既不是我们参数错、也不是积分不足，
 *      只能等空闲时段重试。必须把响应体读出来判这个，否则会误报「超时」。
 *   ⑤ **坐标必须实时读**。填词后页面会切到 /app/creations/grid 布局，
 *      Generate 从 (1047,333) 移到 (1022,849)。硬编码坐标必然点空。
 *   ⑥ **只能用真实鼠标点一次**。forceClickAt 会同时发真实鼠标 + Pointer/Mouse 序列，
 *      按钮被双触发，反而作废价格。
 */
export async function clickGenerateAndCapture(c, { timeoutMs = 90000, analyzeMs = 30000, onProgress } = {}) {
  // 页面上有多个 innerText 以 Generate 结尾的按钮：设计器顶部那个（y≈333，真正的提交）
  // 和底部悬浮条那个（y≈849，点了没用）。必须选 y 最小的（最靠上的）那个，
  // 否则会点到假的：submit=0、余额不变、什么也不发生。
  const readBtn = `(function(){var bs=document.querySelectorAll('button');var o=[];for(var i=0;i<bs.length;i++){var t=(bs[i].innerText||'').trim();if(!/Generate$/i.test(t))continue;var r=bs[i].getBoundingClientRect();if(r.width<30||r.height<10)continue;if(r.y<0||r.y>window.innerHeight)continue;o.push({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),y0:Math.round(r.y),t:t.replace(/\\n/g,'/'),w:Math.round(r.width),dis:bs[i].disabled===true})}if(!o.length)return '';o.sort(function(a,b){return a.y0-b.y0});return JSON.stringify(o[0])})()`

  // ★★ 这里**不能**清遮挡。踩过的坑（2026-11-26，_wk/ag-kling-img7/img8/img9 连挂三次，
  //   而 _wk/klen1.log 里 115/400/700/1000/1400 五种长度 omni 全部 Δ=1/1/1 正常）：
  //   dismissOverlays 会点关闭按钮 / Escape / 把 `.el-overlay` 设 display:none —— 这些动作在
  //   **omni 分析还没启动时**执行，会把 Vue 里触发分析的路径打断，结果三条 omni 请求一条都不发，
  //   按钮永远停在 `16/Generate`（价格是上一次残留的），点击必然 submit=0。
  //   正确顺序：等价格 → 等 omni → **这时才**清遮挡（omni 弹窗是分析完才弹的）→ 点。
  onProgress?.({ stage: '开始等价格（先不清遮挡）', pct: 21 })

  // 等价格算出来（innerText 出现积分前缀 `16\nGenerate`）
  //   注意：页面上 "Analyzing prompt..." 是 loading 提示但可能永远不完成，
  //   不能拿它当等待条件（会把等待拖满 analyzeMs）。
  //   唯一可靠判据就是按钮文字里出现数字。
  let b = null
  const deadline = Date.now() + analyzeMs
  let tries = 0
  while (Date.now() < deadline) {
    tries++
    const s = await c.ev(readBtn).catch(() => '')
    if (s && String(s).startsWith('{')) {
      const o = JSON.parse(s)
      onProgress?.({ stage: `等价格 ${tries} btn=${o.t}`, pct: 22 })
      if (/\d/.test(o.t)) { b = o; break }
      b = o
    } else {
      onProgress?.({ stage: `等价格 ${tries} 没找到按钮`, pct: 22 })
    }
    await sleep(3000)
  }
  if (!b) return { ok: false, reason: '找不到 Generate 按钮' }
  if (b.dis) return { ok: false, reason: 'Generate 按钮禁用：' + b.t }

  // ★等 omni 三请求全部返回。价格出现数字 ≠ 可以点。
  //   填词后前端依次发 intent-recognition / panel/resolve / task/price，
  //   三条都回来之前点按钮会被静默丢弃（submit=0、余额不变、无报错）。
  if (c.netSeen) {
    const omniDeadline = Date.now() + 45000
    let n = 0
    let retriggered = false
    while (Date.now() < omniDeadline) {
      if (c.netSeen.intent > 0 && c.netSeen.panel > 0 && c.netSeen.price > 0) break
      n++
      // ★ omni 全 0 = 前端根本没开始分析。实测（_wk/ag-kling-img8.log）：
      //   1396 字的系统前缀 + 画面描述用 execCommand 一次灌进 ProseMirror 时，
      //   DOM 里有字（读回 len 对得上），但 Vue 的 v-model 没收到 input 事件，
      //   omni 三请求一条都不发；此时点击一定 submit=0（前端认为没提示词）。
      //   兜底：主动派发一次 input 事件把 Vue 叫醒。只做一次，避免抖动。
      if (!retriggered && n >= 8) {
        retriggered = true
        const woke = await c.ev(`(function(){
          var eds=document.querySelectorAll('div.tiptap.ProseMirror[contenteditable=true]');
          var n=0;
          for(var i=0;i<eds.length;i++){
            var r=eds[i].getBoundingClientRect();
            if(r.width<300||r.height<10)continue;
            try{ eds[i].dispatchEvent(new InputEvent('input',{bubbles:true,cancelable:true})) }catch(e){}
            try{ eds[i].dispatchEvent(new Event('change',{bubbles:true})) }catch(e){}
            n++;
          }
          return n;
        })()`).catch(() => 0)
        onProgress?.({ stage: `omni 未启动，派发 input 事件唤醒（${woke} 个编辑器）`, pct: 22 })
      }
      if (n % 4 === 1) onProgress?.({ stage: `等 omni 分析 intent=${c.netSeen.intent} panel=${c.netSeen.panel} price=${c.netSeen.price}`, pct: 22 })
      await sleep(2000)
    }
    onProgress?.({ stage: `omni 就绪 intent=${c.netSeen.intent} panel=${c.netSeen.panel} price=${c.netSeen.price}`, pct: 23 })
    // 再留一点余量让内部状态落定
    await sleep(2000)
  }

  // ★★ 点击前必须清遮挡 —— 这是 submit=0 的另一半根因（2026-11-26，_wk/ag-kling-img7/imgA）。
  //   omni 营销弹窗是 **omni 分析跑完之后才弹出来** 的。等 omni 就绪时它刚好盖上来：
  //   · 命中链可能仍是 BUTTON（弹窗不压在按钮上），但 Vue 里弹窗 isOpen=true，
  //     Generate 的 handler 开头就 return —— 表现为 submit=0、余额不动、按钮文字不变；
  //   · 也可能直接盖住按钮（kmask2 实测 hitCls = membership-plan__header）。
  //   所以这里**无条件**先关一次 omni 自己的 `.close`，再按命中链决定要不要继续清。
  //   实测（_wk/kmask8.log）：等 omni → DOM click `.close` → 弹窗 0x0 → 点 → submit=1。
  let omniClosed = 'none'
  {
    const r = await c.ev(`(function(){
      var d=document.querySelector('.kling-dialog-omni');
      if(!d) return 'gone';
      var rr=d.getBoundingClientRect();
      if(rr.width<10||rr.height<10) return 'gone';
      var b=d.querySelector('.close');
      if(!b) return 'noclose';
      b.click();
      return 'clicked';
    })()`).catch(() => 'ERR')
    omniClosed = String(r)
    await sleep(1800)
    const st = String(await c.ev(`(function(){var d=document.querySelector('.kling-dialog-omni');if(!d)return 'gone';var r=d.getBoundingClientRect();return (r.width<10)?'gone':('still:'+Math.round(r.width)+'x'+Math.round(r.height))})()`).catch(() => 'ERR'))
    onProgress?.({ stage: `点前关 omni → ${omniClosed}，现在 ${st}`, pct: 24 })
    if (st !== 'gone') {
      await dismissOverlays(c).catch(() => false)
      await sleep(1200)
    }
  }

  let hit = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const again = await c.ev(readBtn).catch(() => '')
    if (again && String(again).startsWith('{')) b = JSON.parse(again)
    const chain = String(await c.ev(`(function(){var e=document.elementFromPoint(${b.x},${b.y});var o=[];var n=e;for(var i=0;i<5&&n;i++){o.push(n.tagName+(n.className?('.'+String(n.className).split(' ')[0]):''));n=n.parentElement}return o.join(' < ')})()`).catch(() => '')).toString()
    hit = chain
    if (/BUTTON/i.test(chain)) break
    onProgress?.({ stage: `按钮被遮挡（${attempt + 1}/3）命中=${chain.slice(0, 80)}，再清一次`, pct: 24 })
    await dismissOverlays(c).catch(() => false)
    await sleep(1500)
  }
  // 最后一次机会：坐标可能因为弹窗收起而位移，重读
  const fresh = await c.ev(readBtn).catch(() => '')
  if (fresh && String(fresh).startsWith('{')) b = JSON.parse(fresh)
  onProgress?.({ stage: `准备点击 btn=${b.t} @(${b.x},${b.y}) 命中=${String(hit).slice(0, 60)}`, pct: 24 })

  const before = c.netSeen ? Number(c.netSeen.submit) : 0

  // ★必须在点击之前记余额基线。
  // 踩过的坑：把基线放在「点击后第一次采样」里记 —— 那时余额已经扣完了，
  // balBefore 读到的是扣款后的值，balDropped 永远 false，明明提交成功却判超时失败。
  const balBefore = Number(await c.ev(`(function(){try{var j=JSON.parse(localStorage.getItem('user')||'null');return (j&&typeof j.totalBalance==='number')?j.totalBalance:-1}catch(e){return -1}})()`).catch(() => -1))
  onProgress?.({ stage: `点击前余额=${balBefore}`, pct: 23 })

  // 真实鼠标点一次
  await c.clickAt(b.x, b.y)
  onProgress?.({ stage: '已点 Generate，等提交回执', pct: 28 })
  await sleep(1500)

  // ★★ 关键补丁（2026-11-26，`_wk/vtype-t1.txt` 实测）：
  //   这一版页面上**真实鼠标点击不会进 handler**（点完连 toast 都没有、submit 恒 0），
  //   而 DOM `button.click()` 一次就 submitΔ=1 + toast "Task submitted. Generation in progress."。
  //   所以：真实点击后 1.5s 内没看到 submit，就补 DOM click。
  //   ★ 但 DOM click 也不是 100% 见效（`_wk/vid3.log`：换号后连补点击都没发出 submit）——
  //     前端会把按钮短暂置为 pending（disabled / pointer-events:none），此时 click 会被吞掉。
  //     所以做成 3 轮重试：每轮先等按钮恢复可点，再 DOM click，再等 2.5s 看 submit。
  for (let retry = 0; retry < 3 && !(c.netSeen && Number(c.netSeen.submit) > before); retry++) {
    if (retry > 0) { await sleep(2500); onProgress?.({ stage: `补点击 ${retry + 1}/3`, pct: 28 }) }
    const domClick = await c.ev(`(function(){
      var bs=document.querySelectorAll('button');
      for(var i=0;i<bs.length;i++){
        var b=bs[i];
        var t=(b.innerText||'').replace(/\\s+/g,' ').trim();
        if(!/Generate$/i.test(t)||b.getBoundingClientRect().width<30)continue;
        if(b.disabled){continue}
        if(getComputedStyle(b).pointerEvents==='none'){continue}
        b.click();
        try{
          var r=b.getBoundingClientRect();
          var o={bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2,view:window};
          b.dispatchEvent(new PointerEvent('pointerdown',o));
          b.dispatchEvent(new MouseEvent('mousedown',o));
          b.dispatchEvent(new PointerEvent('pointerup',o));
          b.dispatchEvent(new MouseEvent('mouseup',o));
          b.dispatchEvent(new MouseEvent('click',o));
        }catch(e){}
        return 'clicked';
      }
      return 'nf'})()`).catch(() => '')
    onProgress?.({ stage: `真实点击无回执，补 DOM click(${retry + 1}/3) = ${domClick}`, pct: 28 })
    await sleep(2500)
  }

  let cost = 0, projectId = ''
  for (let i = 0; i < Math.ceil(timeoutMs / 2500); i++) {
    await sleep(2500)
    const st = await c.ev(`(function(){
      var toasts=[].slice.call(document.querySelectorAll('.el-message,.el-notification,[class*=toast]')).map(function(e){return (e.innerText||'').trim()}).filter(Boolean).slice(0,6);
      var m=(location.href||'').match(/project=(\\d+)/);
      var u=-1;try{var j=JSON.parse(localStorage.getItem('user')||'null');if(j&&typeof j.totalBalance==='number')u=j.totalBalance}catch(e){}
      var g='';var bs=document.querySelectorAll('button');for(var k=0;k<bs.length;k++){var t=(bs[k].innerText||'').trim();if(/Generate$/i.test(t)&&bs[k].getBoundingClientRect().width>=30){g=t.replace(/\\n/g,'/');break}}
      return JSON.stringify({toasts:toasts,pid:m?m[1]:'',bal:u,gen:g});
    })()`).catch(() => '')
    if (!st) { onProgress?.({ stage: `提交观察 ${i + 1} evaluate 无响应`, pct: 29 }); continue }
    let o; try { o = JSON.parse(st) } catch { continue }
    o.n = c.netSeen ? Number(c.netSeen.submit) : 0
    if (o.pid) projectId = o.pid
    const tShow = (o.toasts || []).join(' | ').slice(0, 90)
    onProgress?.({ stage: `提交观察 ${i + 1} submit=${o.n} bal=${o.bal} btn=${o.gen}${tShow ? ' toast=' + tShow : ''}`, pct: 29 })

    const joined = (o.toasts || []).join(' | ')
    const m = joined.match(/(\d+)\s*(?:credits?|points?)/i)
    if (m) cost = Number(m[1])

    // 成功判据必须是「硬信号」：submit 请求数增加，或余额被扣。
    // 不能只看 toast —— 页面上会残留上一次的 "Task submitted" 提示，
    // 实测会误判成功（余额没变、submit=0，结果拿不到图）。
    const submitHit = Number(o.n) > Number(before)
    // ★★ 2026-11-28 修：`o.bal === 0` 必须排除。点击后页面会重新拉一次用户信息，
    //   期间 localStorage.user.totalBalance 会短暂变成 0（读到的是「还没填」而不是「扣光了」）。
    //   旧写法 `balBefore >= 0 && o.bal >= 0 && o.bal < balBefore` 把 6600 → 0 当成扣款成功，
    //   于是带着空 projectId 去轮询 feeds，白等 10 分钟拿到空数组，报「生成完成但没拿到图片地址」，
    //   再降级 CLI（本机没有 ACCESS_TOKEN）—— 真原因（一个 submit 都没发出）被彻底掩盖。
    //   实测证据：_wk/logs/t-kling-zhang-showcase.log 里 `点击前余额=6600` → `提交观察 1 submit=0 bal=0`
    //   → 下一行就 `任务已提交 projectId=?`，而 netSeen.submit 全程 0。
    const balDropped = balBefore > 0 && Number(o.bal) > 0 && Number(o.bal) < balBefore

    // ★★ 2026-11-26 修的真 bug：原来这里是 `if (submitHit || balDropped) return {ok:true}` ——
    //   **先 return 成功，下面「读响应体判拒绝」的分支永远走不到**。
    //   实测后果（_wk/vid2.log）：视频提交被平台限流时，submit 请求照样发出（submit=1），
    //   响应体是 `{"status":200,...,"data":{"task":null,"works":[],"status":54},
    //   "error":{"type":"AUTH.RUnauthorized","detail":"...non-member users cannot submit
    //   new tasks temporarily..."}}` —— 前端把它当失败、不发任何 projectId，
    //   而我们这边立刻判「已提交 projectId=?」，然后死等 gen_progress 到超时。
    //   正确顺序：submit 发出后**先读响应体**，确认真的拿到 task/projectId 才算成功。
    if (submitHit) {
      const body = await readSubmitBody(c).catch(() => '')
      // ★★ 2026-11-28：把响应体打出来。实测 `submit=1 bal=6600 projectId=?` 卡死时，
      //   完全看不到服务端说了什么 —— 只能靠这段日志判断是「限流」「积分」「登录」还是真提交了。
      onProgress?.({ stage: 'submit 响应体 ' + (body ? body.slice(0, 300) : '(空/取不到)'), pct: 34 })
      // projectId 可能只在响应体里（页面 URL 不会变成 ?project=xxx）。
      // 顺序：data.projectId → data.task.projectId → data.task.id → data.taskId
      if (!projectId && body) {
        const pm =
          (body.match(/"projectId"\s*:\s*"?(\d+)/) || [])[1] ||
          (body.match(/"taskId"\s*:\s*"?(\d+)/) || [])[1] ||
          (body.match(/"id"\s*:\s*"?(\d{6,})/) || [])[1] ||
          ''
        if (pm) {
          projectId = pm
          onProgress?.({ stage: '从响应体取到 projectId=' + pm, pct: 34 })
        }
      }
      if (body) {
        const errType = (body.match(/"type"\s*:\s*"([^"]+)"/) || [])[1] || ''
        const errDetail = (body.match(/"detail"\s*:\s*"([^"]*)"/) || [])[1] || ''
        const errBrief = (body.match(/"brief"\s*:\s*"([^"]*)"/) || [])[1] || ''
        const msg = [errBrief, errDetail].filter(Boolean).join(' / ') || body.slice(0, 300)

        // 有没有真的拿到任务？成功响应里 data.task 非空，或 data.works 非空。
        const hasTask = /"task"\s*:\s*\{/.test(body) || /"works"\s*:\s*\[\s*\{/.test(body)
        const isError = !!errType || /"task"\s*:\s*null/.test(body)

        if (isError && !hasTask) {
          if (/temporarily|very busy|non-member|off-peak|not available|rate limit/i.test(msg + errType)) {
            throw Object.assign(new Error('可灵服务端拒绝提交（高峰期非会员限流）：' + msg), { code: 'busy' })
          }
          if (/AUTH\.|Unauthorized|forbidden|token|login/i.test(errType + msg)) {
            throw Object.assign(new Error('可灵服务端拒绝（登录态/权限）：' + errType + ' ' + msg), { code: 'auth_dead' })
          }
          if (/insufficient|balance|point/i.test(msg)) {
            throw Object.assign(new Error('可灵服务端拒绝（积分）：' + msg), { code: 'exhausted' })
          }
          throw Object.assign(new Error('可灵服务端拒绝提交：' + errType + ' ' + msg), { code: 'submit_rejected' })
        }
      }
      return { ok: true, projectId, cost, toasts: o.toasts }
    }

    // 余额掉了但没抓到 submit 请求（罕见：请求在 attach 前就发出）—— 只有**拿到 projectId** 才能按成功算，
    // 因为后面 pollFeeds 必须靠 projectId 取图；没有 projectId 的「成功」等于空转 10 分钟再报一个假原因。
    if (balDropped && projectId) return { ok: true, projectId, cost, toasts: o.toasts }

    // ★★ 2026-11-28 新增：余额被读成 0（点击前还是正数）= 页面把用户信息刷空了，会话已失效。
    //   实测（_wk/logs/t-kling-zhang-showcase.log）：`点击前余额=6600` → 3 轮补点击后
    //   `提交观察 1 submit=0 bal=0`，全程没有一条 /api/task/submit。这不是扣款，是登录态掉了。
    if (i >= 2 && balBefore > 0 && Number(o.bal) === 0 && !submitHit) {
      throw Object.assign(new Error('可灵网页会话已失效（余额从 ' + balBefore + ' 被读成 0，一个 submit 都没发出）'), { code: 'auth_dead' })
    }

    if (/insufficient|not enough|top up/i.test(joined)) throw Object.assign(new Error('可灵网页积分不足：' + joined), { code: 'exhausted' })
    if (/busy|try again later|暂时无法|系统繁忙/i.test(joined)) throw Object.assign(new Error('可灵系统繁忙（节点风控，换节点重试）：' + joined), { code: 'busy' })
    // ★ 实测 2026-11-26：平台弹的文案是 `Please add an image or prompt.`（见 _wk/vwhy-w1.txt），
    //   不是 'Please enter content'。旧正则漏了它，导致「提示词没被识别」被误报成「超时」。
    if (/please enter content|enter content|add an image or prompt/i.test(joined)) {
      throw Object.assign(new Error('提示词没被前端识别（填词方式无效）：' + joined), { code: 'no_prompt' })
    }
    // ★★ 2026-11-28 新增：**点下去一个 submit 都没发**，而页面在弹登录/验证码。
    //   实测证据（_wk/logs/t-kling-diag.log）：snap 里 Generate 按钮 visible/可点，
    //   click 命中 button[49] @(1047,329)，8 秒后 submitDelta=0，只发出两条 /api/task/price，
    //   toast 是「Verification code sent」×3 —— 说明会话已失效、站点弹出登录框把点击吃掉了。
    //   旧代码这时会一路走到「生成完成但没拿到图片地址」再降级 CLI，把真因盖成 ACCESS_TOKEN 缺失。
    if (i >= 4 && !submitHit) {
      const loginish = /verification code|sign in|log in|login|verify|验证码|登录/i.test(joined)
      if (loginish) {
        throw Object.assign(new Error('可灵网页会话已失效（点 Generate 弹出登录/验证码，一个 submit 都没发出）：' + joined.slice(0, 120)), { code: 'auth_dead' })
      }
    }

    // ★★ 2026-11-28 新增：点击前余额就是 0，点了几轮仍无 submit —— 这个号今天的免费额度已经用掉了。
    //   实测（_wk/shots/kling-sess.json）：会话能注入成功、设计器就绪、编辑框能写字，
    //   但 web-session 里 balance=0 的号点 Generate 什么都不发（页面没有可用积分，按钮静默无效）。
    //   这种情况必须按「今日已用」换下一个号，不能当普通失败反复重试。
    if (i >= 3 && !submitHit && !(balBefore > 0)) {
      throw Object.assign(new Error('可灵网页余额为 0（这个号今天的免费额度已经用掉）'), { code: 'exhausted' })
    }
  }
  return { ok: false, reason: '等不到提交结果（超时：既没有 /api/task/submit，余额也没扣）' }
}

/**
 * Node 侧轮询 gen_progress + feeds，返回图片 URL 列表。必须带 projectId。
 *
 * ★铁律：**完成判据只能用 feeds，不能用 gen_progress 的 bar**。
 *   实测 bar 会随阶段变化：`0/4` → `0/1` → `0/0`（total 自己会变），
 *   永远凑不出 `finished + failed >= total`，拿它当终止条件必然卡死到超时
 *   —— 而那时图片其实早就生成好了。
 *   正确做法：每一轮同时查 gen_progress（只为显示进度）和 feeds；
 *   feeds 里出现 `createTime >= sinceMs - 5000` 的组、且组里有 `status===99`
 *   的 works，就立刻返回 —— 图片已经可下载了。
 */
async function pollFeeds(c, { projectId, sinceMs = 0, timeoutMs = 600000, expect = 0, kind = 'image', onProgress, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  const q = projectId ? '?projectId=' + encodeURIComponent(projectId) : ''
  const isVideo = kind === 'video'
  let lastBar = ''
  let lastStage = ''
  let got = []
  // 视频的观察结论（2026-11-26 实测）：提交后 works 长时间停在 status=5、resource 为空，
  // 大约 45 分钟后才跳到 status=99 并给出 resource.resource（mp4 直链）+ cover.resource。
  // 所以视频必须给足等待时间（默认 30 分钟远远不够），且不能把 status=5 当失败。

  const collect = (groups) => {
    let best = null
    for (const g of groups) {
      if (!best || Number(g.createTime || 0) > Number(best.createTime || 0)) best = g
    }
    if (!best) return null
    // 本次任务的判据：组的 createTime 不早于提交时刻（留 5s 余量给时钟误差）
    if (sinceMs && Number(best.createTime || 0) < sinceMs - 5000) return null
    const urls = []
    for (const w of (best.works || [])) {
      if (Number(w.status) !== 99) continue
      const u = w?.resource?.resource || ''
      if (u && !urls.includes(u)) urls.push(u)
    }
    return urls.length ? urls : null
  }

  // 视频的失败判据：works 明确给出失败状态码，或 message 里带失败文案
  const videoFailed = (groups) => {
    let best = null
    for (const g of groups) {
      if (!best || Number(g.createTime || 0) > Number(best.createTime || 0)) best = g
    }
    if (!best) return ''
    for (const w of (best.works || [])) {
      const st = Number(w.status)
      // 99=成功；5=生成中；其余非 0 的码按失败处理（实测未见过，保守起见只认明确失败码 4/6/7/8/9）
      if ([4, 6, 7, 8, 9].includes(st)) return 'works.status=' + st + ' ' + (w.message || '')
      if (w.message && /fail|error|violat|reject|失败/i.test(w.message)) return 'message=' + w.message
    }
    return ''
  }

  while (Date.now() < deadline) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'no_retry' })

    // ① feeds 优先（唯一的完成判据）。走页面内 fetch —— Node 侧 apiGet 拿不到数据。
    const f = await pageGet(c, '/api/creation/v4/projects-assets/feeds' + q).catch(() => null)
    const groups = f?.json?.data?.listGroup || []
    const urls = collect(groups)
    if (urls) {
      // 图会陆续出：可能先回来 1 张，再回来其余。凑够 expect 才算完，
      // 否则继续等（但已拿到的先留着，超时就返回已拿到的）。
      if (urls.length > got.length) {
        got = urls
        onProgress?.({ stage: `已出 ${got.length}${expect ? '/' + expect : ''} ${isVideo ? '个视频' : '张'}`, pct: 80 })
      }
      if (!expect || got.length >= expect) {
        onProgress?.({ stage: `拿到 ${got.length} ${isVideo ? '个视频' : '张图'}`, pct: 92 })
        return got
      }
    }
    if (isVideo) {
      const bad = videoFailed(groups)
      if (bad) throw new Error('可灵视频生成失败：' + bad)
    }

    // ② gen_progress 只用来显示进度，不参与判断（同样走页面内 fetch）
    const p = await pageGet(c, '/api/creation/v4/gen_progress' + q).catch(() => null)
    const bar = p?.json?.data?.bar
    if (bar) {
      const s = `${bar.finished}/${bar.total} failed=${bar.failed}`
      if (s !== lastBar) {
        lastBar = s
        const pct = bar.total ? 35 + Math.round((Math.min(bar.finished, bar.total) / bar.total) * 50) : 45
        onProgress?.({ stage: '生成 ' + s, pct })
      }
      // 明确的失败信号才中止：有失败、且一张都没成功
      if (bar.failed > 0 && bar.finished === 0 && bar.total > 0) {
        throw new Error('可灵生成失败（failed=' + bar.failed + '/' + bar.total + '）')
      }
    } else if (lastStage !== '等生成') {
      lastStage = '等生成'
      onProgress?.({ stage: isVideo ? '等视频生成（平台侧排队中）' : '等生成（gen_progress 暂无数据）', pct: 40 })
    }

    // 视频排队时间很长（实测 ~45 分钟），别用 8s 打接口，改成 20s
    await sleep(isVideo ? 20000 : 8000)
  }

  // 超时前再抓一次（有时最后一轮刚好出结果）
  const f = await pageGet(c, '/api/creation/v4/projects-assets/feeds' + q).catch(() => null)
  const last = collect(f?.json?.data?.listGroup || [])
  if (last && last.length > got.length) got = last
  if (got.length) onProgress?.({ stage: `超时但已拿到 ${got.length} ${isVideo ? '个视频' : '张'}`, pct: 92 })
  return got
}

/** 读网页积分余额（这个接口 Node 侧会 500，只能退回去读 localStorage 缓存） */
async function readBalance(cookie) {
  const r = await apiGet(cookie, '/api/account/pointAndTicket').catch(() => null)
  if (r?.json?.status === 200 && r.json.data) return r.json.data
  return null
}

/** 探测一个账号目录的网页登录态（refreshStatus 用） */
export async function probeWebAccount(home) {
  const sess = loadWebSession(home)
  if (!sess?.cookie) return { loggedIn: false, reason: 'no-web-session' }
  // 用一个便宜的读接口验 cookie 是否还活
  const p = await apiGet(sess.cookie, '/api/creation/v4/gen_progress').catch(() => null)
  const ok = p?.status === 200 && p?.json?.status === 200
  return { loggedIn: ok, email: sess.email || '', userId: sess.userId || '', balance: sess.balance ?? null, checkedAt: Date.now() }
}

/** 从当前浏览器页面导出 cookie 并存进账号目录（网页登录成功后调用） */
export async function captureWebSession(home) {
  const port = await pickPort()
  const c = await connectPage(port)
  try {
    const user = await readUser(c)
    if (!user?.email) throw new Error('当前浏览器页面没有可灵登录')
    const all = await c.raw('Network.getAllCookies').catch(() => null)
    const list = (all?.cookies || []).filter((x) => /kling/i.test(x.domain))
    if (!list.length) throw new Error('导出的 cookie 是空的')
    const cookie = list.map((x) => `${x.name}=${x.value}`).join('; ')
    return saveWebSession(home, { cookie, cookies: list, userId: user.id, email: user.email, name: user.name, balance: user.bal ?? null, at: Date.now() })
  } finally { c.close() }
}

/**
 * 把账号目录里的 web-session 注入浏览器并验证登录态恢复
 *
 * 实测：5 个 kling cookie 全量 setCookie（含 httpOnly passToken）→ 重载
 * → 侧边栏变回用户名、localStorage.user 恢复、积分仍在。
 * 所以出图前不必走邮箱验证码登录。
 * @returns {{ok:boolean, user?:object, reason?:string}}
 */
export async function applyWebSession(home, { port } = {}) {
  const sess = loadWebSession(home)
  if (!sess) return { ok: false, reason: 'no-web-session' }
  const list = Array.isArray(sess.cookies) && sess.cookies.length
    ? sess.cookies
    : String(sess.cookie || '').split(';').map((s) => {
      const i = s.indexOf('=')
      return i > 0 ? { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), domain: '.kling.ai', path: '/' } : null
    }).filter(Boolean)
  if (!list.length) return { ok: false, reason: 'empty-cookie' }

  const p = port || await pickPort()
  const c = await connectPage(p)
  try {
    // 先清干净，避免旧 cookie 混进来
    await c.raw('Network.enable').catch(() => {})
    await c.raw('Network.clearBrowserCookies').catch(() => {})
    await c.ev(`(function(){try{localStorage.clear();sessionStorage.clear();return 'ok'}catch(e){return 'err'}})()`).catch(() => {})
    // ★ 只能清 local_storage。踩过的坑：清 'all' 会把 cache_storage / service_workers /
    //   indexeddb 一起清掉，SPA 的预缓存全废 —— `/app/image` 从此永远停在 bodyLen=24 的空白页，
    //   任何导航都拉不起设计器（_wk/kreset.mjs 那次就是这样把浏览器弄坏的，只能重启 Edge）。
    await c.raw('Storage.clearDataForOrigin', { origin: WEB_ORIGIN, storageTypes: 'local_storage' }).catch(() => {})

    let n = 0
    for (const k of list) {
      const par = { name: k.name, value: k.value, domain: k.domain || '.kling.ai', path: k.path || '/', secure: k.secure !== false }
      if (k.httpOnly) par.httpOnly = true
      if (k.sameSite && k.sameSite !== 'unspecified') par.sameSite = k.sameSite
      if (typeof k.expires === 'number' && k.expires > 0) par.expires = k.expires
      try { await c.raw('Network.setCookie', par); n++ } catch { /* 单条失败不致命 */ }
    }
    await c.raw('Page.navigate', { url: WEB_APP + '?_r=' + Date.now() }).catch(() => {})
    let user = null
    for (let i = 0; i < 40; i++) {
      await sleep(1000)
      user = await readUser(c).catch(() => null)
      if (user?.id) break
    }
    if (user?.id) return { ok: true, user, injected: n }
    return { ok: false, reason: 'cookie 注入后仍未登录（可能已过期）', injected: n }
  } finally { c.close() }
}

/**
 * 网页端出视频（文生视频 / 图生视频）
 *
 * ★ 2026-11-26 实测依据：
 *   · 视频模式是**默认模式**，`/app/video-generation` 落地后 mode 恒为 `Video Generation`
 *     （图片模式才需要点下拉切，见 ensureImageMode）。
 *   · `_wk/vtype-t1.txt` 证明视频模式提交链路是通的：填词 → 等 omni → 关 omni →
 *     DOM click Generate → `submitΔ=1` + toast `Task submitted. Generation in progress.`
 *   · 视频页有首帧上传入口：`input.el-upload__input[accept=".jpg,.jpeg,.png,.mp4,.mov"]`
 *     （两个：multiple=true 与 multiple=false），首帧槽 `dock-skeleton__upload` @(340,205) 56x56。
 *   · 模型选择器文案 `Kling 4.0`（`.model-type-select.designer-common-select-trig`）。
 *
 * 失败码与出图共用：busy / auth_dead / exhausted / submit_rejected / no_prompt
 */
export async function submitVideoViaWeb(account, opts = {}) {
  const {
    prompt,
    imageFile = '',          // 首帧图绝对路径（给了就走图生视频）
    duration = 5,
    aspectRatio = '9:16',
    signal, onProgress,
    timeoutMs = 4200000,     // 视频排队实测约 45 分钟（提交 11:26 → 出片 12:12），给 70 分钟
  } = opts
  if (!prompt || !String(prompt).trim()) throw new Error('没有提示词')
  if (imageFile && !existsSync(imageFile)) throw new Error('首帧图不存在：' + imageFile)

  const port = await pickPort()
  const c = await connectPage(port)
  try {
    onProgress?.({ stage: '检查登录态', pct: 3 })
    if (!/kling\.ai\/app/.test(String(c.url() || ''))) {
      await c.raw('Page.navigate', { url: WEB_APP }).catch(() => {})
      await sleep(9000)
    }
    let user = await readUser(c)
    const want = hasWebSession(account.home) ? loadWebSession(account.home) : null
    const wantUid = Number(want?.userId || 0)
    const curUid = Number(user?.id || 0)
    if (want && wantUid && curUid !== wantUid) {
      onProgress?.({ stage: `切换账号 ${curUid} -> ${wantUid}`, pct: 5 })
      const ap = await applyWebSession(account.home, { port })
      if (!ap.ok) throw Object.assign(new Error('网页会话注入失败：' + (ap.reason || '')), { code: 'auth_dead' })
      user = ap.user
    } else if ((!user?.id || user.id === 0) && hasWebSession(account.home)) {
      onProgress?.({ stage: '注入网页会话', pct: 5 })
      const ap = await applyWebSession(account.home, { port })
      if (!ap.ok) throw Object.assign(new Error('网页会话注入失败：' + (ap.reason || '')), { code: 'auth_dead' })
      user = ap.user
    }
    if (!user?.email || !user?.id) throw Object.assign(new Error('可灵网页未登录'), { code: 'auth_dead' })
    onProgress?.({ stage: `已登录 ${user.email} 余额=${user.bal}`, pct: 8 })

    // 进视频模式（默认就是，但注入会话后可能落在别处）
    await c.raw('Page.navigate', { url: WEB_ORIGIN + '/app/video-generation' }).catch(() => {})
    for (let i = 0; i < 20; i++) {
      await sleep(2000)
      const s = String(await c.ev(`(function(){
        var eds=document.querySelectorAll('div.tiptap.ProseMirror[contenteditable=true]');
        var ew=0;for(var j=0;j<eds.length;j++){var r=eds[j].getBoundingClientRect();if(r.width>ew&&r.height>10)ew=Math.round(r.width)}
        var ls=document.querySelectorAll('.designer-type-selector__label');var md='';
        for(var i=0;i<ls.length;i++){var x=(ls[i].innerText||'').trim();if(x){md=x;break}}
        return JSON.stringify({ew:ew,mode:md})})()`).catch(() => ''))
      try {
        const o = JSON.parse(s)
        if (o.ew > 600 && /Video/i.test(o.mode)) { onProgress?.({ stage: `视频模式就绪 ew=${o.ew}`, pct: 12 }); break }
      } catch {}
    }

    // 首帧图：走 CDP 的 DOM.setFileInputFiles（直接给路径，不用模拟选择文件对话框）
    if (imageFile) {
      onProgress?.({ stage: '上传首帧图', pct: 15 })
      await c.raw('DOM.enable', {}).catch(() => {})
      const doc = await c.raw('DOM.getDocument', { depth: 2 }).catch(() => null)
      const root = doc?.root?.nodeId
      let done = false
      if (root) {
        // 优先选 multiple=false 的那个（首帧单图槽）
        const q = await c.raw('DOM.querySelectorAll', { nodeId: root, selector: 'input.el-upload__input[type=file]' }).catch(() => null)
        const ids = q?.nodeIds || []
        for (const nid of ids) {
          try {
            await c.raw('DOM.setFileInputFiles', { files: [imageFile], nodeId: nid })
            done = true
            break
          } catch { /* 试下一个 */ }
        }
      }
      if (!done) throw new Error('首帧图上传失败（没找到 input.el-upload__input）')
      // 等缩略图出现
      for (let i = 0; i < 20; i++) {
        await sleep(1500)
        const has = await c.ev(`(function(){
          var ns=document.querySelectorAll('.media-list-frame img,[class*=material-item] img,[class*=upload] img');
          for(var i=0;i<ns.length;i++){if(ns[i].getBoundingClientRect().width>20)return 1}
          return 0})()`).catch(() => 0)
        if (Number(has) === 1) break
      }
      onProgress?.({ stage: '首帧图已上传', pct: 18 })
    }

    // 填提示词
    await dismissOverlays(c).catch(() => false)
    const typed = await c.typeIntoEditor('div.tiptap.ProseMirror[contenteditable=true]', String(prompt))
    if (!typed.ok) throw new Error('提示词没填进编辑框：' + (typed.reason || ''))
    onProgress?.({ stage: `提示词已填（${typed.via}，len=${typed.got}）`, pct: 22 })

    const tSubmit = Date.now()
    const submitted = await clickGenerateAndCapture(c, { timeoutMs: 120000, analyzeMs: 90000, onProgress })
    if (!submitted.ok) throw new Error('提交失败：' + (submitted.reason || '没抓到 submit'))
    onProgress?.({ stage: '任务已提交 projectId=' + (submitted.projectId || '?'), pct: 35 })

    const cookie = await c.cookieHeader()
    const urls = await pollFeeds(c, {
      projectId: submitted.projectId,
      sinceMs: tSubmit,
      expect: 1,
      kind: 'video',
      timeoutMs,
      onProgress,
      signal,
    })
    if (!urls.length) throw new Error('生成完成但没拿到视频地址')
    onProgress?.({ stage: '完成', pct: 100 })
    const bal = await readBalance(cookie).catch(() => null)
    saveWebSession(account.home, { cookie, userId: user.id, email: user.email, name: user.name, balance: bal, at: Date.now() })
    return { urls, projectId: submitted.projectId || '', cost: submitted.cost || 0, account: { id: account.id, email: user.email } }
  } finally {
    c.close()
  }
}

export default {
  WEB_ORIGIN, WEB_APP,
  pickPort, connectPage, readUser, panelOpen,
  submitImageViaWeb, submitVideoViaWeb, probeWebAccount, captureWebSession, applyWebSession,
  waitDesignerReady, pollFeeds,
  webSessionFile, loadWebSession, saveWebSession, hasWebSession,
}
