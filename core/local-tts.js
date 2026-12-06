/**
 * 本地 HTTP TTS 客户端 —— 给 CosyVoice2 / IndexTTS2 这类「自己起一个服务」的通道用。
 *
 * 为什么不像 GPT-SoVITS 那样每个通道写一个模块：
 *   这几家的服务端协议都差不多：给文本 + 参考音频，回一段 wav。
 *   差别只在端口、参考音色的取法、以及要不要 refText。
 *   与其复制三份几乎一样的代码，不如一份客户端 + 每个通道一张配置表。
 *
 * 服务端约定（我们自己写的 cosy_server.py / index_server.py 都按这个来）：
 *   GET  /health              → { ok, sampleRate, device }
 *   GET  /voices              → { voices: [{id, file}] }
 *   POST /tts  {text, refAudio, refText, speed} → audio/wav 字节
 *
 * 和 GPT-SoVITS 的差别：那边是 api_v2.py 自带的接口（/tts POST JSON 回 wav），
 * 协议不同，所以仍然走 gpt-sovits.js，不并进来。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, dataRoot } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

let cache = {}
let starting = {}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function conf(providerId) {
  const cfg = loadConfig()
  const p = cfg?.tts?.providers?.[providerId] ?? {}
  return {
    providerId,
    baseUrl: String(p.baseUrl || 'http://127.0.0.1:52000').replace(/\/+$/, ''),
    // 安装目录 / 权重目录 / 参考音频目录都走 local-paths：
    // 这个通道是「配置里 kind === 'local-tts' 的任意一个」，所以它的路径定义
    // 也是按 providerId 现算的，界面上的「模型路径」按钮数量自动跟着走。
    home: String(resolveLocal(providerId, 'home')).replace(/[\\/]+$/, ''),
    runtimePython: p.runtimePython || '',
    refDir: resolveLocal('refs', 'home'),
    // 模型权重目录：每个服务自己的 pretrained_models / checkpoints
    modelDir: resolveLocal(providerId, 'model'),
    refText: p.refText || '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
    script: p.serverScript || 'cosy_server.py',
    port: Number(p.port || 52000),
    timeoutMs: Number(p.timeoutMs || 300000),
  }
}

/** 探活：/health 返回 ok:true 就算在线。 */
export async function probe(providerId) {
  const c = conf(providerId)
  try {
    const r = await fetch(`${c.baseUrl}/health`, { signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    cache[providerId] = { online: Boolean(j?.ok), detail: j, checkedAt: Date.now() }
    return { online: Boolean(j?.ok), ...j }
  } catch {
    cache[providerId] = { online: false, checkedAt: Date.now() }
    return { online: false }
  }
}

/** 真实状态（给设置页和本地服务总控用）。 */
export async function getStatus(providerId) {
  const c = conf(providerId)
  const st = await probe(providerId)
  const homeOk = existsSync(c.home)
  const pyOk = c.runtimePython ? existsSync(c.runtimePython) : false
  return {
    online: st.online,
    baseUrl: c.baseUrl,
    home: c.home,
    hasHome: homeOk,
    hasPython: pyOk,
    sampleRate: st.sampleRate || 0,
    device: st.device || '',
    // 2026-12-06 审计：home 为空时原来会显示「代码目录不存在：」——冒号后面什么都没有，
    // 用户看不出是自己没设过还是路径丢了。这里把两种情形分开说。
    detail: st.online
      ? `在线 · ${c.baseUrl}`
      : homeOk
        ? '服务没跑'
        : c.home
          ? `代码目录不存在：${c.home}`
          : '还没设置这个服务的安装目录（到设置 → 本地路径里选一下）',
  }
}

/** 拉起服务（可见命令行窗口，方便看加载进度）。 */
export async function start(providerId) {
  const c = conf(providerId)
  // 2026-12-06 审计：这几句原来是「代码目录不存在：」后面直接接空字符串，
  // 用户在新机器上点「启动」只会看到一句没有主语的报错，不知道该去设什么。
  if (!c.home) throw new Error(`${providerId} 还没设置安装目录（到设置 → 本地路径里选一下这个服务的文件夹）`)
  if (!existsSync(c.home)) throw new Error(`代码目录不存在：${c.home}`)
  if (!c.runtimePython) throw new Error(`${providerId} 还没设置虚拟环境里的 python.exe（到设置 → 本地路径里选）`)
  if (!existsSync(c.runtimePython)) throw new Error(`虚拟环境 python 不存在：${c.runtimePython}`)
  if (!c.modelDir) throw new Error(`${providerId} 还没配模型目录（modelDir）`)
  if (!existsSync(c.modelDir)) throw new Error(`模型目录不存在：${c.modelDir}`)

  const st = await probe(providerId)
  if (st.online) return { started: false, already: true }

  if (starting[providerId] && Date.now() - starting[providerId] < 300000) {
    throw new Error('这个服务正在启动中，等它出来就行。')
  }

  mkdirSync(join(dataRoot(), 'logs'), { recursive: true })
  const logFile = join(dataRoot(), 'logs', `${providerId}.log`)

  starting[providerId] = Date.now()
  // 用 cmd 的 start 拉起一个**独立的可见窗口**（用户偏好：保留可见命令行窗口看加载进度）。
  // 注意：`start "" prog args > file` 的 > 会被 start 吞掉，日志不会写入文件 ——
  // 所以日志由服务端自己 tee，这里只负责起窗口。
  const py = c.runtimePython
  const args = [
    c.script,
    '--port', String(c.port),
    '--model-dir', c.modelDir,
    '--ref-dir', c.refDir,
    '--log-file', logFile,
  ]

  // 直接 spawn python，不经 cmd 中转 —— detached + `cmd /c start` 这套组合在
  // 实测里服务根本没起来（日志文件都没生成）。用户偏好「保留可见窗口」，
  // windowsHide:false 就能保留；窗口关了服务也就停了，这反而是预期行为。
  // 日志由服务端自己 tee 到 logFile（见 cosy_server.py 的 setup_file_log）。
  const child = spawn(py, args, {
    cwd: c.home,
    windowsHide: false,
    detached: true,
    stdio: 'ignore',
  })
  child.on('error', (e) => { starting[providerId] = 0 })
  child.unref()

  return { started: true, logPath: logFile, pid: child.pid }
}

/** 等到在线。 */
export async function wait(providerId, timeoutMs = 180000) {
  const limit = Math.min(Math.max(Number(timeoutMs) || 180000, 5000), 600000)
  const t0 = Date.now()
  while (Date.now() - t0 < limit) {
    const st = await probe(providerId)
    if (st.online) {
      starting[providerId] = 0
      return { online: true, waitedMs: Date.now() - t0 }
    }
    await sleep(1500)
  }
  starting[providerId] = 0
  const c = conf(providerId)
  throw new Error(`启动超时（等了 ${Math.round(limit / 1000)} 秒）。看日志：${join(dataRoot(), 'logs', `${providerId}.log`)}`)
}

/** 停止：按端口反查 PID，不按进程名批量杀。 */
export async function stop(providerId) {
  const c = conf(providerId)
  starting[providerId] = 0
  const pids = await listenerPids(c.port)
  if (!pids.length) return { stopped: false, detail: '本来就没在跑' }
  for (const pid of pids) await taskkill(pid)
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if ((await listenerPids(c.port)).length === 0) return { stopped: true, pids, detail: '已停止' }
    await sleep(400)
  }
  throw new Error(`${c.port} 端口还被占着，有子进程没退。`)
}

/** 端口上监听着的 PID。 */
async function listenerPids(port) {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('netstat', ['-ano'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([])
      const pids = new Set()
      for (const line of String(stdout).split(/\r?\n/)) {
        if (!line.includes('LISTENING')) continue
        const cols = line.trim().split(/\s+/)
        // 本地地址在 cols[1]，末尾是 PID
        if (cols[1] && cols[1].endsWith(`:${port}`)) pids.add(Number(cols[cols.length - 1]))
      }
      resolve([...pids].filter((n) => Number.isFinite(n) && n > 0))
    })
  })
}

function taskkill(pid) {
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve())
    })
  })
}

/** 列服务端能用的参考音色。 */
export async function listVoices(providerId) {
  const c = conf(providerId)
  try {
    const r = await fetch(`${c.baseUrl}/voices`, { signal: AbortSignal.timeout(5000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    return (j.voices || []).map((v) => ({ id: v.id, label: v.id, gender: '', file: v.file }))
  } catch {
    return []
  }
}

/**
 * 合成。返回 wav Buffer。
 *
 * voiceId 是人物名（如「沈月」）；服务端按 refDir 下的文件名匹配参考音频。
 */
export async function synthesize(providerId, { text, voiceId, refAudio, refText, speed = 1, emotion = '', signal } = {}) {
  const c = conf(providerId)
  // 语气提示：IndexTTS2 这类能控情绪的通道读它；不认这个字段的服务端会忽略
  const emo = String(emotion || '').trim()
  const st = await probe(providerId)
  if (!st.online) {
    throw new Error(`${providerId} 服务没在运行。到「设置 → 本地服务」点启动，或到配音通道点启动。`)
  }

  // 参考音频的取法：显式 refAudio > refDir 下和角色同名 > 通道默认
  let refFile = refAudio
  if (!refFile && voiceId) {
    const candidates = ['.wav', '.mp3', '.flac', '.m4a'].map((ext) => join(c.refDir, `${voiceId}${ext}`))
    refFile = candidates.find((p) => existsSync(p))
  }
  if (!refFile || !existsSync(refFile)) {
    throw new Error(`找不到「${voiceId || '默认'}」的参考音频。要放到 ${c.refDir}，文件名就是角色名。`)
  }

  const r = await fetch(`${c.baseUrl}/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      text,
      refAudio: refFile.split('\\').join('/'),
      refText: refText || c.refText,
      speed,
      // 情绪两套字段名一起发：不同服务端认哪个就用哪个，都不认就忽略
      ...(emo ? { emotion: emo, emo_text: emo } : {}),
    }),
    signal: signal || AbortSignal.timeout(c.timeoutMs),
  })
  if (!r.ok) {
    let msg = `HTTP ${r.status}`
    try { const j = await r.json(); msg = j?.error || msg } catch { /* 不是 JSON */ }
    throw new Error(`合成失败：${msg}`)
  }
  const buf = Buffer.from(await r.arrayBuffer())
  if (!buf.length) throw new Error('服务返回了空音频')
  return buf
}

/** 合成并试听（给「测试当前通道」用）：合成一句短话，回字节数。 */
export async function testChannel(providerId) {
  const c = conf(providerId)
  const st = await probe(providerId)
  if (!st.online) {
    return { ok: false, detail: `服务没在运行（${c.baseUrl}）。到「设置 → 本地服务」点启动。` }
  }
  try {
    const voices = await listVoices(providerId)
    if (!voices.length) {
      return { ok: false, detail: `服务在跑，但 ${c.refDir} 里没有参考音频（文件名就是角色名）。` }
    }
    const buf = await synthesize(providerId, { text: '测试一下，声音出来了吗？', voiceId: voices[0].id })
    return { ok: true, detail: `能出声：${voices[0].id} · ${(buf.length / 1024).toFixed(0)}KB · ${c.baseUrl}` }
  } catch (e) {
    return { ok: false, detail: e.message }
  }
}
