/**
 * 千问桌面版生图通道 —— CDP 驱动 UI 自动化
 *
 * 为什么走 UI 而不是纯 HTTP：
 *   chat2.qianwen.com/api/v2/chat 带阿里风控签名头（clt-acs-sign / eo-clt-actkn /
 *   bx-umidtoken / x-xsrf-token …），纯 HTTP 无法复现。跟豆包桌面版画布一样，
 *   走「CDP 驱动界面 → 等 DOM 出图 → 抓 URL 下载落盘」。
 *
 * 三个必须记住的坑（都是实测踩出来的，2026-11-28）：
 *   1. 窗口最小化（document.visibilityState==='hidden'）时，CDP 的
 *      Input.dispatchMouseEvent 全部静默空转、不报错 —— 出图前必须先恢复窗口可见。
 *      恢复要绕 Windows 前台锁：Alt 键 + AttachThreadInput + SetForegroundWindow。
 *   2. 输入框是 Slate editor（contenteditable），execCommand('insertText') 和
 *      CDP Input.insertText 都不触发 React state，发送键一直 disabled。
 *      必须 Input.dispatchKeyEvent 逐字符 keyDown(text/key/unmodifiedText)+keyUp。
 *   3. 生成图判据是 img[src*="workspace-zb-cdn.qianwen.com"] 且 naturalWidth>200，
 *      排除 rounded-full 头像。不是 qianwen.alicdn.com/upload（那是模板示例图）。
 *      auth_key 是临时链接，出图后立刻下载。
 *
 * 返回统一 { buffer, ext, meta }，由调用方落盘。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const DEFAULT_PORT = 9330
const GEN_DOMAIN = 'workspace-zb-cdn.qianwen.com'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 找千问桌面版的 exe。
 *
 * 以前这里把 `E:\Qianwen\Qianwen.exe` 写死在报错文案里 —— 那是我这台机器的
 * 安装位置，别人装到 C:\Users\xxx\AppData\Local\Qianwen 就完全对不上。
 * 现在按「显式配置 → 常见安装位置 → 从运行中的进程反查」的顺序找，
 * 找不到就只说「没找到」，让用户自己填路径。
 *
 * 环境变量 MANJU_QIANWEN_EXE 可以强制指定（给非常规安装位置用）。
 */
export function findQwenExe() {
  const fromEnv = (process.env.MANJU_QIANWEN_EXE || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const candidates = [
    path.join(local, 'Qianwen', 'Qianwen.exe'),
    path.join(local, 'Programs', 'Qianwen', 'Qianwen.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Qianwen', 'Qianwen.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Qianwen', 'Qianwen.exe'),
    path.join(os.homedir(), 'Qianwen', 'Qianwen.exe'),
  ]
  for (const p of candidates) {
    try { if (existsSync(p)) return p } catch { /* 权限/非法路径，跳过 */ }
  }

  // 最后一招：已经在跑的千问进程，直接问它自己装在哪
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "@(Get-Process -Name Qianwen -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path)",
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
    if (out && existsSync(out)) return out
  } catch { /* 没在跑或没有权限，按没找到处理 */ }

  return ''
}

/** 生成「怎么把千问带调试端口拉起来」的提示。找不到 exe 时给通用写法。 */
function qwenLaunchHint(port) {
  const exe = findQwenExe()
  const target = exe || '<千问桌面版安装目录>\\Qianwen.exe'
  const dir = exe ? path.dirname(exe) : '<千问桌面版安装目录>'
  return `Stop-Process -Name Qianwen -Force; Remove-Item Env:ELECTRON_RUN_AS_NODE; `
    + `Start-Process '${target}' -ArgumentList '--remote-debugging-port=${port}' -WorkingDirectory '${dir}'`
}

// 恢复千问窗口可见的 PowerShell：枚举 Qianwen 进程的顶层窗口，Alt 解除前台锁，
// AttachThreadInput 绕过前台进程限制，逐个 SW_RESTORE + SW_SHOW + 置顶激活。
const RESTORE_PS = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class QW {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk,byte scan,uint flags,IntPtr extra);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a,uint b,bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@
$qprocs = @(Get-Process -Name Qianwen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
if ($qprocs.Count -eq 0) { exit 2 }
[QW]::keybd_event(0x12,0,0,[IntPtr]::Zero)
[QW]::keybd_event(0x12,0,2,[IntPtr]::Zero)
$cb = [QW+EnumWindowsProc]{ param($h,$l)
  $procId=0; [void][QW]::GetWindowThreadProcessId($h,[ref]$procId)
  if ($qprocs -contains [int]$procId) {
    [void][QW]::ShowWindow($h,9)
    [void][QW]::ShowWindow($h,5)
    $tid=[QW]::GetWindowThreadProcessId($h,[ref]$procId)
    $cur=[QW]::GetCurrentThreadId()
    [void][QW]::AttachThreadInput($cur,$tid,$true)
    [void][QW]::BringWindowToTop($h)
    [void][QW]::SetForegroundWindow($h)
    [void][QW]::AttachThreadInput($cur,$tid,$false)
  }
  return $true
}
[void][QW]::EnumWindows($cb,[IntPtr]::Zero)
exit 0
`

export function restoreQwenWindow() {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESTORE_PS], {
      stdio: 'ignore', timeout: 20000, windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

/** 探活：找到千问桌面版主页面 target。找不到就抛清晰错误。 */
export async function findQwenPage(port = DEFAULT_PORT) {
  let list
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`)
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    list = await r.json()
  } catch (e) {
    throw new Error(`千问桌面版 CDP ${port} 连不上（${e.message}）。请先启动：${qwenLaunchHint(port)}`)
  }
  const page = list.find((t) => t.type === 'page' && /qianwen\.com\/desktop-app/.test(t.url || ''))
  if (!page) throw new Error(`CDP ${port} 上没有千问主页面（desktop-app），只有：${list.filter((t) => t.type === 'page').map((t) => t.url).join(', ')}`)
  return page
}

/** 连一个 CDP page target，返回 { send, ev, click, typeChars, close }。 */
async function connect(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let seq = 0
  const pending = new Map()
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  }
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  function send(method, params = {}) {
    const id = ++seq
    return new Promise((res) => { pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) })
  }
  async function ev(expression) {
    const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || 'eval error')
    return m.result?.result?.value
  }
  async function click(x, y) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await sleep(70)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }
  async function typeChars(text) {
    // Slate editor 只认真实键盘事件，insertText 不触发 React state
    for (const ch of text) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch })
    }
  }
  return { ws, send, ev, click, typeChars, close: () => ws.close() }
}

const EDITOR_JS = `(()=>{const e=[...document.querySelectorAll('[contenteditable=true]')].find(x=>x.getBoundingClientRect().width>100);return e?e.getAttribute('data-placeholder'):''})()`
const GEN_IMGS_JS = (domain) => `[...document.querySelectorAll('img')].filter(i=>/${domain}/.test(i.src||'')&&i.naturalWidth>200).map(i=>({src:i.src,w:i.naturalWidth,h:i.naturalHeight}))`

/**
 * 千问桌面版出图主函数。
 * @param p provider 配置（可带 port 覆盖默认 9330）
 * @param opts { prompt, negative, width, height, signal, onProgress, refImages, initImage }
 * @returns { buffer, ext, meta }
 */
export async function qwenImage(p, { prompt, negative = '', width, height, signal, onProgress, refImages = [], initImage }) {
  const port = Number(p.port || DEFAULT_PORT)
  const warnings = []
  if (refImages.length || initImage) warnings.push('千问桌面版通道当前只做文生图，参考图已忽略')

  const ctx = await findQwenPage(port)
  let c = await connect(ctx)

  // ① 可见性：hidden 时 CDP 鼠标点击静默失败
  let vis = await c.ev('document.visibilityState')
  if (vis !== 'visible') {
    onProgress?.({ pct: 5, stage: '恢复千问窗口' })
    restoreQwenWindow()
    await sleep(1400)
    vis = await c.ev('document.visibilityState').catch(() => 'unknown')
    if (vis !== 'visible') warnings.push(`千问窗口 visibilityState=${vis}，出图可能失败（CDP 鼠标点击在隐藏窗口会静默失败）`)
  }

  // ② 新对话 —— 拿干净的图集合，避免把历史图当新图
  await c.ev(`(()=>{const b=[...document.querySelectorAll('*')].find(x=>x.children.length===0&&(x.innerText||'').trim()==='新对话');if(b)b.click()})()`)
  await sleep(1600)
  await c.send('Page.bringToFront').catch(() => {})

  // ③ 进图像模式（placeholder 变成「支持图像生成与编辑…」）
  let ph = await c.ev(EDITOR_JS)
  if (!ph || !ph.includes('图像')) {
    await c.ev(`(()=>{[...document.querySelectorAll('button')].filter(x=>(x.innerText||'').trim()==='图像').forEach(b=>b.click())})()`)
    await sleep(1800)
    ph = await c.ev(EDITOR_JS)
  }
  if (!ph || !ph.includes('图像')) {
    c.close()
    throw new Error(`千问没能进入图像模式（placeholder=${JSON.stringify(ph)}）`)
  }

  // ④ 记录当前已有生成图 URL（做差分，只取本次新出的）
  const before = await c.ev(GEN_IMGS_JS(GEN_DOMAIN))
  const beforeSet = new Set((before || []).map((x) => x.src))

  // ⑤ 逐字符输入 prompt（Slate editor 的硬要求）
  const finalPrompt = negative ? `${prompt}. Avoid: ${negative}` : prompt
  await c.ev(`(()=>{const e=[...document.querySelectorAll('[contenteditable=true]')].find(x=>x.getBoundingClientRect().width>100);if(e){e.focus();const s=getSelection(),r=document.createRange();r.selectNodeContents(e);s.removeAllRanges();s.addRange(r)}})()`)
  await c.typeChars(finalPrompt)
  await sleep(500)

  // ⑥ 定位发送键（svg use href=#qwpcicon-sendChat 的父 operateBtn）并点击
  const btn = await c.ev(`(()=>{const u=[...document.querySelectorAll('use')].find(x=>((x.getAttribute('xlink:href')||'')+(x.getAttribute('href')||'')).includes('sendChat'));const d=u&&u.closest('[class*="operateBtn"]');if(!d)return null;const r=d.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),disabled:/disabled/.test(String(d.className))}})()`)
  if (!btn) { c.close(); throw new Error('找不到千问发送键（#qwpcicon-sendChat）') }
  if (btn.disabled) { c.close(); throw new Error('千问发送键仍处于 disabled —— prompt 没写进 Slate editor') }
  await c.click(btn.x, btn.y)
  onProgress?.({ pct: 15, stage: '已提交，等出图' })

  // ⑦ 轮询新图（正确判据 + 排除发送前的）。千问出图实测 30~60s。
  let got = null
  const maxWait = Number(p.waitMs || 180000)
  const step = 5000
  for (let i = 1; i * step <= maxWait; i++) {
    if (signal?.aborted) { c.close(); throw new Error('已取消') }
    await sleep(step)
    const imgs = await c.ev(GEN_IMGS_JS(GEN_DOMAIN)).catch(() => [])
    const fresh = (imgs || []).filter((x) => !beforeSet.has(x.src))
    onProgress?.({ pct: Math.min(85, 15 + Math.round(i * 2)), stage: `生成中 ${i * step / 1000}s` })
    if (fresh.length) {
      // 取面积最大的一张（千问常一次出多张不同尺寸）
      got = fresh.sort((a, b) => b.w * b.h - a.w * a.h)[0]
      break
    }
  }
  c.close()
  if (!got) throw new Error(`千问 ${maxWait / 1000}s 内没出图（判据：${GEN_DOMAIN} 且 naturalWidth>200）`)

  // ⑧ auth_key 临时链接，立刻下载
  onProgress?.({ pct: 90, stage: '下载图片' })
  const resp = await fetch(got.src, { signal })
  if (!resp.ok) throw new Error(`下载千问图片失败 HTTP ${resp.status}`)
  const buf = Buffer.from(await resp.arrayBuffer())
  if (buf.length < 1000) throw new Error(`千问图片体积异常（${buf.length} bytes）`)
  const ext = /\.jpe?g(\?|$)/i.test(got.src) ? 'jpg' : 'png'

  return {
    buffer: buf,
    ext,
    meta: {
      provider: '千问桌面版',
      width: got.w,
      height: got.h,
      url: got.src,
      warnings,
    },
  }
}

export default qwenImage
