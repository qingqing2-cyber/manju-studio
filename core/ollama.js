/**
 * 本地 Ollama 的一键启停（和 comfyui.js 同一套思路，别写两遍）。
 *
 * 为什么单独一个文件而不是塞进 llm.js：llm.js 只管「怎么和模型说话」，
 * 启停是进程治理，跟别家云端通道的逻辑无关。
 *
 * 三个硬规矩（都是从 comfyui.js 那边踩出来的，直接沿用）：
 *   1. 启动保留**可见窗口**的说法对 Ollama 不成立 —— 它是托盘型应用，
 *      双击 exe 不弹控制台。所以这里用 `ollama serve` 藏窗口跑，
 *      日志落到数据根下的 logs/ollama.log，出问题能翻。
 *   2. 停止按端口反查 PID（11434），绝不 `taskkill /IM ollama.exe` 一把梭 ——
 *      虽然这机器上暂时只有它自己用 11434，但端口反查是更稳的写法。
 *   3. 状态要能被同步读到，所以探测结果缓存在模块变量里。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, dataRoot } from './store.js'

const DEFAULT_BASE = 'http://127.0.0.1:11434'

let cache = { online: false, models: [], checkedAt: 0 }
let startingSince = 0
const START_STALE_MS = 180000

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function setCache(patch) {
  cache = { ...cache, ...patch, checkedAt: Date.now() }
}

export function ollamaCache() {
  return { ...cache }
}

/** 别的探测点（测试连接）探到结果时同步过来，免得状态点还是旧的。 */
export function markOllamaProbe(online, models = []) {
  setCache({ online: Boolean(online), models })
}

function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, out: String(stdout || ''), err }))
  })
}

/** 配置里 ollama 那一份（baseUrl / 可执行文件路径）。 */
function conf() {
  const cfg = loadConfig()
  const p = cfg?.llm?.providers?.ollama ?? {}
  return {
    baseUrl: (p.baseUrl || `${DEFAULT_BASE}/v1`).replace(/\/+$/, ''),
    // Ollama 的 OpenAI 兼容端点在 /v1 下，探活要用根路径
    root: (p.baseUrl || `${DEFAULT_BASE}/v1`).replace(/\/v1\/?$/, '').replace(/\/+$/, ''),
    exePath: String(p.exePath ?? '').trim(),
  }
}

/** 找 ollama.exe：配置优先，其次默认安装位置，最后从 PATH 里找。 */
function findExe(explicit) {
  const candidates = [
    explicit,
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
    join(process.env.ProgramFiles || '', 'Ollama', 'ollama.exe'),
  ].filter(Boolean)
  for (const p of candidates) if (existsSync(p)) return p
  return 'ollama' // 交给 PATH
}

function portOf(root) {
  try {
    const u = new URL(root)
    return Number(u.port) || 11434
  } catch {
    return 11434
  }
}

/** 探一次：能拉 /api/tags 就算在线，顺手把模型清单带回来。 */
async function probe(root, timeoutMs = 2500) {
  try {
    const r = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) { setCache({ online: false }); return { online: false, models: [] } }
    const j = await r.json().catch(() => null)
    const models = (j?.models ?? []).map((m) => m.name).filter(Boolean)
    setCache({ online: true, models })
    return { online: true, models }
  } catch {
    setCache({ online: false })
    return { online: false, models: [] }
  }
}

export async function getOllamaStatus(baseUrl) {
  const c = conf()
  const root = baseUrl ? String(baseUrl).replace(/\/v1\/?$/, '').replace(/\/+$/, '') : c.root
  const st = await probe(root)
  return {
    online: st.online,
    models: st.models,
    baseUrl: root,
    exePath: findExe(c.exePath),
  }
}

export function ollamaStatusCached() {
  return ollamaCache()
}

/** 监听某个端口的 PID（netstat 反查，不按进程名批量杀）。 */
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

/** 起 ollama serve（窗口藏起来，日志落盘）。 */
export async function startOllama(exePath) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  const root = c.root
  const port = portOf(root)

  const st = await probe(root)
  if (st.online) return { started: false, already: true, models: st.models }

  if (startingSince && Date.now() - startingSince < START_STALE_MS) {
    throw new Error('Ollama 正在启动中，等它出来就行（一般 3-10 秒）。')
  }

  const exe = findExe(String(exePath || c.exePath || '').trim())

  // 日志别丢：起不来的时候唯一能看的就是它
  let logFd = null
  try {
    const logs = join(dataRoot(), 'logs')
    mkdirSync(logs, { recursive: true })
    logFd = openSync(join(logs, 'ollama.log'), 'a')
  } catch { /* 开不了就不记日志，别因此拦住启动 */ }

  startingSince = Date.now()
  try {
    const child = spawn(exe, ['serve'], {
      detached: true,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true,
    })
    child.unref()
  } catch (e) {
    startingSince = 0
    throw new Error(`拉不起来（${exe}）：${e?.message || e}。确认 Ollama 装好了，或在设置里填它的 exe 路径。`)
  }

  void port
  return { started: true, already: false, exe, logPath: join(dataRoot(), 'logs', 'ollama.log') }
}

/** 轮询到在线。 */
export async function waitOllamaOnline(timeoutMs = 60000, baseUrl) {
  const c = conf()
  const root = baseUrl ? String(baseUrl).replace(/\/v1\/?$/, '').replace(/\/+$/, '') : c.root
  const limit = Math.min(Math.max(Number(timeoutMs) || 60000, 3000), 180000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probe(root)
    if (st.online) {
      startingSince = 0
      return { online: true, models: st.models, waitedMs: Date.now() - t0 }
    }
    await sleep(1500)
  }
  startingSince = 0
  throw new Error(
    `Ollama 启动超时（等了 ${Math.round(limit / 1000)} 秒）。看数据目录下的 logs/ollama.log，里面写着为什么起不来。`,
  )
}

export async function stopOllama(baseUrl) {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  const port = portOf(baseUrl ? String(baseUrl) : c.root)
  startingSince = 0

  const pids = await listenerPids(port)
  if (!pids.length) {
    setCache({ online: false, models: [] })
    return { stopped: false, detail: `Ollama 本来就没在跑（${port} 端口没人监听）` }
  }
  for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    // 显式判 length：空数组是 truthy，写 `if (!arr)` 会永远不成立
    if ((await listenerPids(port)).length === 0) {
      setCache({ online: false, models: [] })
      return { stopped: true, detail: 'Ollama 已停止', pids }
    }
    await sleep(400)
  }
  throw new Error(`${port} 端口还被占着。到任务管理器看一下是哪个进程没退。`)
}
