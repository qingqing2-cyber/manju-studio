/**
 * 许愿台 —— 记忆星图（nebula）的宿主
 *
 * 星图（vendor/nebula/）是一份完整、零依赖的图引擎：40 个文件只 import
 * `node:*` 和相对路径，自带一个独立 HTTP 服务 lib/standalone.mjs。它没有
 * MCP 实现，所以不能当 MCP 挂 —— 只能由这里 spawn 成子进程，再按它的
 * HTTP 路由（前缀 /api/memory-nebula）读写。
 *
 * 三件重要的事：
 *
 * 1) **一个模式一个实例**。短剧与小说各起一个进程、各用各的端口与数据目录
 *    （<数据根>/nebula/drama、<数据根>/nebula/novel）。共用一份图的话，
 *    小说人物的伏笔会连到短剧的分镜上，那种「相关」是噪声。
 *
 * 2) **星图只读别人的文件**。它自己的数据（sources.json、缓存）写在
 *    DSH_HOME/memory-nebula —— 这里用 DSH_HOME 环境变量把它指到模式目录，
 *    于是两个实例天然隔离，且不碰用户真实的 ~/.dsh。
 *
 * 3) **喂给星图的是许愿台自己的记忆**（core/memory.js 的 md 文件）。
 *    星图的 notes 适配器直接吃目录，所以只要在 sources.json 里写一条
 *    { adapter:'notes', path:<modeDir> } 就接通了，零代码。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot } from './store.js'
import { modeDir } from './memory.js'
import { normalizeMode } from './modes.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const ENTRY = path.join(ROOT, 'vendor', 'nebula', 'lib', 'standalone.mjs')
const PREFIX = '/api/memory-nebula'

/**
 * 找**真正的 node**，不能用 process.execPath。
 *
 * Electron 的 process.execPath 是 electron.exe，而 Electron 内置的 node 是
 * 阉割版：没有 node:sqlite（星图用它建图），于是子进程一起来就报
 *   Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite
 * 这个错误只在运行时出现，静态检查发现不了 —— 所以这里不靠猜，挨个试。
 *
 * 顺序：显式环境变量 > npm 注入的 node > 非 Electron 时的自己 > PATH 里的 node。
 * 每个候选都真的跑一次 require('node:sqlite')，能过才算数；结果缓存。
 */
let nodeBinCache = null
function looksLikeNode(file) {
  const base = path.basename(file).toLowerCase()
  if (base !== 'node.exe' && base !== 'node') return false
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
function canLoadSqlite(file) {
  try {
    const r = spawnSync(file, ['-e', "require('node:sqlite');process.exit(0)"], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 8000,
    })
    return r.status === 0
  } catch {
    return false
  }
}
export function nodeBin() {
  if (nodeBinCache) return nodeBinCache
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const cands = []
  if (process.env.WISHLOOM_NODE) cands.push(process.env.WISHLOOM_NODE)
  if (process.env.npm_node_execpath) cands.push(process.env.npm_node_execpath)
  if (!process.versions.electron) cands.push(process.execPath)
  // 随包带的那份（extraResources 把 bin 拷到 resources/bin）：没装 node 的机器也能跑星图。
  // 开发态时它在 <项目根>/bin/node.exe，打包后 asar 外面是 resources/bin/node.exe。
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'bin', exe))
  cands.push(path.join(ROOT, 'bin', exe))
  cands.push(path.join(ROOT, '..', 'bin', exe))
  // 用户自己丢进数据根的一份（与 main.js 的 biliFindNode 同一个落点约定）。
  try {
    cands.push(path.join(dataRoot(), 'node', exe))
  } catch {
    /* 数据根算不出来就算了，后面还有 PATH */
  }
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (d) cands.push(path.join(d, exe))
  }
  const seen = new Set()
  for (const c of cands) {
    const p = String(c || '').trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    if (!looksLikeNode(p)) continue
    if (canLoadSqlite(p)) {
      nodeBinCache = p
      return p
    }
  }
  throw new Error(
    '找不到能跑星图的 node。星图要用 node:sqlite（Node 22.5 以后才有），' +
      '而 Electron 自带的 node 没有这个模块。装一个 Node 22+ 并加进 PATH，' +
      '或者把它的完整路径写进环境变量 WISHLOOM_NODE。',
  )
}

/** 一个模式一个端口。改这里要同步改 docs 里的说明。 */
const PORTS = { drama: 7891, novel: 7892 }

/** 进程表：mode -> { child, port, startedAt, lastError } */
const RUNNING = new Map()
/** 正在启动中的模式 → Promise（单飞用，见 nebulaStart）。 */
const STARTING = new Map()

function normMode(mode) {
  return normalizeMode(mode) === 'novel' ? 'novel' : 'drama'
}

export function nebulaDir(mode) {
  return path.join(dataRoot(), 'nebula', normMode(mode))
}

export function nebulaPort(mode) {
  return PORTS[normMode(mode)] || PORTS.drama
}

export function nebulaOrigin(mode) {
  return `http://127.0.0.1:${nebulaPort(mode)}`
}

export function nebulaAppUrl(mode) {
  return `${nebulaOrigin(mode)}${PREFIX}/app`
}

/**
 * 准备模式目录与 sources.json。
 *
 * sources.json 里只写一条 notes 来源 —— 指向许愿台自己的记忆目录。
 * 不写 meow 来源：那是 DSH 的记忆库，两个软件的「记忆」不是一本账，
 * 混在一起会让星图把 DSH 的坑连到短剧的分镜上。
 */
function prepare(mode) {
  const dir = nebulaDir(mode)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'memory-nebula', 'sources.json')
  const wanted = {
    version: 1,
    autoDetect: false,
    sources: [
      {
        adapter: 'notes',
        path: modeDir(mode),
        title: normMode(mode) === 'novel' ? '小说模式记忆' : '短剧模式记忆',
        level: 'note',
        exts: ['.md'],
      },
    ],
    extraRoots: [],
    disabled: { meow: true },
  }
  let old = null
  try {
    old = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    old = null
  }
  // 只在必要时重写：星图自己会往这个文件里写（用户可能在页面里加来源），
  // 每次启动都覆盖等于把人加的东西删了。
  const same =
    old &&
    old.autoDetect === wanted.autoDetect &&
    Array.isArray(old.sources) &&
    old.sources.length === wanted.sources.length &&
    old.sources.every((s, i) => s.adapter === wanted.sources[i].adapter && s.path === wanted.sources[i].path)
  if (!same) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(wanted, null, 2), 'utf8')
  }
  return dir
}

async function pingPort(port, timeoutMs = 1200) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${PREFIX}/ping`, { signal: ac.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

/** 状态：不启动、不请求，只看进程表与端口。 */
export async function nebulaStatus(mode) {
  const m = normMode(mode)
  const rec = RUNNING.get(m)
  const alive = await pingPort(nebulaPort(m))
  return {
    mode: m,
    running: Boolean(alive),
    pid: rec?.child?.pid || 0,
    port: nebulaPort(m),
    url: nebulaAppUrl(m),
    dir: nebulaDir(m),
    memoryDir: modeDir(m),
    info: alive || null,
  }
}

/** 起一个实例（已活着就直接返回）。 */
export async function nebulaStart(mode) {
  const m = normMode(mode)
  // 连点「启动星图」会 spawn 两个进程抢同一个端口：第二个起不来还把第一个的记录顶掉。
  if (STARTING.has(m)) return STARTING.get(m)
  const p = startOnce(m).finally(() => STARTING.delete(m))
  STARTING.set(m, p)
  return p
}

async function startOnce(m) {
  const port = nebulaPort(m)

  const already = await pingPort(port)
  if (already) return { started: false, already: true, ...(await nebulaStatus(m)) }

  if (!fs.existsSync(ENTRY)) throw new Error(`星图引擎不在了：${ENTRY}`)
  const dir = prepare(m)

  const bin = nodeBin()
  const child = spawn(bin, [ENTRY, '--port', String(port), '--root', dir], {
    cwd: dir,
    // DSH_HOME 指到模式目录：星图把 sources.json 与缓存写在这里，
    // 于是两个模式天然隔离，也不会碰到用户真实的 ~/.dsh。
    env: { ...process.env, DSH_HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let lastError = ''
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', (b) => {
    lastError = String(b || '').slice(0, 400)
  })
  child.on('exit', (code) => {
    const rec = RUNNING.get(m)
    if (rec && rec.child === child) RUNNING.delete(m)
    if (code !== 0 && code !== null) lastError = `星图退出（code ${code}）：${lastError}`
  })

  RUNNING.set(m, { child, port, startedAt: Date.now(), lastError: '' })

  // 等它真的能应答（最多 8 秒）。只等 sleep 不等于起来了 ——
  // 端口被占、node 起不来、引擎内部崩，全都表现为「进程在但不服务」。
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 200))
    const ok = await pingPort(port, 800)
    if (ok) return { started: true, ...(await nebulaStatus(m)) }
    if (child.exitCode !== null) break
  }
  const rec = RUNNING.get(m)
  RUNNING.delete(m)
  try { child.kill() } catch { /* 已经没了 */ }
  throw new Error(`星图没起来（端口 ${port}）。${lastError || '可能是端口被别的程序占着，或者 vendor/nebula 不完整。'}`)
}

/** 停掉。 */
export async function nebulaStop(mode) {
  const m = normMode(mode)
  const rec = RUNNING.get(m)
  if (rec?.child) {
    try { rec.child.kill() } catch { /* 已经没了 */ }
  }
  RUNNING.delete(m)
  // 等端口真的放掉（Windows 上 kill 之后端口还占着几百毫秒）
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 150))
    if (!(await pingPort(nebulaPort(m), 500))) break
  }
  return { stopped: true, ...(await nebulaStatus(m)) }
}

/** 取星图的一个接口（GET）。 */
export async function nebulaGet(mode, route, params = {}, timeoutMs = 20000) {
  const m = normMode(mode)
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
  }
  const url = `${nebulaOrigin(m)}${PREFIX}${route}${qs.toString() ? `?${qs}` : ''}`
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    const text = await res.text()
    if (!res.ok) throw new Error(`星图回了 ${res.status}：${text.slice(0, 200)}`)
    try {
      return JSON.parse(text)
    } catch {
      return { text }
    }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('星图超时了（建图要读一堆文件，大库会慢）')
    throw new Error(`连不上星图（${nebulaOrigin(m)}）。它没开着？`)
  } finally {
    clearTimeout(t)
  }
}

/** 取星图的一个接口（POST）。 */
export async function nebulaPost(mode, route, body = {}, timeoutMs = 20000) {
  const m = normMode(mode)
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(`${nebulaOrigin(m)}${PREFIX}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ac.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`星图回了 ${res.status}：${text.slice(0, 200)}`)
    try {
      return JSON.parse(text)
    } catch {
      return { text }
    }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('星图超时了')
    throw new Error(`连不上星图（${nebulaOrigin(m)}）。它没开着？`)
  } finally {
    clearTimeout(t)
  }
}

/** 常用动作：重建图、检索、概览、体检。 */
export const nebula = {
  refresh: (mode) => nebulaPost(mode, '/refresh', {}, 60000),
  recall: (mode, query, opts = {}) => nebulaGet(mode, '/recall', { q: query, ...opts }, 30000),
  overview: (mode) => nebulaGet(mode, '/overview', {}, 30000),
  hygiene: (mode) => nebulaGet(mode, '/hygiene', {}, 30000),
  graph: (mode, opts = {}) => nebulaGet(mode, '/graph', opts, 30000),
  sources: (mode) => nebulaGet(mode, '/sources', {}, 30000),
  detail: (mode, id) => nebulaGet(mode, '/node', { id }, 20000),
  path: (mode, a, b) => nebulaGet(mode, '/path', { a, b }, 20000),
}

/** 退出时收摊（main.js 的 before-quit 调）。 */
export function nebulaStopAll() {
  for (const [, rec] of RUNNING) {
    try { rec.child.kill() } catch { /* 已经没了 */ }
  }
  RUNNING.clear()
}
