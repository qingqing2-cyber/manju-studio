/**
 * Edge0-35B 本地服务启停。
 *
 * 它是 OpenAI 兼容的本地 HTTP 服务（默认 127.0.0.1:18001），
 * 模型在 E:\Edge0\assets\Edge0-35B-A3B，CPU 推理，约 5–7 tok/s。
 *
 * 和 ollama.js 同一套规矩：
 *   1. 启动藏窗口，日志落数据目录 logs/edge0.log；
 *   2. 停止按端口反查 PID，不按进程名批量杀；
 *   3. 状态按 /health 真探，不读缓存。
 *
 * 为什么不直接用 start-edge0-dsh.cmd：那个脚本会开一个可见窗口并 pause，
 * 从软件里拉起会多一个黑框；这里直接 spawn edge0-infer.exe，参数和它一致。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

// 安装目录 / 权重目录统一由 core/local-paths.js 解析（设置页可改、可自动扫描）。
// 原来写死 E:\Edge0，开源之后在别人机器上必然不存在。
const edge0Root = () => String(resolveLocal('edge0', 'home') || '').replace(/[\\/]+$/, '')
const edge0Exe = () => join(edge0Root(), 'repo', 'edge0-infer', 'build', 'windows', 'bin', 'edge0-infer.exe')
const DEFAULT_BASE = 'http://127.0.0.1:18001'

let startingSince = 0
let childPid = 0
const START_STALE_MS = 240000

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function conf() {
  const cfg = loadConfig()
  const p = cfg?.llm?.providers?.edge0 ?? {}
  const baseUrl = String(p.baseUrl || `${DEFAULT_BASE}/v1`).replace(/\/+$/, '')
  const root = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
  let port = 18001
  try { port = Number(new URL(root).port) || 18001 } catch { /* 用默认端口 */ }
  return {
    baseUrl,
    root,
    port,
    exePath: String(p.exePath || edge0Exe()),
    modelDir: resolveLocal('edge0', 'model'),
    // 默认 256K（原生上下文）：这台 32G 机器约 8.8G 私有内存，启动比 64K 慢一些。
    // 想省内存可以显式传 context，或在配置里把 localServices.edge0Context 调小。
    context: Math.max(4096, Number(p.context || cfg?.localServices?.edge0Context || 262144)),
  }
}

function run(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, out: String(stdout || ''), err }))
  })
}

async function probe(root, timeoutMs = 2500) {
  try {
    const r = await fetch(`${root}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return { online: false, detail: `HTTP ${r.status}` }
    const j = await r.json().catch(() => null)
    return { online: true, detail: j }
  } catch {
    return { online: false }
  }
}

export async function getEdge0Status() {
  const c = conf()
  const st = await probe(c.root)
  const hasExe = existsSync(c.exePath)
  const hasModel = existsSync(join(c.modelDir, 'model.json'))
  return {
    online: st.online,
    baseUrl: c.root,
    exePath: c.exePath,
    hasExe,
    modelDir: c.modelDir,
    hasModel,
    context: c.context,
    detail: st.online
      ? `在线 · ${c.root} · 上下文 ${c.context}`
      : !hasExe ? `找不到程序：${c.exePath}`
        : !hasModel ? `找不到模型：${c.modelDir}`
          : '服务没跑',
  }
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

export async function startEdge0() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  const st = await probe(c.root)
  if (st.online) return { started: false, already: true, detail: st.detail }

  if (startingSince && Date.now() - startingSince < START_STALE_MS) {
    throw new Error('Edge0 正在启动中，等它出来就行（CPU 加载 35B 约 10–40 秒）。')
  }
  if (!existsSync(c.exePath)) throw new Error(`找不到 edge0-infer.exe：${c.exePath}`)
  if (!existsSync(join(c.modelDir, 'model.json'))) throw new Error(`找不到模型资产：${c.modelDir}`)

  let logFd = null
  const logPath = join(dataRoot(), 'logs', 'edge0.log')
  try {
    mkdirSync(join(dataRoot(), 'logs'), { recursive: true })
    logFd = openSync(logPath, 'a')
  } catch { /* 日志开不了也别拦住启动 */ }

  const args = [
    'serve',
    '--model', c.modelDir,
    '--device', 'cpu',
    '--host', '127.0.0.1',
    '--port', String(c.port),
    '--context', String(c.context),
    '--no-warmup',
  ]

  startingSince = Date.now()
  try {
    const child = spawn(c.exePath, args, {
      cwd: edge0Root() || undefined,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
    })
    childPid = Number(child.pid) || 0
    child.unref()
  } catch (e) {
    startingSince = 0
    throw new Error(`拉不起来（${c.exePath}）：${e?.message || e}`)
  }
  return { started: true, already: false, exe: c.exePath, logPath, context: c.context }
}

export async function waitEdge0Online(timeoutMs = 180000) {
  const c = conf()
  const limit = Math.min(Math.max(Number(timeoutMs) || 180000, 3000), 300000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probe(c.root)
    if (st.online) {
      startingSince = 0
      return { online: true, waitedMs: Date.now() - t0 }
    }
    await sleep(1500)
  }
  startingSince = 0
  throw new Error(`Edge0 启动超时（等了 ${Math.round(limit / 1000)} 秒）。看数据目录 logs/edge0.log。`)
}

export async function stopEdge0() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  startingSince = 0
  const pids = await listenerPids(c.port)
  // 正在加载、还没监听端口时 netstat 找不到它，用启动时记下的 PID 兜底。
  if (!pids.length && childPid) pids.push(childPid)
  if (!pids.length) return { stopped: false, detail: `Edge0 本来就没在跑（${c.port} 端口没人监听）` }
  for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if ((await listenerPids(c.port)).length === 0) {
      childPid = 0
      return { stopped: true, detail: 'Edge0 已停止', pids }
    }
    await sleep(400)
  }
  throw new Error(`${c.port} 端口还被占着。到任务管理器看一下是哪个进程没退。`)
}
