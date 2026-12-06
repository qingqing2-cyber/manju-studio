/**
 * 豆包桌面版「工作区画布」纯 HTTP 出图通道。
 *
 * 为什么不用对话页：对话页把 tag 串当提示词优化任务，只回文字；两张参考图 + 长 prompt 会被直接拒绝
 * （「我目前不支持直接生成这类带角色参考的绘图」）；长 prompt 还会触发人机验证并静默打断。
 *
 * 画布通道的事实（2026-11-23 实测，全部为纯 HTTP，不点任何按钮）：
 *   - 提交生成 POST /creativity/canvas_workspace/tool/exec
 *   - 轮询结果 POST /creativity/canvas_workspace/doc/get
 *   - 参考图字段是 operation.ref_images，元素形如 { uri, width, height, format }，
 *     uri 就是素材节点的 asset_key（tos-cn-i-a9rns2rl98/xxxx.png）。
 *     attachments 不是参考图字段（只有带 prompt_placeholder 的才算），写进去服务端会忽略。
 *   - 出图地址在 asset.image_info.image_preview.url，模板 cgen_wm0 = 无水印。
 *
 * 签名（msToken / a_bogus）由前端生成，我们不去伪造：直接从页面 performance 记录里
 * 取前端最近一次真实请求的完整 URL 当模板，只换 body。URL 失效时（签名过期）报错让上层重试。
 */

import path from 'node:path'
import fs from 'node:fs'

// Electron 内置 Node 20 没有全局 WebSocket（Node 22 才有），退回 undici 的实现。
let WS_IMPL = typeof WebSocket !== 'undefined' ? WebSocket : null
async function wsImpl() {
  if (WS_IMPL) return WS_IMPL
  try {
    const mod = await import('undici')
    if (typeof mod.WebSocket === 'function') { WS_IMPL = mod.WebSocket; return WS_IMPL }
  } catch { /* 下面统一报错 */ }
  throw new Error('这个运行环境没有可用的 WebSocket，无法连豆包 CDP')
}

async function openWebSocket(url, timeoutMs = 8000) {
  const WS = await wsImpl()
  return new Promise((resolve, reject) => {
    let ws
    try { ws = new WS(url) } catch (e) { reject(new Error('连接 CDP 失败: ' + url + ' — ' + (e?.message || e))); return }
    const timer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error('连接 CDP 超时: ' + url)) }, timeoutMs)
    const onOpen = () => { clearTimeout(timer); resolve(ws) }
    const onErr = (e) => { clearTimeout(timer); reject(new Error('连接 CDP 失败: ' + url + (e?.message ? ' — ' + e.message : ''))) }
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen, { once: true })
      ws.addEventListener('error', onErr, { once: true })
    } else {
      ws.onopen = onOpen
      ws.onerror = onErr
    }
  })
}

/** 连上豆包的画布页（优先带 canvas 的 chat 页）。返回 { eval, drag, close }。 */
export async function connectCanvas(port, { timeoutMs = 30000 } = {}) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })).json()
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  const target = pages.find((t) => /doubao-chat\/chat/.test(t.url) && !/cross-site-support/.test(t.url))
    || pages.find((t) => !/cross-site-support|background|launcher/.test(t.url))
  if (!target) throw new Error(`CDP ${port} 上找不到豆包页面（豆包没起来，或者账号窗口没开）`)
  const ws = await openWebSocket(target.webSocketDebuggerUrl)
  let id = 0
  const call = (method, params = {}, ms = timeoutMs) => new Promise((res, rej) => {
    const i = ++id
    const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); rej(new Error('CDP ' + method + ' 超时（' + ms + 'ms）')) }, ms)
    const onMsg = (ev) => {
      let m
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (m.id !== i) return
      clearTimeout(timer)
      ws.removeEventListener('message', onMsg)
      m.error ? rej(new Error('CDP ' + method + ': ' + (m.error.message || ''))) : res(m.result)
    }
    ws.addEventListener('message', onMsg)
    try { ws.send(JSON.stringify({ id: i, method, params })) } catch (e) { clearTimeout(timer); rej(e) }
  })
  const evaluate = async (expression, ms = timeoutMs) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, ms)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本出错：' + (d.exception?.description || d.text || '未知'))
    }
    return r.result?.value
  }
  return { evaluate, call, close: () => { try { ws.close() } catch {} }, url: target.url, ws }
}

/**
 * 取当前画布的上下文：会话 id、接口 URL 模板、workspace id、版本号。
 * 接口 URL 带前端生成的 msToken/a_bogus，从 performance 里抄最近一次真实请求的最稳。
 * doc/get 只认 conversation_id（canvas_workspace_id 留空也返回整份画布，实测）。
 */

/** doc/get 的 URL 换路径成 tool/exec（实测不需要 msToken/a_bogus 签名）。 */
export function execUrlFromDocUrl(docUrl) {
  return String(docUrl || '').replace('/canvas_workspace/doc/get', '/canvas_workspace/tool/exec')
}

/**
 * 兜底构造 doc/get 的 URL：实测只要带最简查询串就能通，不需要前端签名。
 * 这一步让 readCanvas 不再依赖「这个画布页曾经发过一次 doc/get」。
 */
export function buildDocUrl(origin = 'https://www.doubao.com') {
  return origin + '/creativity/canvas_workspace/doc/get'
    + '?version_code=20800&aid=582478&device_platform=web&doubao_device_platform=desktop&pc_version=2.37.16'
}

export async function readCanvas(port) {
  const c = await connectCanvas(port)
  try {
    const urls = await c.evaluate(`JSON.stringify(performance.getEntriesByType("resource").map(e=>e.name).filter(u=>/canvas_workspace\\/(tool\\/exec|doc\\/get|doc\\/actions)/.test(u)))`)
    const all = JSON.parse(urls || '[]')
    const pick = (re) => { for (let i = all.length - 1; i >= 0; i--) if (re.test(all[i])) return all[i]; return '' }
    // execUrl 兜底：performance 的 resource buffer 只有 250 条，画布页开久了早期的
    // tool/exec 记录会被挤掉（新账号尤其常见）。所以顺带装一个持久 hook，
    // 并把「历史抓到的」也留一份在 window.__caplog2 里，三级兜底取最近的完整 URL。
    await c.evaluate(`(function(){
      if(window.__dshHooked) return 'ok';
      window.__dshHooked = true;
      window.__dshExec = window.__dshExec || '';
      window.__dshDoc = window.__dshDoc || '';
      var tag = function(u){ if(!u) return; if(u.indexOf('canvas_workspace/tool/exec')>=0) window.__dshExec=u; else if(u.indexOf('canvas_workspace/doc/get')>=0) window.__dshDoc=u; };
      var of = window.fetch;
      window.fetch = function(){ var a=arguments; var u=typeof a[0]==='string'?a[0]:(a[0]&&a[0].url)||''; tag(u); return of.apply(this,a) };
      var OX = window.XMLHttpRequest.prototype.open;
      window.XMLHttpRequest.prototype.open = function(m,u){ tag(u); return OX.apply(this,arguments) };
      return 'ok';
    })()`)
    let execUrl = await c.evaluate(`(function(){
      if(window.__dshExec) return window.__dshExec;
      var cl=(window.__caplog2||[]).filter(function(o){return o.u&&o.u.indexOf('canvas_workspace/tool/exec')>=0});
      if(cl.length) return cl[cl.length-1].u;
      var a=performance.getEntriesByType('resource').map(function(e){return e.name}).filter(function(x){return x.indexOf('canvas_workspace/tool/exec')>=0});
      return a.length?a[a.length-1]:'';
    })()`)
    // 2026-11-27 实测（重要）：performance 里可能同时存在**两种** doc/get URL ——
    // 页面某处会发一个极简的 `?version_code=20800&ai`（无 device_platform / aid /
    // pc_version），拿它去 POST 一定返回 `{"code":710010202,"msg":"系统错误"}`，
    // 而且它是数组里最后一条，`pick(/doc\/get/)` 正好取到它 → 整条画布通道全挂。
    // 正确做法：优先选带 device_platform=web 的那条（页面自己真正用的），
    // 一条都没有就用 buildDocUrl()（实测该参数集 code=0）。
    const docUrl = pick(/doc\/get.*device_platform=web/) || pick(/doc\/get/) || buildDocUrl()
    const docUrlSafe = /device_platform=web/.test(docUrl) ? docUrl : buildDocUrl()
    // 新建的画布从来没发过 tool/exec，performance 里抓不到模板；
    // 但实测 tool/exec 不需要 msToken/a_bogus，直接拿 doc/get 的 URL 换路径就能用。
    if (!execUrl) execUrl = execUrlFromDocUrl(docUrl)
    const href = await c.evaluate(`location.pathname`)
    const conversationId = (String(href || '').match(/\/chat\/(\d+)/) || [])[1] || ''
    if (!conversationId) throw new Error('从页面地址里取不到会话 id（当前页不是画布会话）')

    const txt = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(docUrlSafe)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include",
        body: JSON.stringify({ req: { conversation_id: ${JSON.stringify(conversationId)}, canvas_workspace_id: "", need_idgen_session: true } }) });
      return await r.text();
    })()`, 45000)
    let j
    try { j = JSON.parse(txt) } catch { throw new Error('doc/get 返回的不是 JSON：' + String(txt).slice(0, 200)) }
    if (j.code !== 0) throw new Error('doc/get 失败 code=' + j.code + ' ' + (j.msg || ''))
    const snap = j.data?.snapshot
    const items = snap?.doc?.items || {}
    const workspaceId = snap?.canvas_workspace_id || snap?.doc?.canvas_workspace_id || ''
    if (!workspaceId) throw new Error('画布返回里没有 canvas_workspace_id')
    return { execUrl, docUrl: docUrlSafe, conversationId, workspaceId, version: String(snap?.version || ''), items }
  } finally { c.close() }
}

/** 读画布全部节点（需要 workspace id 与会话 id）。 */
export async function fetchCanvasDoc(port, { workspaceId, conversationId, docUrl }) {
  const c = await connectCanvas(port)
  try {
    const u = docUrl || (await c.evaluate(`(()=>{const a=performance.getEntriesByType("resource").map(e=>e.name).filter(x=>x.includes("canvas_workspace/doc/get")&&x.includes("device_platform=web"));return a[a.length-1]||""})()`)) || buildDocUrl()
    if (!u) throw new Error('找不到 doc/get 接口地址（画布没打开过）')
    const txt = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(u)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include",
        body: JSON.stringify({ req: { conversation_id: ${JSON.stringify(conversationId)}, canvas_workspace_id: ${JSON.stringify(workspaceId)}, need_idgen_session: false } }) });
      return await r.text();
    })()`, 45000)
    let j
    try { j = JSON.parse(txt) } catch { throw new Error('doc/get 返回的不是 JSON：' + String(txt).slice(0, 200)) }
    if (j.code !== 0) throw new Error('doc/get 失败 code=' + j.code + ' ' + (j.msg || ''))
    const snap = j.data?.snapshot
    const items = snap?.doc?.items || {}
    return { docUrl: u, version: String(snap?.version || snap?.doc?.version || ''), items, raw: snap }
  } finally { c.close() }
}

/**
 * 从画布节点里挑出素材节点（立绘），返回 [{ id, title, uri, width, height }]。
 * type 1 = 用户上传/导入的素材；type 101 = 画布内生成出来的图片。
 * 默认只返回 type 1（当参考图用）；generated:true 时只返回 101。
 */
export function listAssets(items, { generated = false } = {}) {
  const out = []
  for (const k of Object.keys(items || {})) {
    const it = items[k]
    const t = Number(it?.type)
    const isGen = t === 101 || String(it?.asset?.asset_key || '').includes('rc_gen_image')
    if (generated ? !isGen : (t !== 1 || isGen)) continue
    const uri = it?.asset?.asset_key || it?.asset?.image_info?.image_uri || ''
    if (!uri || String(uri).startsWith('task:')) continue
    out.push({
      id: k,
      itemId: k,
      title: it.title || '',
      uri,
      width: Number(it?.asset?.meta?.natural_width) || 0,
      height: Number(it?.asset?.meta?.natural_height) || 0,
      format: String(uri).endsWith('.png') ? 'png' : 'jpeg',
    })
  }
  return out
}

/**
 * 在画布上生成一张图（纯 HTTP）。返回 { itemId, version }，用 waitCanvasImage 等结果。
 * ratio: 'auto' | '9:16' | '2:3' | '3:4' | '1:1' | '4:3' | '3:2' | '16:9'
 */
export async function submitCanvasImage(port, { workspaceId, conversationId, execUrl, docUrl, workspaceVersion, prompt, refs = [], ratio = '9:16', model = 'Seedream 5.0 Flash' }) {
  const c = await connectCanvas(port)
  try {
    const u = execUrl || execUrlFromDocUrl(docUrl || '') || (await c.evaluate(`(()=>{const a=performance.getEntriesByType("resource").map(e=>e.name).filter(x=>x.includes("canvas_workspace/tool/exec"));return a[a.length-1]||""})()`))
    if (!u) throw new Error('找不到 tool/exec 接口地址。先在豆包里用画布出过一次图，之后就一直能用。')
    const itemId = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    const uuid = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(16).slice(2))
    const body = {
      req: {
        canvas_workspace_id: workspaceId,
        biding_item: {
          id: itemId, type: 101, title: '图片',
          transform: {
            x: -2600 + Math.random() * 800, y: 30000 + Math.random() * 800,
            width: 2048, height: 2048, rotation: 0, z_index: 60,
            flip_horizontal: false, flip_vertical: false,
          },
          status: 1, version: 1, created_by: 2, ext: {},
          asset: { asset_key: '', asset_short_url: '', type: 1, ext: {}, status: 0, image_info: { key: '', image_uri: '' } },
        },
        execute_request: {
          request_id: `canvas-image:${itemId}:${uuid}`,
          operation: {
            canvas_type: 10, generate_type: 1, use_model: model,
            prompt,
            ref_images: (refs || []).map((r) => ({ uri: r.uri, width: Number(r.width) || 768, height: Number(r.height) || 1344, format: r.format || 'png' })),
            attachments: [],
            image_param: { ratio },
          },
          canvas_context: { conversation_id: conversationId, trigger_scene: 'infinite_canvas_image_generator' },
        },
        callback_args: uuid,
        workspace_version: String(workspaceVersion || ''),
      },
    }
    const txt = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(u)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include", body: ${JSON.stringify(JSON.stringify(body))} });
      return await r.text();
    })()`, 60000)
    let j
    try { j = JSON.parse(txt) } catch { throw new Error('tool/exec 返回的不是 JSON：' + String(txt).slice(0, 200)) }
    if (j.code !== 0) throw new Error('tool/exec 失败 code=' + j.code + ' ' + (j.msg || '') + '（签名可能过期了，重开一次画布再试）')
    return { itemId, version: String(j.data?.workspace_version || ''), execUrl: u }
  } finally { c.close() }
}

/**
 * 轮询一个节点直到出图。返回 { url, width, height, uri }。
 * url 是 image_preview（cgen_wm0，无水印）。
 */
export async function waitCanvasImage(port, { workspaceId, conversationId, docUrl, itemId, timeoutMs = 240000, intervalMs = 5000 }) {
  const c = await connectCanvas(port)
  try {
    const u = docUrl || (await c.evaluate(`(()=>{const a=performance.getEntriesByType("resource").map(e=>e.name).filter(x=>x.includes("canvas_workspace/doc/get")&&x.includes("device_platform=web"));return a[a.length-1]||""})()`)) || buildDocUrl()
    if (!u) throw new Error('找不到 doc/get 接口地址')
    const deadline = Date.now() + timeoutMs
    let last = ''
    while (Date.now() < deadline) {
      const txt = await c.evaluate(`(async()=>{
        const r = await fetch(${JSON.stringify(u)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include",
          body: JSON.stringify({ req: { conversation_id: ${JSON.stringify(conversationId)}, canvas_workspace_id: ${JSON.stringify(workspaceId)}, item_ids: [${JSON.stringify(itemId)}], need_idgen_session: false } }) });
        return await r.text();
      })()`, 45000)
      let j = null
      try { j = JSON.parse(txt) } catch { /* 忽略抖动 */ }
      if (j && j.code !== 0) throw new Error('doc/get 失败 code=' + j.code + ' ' + (j.msg || ''))
      const it = j?.data?.snapshot?.doc?.items?.[itemId]
      const a = it?.asset
      if (a) {
        const key = String(a.asset_key || '')
        const info = a.image_info || {}
        const prev = info.image_preview?.url || ''
        const w = Number(a.meta?.natural_width) || Number(info.image_preview?.width) || 0
        const h = Number(a.meta?.natural_height) || Number(info.image_preview?.height) || 0
        last = `status=${a.status} key=${key.slice(0, 40)} w=${w} h=${h}`
        if (key.includes('rc_gen_image') && prev) {
          return { url: prev, width: w, height: h, uri: key }
        }
        // 明确失败
        const gi = a.gen_task_info || {}
        if (gi.code && Number(gi.code) !== 0) {
          throw new Error('画布生成失败：' + (gi.message || ('code ' + gi.code)))
        }
      }
      await new Promise((r) => setTimeout(r, intervalMs))
    }
    throw new Error('等画布出图超时（' + Math.round(timeoutMs / 1000) + 's）。最后状态：' + (last || '没有该节点'))
  } finally { c.close() }
}

/**
 * 在画布上生成一段视频（纯 HTTP，走画布工具栏「视频生成」那条通道）。
 *
 * 事实（2026-11-27 实测，抓自桌面版画布页的 tool/exec）：
 *  - 与出图通道的差异只有三处：canvas_type 10→50、use_model 换成 seedance_*、
 *    image_param:{ratio} 换成 video_param:{duration,ratio}；
 *    trigger_scene 从 infinite_canvas_image_generator 换成 infinite_canvas_video_generator；
 *    biding_item.type 从 101 换成 102、asset.type 从 1 换成 2、asset 里是 video_info:{}。
 *  - 必须先有画布（readCanvas 能读到 workspaceId / version），否则服务端不认。
 * 返回 { itemId, version }，用 waitCanvasVideo 等结果。
 */
export async function submitCanvasVideo(port, { workspaceId, conversationId, execUrl, docUrl, workspaceVersion, prompt, duration = 5, ratio = 'auto', model = 'seedance_v2.0_mini' }) {
  const c = await connectCanvas(port)
  try {
    const u = execUrl || execUrlFromDocUrl(docUrl || '') || (await c.evaluate(`(()=>{const a=performance.getEntriesByType("resource").map(e=>e.name).filter(x=>x.includes("canvas_workspace/tool/exec"));return a[a.length-1]||""})()`))
    if (!u) throw new Error('找不到 tool/exec 接口地址。先在豆包里把画布打开一次。')
    const itemId = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    const uuid = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(16).slice(2))
    const body = {
      req: {
        canvas_workspace_id: workspaceId,
        biding_item: {
          id: itemId, type: 102, title: '视频',
          transform: {
            x: 6000 + Math.random() * 600, y: 17000 + Math.random() * 600,
            width: 2048, height: 2048, rotation: 0, z_index: 70,
            flip_horizontal: false, flip_vertical: false,
          },
          status: 1, version: 1, created_by: 2, ext: {},
          asset: { asset_key: '', asset_short_url: '', type: 2, ext: {}, status: 0, video_info: {} },
        },
        execute_request: {
          request_id: `canvas-video:${itemId}:${uuid}`,
          operation: {
            canvas_type: 50, generate_type: 1, use_model: model,
            prompt,
            video_param: { duration: Number(duration) || 5, ratio },
          },
          canvas_context: { conversation_id: conversationId, trigger_scene: 'infinite_canvas_video_generator' },
        },
        callback_args: uuid,
        workspace_version: String(workspaceVersion || ''),
      },
    }
    const txt = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(u)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include", body: ${JSON.stringify(JSON.stringify(body))} });
      return await r.text();
    })()`, 60000)
    let j
    try { j = JSON.parse(txt) } catch { throw new Error('tool/exec 返回的不是 JSON：' + String(txt).slice(0, 200)) }
    if (j.code !== 0) throw new Error('画布视频提交失败 code=' + j.code + ' ' + (j.msg || ''))
    return { itemId, version: String(j.data?.workspace_version || ''), execUrl: u }
  } finally { c.close() }
}

/**
 * 轮询一个视频节点直到出片。返回 { url, width, height, seconds, poster }。
 *
 * 判据（2026-11-27 实测）：`asset.video_info` 里出现可下载地址才算成；
 * 失败时 `asset.status===3` 且 `asset.gen_task_info.code` 非 0（实测 3 =
 * 「生成失败，请重试」——这个号没有视频渲染额度时 100% 立刻变成这个状态）。
 * **注意 `asset.asset_key` 一直是 `task:canvas-video:...` 占位，不是成品地址**，
 * 不能像出图那样靠 asset_key 判断。
 */
export async function waitCanvasVideo(port, { workspaceId, conversationId, docUrl, itemId, timeoutMs = 600000, intervalMs = 8000, onProgress }) {
  const c = await connectCanvas(port)
  try {
    const u = docUrl || (await c.evaluate(`(()=>{const a=performance.getEntriesByType("resource").map(e=>e.name).filter(x=>x.includes("canvas_workspace/doc/get")&&x.includes("device_platform=web"));return a[a.length-1]||""})()`)) || buildDocUrl()
    const deadline = Date.now() + timeoutMs
    let last = ''
    let ticks = 0
    let netErrs = 0
    while (Date.now() < deadline) {
      let txt = ''
      try {
        txt = await c.evaluate(`(async()=>{
          const r = await fetch(${JSON.stringify(u)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include",
            body: JSON.stringify({ req: { conversation_id: ${JSON.stringify(conversationId)}, canvas_workspace_id: ${JSON.stringify(workspaceId)}, item_ids: [${JSON.stringify(itemId)}], need_idgen_session: true } }) });
          return await r.text();
        })()`, 45000)
      } catch (e) {
        // 画布页偶发 `TypeError: Failed to fetch`（页面自己也被 slardar 上报了同一条）。
        // 这是网络抖动，不是任务失败 —— 视频可能还在服务端排队，必须重试而不是抛错。
        netErrs++
        last = '网络抖动(' + netErrs + ') ' + String(e.message || '').slice(0, 80)
        if (netErrs >= 8) throw new Error('轮询画布视频连续 ' + netErrs + ' 次网络失败：' + String(e.message || '').slice(0, 120))
        await new Promise((r) => setTimeout(r, intervalMs))
        continue
      }
      netErrs = 0
      let j = null
      try { j = JSON.parse(txt) } catch { /* 忽略抖动 */ }
      if (j && j.code !== 0) throw new Error('doc/get 失败 code=' + j.code + ' ' + (j.msg || ''))
      const it = j?.data?.snapshot?.doc?.items?.[itemId]
      const a = it?.asset
      if (a) {
        const vi = a.video_info || {}
        const gt = a.gen_task_info || {}
        const url = vi.video_url || vi.url || vi.play_url || vi.download_url
          || vi.video_preview?.url || vi.video?.url || ''
        const w0 = Number(vi.width) || 0
        const h0 = Number(vi.height) || 0
        const sec0 = Number(vi.duration) || 0
        // video_info 顶层没有宽高：真实规格在 video_model 这个 JSON 字符串里
        // （video_list.video_1 = {definition:'720p', vwidth, vheight, fps, bitrate}）。
        // 不解析它就只能报 0x0，下游按尺寸判画幅会全错。
        let w = w0, h = h0, sec = sec0
        if ((!w || !h || !sec) && typeof vi.video_model === 'string') {
          try {
            const vm = JSON.parse(vi.video_model)
            const vl = vm?.video_list || {}
            const first = vl.video_1 || Object.values(vl)[0] || {}
            w = w || Number(first.vwidth) || 0
            h = h || Number(first.vheight) || 0
            sec = sec || Number(vm.video_duration) || 0
          } catch { /* video_model 不是 JSON 就算了，宽高留空 */ }
        }
        last = `ast=${a.status} gt=${gt.code || 0}/${gt.message || ''} vi=${Object.keys(vi).length}`
        if (url) return { url, width: w, height: h, seconds: sec / (sec > 1000 ? 1000 : 1), poster: vi.poster_url || vi.poster || '', videoInfo: vi }
        if (gt.code && Number(gt.code) !== 0) {
          throw new Error('画布视频生成失败：' + (gt.message || ('code ' + gt.code)))
        }
        ticks++
        if (onProgress) onProgress({ stage: '等画布视频', tick: ticks, detail: last })
      }
      await new Promise((r) => setTimeout(r, intervalMs))
    }
    throw new Error('等画布视频超时（' + Math.round(timeoutMs / 1000) + 's）。最后状态：' + (last || '没有该节点'))
  } finally { c.close() }
}

/** 下载画布产出（在页面里 fetch 再转 base64 回传，避免签名与 CORS 问题）。 */
export async function downloadCanvasImage(port, url, outPath) {
  const c = await connectCanvas(port)
  try {
    const b64 = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(url)});
      if(!r.ok) throw new Error('HTTP '+r.status);
      const ab = await r.arrayBuffer();
      const u = new Uint8Array(ab); let s = '';
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
      return btoa(s);
    })()`, 120000)
    if (!b64) throw new Error('下载画布图片失败（页面没有返回内容）')
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'))
    return { path: outPath, bytes: fs.statSync(outPath).size }
  } finally { c.close() }
}

/**
 * 把画布编辑器真正打开（让 `.react-flow__pane` 挂到 DOM 上）。
 *
 * 2026-11-29 实测的事故链（用户 m20607「这三个全身图画风还是这么厚重」的底层原因）：
 *  ① `ensureCanvas()` 只用 HTTP 拿到了 workspaceId/conversationId/docUrl，**没有打开编辑器**；
 *  ② 页面停在会话列表/画布卡片那一屏时，`document.querySelectorAll('.react-flow__pane').length === 0`；
 *  ③ `uploadCanvasAsset()` 的拖拽落点用 `.react-flow__pane` 的中心，拿不到就退到窗口中心 ——
 *     文件被豆包当成「打开图片预览」（CDP 里会多出 type=webview、url=file:///.../xxx.png），
 *     于是永远抓不到 CommitImageUpload 的 uri；
 *  ④ `image.js` 那句 `.catch(() => null)` 把它降级成 meta.warnings 里的一句
 *     「画布上缺少参考图：.faceref-show-CHxxx（已按无图生成）」—— **参考图从来没喂进去**，
 *     全库 398 个豆包画布版本里只有 19 个真的带 refs。
 *
 * 打开方式：先点侧栏里标题含「画布」的会话（或当前会话），再点那张画布卡片
 * （BUTTON，文本形如「新画布 创建时间：11-27 10:07」）；点完 pane 就出现了。
 */
export async function openCanvasEditor(port, { timeoutMs = 30000 } = {}) {
  const c = await connectCanvas(port)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const paneCount = async () => {
    const n = await c.evaluate(`String(document.querySelectorAll('.react-flow__pane').length)`).catch(() => '0')
    return Number(n) || 0
  }
  const clickAt = async (p) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await c.call('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 })
    }
  }
  try {
    if (await paneCount()) return { open: true, opened: false }

    // ① 点一个画布会话（侧栏 <a href="/chat/…"> 文本里带「画布」）
    const nav = await c.evaluate(`(()=>{
      const as=[...document.querySelectorAll('a[href*="/chat/"]')].filter(a=>/画布/.test(a.textContent||''))
      if(!as.length) return 'null'
      const b=as[0].getBoundingClientRect()
      return JSON.stringify({ x:Math.round(b.x+b.width/2), y:Math.round(b.y+b.height/2) })
    })()`).catch(() => 'null')
    let pos = null
    try { pos = JSON.parse(nav || 'null') } catch { pos = null }
    if (pos) {
      await clickAt(pos)
      for (let i = 0; i < 8; i++) { await sleep(1000); if (await paneCount()) return { open: true, opened: true, via: 'sidebar' } }
    }

    // ② 点画布卡片进编辑器
    const card = await c.evaluate(`(()=>{
      const btns=[...document.querySelectorAll('button,[role=button]')]
      const hit=btns.find(e=>/创建时间/.test(e.textContent||'')) || btns.find(e=>/画布/.test(e.textContent||''))
      if(!hit) return 'null'
      const b=hit.getBoundingClientRect()
      if(b.width<8||b.height<8) return 'null'
      return JSON.stringify({ x:Math.round(b.x+b.width/2), y:Math.round(b.y+b.height/2) })
    })()`).catch(() => 'null')
    let cardPos = null
    try { cardPos = JSON.parse(card || 'null') } catch { cardPos = null }
    if (cardPos) {
      await clickAt(cardPos)
      const t0 = Date.now()
      while (Date.now() - t0 < timeoutMs) {
        await sleep(1200)
        if (await paneCount()) return { open: true, opened: true, via: 'card' }
      }
    }
    return { open: false, opened: false, pane: await paneCount() }
  } finally { c.close() }
}

/**
 * 把本地图片传进豆包，拿到可当参考图用的 uri（形如 tos-cn-i-a9rns2rl98/<hash>.png）。
 *
 * 事实（2026-11-25 实测）：
 *  - 画布页没有 input[type=file]，fileChooser 也不触发，只有 CDP 拖拽这条路；
 *  - 拖进去后页面自己会发 ApplyImageUpload → 直传 TOS → CommitImageUpload →
 *    alice/message/get_file_url → alice/resource/register，**uri 就在 get_file_url 的
 *    请求体里**；
 *  - 但画布 items 里不会因此多出 type:1 节点（轮询 8×3s 全程只有旧的 type:101），
 *    所以不能靠 readCanvas 找新增素材，只能靠页面里挂钩子记录请求体。
 * 返回 { dropped, file, uri, width, height, format }；拿不到 uri 时返回 pending。
 */
export async function uploadCanvasAsset(port, filePath, { timeoutMs = 90000 } = {}) {
  if (!fs.existsSync(filePath)) throw new Error('素材文件不存在：' + filePath)
  const abs = path.resolve(filePath)
  const c = await connectCanvas(port)
  const seen = []
  // 页面里的 fetch/XHR 钩子抓不到（上传由渲染进程的 native/worker 发起），
  // 只有 CDP 的 Network domain 能拿到请求体。
  c.ws.addEventListener('message', (ev) => {
    try {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
      if (m.method !== 'Network.requestWillBeSent') return
      const r = m.params?.request
      if (!r) return
      if (/CommitImageUpload|resource\/register|get_file_url/.test(r.url)) seen.push({ u: r.url, b: r.postData || '' })
    } catch { /* 忽略非 JSON 帧 */ }
  })
  try {
    await c.call('Network.enable')

    // 先把编辑器打开：没挂 react-flow 时的拖拽会被当成「打开图片预览」，永远抓不到 uri
    const paneNum = Number(await c.evaluate(`String(document.querySelectorAll('.react-flow__pane').length)`).catch(() => '0')) || 0
    if (!paneNum) {
      try { await openCanvasEditor(port) } catch { /* 打不开就按旧路径试一次 */ }
    }

    // 落点：react-flow 画布区中心（旧代码写死 x=1500 超出 1186 宽窗口 → 拖到窗口外）
    const box = JSON.parse(await c.evaluate(`(()=>{
      const el = document.querySelector('.react-flow__pane, .canvasSurface-ODi9f6, .react-flow');
      const r = el ? el.getBoundingClientRect() : { x: 0, y: 0, width: innerWidth, height: innerHeight };
      return JSON.stringify({ x: Math.round(r.x + r.width * 0.5), y: Math.round(r.y + r.height * 0.5) });
    })()`) || '{"x":600,"y":400}')

    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await c.call('Input.dispatchDragEvent', { type, x: box.x, y: box.y, data: { items: [], files: [abs], dragOperationsMask: 1 } })
      await new Promise((r) => setTimeout(r, 400))
    }

    const URI_RE = /tos-cn-i-[a-z0-9]+\/[A-Za-z0-9_\-]+\.(png|jpe?g|webp)/
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1500))
      for (const it of seen) {
        // ① CommitImageUpload 的 body 里 SessionKey 是 base64 JSON，含 StoreUris
        if (/CommitImageUpload/.test(it.u)) {
          try {
            const j = JSON.parse(it.b)
            if (j.SessionKey) {
              const dec = Buffer.from(String(j.SessionKey), 'base64').toString('utf8')
              const m = dec.match(URI_RE)
              if (m) {
                const uri = m[0]
                const dim = await probeSize(c, uri)
                return { dropped: true, file: abs, uri, width: dim.w, height: dim.h, format: fmtOf(uri), via: 'CommitImageUpload' }
              }
            }
          } catch { /* 换下一条 */ }
        }
        // ② get_file_url / resource/register 的 body 直接带 uri
        if (/resource\/register|get_file_url/.test(it.u)) {
          const m = String(it.b).match(URI_RE)
          if (m) {
            const uri = m[0]
            const dim = await probeSize(c, uri)
            return { dropped: true, file: abs, uri, width: dim.w, height: dim.h, format: fmtOf(uri), via: 'register' }
          }
        }
      }
    }
    return { dropped: true, file: abs, pending: true, seen: seen.map((s) => s.u.slice(0, 60)), note: '文件已发送，但没在请求里抓到上传后的 uri' }
  } finally { c.close() }
}

/** 上传后的 uri 取不到自然宽高时，用页面 Image 探一次。 */
async function probeSize(c, uri) {
  try {
    const raw = await c.evaluate(`(()=>{const i=new Image();return new Promise(r=>{i.onload=()=>r(JSON.stringify({w:i.naturalWidth,h:i.naturalHeight}));i.onerror=()=>r('{}');i.src='https://p3-flow-imagex-sign.byteimg.com/'+${JSON.stringify(uri)}})})()`)
    const j = JSON.parse(raw || '{}')
    return { w: j.w || 0, h: j.h || 0 }
  } catch { return { w: 0, h: 0 } }
}

function fmtOf(uri) {
  if (/\.png$/i.test(uri)) return 'png'
  if (/\.webp$/i.test(uri)) return 'webp'
  return 'jpeg'
}

/**
 * 给「还没有画布工作区」的会话新建一个空画布。
 *
 * 背景（2026-11-27 实测）：14 个豆包号里只有 1 个能走画布视频通道，其余报
 * `11902 canvas workspace is not available in this conversation`。之前一直以为
 * 桌面版没有创建画布的入口 —— 错。正确路径是 UI 上的三步：
 *   ① 侧栏「新工作任务」(data-testid=create_office_task_button) → 进「工作区模式」
 *      （判据：底栏出现 general-agent-skill-button「技能」按钮）
 *   ② 点「技能」→ 面板「快捷功能(5)」里的「创建画布 · 在无限画布中自由创建图片与视频」
 *   ③ 该动作实际就是一次 POST canvas_workspace/doc/create
 *
 * 所以不需要点 UI —— 直接重放这一步即可。实测请求体（抓自真实点击）：
 *   {"req":{"conversation_id":"0","title":"新画布","initial_assets":[],
 *           "create_new_conversation":true, "conversation_init_ext":"..."}}
 * `conversation_init_ext` 是「本地电脑/云电脑」的 agent 运行参数，画布本身不需要它；
 * 只发 conversation_id/title/initial_assets/create_new_conversation 四字段即可，
 * 实测返回 `{"code":0,...,"snapshot":{"canvas_workspace_id":"cws_...","version":"1"},
 * "conversation_id":"38456722360377090"}`。
 *
 * @returns {{workspaceId:string, conversationId:string, version:string, docUrl:string, execUrl:string, title:string}}
 */
export async function createCanvas(port, { title = '新画布', docUrl = '' } = {}) {
  const c = await connectCanvas(port)
  try {
    // 取一个「页面自己用过的」doc/get URL 当模板（含 device_platform=web 的那条），
    // 抓不到就用 buildDocUrl()。绝不使用极简的 ?version_code=20800&ai（会 710010202）。
    let base = docUrl
    if (!base) {
      const urls = await c.evaluate(`JSON.stringify(performance.getEntriesByType("resource").map(e=>e.name).filter(u=>/canvas_workspace\\/doc\\/get/.test(u)))`)
      const all = JSON.parse(urls || '[]')
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i].includes('device_platform=web')) { base = all[i]; break }
      }
      if (!base) base = buildDocUrl()
    }
    const createUrl = String(base).replace('/canvas_workspace/doc/get', '/canvas_workspace/doc/create')
    const txt = await c.evaluate(`(async()=>{
      const r = await fetch(${JSON.stringify(createUrl)}, { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"include",
        body: JSON.stringify({ req: { conversation_id: "0", title: ${JSON.stringify(title)}, initial_assets: [], create_new_conversation: true } }) });
      return await r.text();
    })()`, 45000)
    let j
    try { j = JSON.parse(txt) } catch { throw new Error('doc/create 返回的不是 JSON：' + String(txt).slice(0, 200)) }
    if (j.code !== 0) throw new Error('doc/create 失败 code=' + j.code + ' ' + (j.msg || ''))
    const snap = j.data?.snapshot || {}
    const workspaceId = snap.canvas_workspace_id || snap.doc?.canvas_workspace_id || ''
    const conversationId = j.data?.conversation_id || ''
    if (!workspaceId) throw new Error('doc/create 返回里没有 canvas_workspace_id')
    if (!conversationId) throw new Error('doc/create 返回里没有 conversation_id')
    return {
      workspaceId,
      conversationId,
      version: String(snap.version || '1'),
      docUrl: base,
      execUrl: execUrlFromDocUrl(base),
      title: snap.doc?.title || title,
    }
  } finally { c.close() }
}

export default {
  connectCanvas, readCanvas, fetchCanvasDoc, listAssets,
  submitCanvasImage, waitCanvasImage, downloadCanvasImage, uploadCanvasAsset, openCanvasEditor,
  submitCanvasVideo, waitCanvasVideo, createCanvas,
}
