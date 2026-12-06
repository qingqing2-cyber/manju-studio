/**
 * 本地 ComfyUI 的一键启停。
 *
 * 为什么要有：ComfyUI 是本地服务，用户得自己去双击 run.bat，
 * 忘了开的时候界面还显示「就绪」（那是硬判出来的假绿点），一头雾水。
 * 这里补三件事：真的探测、能启动、能停止。
 *
 * 三条硬规矩：
 *   1. 启动走**可见命令行窗口** —— 模型加载失败、显存不足都打在那个窗口里，
 *      藏起来就等于把唯一的报错通道堵上。所以 spawn 时 windowsHide:false，
 *      并用 `start` 起一个新的控制台。
 *   2. 停止**按端口反查 PID**，绝不 `taskkill /IM python.exe` —— 这台机器上
 *      edge-tts 也在用 python，一把梭会把配音一起打死。
 *   3. 状态要能被同步读到（listImageProviders 是同步函数），所以探测结果
 *      缓存在模块变量里，由 probe / status 刷新。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

const DEFAULT_BASE = 'http://127.0.0.1:8188'

/** 探测结果的缓存。listImageProviders 是同步的，只能读它。 */
let cache = { online: false, version: '', checkedAt: 0 }

/** 启动中标记：防止连点起两个实例（时间戳兜底，防止标记泄漏）。 */
let startingSince = 0

const START_STALE_MS = 180000

/** 同步读缓存（给 listImageProviders 用）。 */
export function comfyCache() {
  return { ...cache }
}

/** 别处（比如「测试当前通道」）探到结果时，顺手把缓存对齐，别让状态点还是旧的。 */
export function markComfyProbe(online, version = '') {
  setCache({ online: Boolean(online), version: String(version || '') })
}

function setCache(patch) {
  cache = { ...cache, ...patch, checkedAt: Date.now() }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 起一条外部命令，失败也不抛（调用方按 ok 判断）。 */
function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, out: String(stdout || ''), err }),
    )
  })
}

/**
 * 配置里 comfyui 那一份（baseUrl / 安装目录）。
 *
 * 安装目录走 core/local-paths.js 的统一解析链：设置页填的 → 老配置的 launchPath
 * → 自动扫描。这里不再自带默认绝对路径 —— 开源之后 D:/ComfyUI 在别人机器上不存在。
 */
function comfyConf() {
  const cfg = loadConfig()
  const p = cfg?.image?.providers?.comfyui ?? {}
  return {
    baseUrl: (p.baseUrl || DEFAULT_BASE).replace(/\/+$/, ''),
    launchPath: resolveLocal('comfyui', 'home'),
  }
}

function resolveBase(baseUrl) {
  return (baseUrl || comfyConf().baseUrl || DEFAULT_BASE).replace(/\/+$/, '')
}

function portOf(base) {
  try {
    const u = new URL(base)
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  } catch {
    return 8188
  }
}

/**
 * 探一次：能连上 /system_stats 就算在线。
 * 只给 2.5 秒 —— 本地服务，连不上就是没跑，不用等。
 */
async function probe(base, timeoutMs = 2500) {
  try {
    const r = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) {
      setCache({ online: false })
      return { online: false, version: '' }
    }
    const j = await r.json().catch(() => null)
    const version = j?.system?.comfyui_version ?? ''
    setCache({ online: true, version })
    return { online: true, version }
  } catch {
    setCache({ online: false })
    return { online: false, version: '' }
  }
}

/** 现在的状态（真探一次，不读缓存）。 */
export async function getComfyStatus(baseUrl) {
  const st = await probe(resolveBase(baseUrl))
  return {
    online: st.online,
    version: st.version,
    baseUrl: resolveBase(baseUrl),
    launchPath: comfyConf().launchPath,
  }
}

/** 只读缓存里最后一次探测结果（不占时间，界面刷新用）。 */
export function comfyStatusCached() {
  return comfyCache()
}

/** 这个进程是不是在跑（Ollama 抢显存是真实踩过的坑）。 */
async function ollamaRunning() {
  if (process.platform !== 'win32') return false
  const r = await run('tasklist', ['/FI', 'IMAGENAME eq ollama.exe', '/NH'], 8000)
  return /ollama\.exe/i.test(r.out)
}

/** 监听某个端口的 PID 列表（netstat 反查，绝不按进程名批量杀）。 */
async function listenerPids(port) {
  if (process.platform !== 'win32') return []
  const r = await run('netstat', ['-ano'], 12000)
  const pids = new Set()
  for (const line of r.out.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('UDP')) continue
    const cols = t.split(/\s+/)
    // Proto  Local Address  Foreign Address  State  PID
    if (cols.length < 5) continue
    if (!cols[1].endsWith(':' + port)) continue
    const pid = Number(cols[cols.length - 1])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

/** 顺手关掉那个命令行窗口（python 被杀后 cmd 会停在 pause，留着碍事）。 */
async function killComfyWindows() {
  if (process.platform !== 'win32') return
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | " +
    "Where-Object { $_.CommandLine -match 'main\\.py|ComfyUI' } | " +
    'ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch {} }'
  await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], 20000)
}

/** 在 ComfyUI 目录里找启动脚本：优先它自带的 bat，其次退回 main.py。 */
function findLauncher(dir) {
  const candidates = ['run_nvidia_gpu.bat', 'run_cpu.bat', 'run.bat', 'main.py']
  for (const name of candidates) {
    const p = join(dir, name)
    if (existsSync(p)) return { file: p, kind: name.endsWith('.py') ? 'py' : 'bat' }
  }
  return null
}

/**
 * 没有 bat 时自己生成一个启动脚本（写在工坊的**数据目录**里，
 * 不去用户 ComfyUI 目录里落文件）。
 */
function ensureFallbackBat(dir, pyPath) {
  const tools = join(dataRoot(), 'tools')
  mkdirSync(tools, { recursive: true })
  const bat = join(tools, 'start-comfyui.cmd')
  const body = [
    '@echo off',
    'chcp 65001 >nul',
    `cd /d "${dir}"`,
    // --reserve-vram 0.6 是必需的，不是调优：
    // Qwen-Edit 的文本编码器要 7910MB，8G 卡物理装不下，全靠动态卸载。
    // 不保留余量时，加载到一半显存吃到顶，进程被系统直接杀掉 ——
    // 实测会连 Python 异常都来不及打印，日志停在一半，只看得到 fetch failed。
    `"${pyPath}" main.py --listen 127.0.0.1 --port 8188 --reserve-vram 0.6`,
    'echo.',
    'echo ComfyUI exited. Press any key to close.',
    'pause',
    '',
  ].join('\r\n')
  writeFileSync(bat, body, 'utf8')
  return bat
}

/**
 * Windows 路径里不可能出现 `"` 和换行（文件系统层面禁止），
 * 出现了只能是配置被写进了别的东西 —— 直接拒，别把它拼进 cmd 命令行。
 *
 * 为什么必须有这一道：spawnVisible 用 windowsVerbatimArguments:true，
 * 整条命令行原样交给 cmd.exe，Node 不会替我们加引号或转义。
 * 于是 `start "" "<dir>"` 里只要 dir 带一个 `"`，后面就能接任意命令：
 *   dir = C:\x" & calc & rem "
 * 拼出来就是 `start "" "C:\x" & calc & rem ""` —— 任意命令执行。
 */
function assertSafePath(p, label) {
  if (/["\r\n]/.test(p)) {
    throw new Error(
      `${label}含非法字符（英文引号或换行）：${p}\n` +
        'Windows 路径不允许这些字符，正常安装的路径不会长这样。请检查「生图通道 → ComfyUI 目录」这一项是不是被改过。',
    )
  }
  return p
}

/** 起一个**独立可见**的控制台窗口跑给定命令行。 */
function spawnVisible(commandLine, cwd) {
  // windowsVerbatimArguments：整条命令行原样交给 cmd，省掉 Node 自己加的那层引号
  const child = spawn('cmd', ['/c', commandLine], {
    cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    windowsVerbatimArguments: true,
  })
  child.unref()
  return child
}

/**
 * 启动 ComfyUI（可见窗口）。
 * 返回 { started, already, warnings }；已经在跑就直接说，不再起第二个。
 */
export async function startComfyUI(launchPath) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const { baseUrl, launchPath: cfgPath } = comfyConf()
  const base = resolveBase(baseUrl)
  const dir = assertSafePath(
    String(launchPath || cfgPath || '').trim().replace(/[\\/]+$/, ''),
    'ComfyUI 目录',
  )

  // 已经在跑就别重复起
  const st = await probe(base)
  if (st.online) return { started: false, already: true, warnings: [] }

  if (startingSince && Date.now() - startingSince < START_STALE_MS) {
    throw new Error('ComfyUI 正在启动中，等它出来就行（大约 20-40 秒）。')
  }

  if (!dir) {
    throw new Error('还没填 ComfyUI 的安装目录。到「生图通道 → 参数与模型 → ComfyUI 目录」里填，比如 D:/ComfyUI。')
  }
  if (!existsSync(dir)) {
    throw new Error(`找不到 ComfyUI 目录：${dir}。到「生图通道 → ComfyUI 目录」里改成实际装的位置。`)
  }

  const launcher = findLauncher(dir)
  if (!launcher) {
    throw new Error(`在 ${dir} 下没找到 run.bat / run_nvidia_gpu.bat / main.py。这个目录不像 ComfyUI 的安装目录。`)
  }

  const warnings = []
  if (await ollamaRunning()) {
    warnings.push('Ollama 正在跑：8G 显存下两个一起开会抢内存，出图可能崩。建议先停掉 Ollama。')
  }

  let commandLine
  if (launcher.kind === 'bat') {
    commandLine = `start "" "${launcher.file}"`
  } else {
    // 只有 main.py：优先 venv 里的 python，没有就用系统 python
    const pyVenv = join(dir, 'venv', 'Scripts', 'python.exe')
    const py = existsSync(pyVenv) ? pyVenv : 'python'
    const bat = ensureFallbackBat(dir, py)
    commandLine = `start "" "${bat}"`
  }

  startingSince = Date.now()
  try {
    spawnVisible(commandLine, dir)
  } catch (e) {
    startingSince = 0
    throw new Error(`拉不起来：${e?.message || e}`)
  }
  return { started: true, already: false, warnings, dir, launcher: launcher.file }
}

/** 轮询到在线（或超时）。成功/超时都会清掉「启动中」标记。 */
export async function waitOnline(timeoutMs = 120000, baseUrl) {
  const base = resolveBase(baseUrl)
  const limit = Math.min(Math.max(Number(timeoutMs) || 120000, 5000), 300000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probe(base)
    if (st.online) {
      startingSince = 0
      return { online: true, version: st.version, waitedMs: Date.now() - t0 }
    }
    await sleep(2000)
  }
  startingSince = 0
  throw new Error(
    'ComfyUI 启动超时（等了 ' +
      Math.round(limit / 1000) +
      ' 秒还没响应）。去看那个新弹出的命令行窗口，里面写着为什么起不来。',
  )
}

/** 停止：按端口找 PID → 杀进程树 → 再关掉残留的命令行窗口。 */
export async function stopComfyUI(baseUrl) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const base = resolveBase(baseUrl)
  const port = portOf(base)
  startingSince = 0

  const pids = await listenerPids(port)
  if (!pids.length) {
    setCache({ online: false, version: '' })
    await killComfyWindows()
    return { stopped: false, detail: `ComfyUI 本来就没在跑（${port} 端口没人监听）` }
  }

  for (const pid of pids) {
    // /T 带上子进程：ComfyUI 有时会派生 worker
    await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)
  }
  await killComfyWindows()

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    // 注意：空数组是 truthy，这里必须显式判 length
    if ((await listenerPids(port)).length === 0) {
      setCache({ online: false, version: '' })
      return { stopped: true, detail: 'ComfyUI 已停止', pids }
    }
    await sleep(400)
  }
  throw new Error(`${port} 端口还被占着。到任务管理器看一下是哪个进程没退。`)
}
