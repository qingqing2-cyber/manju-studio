/**
 * 场景动画：把「谁在什么时候转到哪个角度」编成关键帧轨道。
 *
 * 搬自 Toonflow 的 director3dNode/sceneAnimation.ts，改动两处：
 *   1. zod 校验抽到 validate.js（纯函数，Node 里能直接测）；
 *   2. getObjectByThreeJsonId 换成 runtime.objects.get（scene.js 自己维护的 Map）。
 * 关键帧轨道的构造方式没动——QuaternionKeyframeTrack 走四元数插值才不会在
 * 转身时抖，这是它比直接改 rotation 强的地方。
 */
import {
  AnimationClip, AnimationMixer, Euler, LoopOnce, Quaternion,
  QuaternionKeyframeTrack, VectorKeyframeTrack,
} from 'three'
import { validateDirectorPlan, MAX_TRACKS, MAX_FRAMES_PER_TRACK, MAX_TOTAL_FRAMES } from './validate.js'
import { updateSunShadow } from './scene.js'

export { validateDirectorPlan, MAX_TRACKS, MAX_FRAMES_PER_TRACK, MAX_TOTAL_FRAMES }

/**
 * 把方案编成可定位的动画播放器。
 * @param {object} runtime createStage 的返回
 * @param {object} value 导演方案
 */
export function prepareSceneAnimation(runtime, value) {
  const checked = validateDirectorPlan(value)
  if (!checked.ok) throw new Error(checked.error)
  const plan = checked.plan

  const tracks = []
  for (const track of plan.tracks) {
    const root = runtime.objects.get(track.objectId)
    if (!root) throw new Error(`场景中找不到动画物体：${track.objectId}`)
    if (track.joint && root.userData.objType !== 'mannequin') {
      throw new Error(`只有人偶支持关节动画：${track.objectId}`)
    }
    const object = track.joint ? root.getObjectByName(track.joint) : root
    if (!object) throw new Error(`场景中找不到人偶关节：${track.joint}`)
    const times = track.frames.map((f) => f.time)
    tracks.push(new QuaternionKeyframeTrack(
      `${object.uuid}.quaternion`,
      times,
      track.frames.flatMap((f) => new Quaternion().setFromEuler(new Euler(f.rotation.x, f.rotation.y, f.rotation.z)).toArray()),
    ))
    for (const property of ['position', 'scale']) {
      if (!track.frames.some((f) => f[property])) continue
      tracks.push(new VectorKeyframeTrack(
        `${object.uuid}.${property}`,
        times,
        track.frames.flatMap((f) => {
          const v = f[property] || object[property]
          return [v.x, v.y, v.z]
        }),
      ))
    }
  }

  const mixer = new AnimationMixer(runtime.scene)
  const clip = new AnimationClip(plan.name, plan.duration, tracks)
  const action = mixer.clipAction(clip).setLoop(LoopOnce, 1)
  action.clampWhenFinished = true
  action.play()

  return {
    duration: plan.duration,
    setTime(time) {
      if (!Number.isFinite(time)) throw new Error('场景动画时间无效')
      // LoopOnce 到终点会自动暂停；再次定位到任意时间前恢复采样。
      action.paused = false
      mixer.setTime(Math.min(plan.duration, Math.max(0, time)))
      updateSunShadow(runtime)
    },
    dispose() {
      mixer.stopAllAction()
      mixer.uncacheRoot(runtime.scene)
    },
  }
}
