/**
 * 运镜：机位关键帧 + 时间采样。
 *
 * 搬自 Toonflow 的 director3dNode/motion.ts。改动只有一处：它用 zod 校验，
 * 这里改从 validate.js 取（那边是纯函数，Node 里能直接测）。
 * sampleMotion 的插值逻辑一行没改——那是这个模块唯一真正值钱的东西。
 */
import { PerspectiveCamera } from 'three'
import { validateCameraFrames } from './validate.js'

export { EASINGS, readVec3, validateCameraFrames } from './validate.js'

/** 把一帧机位套到一台 PerspectiveCamera 上。 */
export function applyCamera(camera, view) {
  const { position, fov, near, far } = view.camera
  camera.position.set(position.x, position.y, position.z)
  camera.fov = fov
  camera.near = near
  camera.far = far
  camera.lookAt(view.controls.target.x, view.controls.target.y, view.controls.target.z)
  camera.updateProjectionMatrix()
  return camera
}

/**
 * 把关键帧预编译成带 camera 实例的采样表。
 * 每帧一台独立的 PerspectiveCamera——采样时是在两个实例之间插值，不能共用。
 */
export function prepareMotion(value) {
  const checked = validateCameraFrames(value)
  if (!checked.ok) throw new Error(checked.error)
  return checked.frames.map((frame) => {
    const camera = new PerspectiveCamera()
    applyCamera(camera, frame.view)
    return { ...frame, camera }
  })
}

/**
 * 按时间采样运镜，把结果写进传入的 camera。
 * @returns {boolean} 是否已经走到最后一帧（导出循环用它判断收尾）
 */
export function sampleMotion(camera, frames, time) {
  if (!Number.isFinite(time)) throw new Error('运镜时间无效')
  if (!Array.isArray(frames) || !frames.length) throw new Error('没有机位关键帧。')
  const last = frames[frames.length - 1]
  const end = frames.findIndex((frame) => frame.time >= time)
  const next = frames[end < 0 ? frames.length - 1 : end]
  const previous = frames[Math.max(0, (end < 0 ? frames.length - 1 : end) - 1)]
  let progress = next === previous ? 1 : Math.min(1, Math.max(0, (time - previous.time) / (next.time - previous.time)))
  if (next.easing === 'cut') progress = time >= next.time ? 1 : 0
  if (next.easing === 'smooth') progress = progress * progress * (3 - 2 * progress)
  camera.position.lerpVectors(previous.camera.position, next.camera.position, progress)
  camera.quaternion.slerpQuaternions(previous.camera.quaternion, next.camera.quaternion, progress)
  for (const field of ['fov', 'near', 'far']) {
    camera[field] = previous.camera[field] + (next.camera[field] - previous.camera[field]) * progress
  }
  camera.updateProjectionMatrix()
  return time >= last.time
}

/** 单帧固定机位也能用：一帧的 frames 数组。 */
export function staticFrames(view, time = 0) {
  return [{ time, easing: 'linear', view }]
}

/**
 * 采样曲线自测用：给一组 frames 和时间，返回 camera 的关键数值。
 * 纯计算（不碰 GPU），测试里直接调它验缓动是否对。
 */
export function sampleNumbers(frames, time) {
  const camera = new PerspectiveCamera()
  sampleMotion(camera, frames, time)
  return {
    x: camera.position.x,
    y: camera.position.y,
    z: camera.position.z,
    fov: camera.fov,
  }
}
