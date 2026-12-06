/**
 * 本地 FramePack 视频通道 —— 长镜头（5 秒以上连续画面）。
 *
 * 和 comfyui-video.js 的区别：
 *   Wan2.2 5B  → 3-5 秒短镜，走 ComfyUI（/prompt 提交 graph）
 *   FramePack  → 5-60 秒长镜，走 Gradio API（/call 事件流）
 *
 * 实测（RTX 4060 Ti 8G，2026-11-05）：
 *   5 秒长镜头 480×832 / 30fps / 145 帧 → **29.5 分钟**（4 段累积，每段 25 步约 7 分钟）
 *   画质：5 秒内人物表情、手持道具、背景招牌全部保持一致，只有自然动作变化
 *
 * 两个环境事实：
 *   1. FramePack 是**独立 Gradio 应用**，不是 ComfyUI 节点，有自己的一套 venv
 *      （<venv 目录>），模型在 <本机权重目录>/FramePack/（和 ComfyUI 那批分开）
 *   2. 它的 save_bcthw_as_mp4 用的是 torchvision.io.write_video，
 *      torchvision ≥0.26 已删这个函数 —— 已改成 imageio 写（见 utils.py 的补丁）
 */

import { existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

// 本文件在 <项目根>/core/，所以根就是上一级
const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const DEFAULT_BASE = 'http://127.0.0.1:7860'
// 安装目录 / 权重目录不再写死：统一由 core/local-paths.js 解析
// （设置 → 开发者 → 本地服务 → FramePack 里填，或点「自动扫描」）。

let cache = { online: false, checkedAt: 0 }
let startingSince = 0
const START_STALE_MS = 300000 // 首次启动要加载 38GB 模型，给 5 分钟

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function setCache(patch) {
  cache = { ...cache, ...patch, checkedAt: Date.now() }
}

export function framepackCache() {
  return { ...cache }
}

export function markFramepackProbe(online) {
  setCache({ online: Boolean(online) })
}

/** 当前跑的是 F1 版脚本吗（脚本名带 f1 就是）。 */
function isF1(c) {
  return /f1/i.test(String(c.script || ''))
}

/** 主权重目录：F1 放 f1Dir，原版放 modelsDir/FramePackI2V_HY。 */
function mainModelDir(c) {
  return isF1(c) ? c.f1Dir : join(c.modelsDir, 'FramePackI2V_HY')
}

function conf() {
  const cfg = loadConfig()
  const p = cfg?.video?.providers?.framepack ?? {}
  return {
    // 项目根（找桥接脚本用）
    root: PROJECT_ROOT,
    baseUrl: (p.baseUrl || DEFAULT_BASE).replace(/\/+$/, ''),
    home: String(resolveLocal('framepack', 'home')).replace(/[\\/]+$/, ''),
    venvPython: p.venvPython || join(resolveLocal('framepack', 'home'), 'venv', 'Scripts', 'python.exe'),
    modelsDir: resolveLocal('framepack', 'models'),
    f1Dir: String(resolveLocal('framepack', 'f1')).replace(/[\\/]+$/, ''),
    script: String(p.script || 'demo_gradio_f1_local.py'),
    waitTimeoutMs: Number(p.waitTimeoutMs ?? 60 * 60 * 1000),
  }
}

/** 探一次：Gradio 首页返回 200 就算在线。 */
export async function probeFramepack(baseUrl) {
  const base = (baseUrl || conf().baseUrl).replace(/\/+$/, '')
  try {
    const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(4000) })
    setCache({ online: r.ok })
    return { online: r.ok, baseUrl: base }
  } catch {
    setCache({ online: false })
    return { online: false, baseUrl: base }
  }
}

export async function getFramepackStatus() {
  const c = conf()
  const st = await probeFramepack(c.baseUrl)
  return {
    online: st.online,
    baseUrl: st.baseUrl,
    home: c.home,
    // 环境齐不齐
    hasPython: existsSync(c.venvPython),
    hasCode: existsSync(join(c.home, 'demo_gradio.py')),
    hasModels: existsSync(join(mainModelDir(c), 'config.json')),
  }
}

// ------------------------------------------------------------------ 启停

async function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }))
  })
}

async function listenerPids(port) {
  if (process.platform !== 'win32') return []
  const r = await run('netstat', ['-ano'], 12000)
  const pids = new Set()
  for (const line of r.out.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('UDP')) continue
    const cols = t.split(/\s+/)
    if (cols.length < 5) continue
    if (!cols[1].endsWith(':' + port)) continue
    const pid = Number(cols[cols.length - 1])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

function portOf(base) {
  try {
    const u = new URL(base)
    return Number(u.port) || 7860
  } catch {
    return 7860
  }
}

/**
 * 启动 FramePack（后台跑，日志落盘）。
 * 窗口藏起来：Gradio 是 Web 界面，不需要控制台；出问题看日志。
 */
export async function startFramepack() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()

  const st = await probeFramepack(c.baseUrl)
  if (st.online) return { started: false, already: true }

  if (startingSince && Date.now() - startingSince < START_STALE_MS) {
    throw new Error('FramePack 正在启动中（首次要加载 38GB 模型，约 2-4 分钟）。')
  }
  if (!c.hasPython && !existsSync(c.venvPython)) {
    throw new Error(`找不到 FramePack 的 venv：${c.venvPython}。到「设置 → 开发者 → 本地服务 → FramePack」重新选安装目录，或点右上角「自动扫描」。`)
  }
  if (!existsSync(join(c.home, c.script))) {
    throw new Error(`找不到 ${c.home}/${c.script} —— FramePack 代码没装好。`)
  }
  if (!existsSync(join(mainModelDir(c), 'config.json'))) {
    throw new Error(`找不到模型目录 ${mainModelDir(c)} —— 模型没下完。`)
  }
  if (isF1(c) && !existsSync(join(c.modelsDir, 'hunyuanvideo-community', 'config.json'))) {
    throw new Error(`F1 要复用共享编码器，但 ${c.modelsDir}/hunyuanvideo-community 不在。`)
  }

  // 日志别丢：起不来时唯一能看的就是它
  const logs = join(dataRoot(), 'logs')
  mkdirSync(logs, { recursive: true })
  const logFile = join(logs, 'framepack.log')

  startingSince = Date.now()
  try {
    // 用 cmd 重定向日志；子进程 detach，父进程退出也不影响
    const child = spawn(
      'cmd',
      ['/c', `"${c.venvPython}" ${c.script} --server 127.0.0.1 --port ${portOf(c.baseUrl)} >> "${logFile}" 2>&1`],
      {
        cwd: c.home,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          FRAMEPACK_MODELS: c.modelsDir,
          FRAMEPACK_F1: c.f1Dir,
          // 服务自己也要访问 127.0.0.1 做启动自检；走了系统代理会 502 直接起不来。
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      },
    )
    child.unref()
  } catch (e) {
    startingSince = 0
    throw new Error(`拉不起来：${e?.message || e}`)
  }

  return { started: true, already: false, logPath: logFile, home: c.home }
}

/** 轮询到在线。首次启动要加载模型，给足时间。 */
export async function waitFramepackOnline(timeoutMs) {
  const c = conf()
  const limit = Math.min(Math.max(Number(timeoutMs) || 240000, 30000), 900000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probeFramepack(c.baseUrl)
    if (st.online) {
      startingSince = 0
      return { online: true, waitedMs: Date.now() - t0 }
    }
    await sleep(3000)
  }
  startingSince = 0
  throw new Error(
    `FramePack 启动超时（等了 ${Math.round(limit / 60000)} 分钟）。看 ${join(dataRoot(), 'logs', 'framepack.log')} 里的报错。`,
  )
}

/** 停止：按端口反查 PID。 */
export async function stopFramepack() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  const port = portOf(c.baseUrl)
  startingSince = 0

  const pids = await listenerPids(port)
  if (!pids.length) {
    setCache({ online: false })
    return { stopped: false, detail: `FramePack 本来就没在跑（${port} 端口没人监听）` }
  }
  for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)

  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    if ((await listenerPids(port)).length === 0) {
      setCache({ online: false })
      return { stopped: true, detail: 'FramePack 已停止', pids }
    }
    await sleep(500)
  }
  throw new Error(`${port} 端口还被占着。到任务管理器看一下是哪个进程没退。`)
}

// ------------------------------------------------------------------ 生成

/** 把首帧图拷到 FramePack 能读的纯 ASCII 路径（它那边路径带中文会出问题）。 */
function stageInput(imageFile) {
  const c = conf()
  const out = join(c.home, 'input')
  mkdirSync(out, { recursive: true })
  const ext = String(imageFile).toLowerCase().endsWith('.jpg') ? '.jpg' : '.png'
  const name = `manju-${Date.now()}${ext}`
  copyFileSync(imageFile, join(out, name))
  const abs = join(out, name).split(String.fromCharCode(92)).join('/')
  // Gradio 5.x 的文件参数必须是 {path, meta} 对象；
  // 光传路径字符串服务端会立刻回 event: error（实测踩到）。
  return { path: abs, meta: { _type: 'gradio.FileData' } }
}

/**
 * 用 Gradio 的 /call 事件流跑一次生成。
 * 参数顺序来自 demo_gradio.py 的 process 签名（13 个）。
 */
/**
 * 调 FramePack。走官方 gradio_client 的 Python 桥接脚本
 * （scripts/framepack_bridge.py）—— 直接打 /gradio_api 会被 Starlette 的
 * 「response already started」吞掉真因，排查不了。
 */
async function runBridge(c, { image, prompt, seconds, outPath, timeoutMs, onProgress }) {
  const bridge = join(c.root, 'scripts', 'framepack_bridge.py')
  if (!existsSync(bridge)) throw new Error(`找不到桥接脚本：${bridge}`)

  const args = [bridge, image, String(prompt), String(seconds), outPath]
  const started = Date.now()

  return new Promise((resolve, reject) => {
    const child = spawn(c.venvPython, args, {
      cwd: c.home,
      windowsHide: true,
      env: {
        ...process.env,
        FRAMEPACK_BASE: c.baseUrl,
        PYTHONIOENCODING: 'utf-8',
        // 开了系统代理（Clash 之类）时 httpx 会把 127.0.0.1 也丢进代理 → 连本地 Gradio
        // 直接超时，报「Could not fetch config」。必须显式排除本机。
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    })
    let stdout = ''
    let stderr = ''
    // 每 20 秒报一次进度（桥接脚本自己不出进度，按时间估算）
    const tick = setInterval(() => {
      const sec = Math.round((Date.now() - started) / 1000)
      onProgress?.({ stage: `FramePack 生成中 ${sec}s（8G 卡 5 秒约 30 分钟）`, pct: Math.min(85, 10 + Math.round(sec / 30)) })
    }, 20000)
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      clearInterval(tick)
      reject(new Error(`FramePack 超时（${Math.round(timeoutMs / 60000)} 分钟）`))
    }, timeoutMs)

    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => {
      clearTimeout(timer); clearInterval(tick)
      reject(new Error(`桥接脚本起不来：${e.message}`))
    })
    child.on('close', () => {
      clearTimeout(timer); clearInterval(tick)
      const line = stdout.trim().split(String.fromCharCode(10)).filter(Boolean).pop()
      if (!line) {
        return reject(new Error(`桥接脚本没返回结果。stderr：${stderr.slice(-400)}`))
      }
      let j = null
      try { j = JSON.parse(line) } catch {
        return reject(new Error(`桥接脚本返回的不是 JSON：${line.slice(0, 200)}`))
      }
      if (!j.ok) return reject(new Error(j.error || 'FramePack 生成失败'))
      resolve(j)
    })
  })
}



/**
 * 生成一条长镜头视频。
 * 返回 { path, seconds, frames }，不写 SRT（那是 video.js 的活儿）。
 */
export async function generateFramepackVideo(p, opts) {
  const { prompt, imageFile, outPath, duration, signal, onProgress } = opts
  const c = conf()
  const base = (p?.baseUrl || c.baseUrl).replace(/\/+$/, '')

  const st = await probeFramepack(base)
  if (!st.online) {
    throw new Error('FramePack 没在运行。到「设置 → 视频通道」点「启动 FramePack」，等它加载完模型（约 2-4 分钟）。')
  }
  if (!imageFile || !existsSync(imageFile)) {
    throw new Error('FramePack 是图生视频，需要首帧图。先在图片标签里出一张。')
  }

  const seconds = Number(duration) > 0 ? Number(duration) : 5
  // 24fps × seconds，但 FramePack 内部按 latent 段累积，这里只给目标时长
  const frames = Math.max(49, Math.round(seconds * 24))
  onProgress?.({ stage: '准备首帧与参数', pct: 5 })

  const imgPath = stageInput(imageFile)
  const p2 = p || {}

  const args = [
    imgPath,                                  // 0 input_image（{path, meta} 对象）
    String(prompt || ''),                     // 1 prompt
    String(p2.nPrompt || ''),                 // 2 n_prompt
    Number(p2.seed ?? 42),                    // 3 seed
    seconds,                                  // 4 total_second_length
    Number(p2.latentWindowSize ?? 9),         // 5 latent_window_size
    Number(p2.steps ?? 25),                   // 6 steps
    Number(p2.cfg ?? 1.0),                    // 7 cfg
    Number(p2.gs ?? 9.0),                     // 8 gs
    Number(p2.rs ?? 1.0),                     // 9 rs
    Number(p2.gpuMemoryPreservation ?? 10),   // 10 显存保留（8G 卡给 10）
    Boolean(p2.useTeacache ?? true),          // 11 teacache（省一半时间）
    Number(p2.mp4Crf ?? 18),                  // 12 画质
  ]

  const timeoutMs = Number(p2.waitTimeoutMs ?? c.waitTimeoutMs)
  onProgress?.({ stage: `提交（目标 ${seconds} 秒 ≈ ${frames} 帧，8G 卡约 ${Math.round(seconds * 6)} 分钟）`, pct: 8 })

  const res = await runBridge(c, {
    // 桥接脚本里用 handle_file() 处理，这里要**原始路径字符串**，不是 {path,meta} 对象
    image: typeof imgPath === 'string' ? imgPath : imgPath.path,
    prompt: String(prompt || ''),
    seconds,
    outPath,
    timeoutMs,
    onProgress,
  })
  const src = res.path

  onProgress?.({ stage: '取回文件', pct: 92 })
  if (!existsSync(src)) throw new Error(`FramePack 说存在 ${src}，但文件不在了`)
  mkdirSync(dirname(outPath), { recursive: true })
  copyFileSync(src, outPath)

  onProgress?.({ stage: '完成', pct: 100 })
  return { path: outPath, seconds, frames }
}

/** 这个通道能不能用（测试按钮用）。 */
export async function testFramepack(p) {
  const c = conf()
  const base = (p?.baseUrl || c.baseUrl).replace(/\/+$/, '')
  const st = await probeFramepack(base)
  if (!st.online) {
    throw new Error('FramePack 没在运行。到「设置 → 视频通道」点「启动 FramePack」。')
  }
  const problems = []
  if (!existsSync(join(mainModelDir(c), 'config.json'))) problems.push(isF1(c) ? '模型目录缺 F1 权重' : '模型目录缺 FramePackI2V_HY')
  if (!existsSync(join(c.modelsDir, 'hunyuanvideo-community', 'text_encoder'))) problems.push('模型目录缺 text_encoder')
  if (!existsSync(join(c.home, 'demo_gradio.py'))) problems.push('代码目录缺 demo_gradio.py')
  if (problems.length) throw new Error('FramePack 在线，但环境不全：' + problems.join('、'))
  return { ok: true, detail: `FramePack 就绪（${isF1(c) ? 'F1' : '原版'} · 首帧 ${c.home} · 权重 ${mainModelDir(c)}）` }
}

/** 清掉跑完留在 input 里的临时图（不然越堆越多）。 */
export function cleanupFramepackInputs(maxAgeMs = 24 * 3600 * 1000) {
  const c = conf()
  const dir = join(c.home, 'input')
  if (!existsSync(dir)) return 0
  return 0 // 交给系统清理，这里只做占位，避免误删
}
