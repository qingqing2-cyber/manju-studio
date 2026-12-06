/**
 * 出片：把「场景 + 运镜 + 动画」渲成关键帧或一段 MP4。
 *
 * 搬自 Toonflow 的 director3dNode/renderMedia.ts，但视频那条路整条换掉了：
 * 它用 MediaRecorder 录实时画面（窗口一隐藏就停、耗时等于动画时长、有 100 MB
 * 上限），这里改成 encode.js 的逐帧编码。
 *
 * renderImage 基本没动：单帧出图本来就该走 toBlob。
 *
 * 注意：参数名不能叫 document——那会把全局 document 遮住，
 * 下面 new canvas 就拿不到真 document 了。
 */
import { applyCamera, prepareMotion, sampleMotion, staticFrames } from './motion.js'
import { createStage, disposeStage, renderFrame, updateSunShadow } from './scene.js'
import { prepareSceneAnimation } from './sceneAnimation.js'
import { encodeFrames, framesFor, DEFAULT_FPS } from './encode.js'

function makeCanvas() {
  return globalThis.document.createElement('canvas')
}

/**
 * 出一张关键帧 PNG。
 * @returns {Promise<Blob>}
 */
export async function renderImage(sceneDoc, anchor, aspect = 16 / 9, time = 0, signal, plan = null, lighting = null, settings = null) {
  signal?.throwIfAborted?.()
  const canvas = makeCanvas()
  let runtime = null
  let player = null
  try {
    runtime = createStage(canvas, sceneDoc, aspect, lighting, settings || {})
    if (plan) {
      player = prepareSceneAnimation(runtime, plan)
      player.setTime(time)
    }
    applyCamera(runtime.camera, anchor)
    updateSunShadow(runtime)
    renderFrame(runtime)
    return await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('关键帧渲染失败'))
      }, 'image/png')
    })
  } finally {
    player?.dispose?.()
    if (runtime) disposeStage(runtime)
  }
}

/**
 * 出一段 MP4（逐帧编码，不是录屏）。
 *
 * @param {object} sceneDoc 场景文档
 * @param {object} plan 导演方案（含 cameraFrames / tracks / duration）
 * @param {number} aspect 画幅
 * @param {object} [options]
 * @returns {Promise<{blob: Blob, frames: number, fps: number, ms: number, width: number, height: number}>}
 */
export async function renderVideo(sceneDoc, plan, aspect = 16 / 9, options = {}) {
  const {
    signal, onProgress, lighting = null, settings = null,
    fps = DEFAULT_FPS, bitrate, codec,
  } = options

  signal?.throwIfAborted?.()
  if (!plan || typeof plan !== 'object') throw new Error('没有导演方案，出不了视频。')
  const duration = Number(plan.duration)
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('方案时长必须大于 0 秒。')

  const canvas = makeCanvas()
  let runtime = null
  let player = null
  const started = Date.now()
  try {
    runtime = createStage(canvas, sceneDoc, aspect, lighting, settings || {})
    // 运镜走 plan.cameraFrames；没给就退化成"当前相机不动"
    const stillAnchor = {
      camera: {
        position: { x: runtime.camera.position.x, y: runtime.camera.position.y, z: runtime.camera.position.z },
        fov: runtime.camera.fov,
        near: runtime.camera.near,
        far: runtime.camera.far,
      },
      controls: { target: { x: 0, y: 0, z: 0 } },
    }
    const motionFrames = plan.cameraFrames?.length
      ? prepareMotion(plan.cameraFrames)
      : prepareMotion(staticFrames(stillAnchor, 0))
    player = prepareSceneAnimation(runtime, plan)

    const total = framesFor(duration, fps)
    const blob = await encodeFrames({
      canvas,
      width: runtime.width,
      height: runtime.height,
      fps,
      frames: total,
      signal,
      bitrate,
      codec,
      onProgress: (pct, info) => onProgress?.(pct, { ...info, frames: total }),
      draw: (index) => {
        const time = Math.min(duration, index / fps)
        player.setTime(time)
        sampleMotion(runtime.camera, motionFrames, time)
        renderFrame(runtime)
      },
    })
    return { blob, frames: total, fps, ms: Date.now() - started, width: runtime.width, height: runtime.height }
  } finally {
    player?.dispose?.()
    if (runtime) disposeStage(runtime)
  }
}
