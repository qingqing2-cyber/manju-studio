/**
 * 逐帧编码成 MP4：WebCodecs + mp4-muxer。
 *
 * 为什么不用 MediaRecorder（Toonflow 原来那套）：
 *   1. 它录的是实时画面，导出耗时 ≈ 动画时长。3 秒的片子就得等 3 秒，
 *      60 秒的片子等 60 秒，还要窗口一直可见、不能最小化。
 *   2. document.hidden 一为真它就停，用户切个窗口片子就废了。
 *   3. 它有一道 100 MB 的硬上限，超了直接报错。
 *   4. 它靠 codec 字符串探测（video/mp4;codecs=avc1.420028），Electron 里
 *      未必认。
 * 逐帧编码没有这些问题：帧推进多快就编多快，跟窗口可见性无关，也不吃内存
 * 上限。代价是要自己封装 MP4，mp4-muxer 干的就这一件事。
 *
 * 降级链（每一级都要让用户看见，不能静默）：
 *   ① WebCodecs + mp4-muxer（默认）
 *   ② 交给主进程走随包的 concat 引擎
 *   ③ 用户自备的 ffmpeg
 *   ④ MediaRecorder 兜底（录实时，慢但能用）
 */
import { ArrayBufferTarget, Muxer } from 'mp4-muxer'

export const DEFAULT_CODEC = 'avc1.42001f'
export const DEFAULT_FPS = 30
export const DEFAULT_BITRATE = 6_000_000

/** 这台机器能不能逐帧编码。返回 {ok, codec, error}。 */
export async function probeEncoder(width, height, codec = DEFAULT_CODEC) {
  if (typeof VideoEncoder === 'undefined') {
    return { ok: false, codec, error: '这个环境没有 WebCodecs（VideoEncoder 不存在）。' }
  }
  try {
    const support = await VideoEncoder.isConfigSupported({
      codec,
      width,
      height,
      bitrate: DEFAULT_BITRATE,
      framerate: DEFAULT_FPS,
      avc: { format: 'avc' },
    })
    if (!support?.supported) {
      return { ok: false, codec, error: `这台机器编不了 ${codec}。` }
    }
    return { ok: true, codec, error: '' }
  } catch (error) {
    return { ok: false, codec, error: `编码器探测失败：${error?.message || error}` }
  }
}

/**
 * 逐帧编码。
 *
 * @param {object} opts
 * @param {HTMLCanvasElement} opts.canvas 已经按目标尺寸设好的画布
 * @param {number} opts.width
 * @param {number} opts.height
 * @param {number} opts.fps
 * @param {number} opts.frames 总帧数
 * @param {(frameIndex:number)=>void} opts.draw 每帧要画什么（推进场景 + 渲染）
 * @param {(pct:number, info?:object)=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.codec]
 * @param {number} [opts.bitrate]
 * @returns {Promise<Blob>}
 */
export async function encodeFrames(opts) {
  const {
    canvas, width, height,
    fps = DEFAULT_FPS,
    frames,
    draw,
    onProgress,
    signal,
    codec = DEFAULT_CODEC,
    bitrate = DEFAULT_BITRATE,
  } = opts

  if (!canvas) throw new Error('没有画布，编不了视频。')
  if (!Number.isInteger(frames) || frames <= 0) throw new Error('帧数必须是一个正整数。')
  if (typeof draw !== 'function') throw new Error('没有给每帧的绘制函数。')

  const probe = await probeEncoder(width, height, codec)
  if (!probe.ok) throw new Error(probe.error)

  const target = new ArrayBufferTarget()
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width, height },
    fastStart: 'in-memory',
  })

  let encodeError = null
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        muxer.addVideoChunk(chunk, meta)
      } catch (error) {
        encodeError = encodeError || error
      }
    },
    error: (error) => {
      encodeError = encodeError || error
    },
  })
  encoder.configure({
    codec,
    width,
    height,
    bitrate,
    framerate: fps,
    avc: { format: 'avc' },
    latencyMode: 'quality',
  })

  const frameDuration = Math.round(1_000_000 / fps)
  try {
    for (let i = 0; i < frames; i++) {
      if (signal?.aborted) throw new Error('已取消。')
      if (encodeError) throw new Error(`编码失败：${encodeError?.message || encodeError}`)
      draw(i)
      const frame = new VideoFrame(canvas, { timestamp: i * frameDuration, duration: frameDuration })
      // 每秒一个关键帧：拖动进度条能跳，文件也不会太大
      encoder.encode(frame, { keyFrame: i % fps === 0 })
      frame.close()
      onProgress?.(Math.min(99, Math.floor((i + 1) / frames * 100)), { frame: i + 1, frames })
      // 让出主线程：不给浏览器机会处理输入，界面会像死了一样
      if (i % 4 === 3) await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await encoder.flush()
    if (encodeError) throw new Error(`编码失败：${encodeError?.message || encodeError}`)
    muxer.finalize()
  } finally {
    try { encoder.close() } catch { /* 已经关了 */ }
  }

  const blob = new Blob([target.buffer], { type: 'video/mp4' })
  if (!blob.size) throw new Error('编码结束但文件是空的。')
  onProgress?.(100, { frame: frames, frames })
  return blob
}

/** 秒数 → 帧数（向上取整，最后一帧也画出来）。 */
export function framesFor(seconds, fps = DEFAULT_FPS) {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s <= 0) return 1
  return Math.max(1, Math.round(s * fps))
}

/** 把 Blob 转成 base64（主进程存文件用，省一次 IPC 传 ArrayBuffer 的折腾）。 */
export async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}
