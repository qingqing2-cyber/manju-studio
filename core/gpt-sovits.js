/**
 * 本地 GPT-SoVITS 配音通道 —— 音色克隆。
 *
 * 为什么用它：edge-tts 只有微软预设音色，漫剧要「这个角色就是这个声音」，
 * 必须能克隆。GPT-SoVITS-v2pro 本机已装好（E:/BSQ/训练/GPT-SoVITS-v2pro-20250604），
 * 环境完好（Python 3.9 + torch 2.0 CUDA），预训练底模齐全，支持**零样本克隆**。
 *
 * 走它的 HTTP API（api_v2.py，端口 9880），**不要用 inference_cli.py** ——
 * 那个脚本有上游 bug（`hps` / `vq_model` NameError），跑到一半必崩。
 *
 * 三个实测踩过的坑：
 *   1. 参考音频路径**不能含中文** —— 服务进程解析不了中文字符路径。
 *      所以统一拷到 D:/FramePack/refs/ 这种纯 ASCII 目录再传。
 *   2. **必须传 top_k / top_p / temperature**。不传的话时长会严重错
 *      （实测：24 字只出 1.16 秒；传了参数是 5.32 秒，正常）。
 *   3. 参考音频 3-10 秒最佳，太长太短都会警告。
 */

import { existsSync, mkdirSync, copyFileSync, readdirSync, readFileSync, writeFileSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { join, extname } from 'node:path'
import { spawn, execFile } from 'node:child_process'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

const DEFAULT_BASE = 'http://127.0.0.1:9880'
// 安装目录统一由 core/local-paths.js 解析（设置页可改、可自动扫描），不再写死本机路径。
/** 参考音频统一放这里（纯 ASCII，服务进程才读得到）。 */
// 参考音频目录同样交给 local-paths（「配音参考音频」那一项）。
// 它被下面十几处用到，所以做成函数而不是常量 —— 用户改了设置立刻生效，
// 不需要重启软件。
function refDir() {
  return String(resolveLocal('refs', 'home') || '').replace(/[\\/]+$/, '')
}

let cache = { online: false, checkedAt: 0 }
let startingSince = 0
const START_STALE_MS = 240000

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function setCache(patch) {
  cache = { ...cache, ...patch, checkedAt: Date.now() }
}

export function gsvCache() {
  return { ...cache }
}

export function markGsvProbe(online) {
  setCache({ online: Boolean(online) })
}

function conf() {
  const cfg = loadConfig()
  const p = cfg?.tts?.providers?.['gpt-sovits'] ?? {}
  return {
    baseUrl: (p.baseUrl || DEFAULT_BASE).replace(/\/+$/, ''),
    home: String(resolveLocal('gpt-sovits', 'home')).replace(/[\\/]+$/, ''),
    runtimePython: p.runtimePython || join(resolveLocal('gpt-sovits', 'home'), 'runtime', 'python.exe'),
    // 默认音色：一份参考音频 + 它对应的文字
    refAudio: p.refAudio || join(refDir(), 'ref-cn.wav'),
    refText: p.refText || '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
    refLang: p.refLang || 'zh',
    // 采样参数：不传会导致时长错乱（实测教训）
    topK: Number(p.topK ?? 5),
    topP: Number(p.topP ?? 1),
    temperature: Number(p.temperature ?? 1),
    timeoutMs: Number(p.timeoutMs ?? 300000),
  }
}

/** 探一次：/docs 有响应就算在线（FastAPI 自动挂的文档页）。 */
export async function probeGsv(baseUrl) {
  const base = (baseUrl || conf().baseUrl).replace(/\/+$/, '')
  for (const path of ['/docs', '/tts']) {
    try {
      const r = await fetch(`${base}${path}`, { method: 'GET', signal: AbortSignal.timeout(4000) })
      // /docs 200 或 /tts 405（说明服务在但只收 POST）都算在线
      if (r.ok || r.status === 405) {
        setCache({ online: true })
        return { online: true, baseUrl: base }
      }
    } catch { /* 换下一个路径 */ }
  }
  setCache({ online: false })
  return { online: false, baseUrl: base }
}

export async function getGsvStatus() {
  const c = conf()
  const st = await probeGsv(c.baseUrl)
  return {
    online: st.online,
    baseUrl: st.baseUrl,
    home: c.home,
    hasPython: existsSync(c.runtimePython),
    hasApi: existsSync(join(c.home, 'api_v2.py')),
    hasRef: existsSync(c.refAudio),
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
    return Number(u.port) || 9880
  } catch {
    return 9880
  }
}

export async function startGsv() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()

  const st = await probeGsv(c.baseUrl)
  if (st.online) return { started: false, already: true }

  if (startingSince && Date.now() - startingSince < START_STALE_MS) {
    throw new Error('GPT-SoVITS 正在启动中（要加载底模，约 1-2 分钟）。')
  }
  if (!existsSync(c.runtimePython)) {
    throw new Error(`找不到 GPT-SoVITS 的 runtime python：${c.runtimePython}。检查安装目录。`)
  }
  if (!existsSync(join(c.home, 'api_v2.py'))) {
    throw new Error(`找不到 ${c.home}/api_v2.py —— 这不是 GPT-SoVITS 目录。`)
  }

  const logs = join(dataRoot(), 'logs')
  mkdirSync(logs, { recursive: true })
  const logFile = join(logs, 'gpt-sovits.log')
  const port = portOf(c.baseUrl)

  startingSince = Date.now()
  try {
    const child = spawn(
      'cmd',
      ['/c', `"${c.runtimePython}" api_v2.py -a 127.0.0.1 -p ${port} >> "${logFile}" 2>&1`],
      {
        cwd: c.home,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      },
    )
    child.unref()
  } catch (e) {
    startingSince = 0
    throw new Error(`拉不起来：${e?.message || e}`)
  }
  return { started: true, already: false, logPath: logFile, home: c.home }
}

export async function waitGsvOnline(timeoutMs) {
  const c = conf()
  const limit = Math.min(Math.max(Number(timeoutMs) || 180000, 30000), 600000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probeGsv(c.baseUrl)
    if (st.online) {
      startingSince = 0
      return { online: true, waitedMs: Date.now() - t0 }
    }
    await sleep(2500)
  }
  startingSince = 0
  throw new Error(
    `GPT-SoVITS 启动超时（等了 ${Math.round(limit / 60000)} 分钟）。看 ${join(dataRoot(), 'logs', 'gpt-sovits.log')}。`,
  )
}

export async function stopGsv() {
  if (process.platform !== 'win32') throw new Error('一键启停只做了 Windows 的实现。')
  const c = conf()
  const port = portOf(c.baseUrl)
  startingSince = 0

  const pids = await listenerPids(port)
  if (!pids.length) {
    setCache({ online: false })
    return { stopped: false, detail: `GPT-SoVITS 本来就没在跑（${port} 端口没人监听）` }
  }
  for (const pid of pids) await run('taskkill', ['/PID', String(pid), '/T', '/F'], 12000)

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if ((await listenerPids(port)).length === 0) {
      setCache({ online: false })
      return { stopped: true, detail: 'GPT-SoVITS 已停止', pids }
    }
    await sleep(400)
  }
  throw new Error(`${port} 端口还被占着。`)
}

// ------------------------------------------------------------------ 合成

/** 把任意路径的参考音频拷到纯 ASCII 目录（服务进程读不了中文路径）。 */
function stageRef(srcPath, tag) {
  mkdirSync(refDir(), { recursive: true })
  const ext = extname(srcPath).toLowerCase() || '.wav'
  const dst = join(refDir(), `ref-${tag}${ext}`)
  if (String(srcPath) !== dst) copyFileSync(srcPath, dst)
  return dst.split('\\').join('/')
}

/**
 * 合成一段语音。返回 { buffer, ext }（wav）。
 * @param {{text:string, refAudio?:string, refTextUnused?:string, refText?:string, refLang?:string, textLang?:string}} opts
 */
export async function synthesizeGsv({ text, voiceId, refAudio, refText, refLang, textLang, signal }) {
  const c = conf()
  const st = await probeGsv(c.baseUrl)
  if (!st.online) {
    throw new Error('GPT-SoVITS 没在运行。到「设置 → 配音通道」点「启动 GPT-SoVITS」，约 1-2 分钟。')
  }

  // 音色选择优先级：显式 refAudio > voiceId（来自 resolveVoice）> 默认音色
  let useRef = refAudio && existsSync(refAudio) ? refAudio : ''
  let promptText = (refText ?? '').trim()
  let promptLang = refLang || ''
  let warn = null

  if (!useRef && voiceId) {
    const v = resolveRefVoice(voiceId)
    useRef = v.file
    promptText = promptText || v.refText
    promptLang = promptLang || v.refLang
    // 参考文本没填 = 合成出来的会是乱音，必须提醒（但不阻断，用户可能就想试）
    if (v.missingText) warn = `音色「${voiceId}」还没填参考文本（refs/voices.json），合成结果可能不像样`
    if (v.fallback) warn = `没找到音色「${voiceId}」，已回落到默认音色`
  }

  if (!useRef || !existsSync(useRef)) useRef = c.refAudio
  if (!existsSync(useRef)) {
    throw new Error(`参考音频不存在：${useRef}。把一段 3-10 秒的音频放进「配音参考音频」目录（设置 → 开发者 → 本地服务 里可以改）。`)
  }
  promptText = promptText || c.refText
  promptLang = promptLang || c.refLang

  // 用音色 id（沈月/张叔）当暂存文件名，保证多角色不会互相覆盖
  const refPath = stageRef(useRef, voiceId || extname(useRef).slice(1) || 'default')
  const targetLang = textLang || 'zh'

  const payload = {
    text: String(text ?? '').trim(),
    text_lang: targetLang,
    ref_audio_path: refPath,
    prompt_text: promptText,
    prompt_lang: promptLang,
    text_split_method: 'cut5',
    batch_size: 1,
    media_type: 'wav',
    streaming_mode: false,
    // ⚠️ 这四个不传，时长会严重错乱（实测 24 字只出 1.16 秒）
    top_k: c.topK,
    top_p: c.topP,
    temperature: c.temperature,
  }
  if (!payload.text) throw new Error('要合成的文本是空的')

  const r = await fetch(`${c.baseUrl}/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: signal ?? AbortSignal.timeout(c.timeoutMs),
  })

  if (!r.ok) {
    let detail = ''
    try {
      const j = await r.json()
      detail = j?.Exception || j?.message || JSON.stringify(j).slice(0, 200)
    } catch {
      detail = (await r.text().catch(() => '')).slice(0, 200)
    }
    throw new Error(`GPT-SoVITS 合成失败（${r.status}）：${detail}`)
  }

  const buffer = Buffer.from(await r.arrayBuffer())
  if (buffer.length < 1000) throw new Error(`GPT-SoVITS 返回的音频太小（${buffer.length} bytes），可能没合成成功`)
  return { buffer, ext: 'wav', warnings: warn ? [warn] : [] }
}

/** 测试通道。 */
export async function testGsv(p) {
  const c = conf()
  const st = await probeGsv((p?.baseUrl || c.baseUrl))
  if (!st.online) throw new Error('GPT-SoVITS 没在运行。到「设置 → 配音通道」点「启动 GPT-SoVITS」。')
  if (!c.refAudio) throw new Error('还没选参考音频。到「设置 → 配音通道 → GPT-SoVITS」里选一段 3-10 秒的人声。')
  if (!existsSync(c.refAudio)) throw new Error(`参考音频不存在：${c.refAudio}。把那段音频放回去，或到设置里重新选一个。`)
  // 真合成一小段才算通
  const r = await synthesizeGsv({ text: '测试。', refLang: c.refLang })
  return { ok: true, detail: `GPT-SoVITS 就绪（合成 ${r.buffer.length} bytes · 模型带克隆）` }
}


/**
 * 扫一遍音色库：D:/FramePack/refs/ 下的每个音频文件就是一个音色。
 * 也读 refText 映射（refs/voices.json），给每个音色配「这段音频说的是什么」。
 *
 * 为什么音色 = 音频文件：GPT-SoVITS 是零样本克隆，一个参考音频就是一个音色，
 * 不需要训练。用户把「沈月.wav」「张叔.wav」丢进目录，它们就自动出现在下拉里。
 */
export function listAllVoices() {
  const out = []
  const meta = readVoiceMeta()
  try {
    if (!existsSync(refDir())) return out
    for (const f of readdirSync(refDir())) {
      if (!/\.(wav|mp3|flac)$/i.test(f)) continue
      // ref-active / manju- 开头的是运行时临时文件，不算音色
      if (/^ref-active|^manju-/.test(f)) continue
      const id = f.replace(/\.(wav|mp3|flac)$/i, '')
      out.push({
        id,
        file: join(refDir(), f),
        label: id,
        // 这段参考音频实际说的文字（用户必须在 voices.json 里填，不填会合成出乱音）
        refText: meta[id]?.refText ?? '',
        refLang: meta[id]?.refLang ?? 'zh',
        // 时长（给界面判断是否落在 3-10 秒的建议区间）
        seconds: Number(meta[id]?.seconds ?? 0),
      })
    }
  } catch {
    /* 读不到就返回空 */
  }
  return out
}

/** 音色元数据（refs/voices.json）：{ 沈月: { refText, refLang, seconds } } */
function readVoiceMeta() {
  try {
    const f = join(refDir(), 'voices.json')
    if (!existsSync(f)) return {}
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return {}
  }
}

/** 写回音色元数据（界面改参考文本时用）。 */
export function saveVoiceMeta(id, patch) {
  try {
    mkdirSync(refDir(), { recursive: true })
    const f = join(refDir(), 'voices.json')
    const all = readVoiceMeta()
    all[id] = { ...(all[id] ?? {}), ...patch }
    // 先写临时文件再改名：直接覆盖时若断电/磁盘满，会留下半截 JSON，
    // 下次 readVoiceMeta 解析失败就回落成 {}，所有音色的参考文本一起没了。
    const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
    writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
    try { renameSync(tmp, f) } catch (e) { try { unlinkSync(tmp) } catch {} throw e }
    return true
  } catch {
    return false
  }
}

/**
 * 按音色 id 找参考音频。
 * 找不到就回落到默认音色（并给出明确警告，别让人以为克隆生效了）。
 */
export function resolveRefVoice(voiceId) {
  const c = conf()
  const voices = listAllVoices()
  if (voiceId) {
    const hit = voices.find((v) => v.id === voiceId)
    if (hit) {
      return {
        file: hit.file,
        refText: hit.refText || '',
        refLang: hit.refLang || 'zh',
        id: hit.id,
        missingText: !hit.refText,
      }
    }
  }
  const def = voices.find((v) => v.id === 'ref-cn') ?? voices[0]
  return {
    file: c.refAudio,
    refText: c.refText,
    refLang: c.refLang,
    id: def?.id ?? 'default',
    fallback: true,
  }
}

/** 列出可用的参考音色（refs 目录里的）。 */
export function listGsvVoices() {
  const c = conf()
  const out = []
  try {
    const files = readFileSync ? null : null
  } catch { /* 忽略 */ }
  if (existsSync(refDir())) {
    // 用同步读目录
    for (const f of readdirSync(refDir())) {
      if (/\.(wav|mp3|flac)$/i.test(f) && !f.startsWith('ref-active')) {
        out.push({ id: f, file: join(refDir(), f), label: f.replace(/\.(wav|mp3|flac)$/i, '') })
      }
    }
  }
  return out
}

/**
 * 参考音频目录（界面要用它提示「把音频放进哪」）。
 *
 * 这个目录是用户可改的（local-paths 的 refs 项），渲染层以前直接写死
 * D:/FramePack/refs/ —— 发布出去的用户看到的是别人机器上的路径。
 */
export function getRefDir() {
  return refDir()
}
