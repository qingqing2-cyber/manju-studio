/**
 * 豆包桌面版「工作区画布」出视频（CDP 驱动，不是 HTTP 接口）。
 *
 * 为什么不是纯 HTTP：画布的视频能力走的是对话式 Agent（云电脑里的子智能体），
 * 没有像出图那样的 tool/exec 同步接口 —— 提交靠发一句话，参数确认靠回一句
 * 「确认生成」，成片以 <video src> 出现在画布消息流里。所以这条通道只能驱动 UI。
 *
 * 实测关键点（2026-11-26，CDP 9230）：
 *  1. 必须先把底部切换器从「本地电脑」切到「云电脑」。
 *     本地模式下发视频请求，页面直接回「当前客户端暂不支持本地模式。 500」。
 *  2. 发消息用 execCommand('insertText') + Input.dispatchKeyEvent(Enter)，
 *     不能用 DOM click 发送按钮（画布的发送按钮不响应合成点击）。
 *  3. 参数卡出现后回一句「确认生成」即可开工（比点卡片上的按钮稳）。
 *  4. 5 秒视频约 3 分钟出片。
 *  5. **成片判据不能看 <video> 的 src**：画布的 CDN 地址带签名，每次重新渲染
 *     都换一串 query，同一个旧片会被误判成新片（实测连跑两次下到同一文件）。
 *     正确做法是读画布文档 `canvas_workspace/doc/get`，找 type=102 的视频节点，
 *     只认提交之后新出现（或 file_hash 变化）的那一个，用它的
 *     `asset.video_info.main_url`（base64 无水印）/ `download_url` 下载。
 *
 * 依赖 core/doubao-accounts.js 的 cdpEval / cdpCommand（豆包是自定义协议
 * doubao://，core/kling-web.js 的 connectPage 连不上它），
 * 以及 core/doubao-canvas.js 的 readCanvas（拿画布文档节点）。
 */
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import * as acct from './doubao-accounts.js'
import {
  readCanvas, createCanvas, submitCanvasVideo, waitCanvasVideo, downloadCanvasImage,
} from './doubao-canvas.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const EV = (port, expr, ms = 30000) => acct.cdpEval(port, expr, ms)
const CMD = (port, method, params) => acct.cdpCommand(port, method, params)

/** 真实鼠标点一下（画布上的按钮对合成 click 不响应） */
async function clickAt(port, x, y) {
  await CMD(port, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
  await sleep(150)
  await CMD(port, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(60)
  await CMD(port, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

/** 找可点击元素（按文字精确匹配、宽度过滤），返回中心坐标 */
async function findClickable(port, texts, { minW = 10, maxW = 400, minY = 0 } = {}) {
  const raw = await EV(port, `(() => {
    const want = ${JSON.stringify(texts)}
    const out = []
    for (const e of document.querySelectorAll('button,[role=button],div,span,li')) {
      const t = (e.innerText || '').replace(/\\s+/g, ' ').trim()
      if (!t || t.length > 24) continue
      if (!want.some(w => t === w || t.endsWith(w))) continue
      const r = e.getBoundingClientRect()
      if (r.width < ${minW} || r.width > ${maxW} || r.height < 8) continue
      if (r.y < ${minY}) continue
      out.push({ t, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) })
    }
    return JSON.stringify(out)
  })()`).catch(() => '[]')
  try { return JSON.parse(raw || '[]') } catch { return [] }
}

/** 读页面状态 */
async function pageState(port) {
  const raw = await EV(port, `(() => {
    const t = document.body.innerText || ''
    const vs = [...document.querySelectorAll('video')]
    const sw = [...document.querySelectorAll('button,div,span')].filter(e => {
      const s = (e.innerText || '').trim()
      return (s === '本地电脑' || s === '云电脑') && e.getBoundingClientRect().width > 40 && e.getBoundingClientRect().width < 220
    }).map(e => ({ t: (e.innerText || '').trim(), y: Math.round(e.getBoundingClientRect().y) }))
    const tailOnly = t.replace(/\\n{2,}/g, '\\n').slice(-600)
    // 进度百分比只在尾部窗口里找：历史消息里留着上一轮的「33%」，
    // 全文匹配会把旧进度当成当前进度，让轮询一直以为在生成。
    const pm = tailOnly.match(/(\\d{1,3})%\\s*(?:\\n)?\\s*(?:正在生成视频)?/)
    return JSON.stringify({
      path: location.pathname,
      bl: t.length,
      tail: t.replace(/\\n{2,}/g, '\\n').slice(-400),
      vids: vs.map(v => ({ src: String(v.src || v.currentSrc || ''), dur: v.duration || 0, w: v.videoWidth || 0, h: v.videoHeight || 0 })),
      mode: sw.length ? sw[sw.length - 1].t : '',
      pct: pm ? Number(pm[1]) : null,
      confirming: /确认是否生成视频|本次预计消耗[\s\S]{0,40}额度|参数确认/.test(tailOnly),
      started: /已开始制作|正在生成视频|正在思考|执行工具中/.test(tailOnly),
      // 注意：页面末尾那行「当前客户端暂不支持本地模式: 500」是画布应用的常驻
      // 状态行，即使已经切到云电脑它也一直在（实测在云电脑下依然出现在 tail 里）。
      // 所以不能用它判断「切没切成功」—— 那会 100% 误判。真正的判据是 mode。
      // 额度受限只能靠「尾部窗口 + 尾部是否变了」判定，不能用全文计数：
      // ①历史里留着上一轮的报错，光看「有没有这句话」会把旧消息当本轮结果；
      // ②消息列表会裁剪旧消息，全文计数只增不减的假设不成立（实测 11 → 9）。
      // 所以由调用方记下提交前的 tailWin，只有「tailWin 变了 且 里面有额度报错」
      // 才算这一轮真的被拒。正则必须宽 —— 平台措辞实测出现过「额度受限」
      // 「额度校验仍未通过」「赠送额度不可用于视频创作」「账户创作额度仍不可用」
      // 「额度仍未通过，视频生成受限」「需升级/需要先升级正式订阅」。
      tailWin: t.replace(/\\n{2,}/g, '\\n').slice(-350),
      tailQuota: /正式订阅|额度[^\\n]{0,16}(不可用|受限|未通过|不可用于|不足)/.test(t.slice(-350)),
      // 有些号不会直接出片，只把提示词写给你。实测两种措辞：
      //   用户161500：「✅ 视频生成提示词已准备好：」+「你现在可以直接在画布里面，选择文生视频，把这段提示词粘贴进去」
      //   国内44  ：「✅ 视频生成提示词（竖屏 9:16，5 秒）」+「你现在可以直接在新画布里面粘贴这段提示词，选择视频生成」
      // 这算「这个号干不了活」，必须判失败换号，不能一直等参数卡。
      // **判据用全文计数差，不能用尾部窗口**：画布会话是复用的，上一轮的
      // 「已生成代码 / 提示词已准备好」就一直留在尾部，尾部一变就误判（实测 5 秒就误杀）。
      promptOnlyHits: (t.match(/视频生成提示词|已生成代码|粘贴(这段|上述)?提示词/g) || []).length,
      quotaMsg: (tailOnly.match(/[^\\n]{0,50}(正式订阅|额度[^\\n]{0,16}(不可用|受限|未通过|不可用于))[^\\n]{0,80}/) || [''])[0],
    })
  })()`).catch((e) => JSON.stringify({ err: String(e.message || e) }))
  try { return JSON.parse(raw) } catch { return { err: 'parse' } }
}

/**
 * 确保豆包停在画布会话页。
 * 画布 = /chat/<id> 且页面上有 react-flow 画布面。不是的话依次试：
 *  ① 侧栏「最近」里的「新画布」条目  ② 技能面板里的「创建画布」
 */
export async function ensureCanvasPage(port, { log = () => {}, timeoutMs = 30000 } = {}) {
  // 判据不能只认 .react-flow__pane：画布面在「对话摘要 / 对话产物 / 子智能体」这种
  // 侧栏布局下不会挂载（实测 path 已经是 /chat/<id>、输入框和云电脑切换器都在，
  // 但 react-flow 节点数为 0）。真正的必要条件只有三个：
  //   ① 在 /chat/<数字> 会话页  ② 有画布输入框  ③ 有本地/云电脑切换器
  const onCanvas = async () => {
    const r = await EV(port, `(() => {
      const s = document.querySelector('.react-flow__pane, [class*="canvasSurface"]')
      const ed = [...document.querySelectorAll('div.tiptap.ProseMirror[contenteditable=true]')]
        .some(e => { const b = e.getBoundingClientRect(); return b.width > 150 && b.height > 10 })
      const sw = [...document.querySelectorAll('button,div,span')].some(e => {
        const t = (e.innerText || '').trim()
        const b = e.getBoundingClientRect()
        return (t === '本地电脑' || t === '云电脑') && b.width > 40 && b.width < 220
      })
      return JSON.stringify({ path: location.pathname, canvas: !!s, ed, sw })
    })()`).catch(() => '{}')
    try {
      const j = JSON.parse(r)
      return /\/chat\/\d+/.test(String(j.path || '')) && (j.canvas || (j.ed && j.sw))
    } catch { return false }
  }
  if (await onCanvas()) return true

  // ①【最快、最通用】右侧栏「对话产物 → 新画布」按钮。
  //    实测（q1，2026-11-27 00:20）：在任何 /chat/<id> 会话页点它，页面会在**当前会话里**
  //    当场挂载一块真画布（`.react-flow__pane` 从 false 变 true，尾部出现「新画布 00:05 … 9%」），
  //    URL 都不变。这条路不依赖「侧栏里已经有画布会话」，所以对 9 个「从没用过画布」的号也有效
  //    —— 那些号侧栏只有普通对话，之前全部卡在「没停在画布页」。
  //    按钮本体是 <button class="item-Z9G3md clickableItem-iiDx94"><span class="itemText-zkOq8H">新画布</span></button>，
  //    在 x>960 的右侧栏里，y≈120；同名的「对话产物」分组标题在 y≈86，别点错。
  const mk = await EV(port, `(() => {
    const out = []
    for (const b of document.querySelectorAll('button')) {
      const t = (b.innerText || '').replace(/\\s+/g, ' ').trim()
      if (t !== '新画布') continue
      const r = b.getBoundingClientRect()
      if (r.width < 60 || r.width > 400 || r.height < 20) continue
      if (r.x < 900) continue          // 只要右侧栏那个
      out.push({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) })
    }
    return JSON.stringify(out)
  })()`).catch(() => '[]')
  let mkBtns = []
  try { mkBtns = JSON.parse(mk || '[]') } catch { mkBtns = [] }
  if (mkBtns.length) {
    await clickAt(port, mkBtns[0].x, mkBtns[0].y)
    log(`点右侧栏「新画布」@(${mkBtns[0].x},${mkBtns[0].y})`)
    const t0 = Date.now()
    while (Date.now() - t0 < Math.min(timeoutMs, 20000)) {
      await sleep(1200)
      if (await onCanvas()) { log('画布已在当前会话挂载'); return true }
    }
  }

  // ①-b【真正能挂载画布的那一步】点右侧栏「对话产物」里的画布条目。
  //    实测（用户218372，2026-11-27 00:28）：导航到 /chat/<id> 只把**对话**打开，
  //    `.react-flow__pane` 仍然是 false；必须再点右侧栏里那条
  //    `<button class="item-Z9G3md clickableItem-iiDx94">画布创作 · 画布 11-04 16:12</button>`
  //    （x≈1076, w=207），画布才会挂到当前会话上（flow false→true，尾部出现「画布创作…4%」）。
  //    这一步就是 9 个号「没停在画布页」的真正缺口 —— 它们有画布产物，只是从没人点开过。
  const clickPanelCanvas = async (budgetMs) => {
    const raw = await EV(port, `(() => {
      const out = []
      for (const b of document.querySelectorAll('button')) {
        const t = (b.innerText || '').replace(/\\s+/g, ' ').trim()
        const r = b.getBoundingClientRect()
        if (r.width < 60 || r.width > 400 || r.height < 20) continue
        if (r.x < 900) continue
        if (!/画布/.test(t)) continue
        out.push({ t, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) })
      }
      return JSON.stringify(out)
    })()`).catch(() => '[]')
    let btns = []
    try { btns = JSON.parse(raw || '[]') } catch { btns = [] }
    if (!btns.length) return false
    await clickAt(port, btns[0].x, btns[0].y)
    log(`点右侧栏画布产物「${btns[0].t}」@(${btns[0].x},${btns[0].y})`)
    const t0 = Date.now()
    while (Date.now() - t0 < budgetMs) {
      await sleep(1200)
      if (await onCanvas()) { log('画布已挂载到当前会话'); return true }
    }
    return false
  }
  if (await clickPanelCanvas(Math.min(timeoutMs, 16000))) return true


  //    那个会话不属于新号，页面会渲染成空白（实测 bl 只有 191 字、输入框和
  //    切换器全都没有）。所以必须导航到**当前号自己的画布会话**。
  //    画布会话在侧栏「最近」里的标题**有两种写法**（实测）：
  //      · 刚创建还没改名：「新画布」/「新画布 1」
  //      · 已经有内容/被系统命名：「画布创作 · 画布 11-04 16:12」「画布创作 · 画布 11-04 09:28」
  //    早期只匹配 /^新画布( \d+)?$/，导致 9 个号明明有画布会话却全部判定
  //    「没停在画布页」（用户218372 的侧栏里就摆着两条「画布创作 · 画布」）。
  //    现在只要标题里含「画布」就算候选。
  const mine = await EV(port, `(() => {
    const out = []
    for (const a of document.querySelectorAll('a[href^="/chat/"]')) {
      const t = (a.innerText || '').replace(/\\s+/g, ' ').trim()
      const h = a.getAttribute('href') || ''
      if (!h || !/画布/.test(t)) continue
      out.push({ href: h, t })
    }
    return JSON.stringify(out)
  })()`).catch(() => '[]')
  let canvases = []
  try { canvases = JSON.parse(mine || '[]') } catch { canvases = [] }
  if (canvases.length) {
    // 取第一个（侧栏按最近排序，第一个就是最近用过的画布）
    const href = String(canvases[0].href)
    log('导航到当前号的画布会话 ' + href)
    await CMD(port, 'Page.navigate', { url: 'doubao://doubao-chat' + href }).catch(() => {})
    // 导航只打开对话，画布要再点右侧栏那条产物才会挂载
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      await sleep(1500)
      if (await onCanvas()) { log('已在画布页 ' + href); return true }
      // 每 3 秒补点一次右侧栏画布产物（导航后右侧栏要几秒才渲染）
      if (Date.now() - t0 > 4000 && await clickPanelCanvas(6000)) return true
    }
  }

  // ② 侧栏「最近」的「新画布」（老路径，保留给还没换号的情形）
  const side = await findClickable(port, ['新画布'], { minW: 120, maxW: 400, minY: 130 })
  if (side.length) {
    const it = side[0]
    await clickAt(port, it.x, it.y)
    log(`点侧栏「新画布」@(${it.x},${it.y})`)
  } else {
    // ② 技能面板 → 创建画布
    await EV(port, `(() => { location.href = location.href; return 'ok' })()`).catch(() => {})
    const t0 = Date.now()
    let opened = false
    while (Date.now() - t0 < 8000 && !opened) {
      const sk = await findClickable(port, ['技能'], { minW: 20, maxW: 120, minY: 600 })
      if (sk.length) { await clickAt(port, sk[sk.length - 1].x, sk[sk.length - 1].y); opened = true; break }
      await sleep(700)
    }
    if (opened) {
      await sleep(1500)
      const mk = await findClickable(port, ['创建画布'], { minW: 60, maxW: 400 })
      if (mk.length) { await clickAt(port, mk[mk.length - 1].x, mk[mk.length - 1].y); log('点「创建画布」') }
    }
  }

  const t1 = Date.now()
  while (Date.now() - t1 < timeoutMs) {
    await sleep(1500)
    if (await onCanvas()) { log('已在画布页 ' + String(await EV(port, 'location.pathname').catch(() => ''))); return true }
  }
  return false
}

/** 切到「云电脑」。已经在云电脑上就直接返回。 */
export async function switchToCloud(port, { log = () => {} } = {}) {
  // 画布页刚打开时底栏还没渲染出来（消息流在重排），这时任何一次判定都会读到空。
  // 所以：先等切换器出现，再判模式，最后才点。
  // 另外上一次运行可能把切换菜单留在打开状态，此时页面上会同时出现
  // 「本地电脑 / 云电脑」的菜单项（宽约 40）和外层包装 div（文字是
  // 「工作任务 云电脑」，宽 203）。findClickable 是 endsWith 匹配，
  // 会把包装 div 当成切换器点下去 —— 实测就这么点空了一轮。
  // 所以这里先 Escape 关掉可能残留的弹层，再按「精确文字 + 宽 50~220」取切换器。
  // 宽 78~220 是切换器本体：实测切换器宽 84~98，而弹层里的菜单项只有 40~53，
  // 外层包装 div 则是 634。只按文字匹配会点到弹层里的菜单项（实测点空了一轮）。
  const findSwitcher = async (ms = 20000) => {
    const t = Date.now()
    while (Date.now() - t < ms) {
      const cur = (await findClickable(port, ['本地电脑', '云电脑'], { minW: 78, maxW: 220, minY: 500 }))
        .filter((m) => m.t === '本地电脑' || m.t === '云电脑')
      if (cur.length) return cur[cur.length - 1]
      await sleep(1000)
    }
    return null
  }
  const waitMode = async (want, ms = 12000) => {
    const t = Date.now()
    let last = ''
    while (Date.now() - t < ms) {
      const s = await pageState(port)
      last = String(s.mode || '')
      if (last === want) return true
      await sleep(900)
    }
    log(`等「${want}」超时，最后读到 =`, last || '(空)')
    return false
  }

  const btn = await findSwitcher()
  if (!btn) { log('等 20s 仍找不到本地/云电脑切换器'); return false }
  if (btn.t === '云电脑') { log('已在云电脑'); return true }

  await clickAt(port, btn.x, btn.y)
  log(`点切换器「${btn.t}」@(${btn.x},${btn.y})`)
  await sleep(1400)

  // 菜单项在弹层里，位置可能在切换器上方也可能在下方（实测两种都出现过：
  // 一个号弹在 y=617（按钮 739 上方），另一个号弹在 y=752（按钮 741 下方））。
  // 所以不能按「y 必须小于按钮」过滤，只按文字精确匹配 + 排除按钮自身。
  const menu = (await findClickable(port, ['云电脑'], { minW: 30, maxW: 400 }))
    .filter((m) => m.t === '云电脑' && Math.hypot(m.x - btn.x, m.y - btn.y) > 12)
  if (!menu.length) {
    if (await waitMode('云电脑', 4000)) { log('点切换器后已是云电脑'); return true }
    log('切换菜单里没有「云电脑」')
    return false
  }
  // 取离切换器最近的那一项（弹层紧贴按钮）
  const pick = menu.sort((a, b) => Math.hypot(a.x - btn.x, a.y - btn.y) - Math.hypot(b.x - btn.x, b.y - btn.y))[0]
  await clickAt(port, pick.x, pick.y)
  log(`点菜单项「云电脑」@(${pick.x},${pick.y})`)
  if (await waitMode('云电脑', 15000)) return true

  // 兜底：弹层里点完没反应，说明点到的是外层包装 div 而不是可点的那一项。
  // 这时直接扫「文字恰为云电脑」的最内层节点再点一次。
  const inner = (await EV(port, `(() => {
    const out = []
    for (const e of document.querySelectorAll('*')) {
      const t = (e.innerText || '').trim()
      if (t !== '云电脑') continue
      if (e.children.length) continue
      const r = e.getBoundingClientRect()
      if (r.width < 20 || r.height < 8) continue
      out.push({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width) })
    }
    return JSON.stringify(out)
  })()`).catch(() => '[]'))
  let list = []
  try { list = JSON.parse(inner || '[]') } catch { list = [] }
  if (list.length) {
    await clickAt(port, list[0].x, list[0].y)
    log(`兜底点最内层「云电脑」@(${list[0].x},${list[0].y})`)
    return await waitMode('云电脑', 12000)
  }
  return false
}

/** 往画布输入框里填一句话并发送 */
async function sendMessage(port, text, { log = () => {} } = {}) {
  const r = await EV(port, `(() => {
    const eds = [...document.querySelectorAll('div.tiptap.ProseMirror[contenteditable=true]')]
      .filter(e => { const b = e.getBoundingClientRect(); return b.width > 150 && b.height > 10 })
    if (!eds.length) return JSON.stringify({ ok: false, reason: '没有输入框' })
    const ed = eds[eds.length - 1]
    ed.focus()
    const sel = window.getSelection(); const rg = document.createRange()
    rg.selectNodeContents(ed); sel.removeAllRanges(); sel.addRange(rg)
    document.execCommand('delete', false, null)
    const ok = document.execCommand('insertText', false, ${JSON.stringify(text)})
    return JSON.stringify({ ok, len: (ed.innerText || '').trim().length, w: Math.round(ed.getBoundingClientRect().width) })
  })()`).catch((e) => JSON.stringify({ ok: false, reason: String(e.message || e) }))
  log('填词 =', r)
  let j; try { j = JSON.parse(r) } catch { j = { ok: false } }
  if (!j.ok) return false
  await sleep(800)
  for (const type of ['keyDown', 'keyUp']) {
    await CMD(port, 'Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  }
  log('已发 Enter')
  return true
}

/** 画布文档里的视频节点（type=102）。这是成片的权威来源。 */
async function listVideoItems(port) {
  const c = await readCanvas(port)
  const out = []
  for (const [id, it] of Object.entries(c.items || {})) {
    if (Number(it?.type) !== 102) continue
    const vi = it?.asset?.video_info || {}
    let model = {}
    try { model = JSON.parse(vi.video_model || '{}') } catch {}
    const v1 = model?.video_list?.video_1 || {}
    let mainUrl = ''
    if (v1.main_url) {
      try { mainUrl = Buffer.from(String(v1.main_url), 'base64').toString('utf8') } catch {}
    }
    out.push({
      id,
      title: it.title || '',
      status: Number(it?.asset?.status),
      assetKey: it?.asset?.asset_key || '',
      hash: String(v1.file_hash || ''),
      size: Number(v1.size) || 0,
      width: Number(it?.asset?.meta?.natural_width) || Number(v1.vwidth) || 0,
      height: Number(it?.asset?.meta?.natural_height) || Number(v1.vheight) || 0,
      seconds: Number(it?.asset?.meta?.duration) || Number(model?.video_duration) || 0,
      // 无水印主地址优先，其次 download_url
      url: mainUrl || String(vi.download_url || ''),
      poster: String(vi.poster_url || ''),
    })
  }
  return out
}

/**
 * 画布原生「视频生成」通道（推荐路径，纯 HTTP + CDP 混合）。
 *
 * 为什么它才是对的路：对话页那条路（发一句话求它出片）永远只会回
 * 「⚠️ 当前对话无法直接渲染输出视频文件，你可以复制这段提示词到 AI 视频生成工具」，
 * 14 个号全量实测 0/14。而画布工具栏上的「视频生成」按钮背后是
 * `canvas_workspace/tool/exec` 的 canvas_type=50 同步接口 —— 提交即出任务，
 * 文档里立刻多一个 type=102 的节点，生成完 video_info.download_url 就有片。
 *
 * 额度判据也因此变得干净：
 *  - 无额度：提交后 ~9 秒 asset.gen_task_info.code=3「生成失败，请重试」
 *  - 有额度：asset.status=1 / gen_task_info 为空，持续 1~2 分钟后变成
 *    asset.status=2 + video_info.download_url
 * 这条判据比「让对话页回话」可靠得多，也不会被历史消息里的旧报错误伤。
 *
 * @returns {Promise<{path,bytes,url,seconds,width,height,itemId}>}
 */
async function generateDoubaoVideoViaCanvas(p, {
  prompt, duration, ratio, outPath, say, log, timeoutMs,
}) {
  const r = await readCanvas(p)
  if (!r || !r.workspaceId) throw new Error('读不到画布工作区（这个号可能没有画布会话）')
  log('画布 ws=' + r.workspaceId + ' ver=' + r.version + ' items=' + Object.keys(r.items || {}).length)

  say('提交视频需求', 18)
  const sub = await submitCanvasVideo(p, {
    workspaceId: r.workspaceId,
    conversationId: r.conversationId,
    execUrl: r.execUrl,
    docUrl: r.docUrl,
    workspaceVersion: r.version,
    prompt,
    duration,
    ratio,
  })
  log('已提交 item=' + sub.itemId + ' ver=' + sub.version)

  say('正在生成视频', 40)
  const t0 = Date.now()
  let v
  try {
    v = await waitCanvasVideo(p, {
      workspaceId: r.workspaceId,
      conversationId: r.conversationId,
      docUrl: r.docUrl,
      itemId: sub.itemId,
      timeoutMs,
      intervalMs: 8000,
      onProgress: (q) => {
        const sec = Math.round((Date.now() - t0) / 1000)
        log('  [' + sec + 's] ' + (q?.detail || ''))
        say('正在生成视频 ' + sec + 's', 40 + Math.min(45, Math.round(sec / 4)))
      },
    })
  } catch (e) {
    const msg = String(e?.message || e)
    // 「生成失败，请重试」就是没额度/没权限，打上标记让上层换号
    if (/生成失败|请重试/.test(msg)) {
      const q = new Error('豆包额度受限：画布视频秒拒（' + msg.slice(0, 80) + '）')
      q.code = 'quota'
      throw q
    }
    throw e
  }

  say('成片已出，开始下载', 90)
  const dl = await downloadCanvasImage(p, v.url, outPath)
  const bytes = Number(dl?.bytes) || 0
  if (!bytes) throw new Error('下载画布视频失败（0 字节）')
  if (v.poster) {
    await downloadCanvasImage(p, v.poster, outPath.replace(/\.mp4$/i, '.jpg')).catch(() => {})
  }
  say('已下载 ' + Math.round(bytes / 1024) + ' KB', 100)
  return {
    path: outPath, bytes, url: v.url,
    seconds: v.seconds || duration, width: v.width, height: v.height,
    itemId: sub.itemId, channel: 'canvas',
  }
}

/**
 * 出一段视频。
 * @param {object} o
 * @param {number} o.port     豆包 CDP 端口（账号的 cdpPort）
 * @param {string} o.prompt   画面描述（中文，豆包画布认中文）
 * @param {number} o.duration 期望秒数（写进提示词，实际以模型为准）
 * @param {string} o.ratio    '9:16' | '16:9' | '1:1'
 * @param {string} o.outPath  落盘路径
 * @param {function} o.onProgress
 * @returns {Promise<{path,bytes,url,seconds,width,height}>}
 */
export async function generateDoubaoVideo({
  port, prompt, duration = 5, ratio = '9:16', outPath,
  signal, onProgress, log = () => {}, timeoutMs = 20 * 60 * 1000,
}) {
  const say = (stage, pct) => { log(stage); onProgress?.({ stage, pct }) }
  const p = Number(port)
  if (!p) throw new Error('没有豆包 CDP 端口')

  say('检查豆包页面', 5)

  // 快速预检：先用一次 doc/get 判断这个号到底有没有画布工作区。
  // 没有画布的号以前是直接判死（14 个号里 9 个都这样），这是错的 ——
  // 2026-11-27 实测：豆包桌面版 UI 上「新工作任务 → 技能 → 创建画布」
  // 走的就是一次 POST canvas_workspace/doc/create，纯 HTTP 重放即可，
  // 不需要点 UI。所以现在改成「没有画布就现场建一个」，只有建都建不出来才算失败。
  let pre = null
  try {
    pre = await readCanvas(p)
    if (!pre || !pre.workspaceId) pre = null
  } catch (e) {
    const msg = String(e?.message || e)
    if (/11902|not available|not found|canvas workspace/i.test(msg)) {
      pre = null
      log('这个号还没有画布工作区，现场建一个')
    } else {
      // 页面没加载完、网络抖动之类：不当成「没画布」，继续走常规流程
      log('画布预检不确定（' + msg.slice(0, 60) + '），继续常规流程')
    }
  }
  if (!pre) {
    say('新建画布', 6)
    try {
      const made = await createCanvas(p, { title: '新画布' })
      log('已新建画布 ws=' + made.workspaceId + ' 会话=' + made.conversationId)
      // 新画布属于一个新会话，页面必须切过去，否则后面提交会挂在不存在的会话上
      await CMD(p, 'Page.navigate', { url: 'doubao://doubao-chat/chat/' + made.conversationId }).catch(() => {})
      await sleep(6000)
      // 重新读一次，拿到页面侧真正的 execUrl（新会话没发过 tool/exec，readCanvas 会用
      // doc/get 换路径兜底，实测可用）
      pre = await readCanvas(p)
    } catch (e) {
      const q = new Error('这个豆包号建不出画布工作区（' + String(e?.message || e).slice(0, 80) + '），换号')
      q.code = 'no_canvas'
      throw q
    }
  }
  if (!pre || !pre.workspaceId) {
    const q = new Error('这个豆包号没有画布工作区，且自动创建失败，换号')
    q.code = 'no_canvas'
    throw q
  }

  if (!await ensureCanvasPage(p, { log })) {
    throw new Error('豆包没停在画布页，且自动打开画布失败（先在豆包里点「技能 → 创建画布」）')
  }

  // 先走画布原生视频接口：它是同步提交 + 文档节点轮询，不受「对话页只给提示词」的限制。
  // 只有这条通道本身不可用（没有画布工作区）时才退回老的对话驱动路径。
  try {
    return await generateDoubaoVideoViaCanvas(p, {
      prompt, duration, ratio, outPath, say, log, timeoutMs,
    })
  } catch (e) {
    const msg = String(e?.message || e)
    if (e?.code === 'quota') throw e
    if (/读不到画布工作区|没有画布会话/.test(msg)) {
      log('画布通道不可用（' + msg.slice(0, 60) + '），退回对话驱动')
    } else {
      throw e
    }
  }

  say('切到云电脑', 10)
  const cloud = await switchToCloud(p, { log })
  if (!cloud) throw new Error('切不到「云电脑」：本地模式不支持视频生成（页面会回 500）')

  const dir = ratio === '16:9' ? '横屏 16:9' : ratio === '1:1' ? '方形 1:1' : '竖屏 9:16'
  const full = `生成一段${duration}秒的${dir}视频：${prompt}`

  // 画布会话是复用的：文档里一定已经有上一次生成的视频节点。
  // **不能拿 <video> 的 src 当基线** —— CDN 地址带签名，重新渲染就换一串 query，
  // 同一段旧片会被误判成新片（实测连跑两次下到同一文件，MD5 相同）。
  // 基线改用「文档里已有的视频节点 id + file_hash」。
  let baseIds = new Set()
  let baseHashes = new Set()
  try {
    const before = await listVideoItems(p)
    baseIds = new Set(before.map((v) => v.id))
    baseHashes = new Set(before.map((v) => v.hash).filter(Boolean))
    log('基线视频节点 =', before.length, '（hash', baseHashes.size, '）')
  } catch (e) {
    log('读画布基线失败（继续跑）：', String(e?.message || e).slice(0, 80))
  }

  say('提交视频需求', 18)
  // 记下提交前的尾部窗口：之后只有「尾部变了 且 新尾部里有报错」才算本轮的失败。
  // 不能靠计数（消息列表会裁剪旧消息，计数会掉），也不能靠「有没有这句话」
  // （历史里就留着上一轮的报错）。
  const preChat = await pageState(p)
  const tail0 = String(preChat.tailWin || '')
  const promptOnly0 = Number(preChat.promptOnlyHits) || 0
  if (!await sendMessage(p, full, { log })) throw new Error('画布输入框填不进去')

  // 等参数卡 → 回「确认生成」
  let confirmed = false
  const t0 = Date.now()
  let lastPct = 0
  let pollN = 0
  let errN = 0
  while (Date.now() - t0 < timeoutMs) {
    if (signal?.aborted) throw new Error('已取消')
    await sleep(4000)
    const st = await pageState(p)
    pollN++

    // **pageState 报错时所有判据都会静默失效**（字段全 undefined → 每个 if 都不成立），
    // 实测过一次：页面表达式在页面里 SyntaxError，轮询空转到超时，日志里只有「等参数卡」。
    // 所以这里必须显式当成失败，而不是让 undefined 悄悄通过。
    if (st.err) {
      errN++
      log(`读页面状态失败(${errN}/3)：` + String(st.err).slice(0, 120))
      if (errN >= 3) throw new Error('读不到豆包页面状态：' + String(st.err).slice(0, 120))
      continue
    }
    errN = 0

    // 判「切没切成功」只看 mode：页面末尾那行「暂不支持本地模式: 500」是常驻状态行，
    // 在云电脑下也一直存在，用它判定会 100% 误判。
    if (st.mode && st.mode !== '云电脑') {
      throw new Error('豆包不在云电脑模式（当前 ' + st.mode + '），切号或重开画布后再试')
    }
    // 额度受限是账号级硬失败：活动赠送额度不能用于创作，等下去只会一直超时。
    // 只在「尾部变了且新尾部里有额度报错」时抛，历史旧报错不算。
    const tailNow = String(st.tailWin || '')
    const tailChanged = tailNow !== tail0
    if (tailChanged && st.tailQuota) {
      throw new Error('豆包额度受限：' + (st.quotaMsg || '当前活动赠送额度不可用于创作场景，需升级正式订阅'))
    }
    // 「只给提示词不出片」也是这个号干不了活：换号比等参数卡快得多。
    // 同样用计数差 —— 上一轮的「已生成代码」会一直留在页面里。
    if (!confirmed && (Number(st.promptOnlyHits) || 0) > promptOnly0) {
      const e = new Error('这个豆包号只回提示词不出片（没有视频生成权限），换号')
      e.code = 'prompt_only'
      throw e
    }
    if (pollN % 5 === 0) log(`轮询 ${pollN} pct=${st.pct} confirming=${st.confirming} hits=${st.promptOnlyHits}/${promptOnly0}`)

    // 参数卡迟迟不出 = 这个号干不了活。实测能出片的号 5 秒内就弹参数卡
    // （`_wk/dbe2e.log`：13:52:59 提交 → 13:53:04 参数卡已出），
    // 而干不了活的号会一直挂着不回，白等到 timeoutMs（实测 440s 以上）。
    // 所以 90 秒没参数卡就换号，别在单号上耗。
    if (!confirmed && Date.now() - t0 > 90000) {
      const e = new Error('豆包号 ' + Math.round((Date.now() - t0) / 1000) + ' 秒没弹视频参数卡，换号')
      e.code = 'no_card'
      throw e
    }

    // 成片判据：画布文档里出现新的视频节点（id 不在基线里），或 hash 变了
    let hit = null
    try {
      const now = await listVideoItems(p)
      hit = now.find((v) => v.url && (!baseIds.has(v.id) || (v.hash && !baseHashes.has(v.hash)))) || null
      if (hit) log('发现新视频节点', hit.id, 'hash=' + hit.hash, 'size=' + hit.size)
    } catch { /* 文档偶尔读失败，下一轮再试 */ }

    if (hit) {
      say('成片已出，开始下载', 90)
      const res = await fetch(hit.url, { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.doubao.com/' } })
      if (!res.ok) throw new Error('下载成片失败 HTTP ' + res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, buf)
      say('已下载 ' + Math.round(buf.length / 1024) + ' KB', 100)
      return {
        path: outPath, bytes: buf.length, url: hit.url,
        seconds: hit.seconds || duration, width: hit.width, height: hit.height,
        itemId: hit.id, fileHash: hit.hash,
      }
    }

    if (!confirmed && st.confirming) {
      say('参数卡已出，回复确认生成', 30)
      await sendMessage(p, '确认生成', { log })
      confirmed = true
      continue
    }

    const pct = Number(st.pct) || 0
    if (pct && pct !== lastPct) {
      lastPct = pct
      say(`正在生成视频 ${pct}%`, 35 + Math.round(pct * 0.5))
    } else {
      say(confirmed ? '正在生成视频' : '等参数卡', confirmed ? 40 : 25)
    }
  }
  throw new Error('豆包出片超时（' + Math.round(timeoutMs / 60000) + ' 分钟）')
}

// pageState / listVideoItems 也导出：排障时要直接看页面判据到底读到了什么
// （`st.err` 非空说明送进页面的表达式本身报错了，那会让所有判据静默失效）。
export default { generateDoubaoVideo, switchToCloud, ensureCanvasPage, pageState, listVideoItems }
export { pageState, listVideoItems }
