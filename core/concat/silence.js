/**
 * 静音检测 —— 「这段素材里哪几段其实没人说话」。
 *
 * 抄的是 OpenMontage `tools/video/silence_cutter.py`（实测 432 行）里**检测那一段**，
 * 参数也照抄（-35dB / 0.5s / 0.08s 留边）。没抄的是它那套 CLI 外壳、三种模式
 * （remove / speed_up / mark）和幂等键 —— 那些是给「一条命令处理一个长素材」用的，
 * 我们这边是「一章几十个短镜」，形状不一样。
 *
 * 这个文件只做纯计算 + 一次 ffmpeg 调用，不碰项目、不写盘。
 * 「检测结果怎么变成剪辑决定」在 core/concat/auto-edit.js 里。
 *
 * 为什么 ffmpeg 的 silencedetect 而不是自己算音量：
 *   它已经在解复用/解码那条路上了，测的是真实 PCM；自己算要么再解一遍（慢一倍），
 *   要么去读原始容器（ogg/mp4/aac 各一套，等于自己写解码器）。
 *   实测 12s 音频 110ms 出结果，没必要自己来。
 */

import fs from 'node:fs/promises'
import { runFfmpeg } from '../assemble.js'

/** 默认参数。改这三个数之前先看 OpenMontage 那边的实测记录：-35dB/0.5s 是它的默认。 */
export const SILENCE_DEFAULTS = {
  /** 低于这个音量算静音。人声正常在 -20 ~ -6dB，环境底噪常在 -50dB 以下。 */
  thresholdDb: -35,
  /** 短于这个长度的静音不算（呼吸、换气的停顿会被吃掉）。 */
  minSilence: 0.5,
  /** 语音段两头各留多少秒 —— 留一点，不然字头字尾会被切掉。 */
  padding: 0.08,
}

/**
 * 从 ffmpeg 的 stderr 里抠出静音区间。
 *
 * ffmpeg 的打印长这样（每个静音两行，跨在解码过程中间）：
 *   [silencedetect @ 000001] silence_start: 1.234
 *   [silencedetect @ 000001] silence_end: 5.678 | silence_duration: 4.444
 *
 * 有个坑：**素材以静音结尾时只有 silence_start 没有 silence_end**（文件结束了）。
 * 这种要把 end 补成总时长，否则最后那一段静音会被当成「一直在说话」。
 *
 * @param {string} text   ffmpeg stderr
 * @param {number} total  素材总时长（秒）。用来补结尾那个没收口的静音
 * @returns {Array<{start:number,end:number,seconds:number}>}
 */
export function parseSilences(text, total = 0) {
  const out = []
  let open = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/)
    if (s) {
      open = Math.max(0, Number(s[1]) || 0)
      continue
    }
    const e = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)/)
    if (e && open !== null) {
      const end = Math.max(open, Number(e[1]) || 0)
      out.push({ start: open, end, seconds: end - open })
      open = null
    }
  }
  if (open !== null && total > open) {
    out.push({ start: open, end: total, seconds: total - open })
  }
  return out
}

/**
 * 把「静音区间」翻成「语音区间」。
 *
 * 算法照抄 silence_cutter.py 的 `_speech_segments`（那边的实测版本）：
 *   cursor = 0
 *   对每个静音：语音在 silence.start + padding 处结束，于是收一段 [cursor, start+padding]；
 *               下一段语音从 silence.end - padding 开始
 *   最后 cursor 还没到结尾就再收一段 [cursor, total]
 *
 * 为什么是 `start + padding` 而不是 `start`：静音检测的边界偏早一点点，
 * 卡在 start 会把最后一个字的尾音削掉（实测听感上像「吞字」）。
 *
 * @param {Array} silences  parseSilences 的结果
 * @param {number} total    总时长
 * @param {number} padding  两头留边
 * @returns {Array<{start:number,end:number,seconds:number}>}
 */
export function speechSegments(silences = [], total = 0, padding = SILENCE_DEFAULTS.padding) {
  // 先把挨得太近的静音并起来：两段静音之间只隔 0.02 秒，中间那 0.02 秒不是「说话」，
  // 是检测噪声。不并的话，padding 会把它吹成 0.18 秒的假语音段（实测踩过）。
  const mergedSilence = []
  for (const s of [...silences].sort((a, b) => a.start - b.start)) {
    const last = mergedSilence[mergedSilence.length - 1]
    if (last && s.start - last.end < 0.05) last.end = Math.max(last.end, s.end)
    else mergedSilence.push({ ...s })
  }

  const raw = []
  let cursor = 0
  for (const s of mergedSilence) {
    const speechEnd = Math.min(total || s.start + padding, s.start + padding)
    if (speechEnd > cursor) raw.push({ start: cursor, end: speechEnd })
    cursor = Math.max(cursor, s.end - padding)
  }
  if (cursor < total) raw.push({ start: cursor, end: total })

  // 丢掉太碎的：padding 会在「静音贴着文件头/尾」时造出 0.08 秒的假段
  // （比如整段都是静音，算法会在开头和结尾各留一条 0.08s 的「语音」）。
  const MIN_SPEECH = 0.1
  return raw
    .filter((s) => s.end - s.start >= MIN_SPEECH)
    .map((s) => ({
      start: Number(s.start.toFixed(3)),
      end: Number(s.end.toFixed(3)),
      seconds: Number((s.end - s.start).toFixed(3)),
    }))
}

/**
 * 跑一次静音检测。
 *
 * 注意：**不要加 `-loglevel error`** —— silencedetect 的结论就是从 info 级日志里打出来的，
 * 把日志压掉等于把结果压掉。这也是这里不能用 `assemble.probe()` 的原因（它只读 Duration）。
 *
 * @param {string} file  音/视频文件绝对路径
 * @param {{thresholdDb?:number, minSilence?:number, padding?:number, timeoutMs?:number}} [o]
 * @returns {Promise<{ok:boolean, total:number, silences:Array, speech:Array,
 *                    speechSeconds:number, silentSeconds:number, reason?:string}>}
 */
export async function detectSilence(file, o = {}) {
  const thresholdDb = Number.isFinite(Number(o.thresholdDb)) ? Number(o.thresholdDb) : SILENCE_DEFAULTS.thresholdDb
  const minSilence = Number.isFinite(Number(o.minSilence)) && Number(o.minSilence) > 0
    ? Number(o.minSilence)
    : SILENCE_DEFAULTS.minSilence
  const padding = Number.isFinite(Number(o.padding)) ? Number(o.padding) : SILENCE_DEFAULTS.padding
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 180000

  try {
    await fs.access(file)
  } catch {
    return { ok: false, reason: `文件不在了：${file}`, total: 0, silences: [], speech: [], speechSeconds: 0, silentSeconds: 0 }
  }

  const r = await runFfmpeg([
    '-hide_banner', '-nostdin',
    '-i', file,
    '-af', `silencedetect=noise=${thresholdDb}dB:d=${minSilence}`,
    '-f', 'null', '-',
  ], timeoutMs)

  const text = r.stderr || ''
  // 时长从这里拿，省一次 probe —— 同一次解码里 ffmpeg 已经把 Duration 打出来了。
  // 有些容器（裸流、部分 ogg/aac）没有 Duration 行，退一步取最后一条进度 time=。
  const hms = (m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  const dur = text.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/)
  const lastTick = [...text.matchAll(/time=\s*(\d+):(\d+):(\d+\.\d+)/g)].pop()
  const total = dur ? hms(dur) : lastTick ? hms(lastTick) : 0

  if (!/silencedetect/.test(text) && !dur) {
    // 完全没有输出：文件不是音视频，或者 ffmpeg 直接拒了
    return {
      ok: false,
      reason: 'ffmpeg 没读到音轨（这个文件可能没有声音）',
      total: 0, silences: [], speech: [], speechSeconds: 0, silentSeconds: 0,
      detail: text.slice(-400),
    }
  }

  // 时长读不出来就不能往下算：speechSegments 靠 total 收最后一段语音，
  // total=0 时最后一段会被整段丢掉，算出来的「说完时间」比实际早，
  // 于是把还在说话的画面剪掉。宁可这一镜不剪，也不能剪错。
  if (!(total > 0)) {
    return {
      ok: false,
      reason: '读不出这段音频有多长（文件可能损坏或还没写完）',
      total: 0, silences: [], speech: [], speechSeconds: 0, silentSeconds: 0,
      detail: text.slice(-400),
    }
  }

  const silences = parseSilences(text, total)
  const speech = speechSegments(silences, total, padding)
  const speechSeconds = speech.reduce((a, s) => a + s.seconds, 0)
  return {
    ok: true,
    total: Number(total.toFixed(3)),
    silences,
    speech,
    speechSeconds: Number(speechSeconds.toFixed(3)),
    silentSeconds: Number(Math.max(0, total - speechSeconds).toFixed(3)),
    params: { thresholdDb, minSilence, padding },
  }
}
