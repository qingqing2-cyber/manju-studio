/**
 * 云端 T4 通道（Kaggle kernel 自动拉起，用完自动退出）。
 *
 * 每台云端 runtime 里跑着一个 ComfyUI（MOSS-Image int8 + Wan2.2 TI2V-5B GGUF），
 * 用 cloudflared quick tunnel 暴露成一个 trycloudflare.com 地址。地址**每次重启都变**，
 * 所以 provider 配置里不存 URL，只存账号名（profile）；真正地址每次从这里解析：
 *
 *   1. 读 E:\\agy-colab-plugin\\_cloud\\tunnels_<profile>.json（kaggle-ensure.ps1 写的）
 *   2. 探测 {url}/system_stats（3 秒超时，结果缓存 20 秒）
 *   3. 不通且 allowStart 时，后台拉起 kaggle-ensure.ps1 -Slug <x> -Profile <x> 拿新地址
 *
 * 图片侧完全复用 image.js 的 comfyui()（它本来就是纯 HTTP：
 * /upload/image → /prompt → /history → /view），这里只管把 baseUrl 换成云端的。
 * 视频侧 graph 与 comfyui-video.js 的 Wan 那条相同，但首帧上传与成片取回
 * 都要走 HTTP（云端没有本地 output 目录）。
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import { framesFor, fitVideoSize, secondsFor } from './comfyui-video.js'
import { refCapOf } from './model-refcap.js'
import { resolve as resolveLocal } from './local-paths.js'

// 部署脚本目录由「设置 → 开发者 → 本地服务 → 云端 T4」管，不再写死本机路径
const CLOUD_DIR = resolveLocal('cloud-t4', 'home')
const KAGGLE_ENSURE_PS1 = join(CLOUD_DIR, 'kaggle-ensure.ps1')
// Kaggle kernel 首次要下 15GB 权重 + 起容器，给 35 分钟上限
const KAGGLE_ENSURE_TIMEOUT_MS = 35 * 60 * 1000
const AMD_ENSURE_PS1 = join(CLOUD_DIR, 'amd-ensure.ps1')
// AMD 实例排队 + 首次部署 ComfyUI/权重更慢，给 45 分钟上限
const AMD_ENSURE_TIMEOUT_MS = 45 * 60 * 1000

// ---- AMD 空闲自动关机 -------------------------------------------------------
// 一条龙的另一半：实例开起来以后不能一直烧额度。
// 规则：每次真正打到云端（本地代理转发一次）就写一次心跳；后台看门狗发现
// 心跳超过 idleMinutes 分钟没动，就 DELETE 实例（1 积分/次，下次点生成自动重建）。
// 看门狗是本进程的子进程，app 退出就跟着结束 —— 不会留下野进程乱关别人的实例。
const AMD_IDLE_PS1 = join(CLOUD_DIR, "amd-idle.ps1")
const AMD_HEARTBEAT = join(CLOUD_DIR, "amd_heartbeat.json")
let idleChild = null
let idleLast = 0

/** 写心跳（只有真正在干活时才调）。节流 5 秒，避免高频轮询把盘刷爆。 */
export function touchHeartbeat(profile) {
  if (String(profile) !== "amd") return
  const now = Date.now()
  if (now - idleLast < 5000) return
  idleLast = now
  try {
    writeFileSync(AMD_HEARTBEAT, JSON.stringify({ ts: now, at: new Date(now).toISOString() }), "utf8")
  } catch { /* 写不进去就算了，不影响出图 */ }
}

// 2026-12-05：探活不算「在用」。以前 /system_stats 探活也会刷心跳，
// 结果前端一开着，20 秒一次的探活就把心跳永远刷新鲜，15 分钟闲置永远等不到，
// 实例一直不关。只有提交任务 / 查结果 / 取文件 / 中止才算真实活动。
const ACTIVITY_PREFIXES = ["/prompt", "/history", "/view", "/queue", "/interrupt", "/upload"]
export function isActivityPath(u) {
  const p = String(u || "").split("?")[0]
  return ACTIVITY_PREFIXES.some((x) => p.startsWith(x))
}

/** 心跳多久没动（分钟）。没有心跳文件时返回 Infinity（视为从未使用）。 */
export function idleMinutes() {
  try {
    const j = JSON.parse(readFileSync(AMD_HEARTBEAT, "utf8"))
    const ts = Number(j?.ts) || 0
    if (!ts) return Infinity
    return (Date.now() - ts) / 60000
  } catch {
    return Infinity
  }
}

/** 拉起看门狗（幂等）。cloudEndpoint 在实例就绪后调用一次。minutes 默认 15。 */
export function ensureIdleWatch(minutes = 15) {
  if (idleChild && idleChild.exitCode === null) return { running: true, pid: idleChild.pid }
  try {
    // 2026-12-05：detached 必须 true 并 unref()。以前是 detached:false —— 看门狗挂在
    // Electron 主进程下，工坊一关就跟着死，实例再没人管；用户说的「实例你又没有关」
    // 有一半是这个原因（另一半是 amd-idle.ps1 里 `& $PRB` 漏了 $PY）。
    idleChild = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", AMD_IDLE_PS1, "-IdleMin", String(minutes)], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    })
    idleChild.unref()
    idleChild.on("error", () => { idleChild = null })
    idleChild.on("exit", () => { idleChild = null })
    return { running: true, pid: idleChild.pid, minutes }
  } catch (e) {
    return { running: false, error: String(e?.message || e) }
  }
}

/** 看门狗状态（设置页显示用）。 */
export function idleWatchState() {
  return {
    running: Boolean(idleChild && idleChild.exitCode === null),
    pid: idleChild?.pid || 0,
    idleMinutes: idleMinutes(),
    heartbeat: AMD_HEARTBEAT,
  }
}

/** 主动收掉看门狗（测试用）。 */
export function stopIdleWatch() {
  try { idleChild?.kill() } catch { /* ignore */ }
  idleChild = null
}



// ---- 本地 CONNECT 反向代理 --------------------------------------------------
// 工坊（Electron 33 / Node 20）的 fetch 不走系统代理，而 trycloudflare.com 的
// 域名解析与连接必须经 Clash。所以这里为每个账号起一个 127.0.0.1 端口，
// 把收到的请求经 Clash 的 CONNECT 隧道转发给当前的 trycloudflare 地址。
// 远端地址每次请求都从 tunnels_<profile>.json 重读——隧道换址后本地端口不变，
// image.js / video.js 的 baseUrl 因此可以写成常量。
const PROXY_PORT = { kaggle: 18191, amd: 18192, kaggle2: 18193 }
const CLASH = { host: '127.0.0.1', port: 7897 }
const proxyServers = new Map()

function remoteHost(profile) {
  const u = readTunnel(profile)
  if (!u) return null
  try {
    return new URL(u).host
  } catch {
    return null
  }
}

function forwardViaProxy(req, res, host) {
  const dbg = (...a) => { try { console.error('[cloud-proxy]', ...a) } catch { /* ignore */ } }
  const fail = (why) => {
    dbg('fail', why, 'host', host)
    try { res.destroy() } catch { /* already gone */ }
  }
  // 收齐本地请求 body（转发用最小请求头，避免透传头把远端搞挂）
  const chunks = []
  req.on('data', (d) => chunks.push(d))
  req.on('error', () => fail('req aborted'))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const entry = net.connect(CLASH.port, CLASH.host)
    entry.on('error', (e) => fail('entry ' + e.message))
    entry.setTimeout(10 * 60 * 1000, () => fail('entry timeout')) // TTS 首次加载模型可能 >2min
    let head = ''
    const ondata = (d) => {
      head += d.toString('latin1')
      const sep = head.indexOf('\r\n\r\n')
      if (sep < 0) return
      const status = head.slice(0, sep)
      const extra = head.slice(sep + 4)
      entry.removeListener('data', ondata)
      if (!/^HTTP\/1\.[01] 200/.test(status)) return fail('connect bad: ' + status.slice(0, 80))
      // CONNECT 200 响应与 TLS server hello 可能在同一个 TCP 包里：
      // 把 header 之后已读到的字节回填给 socket，否则 tls.connect 握手丢数据。
      if (extra) { try { entry.unshift(Buffer.from(extra, 'latin1')) } catch { /* ignore */ } }
      const sock = tls.connect({ socket: entry, servername: host })
      sock.on('error', (e) => fail('tls ' + e.message))
      sock.on('secureConnect', () => {
        let out = `${req.method} ${req.url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n`
        if (body.length) {
          const ct = req.headers['content-type']
          if (ct) out += `Content-Type: ${ct}\r\n`
          out += `Content-Length: ${body.length}\r\n`
        }
        out += '\r\n'
        sock.write(out)
        if (body.length) sock.write(body)
        dbg('sent', req.method, req.url, 'body', body.length)
      })
      // 按 Content-Length / chunked 终止块判断完成，不依赖 sock 'end'
      // （uvicorn/FastAPI 默认 keep-alive，请求里的 connection: close 未必被尊重）
      let buf = Buffer.alloc(0)
      let done = false
      const finish = () => {
        if (done) return
        done = true
        try {
          const idx = buf.indexOf('\r\n\r\n')
          if (idx < 0) return res.writeHead(502).end()
          const lines = buf.slice(0, idx).toString('latin1').split('\r\n')
          const m = lines[0].match(/^HTTP\/1\.[01] (\d+)/)
          const code = m ? Number(m[1]) : 502
          const headers = {}
          let chunked = false
          for (let i = 1; i < lines.length; i++) {
            const c = lines[i].indexOf(':')
            if (c < 0) continue
            const k = lines[i].slice(0, c).trim().toLowerCase()
            const v = lines[i].slice(c + 1).trim()
            if (k === 'transfer-encoding') { if (/chunked/i.test(v)) chunked = true; continue }
            if (k === 'content-length') continue // 重算
            headers[k] = v
          }
          let rbody = buf.slice(idx + 4)
          if (chunked) {
            const parts = []
            let i = 0
            while (i < rbody.length) {
              const nl = rbody.indexOf('\r\n', i)
              if (nl < 0) break
              const size = parseInt(rbody.slice(i, nl).toString('latin1').split(';')[0], 16)
              if (!size) break
              parts.push(rbody.slice(nl + 2, nl + 2 + size))
              i = nl + 2 + size + 2
            }
            rbody = Buffer.concat(parts)
          }
          headers['content-length'] = String(rbody.length)
          delete headers['content-encoding']
          dbg('respond', req.method, req.url, code, 'bytes', rbody.length)
          res.writeHead(code, headers)
          res.end(rbody)
        } catch {
          try { res.writeHead(502).end() } catch { /* ignore */ }
        }
      }
      const complete = () => {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx < 0) return false
        const head = buf.slice(0, idx).toString('latin1').toLowerCase()
        const body = buf.slice(idx + 4)
        if (/transfer-encoding:\s*chunked/.test(head)) {
          let i = 0
          while (i < body.length) {
            const nl = body.indexOf('\r\n', i)
            if (nl < 0) return false
            const size = parseInt(body.slice(i, nl).toString('latin1').split(';')[0], 16)
            if (isNaN(size)) return false
            if (size === 0) return true
            i = nl + 2 + size + 2
            if (i > body.length) return false
          }
          return false
        }
        const cm = head.match(/content-length:\s*(\d+)/)
        if (cm) return body.length >= Number(cm[1])
        return false
      }
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        if (complete()) finish()
      })
      sock.on('end', finish)
      res.on('close', () => { try { sock.destroy() } catch { /* ignore */ } })
    }
    entry.on('data', ondata)
    entry.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
  })
}

function ensureProxy(profile) {
  if (proxyServers.has(profile)) return
  // bridge 模式：本地端口由 amd_bridge.py 直接监听（实例内网不通隧道），这里不能再抢
  if (readTunnelMode(profile) === 'bridge') return
  const port = PROXY_PORT[profile] || 18190
  const srv = http.createServer((req, res) => {
    const host = remoteHost(profile)
    if (!host) {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end("云端隧道还没就绪，稍后重试")
      return
    }
    if (isActivityPath(req.url)) touchHeartbeat(profile)
    forwardViaProxy(req, res, host)
  })
  srv.on('clientError', (_e, socket) => socket.destroy())
  // 端口被占（另一个实例已经在跑、或上次没退干净）不能让整个进程崩掉：
  // 没有 'error' 监听的 Server 一 EADDRINUSE 就是 uncaught，会带走主进程。
  // 这里记下来、当作「代理没起来」，云端通道自然探测失败，其余功能照常。
  srv.on('error', (e) => {
    proxyError.set(profile, String(e?.code || e?.message || e))
    try { srv.close() } catch { /* ignore */ }
    proxyServers.delete(profile)
  })
  try {
    srv.listen(port, '127.0.0.1')
  } catch (e) {
    proxyError.set(profile, String(e?.code || e?.message || e))
    return
  }
  proxyServers.set(profile, srv)
}

/** 代理起不来的原因（端口占用等）。空 = 正常。 */
const proxyError = new Map()

export function cloudProxyError(profile) {
  return proxyError.get(String(profile || '').toLowerCase()) || ''
}

/** 本地代理地址（恒定，工坊各处 baseUrl 都用它）。 */
function localBase(profile) {
  ensureProxy(profile)
  return `http://127.0.0.1:${PROXY_PORT[profile] || 18190}`
}

// ---- 探测缓存：listProviders 是同步的，所以 ready 用上一次的结果（20 秒内有效）
const probeCache = new Map() // profile -> { online, ts, url }

function tunnelFile(profile) {
  return join(CLOUD_DIR, `tunnels_${profile}.json`)
}

function readTunnel(profile) {
  try {
    const f = tunnelFile(profile)
    if (!existsSync(f)) return null
    const j = JSON.parse(readFileSync(f, 'utf8'))
// ts 有两种写法：早期脚本写 ToUnixTimeMilliseconds()，kaggle-tunnel.ps1 早期写的是
    // ToUnixTimeSeconds()。原来这里一律当毫秒减，秒级时间戳会被算成「1970 年」，
    // 于是 kaggle 的隧道文件永远被判过期 → remoteHost 返回 null → 本地代理回 502
    // → cloudEndpoint 返回 ''，界面显示「未配置」。2026-11-28 之前 MOSS 一直「用不了」
    // 就是这个原因（另一处误判是 baseUrl:'' 被当成没填，见 store.js）。
    // 现在两种单位都认：>1e12 视为毫秒，否则按秒补成毫秒。
    const rawTs = Number(j.ts) || 0
    const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000
    // 超过 12 小时的记录当过期（任何云端 runtime 都不会连续活过这个量级）
    if (!j?.url || Date.now() - tsMs > 12 * 3600 * 1000) return null
    return j.url
  } catch {
    return null
  }
}

function readTunnelMode(profile) {
  try {
    const f = tunnelFile(profile)
    if (!existsSync(f)) return ''
    return String(JSON.parse(readFileSync(f, 'utf8'))?.mode || '')
  } catch {
    return ''
  }
}

async function probeUrl(base) {
  try {
    const r = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(4000) })
    return r.ok
  } catch {
    return false
  }
}

/** 同步读缓存（给通道列表用）。探测在后台刷新，状态最多滞后 20 秒。
 *  profile='auto'：两台账号任一在线即视为在线（列表 ready 用）。 */
export function cloudProbeCached(profile) {
  if (profile === 'auto') {
    let best = { online: false, ts: 0, url: '' }
    for (const p of ['kaggle', 'kaggle2', 'amd']) {
      const r = cloudProbeCached(p)
      if (r.online) return r
      if (r.ts > best.ts) best = r
    }
    return best
  }
  const c = probeCache.get(profile)
  if (c && Date.now() - c.ts < 20000) return c
  // 缓存过期：后台刷新（不 await），先返回旧值
  refreshProbe(profile)
  return c || { online: false, ts: 0, url: '' }
}

async function refreshProbe(profile) {
  const online = readTunnel(profile) ? await probeUrl(localBase(profile)) : false
  probeCache.set(profile, { online, ts: Date.now(), url: online ? localBase(profile) : '' })
}

/** 主动探测（设置页「测试」按钮用）。返回 { online, url }。 */
export async function cloudProbe(profile) {
  await refreshProbe(profile)
  return probeCache.get(profile) || { online: false, url: '' }
}

/**
 * 解析云端地址（本地代理端口，远端 trycloudflare 地址由代理层动态跟随）。
 * 不通时按需拉起 kaggle-ensure.ps1（首次要等云端 ComfyUI 装载，10-15 分钟）。
 * @returns {Promise<string>} baseUrl，拉不起来返回 ''
 */
export async function cloudEndpoint(profile, { allowStart = true } = {}) {
  // auto = 两台账号谁在线用谁、都在线轮转（图片 auto 通道直接传 'auto' 进来）
  if (profile === 'auto') {
    const picked = await cloudPick()
    if (!picked) return ''
    profile = picked.profile
  }
  const base = localBase(profile)
  // 2026-11-28 实拍事故：批处理刚拉起时本地转发口还没 listen 完，第一次探活必然失败
  // → 直接掉进下面的 kaggle-ensure 分支 → 去 push 新 kernel（35 分钟），把正在跑
  // ComfyUI 的在线实例挤掉。探活要重试几次再下结论，不能拿一次瞬时的 ECONNREFUSED
  // 当"云端挂了"。4 × 800ms 最多多花 3.2 秒，换来不误杀在线实例。
  if (readTunnel(profile)) {
    for (let i = 0; i < 4; i++) {
      if (await probeUrl(base)) { touchHeartbeat(profile); ensureIdleWatch(15); return base }
      if (i < 3) await new Promise((r) => setTimeout(r, 800))
    }
  }
  if (!allowStart) return ''
  // Kaggle 全自动：kaggle-ensure.ps1 走官方 API push kernel -> 轮询日志流拿 URL
  // -> 经 Clash 探活写 tunnels_kaggle.json。首次要下 15GB 权重，给 30 分钟。
  // 两台 Kaggle 机器各推自己的 kernel：kcloud-moss 出图 / kcloud-wan 出视频
  // AMD Radeon Cloud 全自动：建实例 -> 部署 ComfyUI -> rc-tunnel 开洞 -> 落 tunnels_amd.json
  if (profile === 'amd') {
    try {
      const out = await new Promise((resolve) => {
        const child = spawn(
          'powershell',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', AMD_ENSURE_PS1, '-Profile', profile],
          { windowsHide: true },
        )
        let s = ''
        const timer = setTimeout(() => child.kill(), AMD_ENSURE_TIMEOUT_MS)
        child.stdout.on('data', (d) => { s += d })
        child.stderr.on('data', (d) => { s += d })
        child.on('error', () => { clearTimeout(timer); resolve(s) })
        child.on('close', () => { clearTimeout(timer); resolve(s) })
      })
      const cm = out.match(/comfy=(\S+)/)
      if (cm && cm[1] !== 'NONE') {
        writeFileSync(tunnelFile(profile), JSON.stringify({ url: cm[1], ts: Date.now(), profile }), 'utf8')
      }
      probeCache.delete(profile)
      if (await probeUrl(base)) {
        touchHeartbeat(profile)
        ensureIdleWatch(15)
        return base
      }
    } catch {
      /* 拉起失败按不在线处理 */
    }
    return ''
  }

  const KAGGLE_KERNELS = {
    kaggle: { slug: 'kcloud-moss', dir: 'kaggle_kernel' },
    kaggle2: { slug: 'kcloud-wan', dir: 'kaggle_kernel_wan' },
  }
  if (KAGGLE_KERNELS[profile]) {
    try {
      const out = await new Promise((resolve) => {
        const child = spawn(
          'powershell',
          [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', KAGGLE_ENSURE_PS1,
            '-Slug', KAGGLE_KERNELS[profile].slug,
            '-Profile', profile,
            '-KernelDir', KAGGLE_KERNELS[profile].dir,
          ],
          { windowsHide: true },
        )
        let s = ''
        const timer = setTimeout(() => child.kill(), KAGGLE_ENSURE_TIMEOUT_MS)
        child.stdout.on('data', (d) => { s += d })
        child.stderr.on('data', (d) => { s += d })
        child.on('error', () => { clearTimeout(timer); resolve(s) })
        child.on('close', () => { clearTimeout(timer); resolve(s) })
      })
      const cm = out.match(/comfy=(\S+)/)
      if (cm && cm[1] !== 'NONE') {
        writeFileSync(tunnelFile(profile), JSON.stringify({ url: cm[1], ts: Date.now(), profile }), 'utf8')
      }
      probeCache.delete(profile)
      if (await probeUrl(base)) return base
    } catch {
      /* 拉起失败按不在线处理 */
    }
    return ''
  }
}

/** 云端账号都列出来（设置页显示状态用）。 */
export function cloudProfiles() {
  return ['kaggle', 'kaggle2', 'amd'].map((id) => ({
    profile: id,
    ...cloudProbeCached(id),
  }))
}

/**
 * 合并双账号：profile='auto' 时的挑选逻辑。
 * - 谁在线用谁；都在线时轮转（多张图/多条视频轮流分给两台，吞吐翻倍）。
 * @returns {Promise<{profile: string, base: string} | null>}
 */
let autoCursor = 0
export async function cloudPick() {
  const order = ['kaggle', 'kaggle2', 'amd']
  let states = order.map((p) => cloudProbeCached(p))
  // 缓存可能刚过期在后台刷新，探测结果最多滞后 20s —— 可接受。
  let online = order.filter((_p, i) => states[i]?.online)
  // 即用即部署：两台都探测不到时，逐台跑 ensure 自动重建（runtime 被回收也不怕）。
  if (!online.length) {
    for (const p of order) {
      await cloudEndpoint(p) // 内部走 ensure；comfy 活着时只是秒级 probe + start
      states = order.map((q) => cloudProbeCached(q))
      online = order.filter((_p, i) => states[i]?.online)
      if (online.length) break
    }
  }
  if (!online.length) return null
  const pick = online[autoCursor++ % online.length]
  return { profile: pick, base: localBase(pick) }
}

// ------------------------------------------------------------------ 视频

const POLL_MS = 4000
const DEFAULT_TIMEOUT_MS = 50 * 60 * 1000 // T4 比 4060 Ti 慢，3 秒镜头估 12-18 分钟

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('已取消')) }, { once: true })
  })
}

/** 首帧图上传到云端 ComfyUI 的 input，返回文件名。 */
async function uploadImage(base, imageFile, signal) {
  const buf = readFileSync(imageFile)
  const fd = new FormData()
  const name = `manju_in_${Date.now()}_${String(imageFile).split(/[\\/]/).pop().replace(/[^\w.-]/g, '_')}`
  fd.append('image', new Blob([buf]), name)
  fd.append('overwrite', 'true')
  const r = await fetch(`${base}/upload/image`, { method: 'POST', body: fd, signal })
  if (!r.ok) throw new Error(`上传首帧到云端失败 ${r.status}`)
  const j = await r.json()
  return j?.subfolder ? `${j.subfolder}/${j.name}` : j?.name || null
}

/** 轮询 /history 直到出片；失败信息原样带出。 */
async function waitForVideo(base, pid, signal, timeoutMs, onProgress) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (signal?.aborted) throw new Error('已取消')
    await sleep(POLL_MS, signal)
    let j = null
    try {
      const h = await fetch(`${base}/history/${pid}`, { signal: AbortSignal.timeout(15000) })
      if (h.ok) j = await h.json()
    } catch {
      continue // 云端偶发响应慢（tunnel 抖动），继续等
    }
    const e = j?.[pid]
    if (!e) {
      const waited = Math.round((Date.now() - t0) / 1000)
      if (waited % 30 < POLL_MS / 1000) {
        onProgress?.({ stage: `云端生成中 ${waited}s`, pct: Math.min(85, 10 + Math.round(waited / 12)) })
      }
      continue
    }
    if (e.status?.status_str === 'error') {
      const msgs = JSON.stringify(e.status?.messages ?? [])
      const oom = /out of memory|CUDA error|allocation/i.test(msgs)
      throw new Error(oom ? '云端 T4 显存不够：把分辨率/时长降一档再试。' : `云端生成失败：${msgs.slice(0, 400)}`)
    }
    const out = e.outputs ?? {}
    for (const nodeId of Object.keys(out)) {
      const v = out[nodeId]?.images?.find((x) => /\.mp4$|\.webm$|\.mov$/i.test(x.filename || ''))
      if (v) return v
    }
    throw new Error('云端生成结束了，但没找到视频文件。')
  }
  throw new Error('云端生成超时。T4 上一条 3 秒镜头要 12-18 分钟，长时间没动静就降分辨率再试。')
}

/**
 * 云端 Wan2.2 TI2V-5B：图构建与本地 comfyui-video.js 相同，
 * 差异只在「首帧 HTTP 上传、成片 HTTP 下载」。
 * 返回 { path, seconds, duration }（与 generateLocalVideo 同形）。
 */
export async function cloudVideo(p, opts) {
  if (isH3Model(p)) return cloudVideoH3(p, opts)
  const { prompt, imageFile, outPath, width, height, duration, signal, onProgress } = opts
  let profile = p.profile || 'kaggle'
  if (profile === 'auto') {
    const picked = await cloudPick()
    if (!picked) return { ok: false, detail: '所有云端 T4 都不在线（或拉起失败）。检查 Kaggle 配额（kaggle quota）后重试。' }
    profile = picked.profile
  }
  const base = await cloudEndpoint(profile)
  if (!base) throw new Error('云端 T4 不在线。到「设置 → 视频通道」点「测试」拉起云端，或跑桌面的「启动云端T4」。')

  const c = {
    unet: p.unet || 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
    clip: p.clip || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    vae: p.vae || 'wan2.2_vae.safetensors',
    steps: Number(p.steps ?? 20),
    cfg: Number(p.cfg ?? 5),
    shift: Number(p.shift ?? 8),
    fps: Number(p.fps ?? 16),
    sampler: p.sampler || 'euler',
    scheduler: p.scheduler || 'simple',
    // T4 16G 显存比本机 8G 富裕，画面上限放宽一档
    maxPixels: Number(p.maxPixels ?? 900000),
  }
  const frames = framesFor(duration, c.fps)
  const size = fitVideoSize(width, height, c.maxPixels)
  const negative =
    'overexposed, static, blurry, low quality, watermark, text, subtitles, worst quality, deformed, extra limbs'

  onProgress?.({ stage: '准备图与参数', pct: 5 })
  const imageName = imageFile && existsSync(imageFile) ? await uploadImage(base, imageFile, signal) : ''

  const graph = {
    1: { class_type: 'UnetLoaderGGUF', inputs: { unet_name: c.unet } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: c.clip, type: 'wan' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: c.vae } },
    4: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['2', 0] } },
    6: { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: c.shift } },
    7: {
      class_type: 'Wan22ImageToVideoLatent',
      inputs: {
        vae: ['3', 0],
        width: size.width,
        height: size.height,
        length: frames,
        batch_size: 1,
        ...(imageName ? { start_image: ['8', 0] } : {}),
      },
    },
    10: {
      class_type: 'KSampler',
      inputs: {
        model: ['6', 0],
        seed: Number(opts.seed ?? Math.floor(Math.random() * 1e9)),
        steps: c.steps,
        cfg: c.cfg,
        sampler_name: c.sampler,
        scheduler: c.scheduler,
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['7', 0],
        denoise: 1,
      },
    },
    11: { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
    12: { class_type: 'CreateVideo', inputs: { images: ['11', 0], fps: c.fps } },
    13: {
      class_type: 'SaveVideo',
      inputs: { video: ['12', 0], filename_prefix: 'manju-video/cloud-t4', format: 'auto', codec: 'auto' },
    },
  }
  if (imageName) graph[8] = { class_type: 'LoadImage', inputs: { image: imageName } }

  onProgress?.({ stage: `提交云端（${size.width}×${size.height} / ${frames} 帧 ≈ ${secondsFor(frames, c.fps)} 秒）`, pct: 8 })

  const sub = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph }),
    signal: AbortSignal.timeout(30000),
  })
  const txt = await sub.text()
  if (!sub.ok) {
    const nice = /unet_name|not in list/i.test(txt)
      ? `云端没这个模型文件（${c.unet}）：云端部署可能没完成，跑一次桌面的「启动云端T4」看部署状态。原始报错：${txt.slice(0, 200)}`
      : `云端 ComfyUI 拒绝了提交（${sub.status}）：${txt.slice(0, 300)}`
    throw new Error(nice)
  }
  const { prompt_id: pid } = JSON.parse(txt)

  const timeoutMs = Number(p?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const file = await waitForVideo(base, pid, signal, timeoutMs, onProgress)

  onProgress?.({ stage: '从云端取回成片', pct: 90 })
  const q = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? '',
    type: file.type ?? 'output',
  })
  const v = await fetch(`${base}/view?${q}`, { signal: AbortSignal.timeout(120000) })
  if (!v.ok) throw new Error(`下载云端成片失败（${v.status}）`)
  const buf = Buffer.from(await v.arrayBuffer())
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buf)

  onProgress?.({ stage: '完成', pct: 100 })
  return { path: outPath, seconds: secondsFor(frames, c.fps), duration, frames, size }
}
// ------------------------------------------------------------------ MiniMax H3

/** 模型名里带 minimax/h3 的走 H3 音视频链路（ref2va 多参考图 / fl2va 首尾帧）。 */
export function isH3Model(p) {
  const s = String(p?.model || p?.unet || "")
  return /minimax[-_.]?h3/i.test(s)
}

/** H3 的帧数是 17k+5（24fps），124 ≈ 5.17 秒；5 是下限。 */
export function framesForH3(seconds, fps = 24) {
  const s = Math.max(0.2, Number(seconds) || 5)
  const raw = Math.round(s * fps)
  const k = Math.max(0, Math.round((raw - 5) / 17))
  return 5 + 17 * k
}

/**
 * MiniMax H3 云端出片：一次出画面 + 音轨。
 *
 * 两种喂法：
 *   ref2va —— 参考图 1~9 张，提示词里用 <Picture 1> 点名（MiniMaxH3ReferenceToVideo）
 *   fl2va —— 首帧 / 尾帧精确锚定（MiniMaxH3ImageToVideo）
 * 用 p.h3Mode 选，默认 ref2va（工坊每镜都有首帧图，也能当参考图用）。
 *
 * 注意：H3 的 latent 是音视频嵌套张量，VAEDecode 自动取视频分支、
 * VAEDecodeAudio 取音频分支，所以画面和声音必须从同一个 KSampler 输出分两路解码。
 */
export async function cloudVideoH3(p, opts) {
  const { prompt, imageFile, outPath, width, height, duration, signal, onProgress } = opts
  let profile = p.profile || "amd"
  if (profile === "auto") {
    const picked = await cloudPick()
    if (!picked) return { ok: false, detail: "所有云端都不在线（或拉起失败）。" }
    profile = picked.profile
  }
  const base = await cloudEndpoint(profile)
  if (!base) throw new Error("云端不在线。到「设置 → 视频通道」点「测试」拉起，或跑桌面的「启动云端」。")

  const c = {
    unet: p.unet || "minimax_h3_ref2va_pruned_w6a8.safetensors",
    clip: p.clip || "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    vae: p.vae || "minimax_h3_video_vae_fp16.safetensors",
    audioVae: p.audioVae || "minimax_h3_audio_vae_fp32.safetensors",
    lora: p.lora || "",
    steps: Number(p.steps ?? 8),
    cfg: Number(p.cfg ?? 1),
    shiftVideo: Number(p.shiftVideo ?? 12),
    shiftAudio: Number(p.shiftAudio ?? 3),
    fps: Number(p.fps ?? 24),
    sampler: p.sampler || "euler",
    scheduler: p.scheduler || "simple",
    refSize: p.refSize || "match",
    maxPixels: Number(p.maxPixels ?? 640000),
  }
  const frames = framesForH3(duration, c.fps)
  const size = fitVideoSize(width, height, c.maxPixels)
  const mode = p.h3Mode === "fl2va" ? "fl2va" : "ref2va"

  onProgress?.({ stage: "上传参考图", pct: 5 })
  const warnings = []
  const list = Array.isArray(opts.refImages) && opts.refImages.length
    ? opts.refImages.filter((f) => f && existsSync(f))
    : imageFile && existsSync(imageFile) ? [imageFile] : []
  // 2026-12-01（用户 m01148）：上限不再写死 9，跟着当前模型走。
  // H3 视频模型 ref2va 模式官方给 9 个 ref_image 槽（ref_image_0..8）；
  // 换别的模型时上限由 core/model-refcap.js 按名字推断，没登记过的按 9 兜底。
  let h3Cap = 9
  try {
    const cap = refCapOf({ kind: "video", providerId: p.id || "comfyui-cloud", model: p.model || p.unet || "" })
    const n = Number(cap?.max)
    if (Number.isFinite(n) && n > 0) h3Cap = Math.floor(n)
  } catch {
    h3Cap = 9
  }
  const names = []
  for (const f of list.slice(0, h3Cap)) names.push(await uploadImage(base, f, signal))
  if (list.length > h3Cap) {
    warnings.push(`参考图给了 ${list.length} 张，当前视频模型只吃 ${h3Cap} 张，多出来的会被丢掉`)
  }
  if (mode === "ref2va" && !names.length) {
    throw new Error("H3 的 ref2va 模式至少要一张参考图（这一镜没有首帧图）。")
  }

  const graph = {
    1: { class_type: "UNETLoader", inputs: { unet_name: c.unet, weight_dtype: "default" } },
    2: { class_type: "CLIPLoader", inputs: { clip_name: c.clip, type: "minimax", device: "default" } },
    3: { class_type: "VAELoader", inputs: { vae_name: c.vae } },
    4: { class_type: "VAELoader", inputs: { vae_name: c.audioVae } },
  }
  let modelFrom = ["1", 0]
  if (c.lora) {
    graph[13] = {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["1", 0], lora_name: c.lora, strength_model: 1 },
    }
    modelFrom = ["13", 0]
  }
  graph[5] = {
    class_type: "MiniMaxH3SigmaShift",
    inputs: { model: modelFrom, shift_video: c.shiftVideo, shift_audio: c.shiftAudio },
  }

  if (mode === "fl2va") {
    graph[6] = {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: { clip: ["2", 0], vae: ["3", 0], prompt, width: size.width, height: size.height, length: frames },
    }
    if (names[0]) {
      graph[20] = { class_type: "LoadImage", inputs: { image: names[0] } }
      graph[6].inputs.first_frame = ["20", 0]
    }
    if (names[1]) {
      graph[21] = { class_type: "LoadImage", inputs: { image: names[1] } }
      graph[6].inputs.last_frame = ["21", 0]
    }
  } else {
    const ins = {
      clip: ["2", 0],
      vae: ["3", 0],
      audio_vae: ["4", 0],
      prompt,
      width: size.width,
      height: size.height,
      length: frames,
      ref_image_size: c.refSize,
    }
    names.forEach((n, i) => {
      const id = String(20 + i)
      graph[id] = { class_type: "LoadImage", inputs: { image: n } }
      ins["ref_images.ref_image_" + i] = [id, 0]
    })
    graph[6] = { class_type: "MiniMaxH3ReferenceToVideo", inputs: ins }
  }

  graph[7] = { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] } }
  graph[8] = {
    class_type: "KSampler",
    inputs: {
      model: ["5", 0],
      seed: Number(opts.seed ?? Math.floor(Math.random() * 1e9)),
      steps: c.steps,
      cfg: c.cfg,
      sampler_name: c.sampler,
      scheduler: c.scheduler,
      positive: ["6", 0],
      negative: ["7", 0],
      latent_image: ["6", 1],
      denoise: 1,
    },
  }
  graph[9] = { class_type: "VAEDecode", inputs: { samples: ["8", 0], vae: ["3", 0] } }
  graph[10] = { class_type: "VAEDecodeAudio", inputs: { samples: ["8", 0], vae: ["4", 0] } }
  graph[11] = { class_type: "CreateVideo", inputs: { images: ["9", 0], fps: c.fps, audio: ["10", 0] } }
  graph[14] = {
    class_type: "SaveVideo",
    inputs: { video: ["11", 0], filename_prefix: "manju-video/h3", format: "auto" },
  }

  onProgress?.({ stage: `提交云端 H3（${size.width}×${size.height} / ${frames} 帧 ≈ ${secondsFor(frames, c.fps)} 秒 / ${mode}）`, pct: 8 })

  const sub = await fetch(`${base}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: graph }),
    signal: AbortSignal.timeout(30000),
  })
  const txt = await sub.text()
  if (!sub.ok) {
    const nice = /not in list|value_not_in_list/i.test(txt)
      ? `云端缺文件（${c.unet} / ${c.clip}）：跑一次「启动云端」看部署状态。原始报错：${txt.slice(0, 300)}`
      : `云端 ComfyUI 拒绝了提交（${sub.status}）：${txt.slice(0, 300)}`
    throw new Error(nice)
  }
  const { prompt_id: pid } = JSON.parse(txt)

  const timeoutMs = Number(p?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const file = await waitForVideo(base, pid, signal, timeoutMs, onProgress)

  onProgress?.({ stage: "从云端取回成片", pct: 90 })
  const q = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  })
  const v = await fetch(`${base}/view?${q}`, { signal: AbortSignal.timeout(300000) })
  if (!v.ok) throw new Error(`下载云端成片失败（${v.status}）`)
  const buf = Buffer.from(await v.arrayBuffer())
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buf)

  onProgress?.({ stage: "完成", pct: 100 })
  return { path: outPath, seconds: secondsFor(frames, c.fps), duration, frames, size, hasAudio: true, mode, warnings, refCount: names.length }
}


/** 云端通道测试：探在线 + 检查 Wan 三件套与 MOSS 文件在不在。 */
export async function cloudTest(p) {
  let profile = p.profile || 'kaggle'
  if (profile === 'auto') {
    const picked = await cloudPick()
    if (!picked) return { ok: false, detail: '两台云端 T4 都不在线（或拉起失败）。跑 t4.ps1 -Cmd start 看报错。' }
    profile = picked.profile
  }
  const base = await cloudEndpoint(profile)
  if (!base) {
  return { ok: false, detail: '云端不在线（或拉起失败）。Kaggle 免费 GPU 每周 30 小时，用完自动退出，稍后再试。' }
  }
  const isH3 = isH3Model(p)
  const need = isH3
    ? [
        ['UNETLoader', 'unet_name', p.unet || 'minimax_h3_ref2va_pruned_w6a8.safetensors'],
        ['CLIPLoader', 'clip_name', p.clip || 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'],
        ['VAELoader', 'vae_name', p.vae || 'minimax_h3_video_vae_fp16.safetensors'],
      ]
    : [
        ['UnetLoaderGGUF', 'unet_name', p.unet || 'Wan2.2-TI2V-5B-Q4_K_M.gguf'],
        ['CLIPLoader', 'clip_name', p.clip || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'],
        ['VAELoader', 'vae_name', p.vae || 'wan2.2_vae.safetensors'],
      ]
  const missing = []
  for (const [node, field, name] of need) {
    const r = await fetch(`${base}/object_info/${node}`, { signal: AbortSignal.timeout(10000) })
    const j = await r.json().catch(() => null)
    // ComfyUI 的选项是数组的数组（[["a.gguf"]]），拍平后再比对
    const raw = j?.[node]?.input?.required?.[field]?.[0]
    const list = Array.isArray(raw) ? raw.flat(Infinity) : raw
    if (!Array.isArray(list) || !list.includes(name)) missing.push(name)
  }
  if (missing.length) {
    return { ok: false, detail: `云端在线，但缺模型：${missing.join('、')}。部署可能没完成。` }
  }
  return { ok: true, detail: `云端（${profile}）在线，${isH3 ? "MiniMax H3" : "Wan2.2 + MOSS"} 就绪（${base}）` }
}

/* ------------------------------------------------------------------ 云端 TTS
 * 每台 T4 跑一个统一 TTS 服务（8199 端口，VoxCPM2 + IndexTTS2 二选一驻留），
 * cloudflared 第二条隧道暴露；本地代理端口 TTS_PORT 恒定。
 * 协议与工坊 local-tts.js 相同（/health /voices /tts），多一个 model 参数。
 */
const TTS_PORT = { kaggle: 18291, kaggle2: 18292, amd: 18293 }
const ttsProxyServers = new Map()
const ttsProbeCache = new Map()

function ttsBase(profile) {
  const port = TTS_PORT[profile] || 18290
  if (!ttsProxyServers.has(profile)) {
    ensureProxy(profile) // 复用 CONNECT 隧道实现；TTS 走自己的端口与 tunnels_tts_*.json
    const srv = http.createServer((req, res) => {
      // 远端 host 从 tunnels_tts_<profile>.json 读（与 ComfyUI 隧道分开）
      const tf = join(CLOUD_DIR, `tunnels_tts_${profile}.json`)
      let rhost = null
      try {
        const j = JSON.parse(readFileSync(tf, 'utf8'))
        if (j?.url && Date.now() - (Number(j.ts) > 1e12 ? Number(j.ts) : (Number(j.ts) || 0) * 1000) < 12 * 3600 * 1000) rhost = new URL(j.url).host
      } catch { /* ignore */ }
      if (!rhost) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('云端 TTS 隧道还没就绪')
        return
      }
      // 复用已验证的通用转发（GET/POST 都支持 body），带 host 参数
      forwardViaProxy(req, res, rhost)
    })
    srv.on('clientError', (_e, socket) => socket.destroy())
    srv.listen(port, '127.0.0.1')
    ttsProxyServers.set(profile, srv)
  }
  return `http://127.0.0.1:${port}`
}

// forwardViaProxy 里的 host 取自 ComfyUI tunnels 文件；TTS 需要指定别的 host，
// 所以拆出接受显式 host 的版本。
function forwardViaProxyHost(req, res, host) {
  const saveHost = null
  void saveHost
  forwardViaProxyInner(req, res, host)
}

function forwardViaProxyInner(req, res, host) {
  // 真正的转发逻辑与 forwardViaProxy 相同（收 body → CONNECT → 最小请求头 → de-chunk）
  forwardViaProxyBody(req, res, host)
}

function forwardViaProxyBody(req, res, host) {
  const fail = () => {
    try { res.destroy() } catch { /* ignore */ }
  }
  const chunks = []
  req.on('data', (d) => chunks.push(d))
  req.on('error', () => fail())
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const entry = net.connect(CLASH.port, CLASH.host)
    entry.on('error', fail)
    entry.setTimeout(10 * 60 * 1000, fail) // TTS 首次加载模型可能 >2min
    let head = ''
    const ondata = (d) => {
      head += d.toString('latin1')
      if (!head.includes('\r\n\r\n')) return
      entry.removeListener('data', ondata)
      if (!/^HTTP\/1\.[01] 200/.test(head)) return fail()
      const sock = tls.connect({ socket: entry, servername: host })
      sock.on('error', fail)
      sock.on('secureConnect', () => {
        let out = `${req.method} ${req.url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n`
        if (body.length) {
          const ct = req.headers['content-type']
          if (ct) out += `Content-Type: ${ct}\r\n`
          out += `Content-Length: ${body.length}\r\n`
        }
        out += '\r\n'
        sock.write(out)
        if (body.length) sock.write(body)
      })
      let buf = Buffer.alloc(0)
      sock.on('data', (d) => { buf = Buffer.concat([buf, d]) })
      sock.on('end', () => {
        try {
          const idx = buf.indexOf('\r\n\r\n')
          if (idx < 0) return res.writeHead(502).end()
          const lines = buf.slice(0, idx).toString('latin1').split('\r\n')
          const m = lines[0].match(/^HTTP\/1\.[01] (\d+)/)
          const code = m ? Number(m[1]) : 502
          const headers = {}
          let chunked = false
          for (let i = 1; i < lines.length; i++) {
            const c = lines[i].indexOf(':')
            if (c < 0) continue
            const k = lines[i].slice(0, c).trim().toLowerCase()
            const v = lines[i].slice(c + 1).trim()
            if (k === 'transfer-encoding') { if (/chunked/i.test(v)) chunked = true; continue }
            if (k === 'content-length') continue
            headers[k] = v
          }
          let rbody = buf.slice(idx + 4)
          if (chunked) {
            const parts = []
            let i = 0
            while (i < rbody.length) {
              const nl = rbody.indexOf('\r\n', i)
              if (nl < 0) break
              const size = parseInt(rbody.slice(i, nl).toString('latin1').split(';')[0], 16)
              if (!size) break
              parts.push(rbody.slice(nl + 2, nl + 2 + size))
              i = nl + 2 + size + 2
            }
            rbody = Buffer.concat(parts)
          }
          headers['content-length'] = String(rbody.length)
          res.writeHead(code, headers)
          res.end(rbody)
        } catch {
          try { res.writeHead(502).end() } catch { /* ignore */ }
        }
      })
      res.on('close', () => { try { sock.destroy() } catch { /* ignore */ } })
    }
    entry.on('data', ondata)
    entry.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
  })
}

/** 云端 TTS 探测（20s 缓存）。 */
export function cloudTtsProbeCached(profile) {
  const c = ttsProbeCache.get(profile)
  if (c && Date.now() - c.ts < 20000) return c
  refreshTtsProbe(profile)
  return c || { online: false }
}

async function refreshTtsProbe(profile) {
  const tf = join(CLOUD_DIR, `tunnels_tts_${profile}.json`)
  let has = false
  try {
    const j = JSON.parse(readFileSync(tf, 'utf8'))
    has = Boolean(j?.url) && Date.now() - (Number(j.ts) > 1e12 ? Number(j.ts) : (Number(j.ts) || 0) * 1000) < 12 * 3600 * 1000
  } catch { /* ignore */ }
  let online = false
  if (has) {
    try {
      const r = await fetch(`${ttsBase(profile)}/health`, { signal: AbortSignal.timeout(5000) })
      online = r.ok
    } catch { /* offline */ }
  }
  ttsProbeCache.set(profile, { online, ts: Date.now() })
}

/**
 * 云端 TTS 状态刷新（云端 TTS 已下线，这里只做探测，不再自动拉起）。
 * 隧道文件不存在或过期就按不在线处理。
 */
async function kickTts(profile) {
  // 云端 TTS 已下线：服务不存在，不做任何拉起，只刷新一次探测状态
  void profile
  await refreshTtsProbe(profile)
}

/**
 * 云端 TTS 合成。opts: { text, model('voxcpm'|'indextts2'), refAudio(云端文件名或
 * 本地路径), refText, emotion, profile('kaggle'|'kaggle2'|'amd'|'auto'), signal, outPath }
 * refAudio 传本地路径时自动上传一次（按文件名缓存，云端已有就跳过）。
 * @returns {Promise<{ buffer: Buffer, sr: number }>}
 */
export async function cloudTts(opts) {
  const { text, refAudio, refText, emotion, outPath, signal } = opts
  if (!text || !String(text).trim()) throw new Error('text 是空的')
  let profile = opts.profile || 'auto'
  if (profile === 'auto') {
    let picked = await cloudTtsPick()
    // 两台都不在线：自动逐台自愈拉起（即用即部署），不再让用户手动跑命令
    if (!picked) {
      for (const p of ['kaggle', 'kaggle2', 'amd']) {
        await kickTts(p)
        picked = await cloudTtsPick()
        if (picked) break
      }
    }
    if (!picked) throw new Error('云端 TTS 不在线。云端 TTS 已下线，需另行部署后再用。')
    profile = picked
  }
  const tf = join(CLOUD_DIR, `tunnels_tts_${profile}.json`)
  let has = false
  try {
    const j = JSON.parse(readFileSync(tf, 'utf8'))
    has = Boolean(j?.url) && Date.now() - (Number(j.ts) > 1e12 ? Number(j.ts) : (Number(j.ts) || 0) * 1000) < 12 * 3600 * 1000
  } catch { /* ignore */ }
  // 该账号隧道缺失：自动自愈拉起一次再判
  if (!has) await kickTts(profile)
  try {
    const j = JSON.parse(readFileSync(tf, 'utf8'))
    has = Boolean(j?.url) && Date.now() - (Number(j.ts) > 1e12 ? Number(j.ts) : (Number(j.ts) || 0) * 1000) < 12 * 3600 * 1000
  } catch { /* ignore */ }
  if (!has) throw new Error(`云端 TTS（${profile}）不在线（云端 TTS 已下线，需另行部署）。`)
  const base = ttsBase(profile)

  // 参考音频：本地路径 → 需要上传；云端文件名 → 直接用
  let refName = ''
  if (refAudio) {
    if (/^[\\/]/.test(refAudio) || /\.[a-z]:[\\/]/i.test(refAudio) || existsSync(String(refAudio))) {
      refName = await uploadTtsRef(base, String(refAudio), signal)
    } else {
      refName = String(refAudio)
    }
  }

  const payload = {
    model: opts.model === 'indextts2' ? 'indextts2' : 'voxcpm',
    text,
    refAudio: refName || '',
    refText: refText || '',
    emotion: emotion || '',
  }
  const r = await fetch(`${base}/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60 * 1000)]) : AbortSignal.timeout(10 * 60 * 1000),
  })
  if (!r.ok) {
    const t = await r.text().catch(() => '')
    throw new Error(`云端 TTS 失败（${r.status}）：${t.slice(0, 300)}`)
  }
  const buf = Buffer.from(await r.arrayBuffer())
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, buf)
  }
  return { buffer: buf, profile }
}

/** 两台 TTS 都在线时轮转挑一台。 */
export async function cloudTtsPick() {
  const order = ['kaggle', 'kaggle2', 'amd']
  const states = order.map((p) => cloudTtsProbeCached(p))
  const online = order.filter((_p, i) => states[i]?.online)
  if (!online.length) return ''
  return online[autoCursor++ % online.length]
}

async function uploadTtsRef(base, file, signal) {
  const name = String(file).split(/[\\/]/).pop().replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
  // 先查云端有没有同名文件（/voices 返回列表）
  try {
    const v = await fetch(`${base}/voices`, { signal: AbortSignal.timeout(8000) })
    const j = await v.json()
    if (j?.voices?.some((x) => x.id === name)) return name
  } catch { /* fallthrough to upload */ }
  const buf = readFileSync(file)
  const r = await fetch(`${base}/upload_ref?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    body: buf,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
  })
  if (!r.ok) throw new Error(`上传参考音频失败（${r.status}）`)
  return name
}
