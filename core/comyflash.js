/**
 * ComyFlash 引擎桥（本地长进程，stdio JSON Lines）。
 *
 * 为什么不是再开一个 HTTP 服务：引擎的核心成本是「把 20GB 文本编码器装进内存
 * 再编码一次提示词」——t22 实测 conditioning 177 秒，占整条镜头 52%，而且与
 * 分辨率/帧数无关。这条成本只有靠**常驻进程**摊掉：一次装载，后面每条镜头
 * 复用同一份 clip / vae / unet。
 *
 * 协议（engine/agent.py serve）：
 *   一行一个 JSON 请求 → 一行一个 JSON 应答，靠 id 配对。
 *   op: ping / tone-list / tone-info / preflight / play / close
 *
 * 与 comfyui-video.js 的关系：那条走 ComfyUI HTTP（/prompt → /history），
 * 图是每次重建的，模型每次按需加载/卸载；这条走进程内直调 comfy 库。
 * 两条并存，同一个镜头可以都跑一遍做对比。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

/** 工坊根目录（core/ 的上一层）。fileURLToPath 会做百分号解码，别手搓 pathname。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/**
 * 引擎目录。
 * 打包后 ROOT 落在 app.asar 内部（只读虚拟文件系统），而 .py 是拿 python 直接 spawn 的，
 * 操作系统读不到 asar 里的文件 —— 所以优先取 asar 外面那份（electron-builder 的
 * asarUnpack 会把 ComyFlash/** 解到 app.asar.unpacked，见 package.json build.asarUnpack）。
 * 开发态 app.asar 不存在，这里就还是仓库里的 ComyFlash/engine。
 */
function engineDir() {
  if (ROOT.includes('app.asar')) {
    const unpacked = path.join(ROOT.replace('app.asar', 'app.asar.unpacked'), 'ComyFlash', 'engine')
    if (existsSync(path.join(unpacked, 'agent.py'))) return unpacked
  }
  return path.join(ROOT, 'ComyFlash', 'engine')
}
const ENGINE_DIR = engineDir()
const AGENT = path.join(ENGINE_DIR, 'agent.py')

/**
 * 默认 python：优先用 ComfyUI 的 venv（装了 torch 2.9.1+cu128），
 * 找不到就退到设置里填的 python 目录，再退到 PATH 上的 python。
 * 不写死盘符 —— 开源之后没有 D 盘。
 */
function defaultPython() {
  const venv = path.join(resolveLocal('comfyui', 'home'), 'venv', 'Scripts', 'python.exe')
  if (venv && existsSync(venv)) return venv
  const py = resolveLocal('python', 'home')
  if (py) {
    const exe = path.join(py, 'python.exe')
    if (existsSync(exe)) return exe
  }
  return 'python'
}

/** 一条请求最多等多久。8G 卡上 512×512 的 MOSS 图要十几分钟，视频更久。 */
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000

/**
 * 引擎读哪份配置。
 * 开发态直接用 ComyFlash/models/config.json。
 * 打包后那份在 app.asar 里 —— Node 能读，python 读不了（asar 是虚拟文件系统），
 * 而且引擎缺配置时会想写一份回去，asar 是只读的。所以把它复制到 userdata 下，
 * 之后引擎读写的都是外面这份，用户改设置也不会被下次升级覆盖。
 */
function configPath(custom) {
  if (custom) return custom
  if (!ROOT.includes('app.asar')) return '' // 空 = 引擎自己找 ComyFlash/models/config.json
  const dst = path.join(dataRoot(), 'comyflash', 'config.json')
  if (existsSync(dst)) return dst
  // config.json 是「这台机器」的配置（写着自己的盘符），不进公开仓库；
  // 仓库里只留 config.example.json 当模板。所以这里两个都试：
  // 打包时若带了 config.json 就用它，没有就用模板，模板里的 D:/ComfyUI
  // 在别人机器上不存在也没关系 —— 引擎会逐条报 missing，界面提示去设置里填。
  const cands = [
    path.join(ROOT, 'ComyFlash', 'models', 'config.json'),
    path.join(ROOT, 'ComyFlash', 'models', 'config.example.json'),
  ]
  for (const src of cands) {
    try {
      const text = readFileSync(src, 'utf8')
      mkdirSync(path.dirname(dst), { recursive: true })
      writeFileSync(dst, text, 'utf8')
      return dst
    } catch { /* 下一个候选 */ }
  }
  return '' // 都读不到就交给引擎的兜底逻辑（它会自己生成一份默认的）
}

/** 引擎配置：优先用 provider 里的，其次 models/config.json 的默认。 */
function conf(p = {}) {
  const cfg = loadConfig()
  const c = cfg?.comyflash ?? {}
  return {
    python: p.python || c.python || defaultPython(),
    agent: p.agent || c.agent || AGENT,
    config: configPath(p.config || c.config || ''), // 空 = 用引擎自己的默认位置
    imageTone: p.imageTone || c.imageTone || 't21',
    videoTone: p.videoTone || c.videoTone || 't22',
    timeoutMs: Number(p.timeoutMs ?? c.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    outputRoot: p.outputRoot || c.outputRoot || path.join(dataRoot(), 'comyflash'),
  }
}

/* ------------------------------------------------------------------ 进程管理 */

/** @type {{proc: import('node:child_process').ChildProcess, ready: boolean, pending: Map, seq: number, chain: Promise<any>} | null} */
let live = null

function emitLog(line) {
  const s = String(line || '').trim()
  if (s) console.log(`[comyflash] ${s}`)
}

function start(c) {
  if (live?.proc && !live.proc.killed) return live

  if (!existsSync(c.agent)) {
    throw new Error(`ComyFlash 引擎不在：${c.agent}。先把 ComyFlash 目录放回工坊根目录。`)
  }
  if (!existsSync(c.python)) {
    throw new Error(`找不到 python：${c.python}。到「设置 → ComyFlash」填对路径。`)
  }

  const args = ['-B', c.agent, 'serve']
  if (c.config) args.push('--config', c.config)
  const proc = spawn(c.python, args, {
    cwd: path.dirname(c.agent),
    env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
    windowsHide: true,
  })

  const state = { proc, ready: false, pending: new Map(), seq: 0, chain: Promise.resolve(), stderrTail: [] }
  live = state

  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        emitLog(line)
        continue
      }
      if (msg.ready && msg.id === null) {
        state.ready = true
        emitLog(`引擎就绪（${msg.tone_count} 个 Tone）`)
        continue
      }
      // 引擎目前只在就绪和最终结果时说话（见 ComyFlash/engine/agent.py serve）。
      // 万一哪天它开始推中间进度，这里认 progress/pct/step 形状的字段转给 onProgress，
      // 不至于像以前那样整条丢掉。
      if (msg.id == null && (msg.progress != null || msg.pct != null || msg.stage || msg.step != null)) {
        for (const [, s] of state.pending) {
          try { s.onProgress?.({ stage: msg.stage || msg.message || '采样中', pct: Number(msg.pct ?? msg.progress ?? 0) }) } catch { /* 别因为回调把协议流弄挂 */ }
        }
        continue
      }
      const slot = state.pending.get(msg.id)
      if (slot) {
        state.pending.delete(msg.id)
        clearTimeout(slot.timer)
        slot.resolve(msg)
      }
    }
  })

  // 引擎把 sys.stdout 让给了协议，第三方 print 全走 stderr；只留尾巴用于报错
  proc.stderr.setEncoding('utf8')
  proc.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      const s = line.trim()
      if (!s) continue
      state.stderrTail.push(s)
      if (state.stderrTail.length > 40) state.stderrTail.shift()
    }
  })

  proc.on('exit', (code) => {
    const tail = state.stderrTail.slice(-6).join(' | ')
    for (const [, slot] of state.pending) {
      clearTimeout(slot.timer)
      slot.reject(new Error(`ComyFlash 引擎退出（code ${code}）${tail ? '：' + tail : ''}`))
    }
    state.pending.clear()
    state.ready = false
    if (live === state) live = null
  })

  return state
}

/** 确保引擎在跑并且已完成就绪握手。 */
async function ensure(c) {
  const state = start(c)
  if (state.ready) return state
  // 就绪行在 spawn 后马上到，给它 90 秒（torch import 要几秒，首次可能更久）
  const started = Date.now()
  while (!state.ready) {
    if (state.proc.exitCode !== null) throw new Error(`ComyFlash 引擎启动失败（code ${state.proc.exitCode}）`)
    if (Date.now() - started > 90_000) throw new Error('ComyFlash 引擎 90 秒内没就绪，看看它是不是在 import torch')
    await new Promise((r) => setTimeout(r, 120))
  }
  return state
}

/* ------------------------------------------------------------------ 请求 */

/**
 * 发一条请求。串行：引擎内部有全局锁，排队放这边能给出「排队中」的进度。
 * @returns {Promise<object>} 引擎原样应答（已含 ok 字段）
 */
export function request(op, body = {}, { signal, onProgress } = {}) {
  const c = conf(body.provider || {})
  const state = start(c)
  const id = ++state.seq

  const run = async () => {
    await ensure(c)
    if (signal?.aborted) throw new Error('已取消')

    const payload = JSON.stringify({ id, op, ...body })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id)
        // 超时这条也走到同一个收尾：以前只 reject，心跳 interval 一直留着
        // （每 15 秒往界面发一条「引擎在算」，请求早死了还在报）。
        signal?.removeEventListener?.('abort', onAbort)
        stopBeat()
        reject(new Error(`ComyFlash ${op} 超时（${Math.round(c.timeoutMs / 60000)} 分钟）。8G 卡上这条可能真的跑不完。`))
      }, c.timeoutMs)
      // 引擎在采样期一声不响（agent.py 的 serve 只 emit 就绪和最终结果），
      // 界面因此十几分钟一动不动。这里每 15 秒报一次已耗时，至少让人看见它在跑。
      const t0 = Date.now()
      const beat = onProgress
        ? setInterval(() => {
          const el = Math.round((Date.now() - t0) / 1000)
          const mm = Math.floor(el / 60)
          const ss = String(el % 60).padStart(2, '0')
          try { onProgress({ stage: `引擎在算（已 ${mm}:${ss}）`, pct: 15 }) } catch { /* ignore */ }
        }, 15000)
        : null
      const stopBeat = () => { if (beat) clearInterval(beat) }
      const onAbort = () => {
        state.pending.delete(id)
        clearTimeout(timer)
        stopBeat()
        reject(new Error('已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      state.pending.set(id, {
        onProgress,
        resolve: (msg) => {
          signal?.removeEventListener('abort', onAbort)
          stopBeat()
          resolve(msg)
        },
        reject: (e) => {
          stopBeat()
          reject(e)
        },
        timer,
      })
      state.proc.stdin.write(payload + '\n')
    })
  }

  const next = state.chain.then(run, run)
  state.chain = next.catch(() => {})
  if (onProgress) onProgress({ stage: '排队等引擎', pct: 3 })
  return next
}

/** 引擎是否可用（会拉起进程）。 */
export async function testComyflash(p = {}) {
  try {
    const tones = await request('tone-list', { provider: p })
    if (!tones.ok) return { ok: false, detail: tones?.error?.message || '引擎返回失败' }
    const list = (tones.tones || []).map((t) => t.id || t.tone).filter(Boolean)
    const info = await request('tone-info', { provider: p, tone: conf(p).videoTone })
    // 引擎把 tone_info 结果包在 tone 字段里
    const ready = info?.tone?.models_ready
    return {
      ok: true,
      detail: `${list.length} 个 Tone（${list.join(' / ')}）· ${conf(p).videoTone} 模型${ready ? '就绪' : '缺失'}`,
    }
  } catch (e) {
    return { ok: false, detail: String(e.message || e) }
  }
}

/** 关掉常驻进程（退出工坊时调）。 */
export function shutdownComyflash() {
  if (!live?.proc) return
  try { live.proc.stdin.write(JSON.stringify({ id: ++live.seq, op: 'close' }) + '\n') } catch { /* 已经没了 */ }
  setTimeout(() => { try { live?.proc?.kill() } catch { /* ignore */ } }, 1500)
}

/* ------------------------------------------------------------------ 出图 */

/**
 * 出一张图（t21 = MOSS-Image 文生图）。
 * @returns {Promise<{buffer: Buffer, ext: string, meta: object}>}
 */
export async function comyflashImage(p, opts) {
  const { prompt, negative, width, height, seed, signal, onProgress } = opts
  const c = conf(p)
  const dir = path.join(c.outputRoot, 'images')
  mkdirSync(dir, { recursive: true })
  const out = path.join(dir, `cf-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`)

  onProgress?.({ stage: '提交到 ComyFlash 引擎', pct: 6 })
  const body = {
    tone: p.tone || c.imageTone,
    prompt,
    output: out,
    resolution: width && height ? `${width}x${height}` : undefined,
    seed: Number.isFinite(seed) ? seed : undefined,
    overwrite: true,
  }
  if (negative) body.negative_prompt = negative
  if (p.steps) body.steps = Number(p.steps)
  if (p.cfg) body.cfg = Number(p.cfg)
  if (p.sampler) body.sampler = p.sampler
  if (p.scheduler) body.scheduler = p.scheduler

  let r = await request('play', body, {
    signal,
    onProgress: (o) => onProgress?.({ ...o, pct: 10 }),
  })
  // 与出视频同策略：显存不足就降一档再试一次
  if (!r.ok && (r?.error?.code === 'OOM' || /out of memory/i.test(String(r?.error?.message || '')))) {
    const smaller = shrinkSize(width, height)
    if (smaller.width && (smaller.width !== width || smaller.height !== height)) {
      onProgress?.({ stage: `${width}x${height} 显存不足，降到 ${smaller.width}x${smaller.height} 重试`, pct: 8 })
      body.resolution = `${smaller.width}x${smaller.height}`
      r = await request('play', body, {
        signal,
        onProgress: (o) => onProgress?.({ ...o, pct: 10 }),
      })
      if (r.ok) r.retried_oom = `${width}x${height} -> ${smaller.width}x${smaller.height}`
    }
  }
  if (!r.ok) {
    const err = r?.error || {}
    throw new Error(`${p.label || 'ComyFlash'} 出图失败（${err.code || 'ERROR'}）：${err.message || '引擎没给原因'}`)
  }
  if (!existsSync(out)) throw new Error(`引擎说成功了，但文件不在：${out}`)

  const { readFileSync } = await import('node:fs')
  onProgress?.({ stage: '完成', pct: 100 })
  // ext 不带点：project-flow 拼的是 `${shotId}-v${n}.${ext}`，
  // 早先这里给 '.png' 会拼出 `C02-S01-v1..png`（双点）。
  return { buffer: readFileSync(out), ext: 'png', meta: { engine: 'comyflash', tone: body.tone, file: out, run: r } }
}

/* ------------------------------------------------------------------ 出视频 */

/**
 * 把「目标画幅」吸附到引擎声明的 sizes 里最接近的一档。
 *
 * t22（Wan2.2 TI2V-5B）只接受 32 的倍数、总像素不超过 960x960，
 * 而工坊的 sizeFor('9:16') 给 768x1344（103 万像素），直接送会被 BAD_RESOLUTION 挡掉。
 * 这里按画幅比例挑最接近的一档，出片后由 normalizeVideo 放大回目标画幅。
 * @param {number} width  目标宽
 * @param {number} height 目标高
 * @param {Record<string,string>} sizes 形如 { '9:16': '480x832', ... }
 * @returns {{width: number|undefined, height: number|undefined, key: string}}
 */
export function pickEngineSize(width, height, sizes) {
  const w = Number(width)
  const h = Number(height)
  if (!(w > 0 && h > 0)) return { width: undefined, height: undefined, key: '' }
  const table = sizes && typeof sizes === 'object' ? sizes : {}
  const want = Math.log(w / h)
  let best = null
  for (const [key, value] of Object.entries(table)) {
    const m = /^(\d+)\s*[xX*]\s*(\d+)$/.exec(String(value || '').trim())
    if (!m) continue
    const ew = Number(m[1])
    const eh = Number(m[2])
    if (!(ew > 0 && eh > 0)) continue
    const d = Math.abs(Math.log(ew / eh) - want)
    if (!best || d < best.d) best = { d, width: ew, height: eh, key }
  }
  if (!best) return { width: undefined, height: undefined, key: '' }
  return { width: best.width, height: best.height, key: best.key }
}

/**
 * 当前档位再降一档（OOM 重试用）：把像素面积砍到 ~55%（边各缩到 0.74），
 * 仍对齐到 16 的倍数，不低于 256。
 * @param {number} width
 * @param {number} height
 * @returns {{width: number|undefined, height: number|undefined}}
 */
export function shrinkSize(width, height, gridSize) {
  const w = Number(width)
  const h = Number(height)
  if (!(w > 0 && h > 0)) return { width: undefined, height: undefined }
  // 对齐格：t22（Wan2.2）要 16 的倍数，t23（LTX-2.3）要 32 的倍数，
  // 按通道传进来的 grid 走，否则降档后的尺寸会被 BAD_RESOLUTION 挡掉。
  const grid = Number(gridSize) > 0 ? Number(gridSize) : 16
  const factor = 0.74
  let nw = Math.floor((w * factor) / grid) * grid
  let nh = Math.floor((h * factor) / grid) * grid
  if (nw < 256) nw = 256
  if (nh < 256) nh = 256
  return { width: nw, height: nh }
}


/**
 * 出一条视频（t22 = Wan2.2 TI2V-5B，图生视频）。
 * @returns {Promise<{path: string, seconds: number, frames: number, size: {width:number,height:number}}>}
 */
export async function comyflashVideo(p, opts) {
  const { prompt, imageFile, outPath, duration, signal, onProgress } = opts
  const c = conf(p)
  if (!imageFile || !existsSync(imageFile)) throw new Error('这一镜没有首帧图，先在图片标签里出一张')

  // 目标画幅 -> 引擎支持的一档（见 pickEngineSize）。出片后 project-flow 会放大回目标画幅。
  const fit = pickEngineSize(opts.width, opts.height, p.aspectSizes)
  const width = fit.width
  const height = fit.height
  if (fit.key) onProgress?.({ stage: `按 ${fit.key} 出片（${width}x${height}）`, pct: 4 })

  mkdirSync(path.dirname(outPath), { recursive: true })

  onProgress?.({ stage: '提交到 ComyFlash 引擎', pct: 6 })
  const body = {
    tone: p.tone || c.videoTone,
    prompt,
    image_in: path.resolve(imageFile),
    output: path.resolve(outPath),
    resolution: width && height ? `${width}x${height}` : undefined,
    duration: Number.isFinite(Number(duration)) ? Number(duration) : undefined,
    seed: Number.isFinite(opts.seed) ? opts.seed : undefined,
    overwrite: true,
  }
  if (p.steps) body.steps = Number(p.steps)
  if (p.cfg) body.cfg = Number(p.cfg)
  if (p.shift) body.shift = Number(p.shift)
  // t23（LTX-2.3 AV）用 max_shift / base_shift 而不是 shift，且能调首帧锁定强度
  if (p.maxShift) body.max_shift = Number(p.maxShift)
  if (p.baseShift) body.base_shift = Number(p.baseShift)
  if (p.i2vStrength != null) body.i2v_strength = Number(p.i2vStrength)
  if (p.negative) body.negative_prompt = p.negative
  if (p.sampler) body.sampler = p.sampler
  if (p.scheduler) body.scheduler = p.scheduler

  let r = await request('play', body, {
    signal,
    onProgress: (o) => onProgress?.({ ...o, pct: 10 }),
  })
  // 8 GiB 卡上偶发显存不足：降一档再试一次，别让整个批次停在这
  if (!r.ok && (r?.error?.code === 'OOM' || /out of memory/i.test(String(r?.error?.message || '')))) {
    const smaller = shrinkSize(width, height, p.grid)
    if (smaller.width && (smaller.width !== width || smaller.height !== height)) {
      const note = `${width}x${height} 显存不足，降到 ${smaller.width}x${smaller.height} 重试`
      onProgress?.({ stage: note, pct: 8 })
      body.resolution = `${smaller.width}x${smaller.height}`
      r = await request('play', body, {
        signal,
        onProgress: (o) => onProgress?.({ ...o, pct: 10 }),
      })
      if (r.ok) r.retried_oom = note
    }
  }
  if (!r.ok) {
    const err = r?.error || {}
    const hint = err.hint ? `（${err.hint}）` : ''
    throw new Error(`${p.label || 'ComyFlash'} 出视频失败（${err.code || 'ERROR'}）：${err.message || '引擎没给原因'}${hint}`)
  }
  const file = r.file || outPath
  if (!existsSync(file)) throw new Error(`引擎说成功了，但文件不在：${file}`)

  onProgress?.({ stage: '完成', pct: 100 })
  return {
    path: file,
    seconds: Number(r.duration || r.elapsed_s || 0),
    frames: Number(r.frames || r.decoded_frame_count || 0),
    size: { width: Number(r.width || width || 0), height: Number(r.height || height || 0) },
    run: r,
  }
}

/** 一次请求里带上引擎侧的全部细节（排产/质检要用）。 */
export async function toneList() {
  const r = await request('tone-list')
  return r?.tones || []
}

export { conf as comyflashConf }
