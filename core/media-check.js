/**
 * 音频/视频的质量检查与节拍分析。
 *
 * 这两样本项目原来没有，但都是纯 ffmpeg 分析、不依赖任何云端：
 *   analyzeBeats    —— 读音轨算 BPM 与每个节拍的时间点，给「卡点剪辑」用
 *   qualityCheck    —— 黑场 / 冻结 / 静音 / 爆音的客观体检
 *
 * 算法来源是 EAC（eac-design-world）的 src/media/index.mjs，逻辑照搬、接口按
 * 本项目重写：那边绑了它自己的 workspace/checkpoint/ffmpeg 封装，这里直接用
 * 本项目的 runCmd 与 findFfmpeg，不引新依赖。
 */

import { spawn } from 'node:child_process'
import { findFfmpeg, probe } from './assemble.js'

const SAMPLE_RATE = 16000
/** 只分析开头这么多秒的音轨：BPM 不会越算越准，前 30 秒足够。 */
const ANALYSIS_SECONDS = 30
/** 黑场判定阈值（低于这个亮度算黑）。 */
const BLACK_LUMA = 0.10
/** 冻结判定：同一帧持续超过这么多秒算卡住。 */
const FROZEN_SECONDS = 1.0

/** 跑一条 ffmpeg，把 stdout 收成 Buffer（音频分析要拿原始 PCM 字节）。 */
function runBuffer(ff, args, { timeout = 90000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ff, args, { windowsHide: true })
    const chunks = []
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch { /* 已经没了 */ }
      reject(new Error(`ffmpeg 分析超时`))
    }, timeout)
    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.kill() } catch { /* 已经没了 */ }
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d) => chunks.push(d))
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e) } })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (code !== 0) return reject(new Error(`ffmpeg 退出码 ${code}：${stderr.slice(-300)}`))
      resolve({ buffer: Buffer.concat(chunks), stderr })
    })
  })
}

/**
 * 节拍分析。
 *
 * 做法：把音轨降成 16kHz 单声道 f32，按 160 采样（10ms）切窗算能量包络，
 * 再用自相关找周期 → 周期就是 BPM，相位就是第一拍落点。
 * 这条路子对「鼓点清楚」的曲子最准；纯人声/环境音会返回空 beats，这是正常的。
 *
 * @returns {{bpm:number|null, beats:number[], confidence:number, duration:number}}
 */
export async function analyzeBeats(file, { bpm, signal } = {}) {
  const ff = await findFfmpeg()
  const media = await probe(file)
  if (!media.hasAudio) throw new Error(`这个文件没有音轨：${file}`)

  const { buffer } = await runBuffer(ff, [
    '-v', 'error', '-i', file, '-t', String(ANALYSIS_SECONDS),
    '-map', '0:a:0', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-',
  ], { signal })

  const hop = 160
  const energies = []
  for (let offset = 0; offset + hop * 4 <= buffer.length; offset += hop * 4) {
    let energy = 0
    for (let i = 0; i < hop; i++) energy += buffer.readFloatLE(offset + i * 4) ** 2
    energies.push(Math.sqrt(energy / hop))
  }

  const base = { path: file, duration: media.duration, analyzedDuration: buffer.length / 4 / SAMPLE_RATE, bpm: bpm ?? null, beats: [], confidence: 0 }
  if (!energies.length) return base

  // 起音包络：只留下能量突增的部分，鼓点才突出，持续的音会压掉
  const envelope = energies.map((e, i) => Math.max(0, e - (energies[i - 1] || 0)))
  const power = envelope.reduce((s, v) => s + v * v, 0)
  if (power < 1e-9 || envelope.length < 8) return base

  let lag = bpm ? Math.round(60 * SAMPLE_RATE / hop / bpm) : 0
  if (!bpm) {
    // 只在「合理拍速」范围内找：60–180 BPM 对应 lag 约 33–100（10ms 一窗）。
    // 范围放宽会掉进短延迟的假峰 —— 实测 15 窗（0.15s）会算出 375 BPM，
    // 那不是拍子，那是单个鼓点内部的能量起伏。
    const minLag = Math.floor(60 * SAMPLE_RATE / hop / 180) // 180 BPM
    const maxLag = Math.ceil(60 * SAMPLE_RATE / hop / 60)   // 60 BPM
    const scores = new Map()
    for (let cand = minLag; cand <= maxLag && cand < envelope.length / 2; cand++) {
      let score = 0
      for (let i = cand; i < envelope.length; i++) score += envelope[i] * envelope[i - cand]
      scores.set(cand, score)
    }
    // 取**局部极大**里最强的那个：平铺直叙的全局最大容易被半拍/两拍的分量带偏
    let bestScore = -Infinity
    for (const [cand, score] of scores) {
      if (score <= 0) continue
      const left = scores.get(cand - 1) ?? -Infinity
      const right = scores.get(cand + 1) ?? -Infinity
      if (score >= left && score >= right && score > bestScore) { bestScore = score; lag = cand }
    }
    if (!lag) {
      // 完全找不到周期性（纯环境音、人声）：明说算不出来，别硬塞一个数
      return { ...base, bpm: null, beats: [], confidence: 0, reason: '这段音轨没有明显的周期性，算不出拍子' }
    }
  }
  if (!lag) return base

  // 相位：在 [0, lag) 里找让所有拍点能量之和最大的偏移
  let phase = 0
  let phaseScore = -Infinity
  for (let cand = 0; cand < Math.ceil(lag); cand++) {
    let score = 0
    for (let i = cand; i < envelope.length; i += lag) score += envelope[Math.round(i)] || 0
    if (score > phaseScore) { phaseScore = score; phase = cand }
  }

  const beats = []
  for (let i = phase; i < envelope.length; i += lag) {
    beats.push(Number((i * hop / SAMPLE_RATE).toFixed(4)))
  }
  let correlation = 0
  for (let i = Math.ceil(lag); i < envelope.length; i++) correlation += envelope[i] * (envelope[i - lag] || 0)

  return {
    path: file,
    duration: media.duration,
    analyzedDuration: base.analyzedDuration,
    bpm: bpm ?? Number((60 * SAMPLE_RATE / hop / lag).toFixed(2)),
    beats,
    confidence: Math.max(0, Math.min(1, correlation / power)),
  }
}

/**
 * 成片体检：黑场 / 冻结 / 静音 / 爆音 / 时长。
 *
 * 全部是客观指标，不做艺术判断 —— 「好不好看」得人来定。
 */
/**
 * 跑一条 ffmpeg，只收 stderr（体检的三段检测都是「结果全在 stderr 里」）。
 *
 * 2026-12-06 审计：qualityCheck 里三处 spawn 原来**完全没有超时**。
 * 一个损坏的 mp4（moov 头坏了、或者解到一半卡在坏帧上）会让 ffmpeg 一直不退出，
 * 于是整条「成片体检」永远挂着 —— 界面上就是「正在检查…」再也不结束，
 * 用户既看不到结果也取消不了。这里统一加超时与取消：
 *   · 超时/取消 → 主动 kill，给 3 秒宽限再 SIGKILL，然后按「检测没跑完」返回；
 *   · 返回 {ok:false, out, reason} 而不是抛异常 —— 体检本身不该因为一段检测失败就整块报错。
 */
function runCapture(ff, args, { timeout = 120000, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(ff, args, { windowsHide: true })
    let out = ''
    let done = false
    let grace = null
    const finish = (ok, reason) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(grace)
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok, out, reason })
    }
    const stop = (reason) => {
      try { child.kill() } catch { /* 已经没了 */ }
      grace = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 已经没了 */ }
        finish(false, reason)
      }, 3000)
    }
    const timer = setTimeout(() => stop(`ffmpeg 超过 ${Math.round(timeout / 1000)} 秒没结束`), timeout)
    const onAbort = () => stop('已取消')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => finish(code === 0, code === 0 ? '' : `ffmpeg 退出码 ${code}`))
    child.on('error', (e) => finish(false, `启动 ffmpeg 失败：${e?.message || e}`))
  })
}

export async function qualityCheck(file, { expectedDuration, signal } = {}) {
  const ff = await findFfmpeg()
  const media = await probe(file)
  const errors = []
  const warnings = []

  // 1) 能不能完整解码
  const decode = await runCapture(
    ff, ['-v', 'error', '-xerror', '-i', file, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-'],
    { timeout: 180000, signal },
  )
  if (!decode.ok) {
    // 超时 / 取消 跟「解码报错」是两回事，说清楚，别让用户以为片子坏了
    if (decode.reason && !decode.out) errors.push(`解码检测没跑完：${decode.reason}`)
    else errors.push(`解码失败：${decode.out.slice(-160)}`)
  }

  // 2) 时长对不对
  const tolerance = Math.max(0.15, 2 / (media.fps || 26))
  if (expectedDuration !== undefined && Math.abs(media.duration - expectedDuration) > tolerance) {
    errors.push(`时长 ${media.duration.toFixed(2)}s 与期望 ${expectedDuration}s 差得太多`)
  }
  if (!media.duration) errors.push('读不到时长')

  // 3) 黑场与冻结：用 ffmpeg 的 blackdetect / freezedetect，比自己逐帧分析便宜得多
  const detectRun = await runCapture(ff, [
    '-v', 'info', '-i', file,
    '-vf', `blackdetect=d=0.3:pix_th=${BLACK_LUMA}:pic_th=0.95,freezedetect=n=-60dB:d=${FROZEN_SECONDS}`,
    '-an', '-f', 'null', '-',
  ], { timeout: 180000, signal })
  const detect = detectRun.out
  if (!detectRun.ok && detectRun.reason) warnings.push(`黑场/冻结检测没跑完：${detectRun.reason}`)

  const blackRanges = [...detect.matchAll(/black_start:(\d+\.?\d*)\s+black_end:(\d+\.?\d*)/g)]
    .map((m) => ({ start: Number(m[1]), end: Number(m[2]) }))
  const frozenRanges = [...detect.matchAll(/freeze_start:(\d+\.?\d*)\s*freeze_end:(\d+\.?\d*)/g)]
    .map((m) => ({ start: Number(m[1]), end: Number(m[2]) }))
  if (blackRanges.length) warnings.push(`有黑场 ${blackRanges.length} 段（最长 ${Math.max(...blackRanges.map((r) => r.end - r.start)).toFixed(1)}s）`)
  if (frozenRanges.length) warnings.push(`有卡住的画面 ${frozenRanges.length} 段（最长 ${Math.max(...frozenRanges.map((r) => r.end - r.start)).toFixed(1)}s）`)

  // 4) 音量：全静音和爆音都要提
  let audio = null
  if (media.hasAudio) {
    // 不要写 -an：那会把音轨整个跳过，volumedetect 就没东西可测（实测读到 null）
    const volRun = await runCapture(
      ff, ['-v', 'info', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'],
      { timeout: 120000, signal },
    )
    const vol = volRun.out
    if (!volRun.ok && volRun.reason) warnings.push(`音量检测没跑完：${volRun.reason}`)
    const mean = Number(vol.match(/mean_volume:\s*(-?\d+\.?\d*) dB/)?.[1])
    const peak = Number(vol.match(/max_volume:\s*(-?\d+\.?\d*) dB/)?.[1])
    audio = { meanDb: Number.isFinite(mean) ? mean : null, peakDb: Number.isFinite(peak) ? peak : null }
    if (!Number.isFinite(peak) || peak < -60) warnings.push('音轨几乎静音（可能是空音轨）')
    if (Number.isFinite(peak) && peak >= -0.1) warnings.push('音量顶到满格，可能爆音')
  }

  return {
    ok: errors.length === 0,
    path: file,
    duration: media.duration,
    width: media.width,
    height: media.height,
    fps: media.fps,
    hasAudio: media.hasAudio,
    audio,
    blackRanges,
    frozenRanges,
    errors,
    warnings,
  }
}
