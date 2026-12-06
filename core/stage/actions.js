/**
 * 白模预演台的场景操作。
 *
 * 和画布的 actions.js 一个套路：界面上的每个动作在这里落成一次"对文档的改动"，
 * 纯函数，不碰 three、不碰磁盘。这样它能被 Node 直接测。
 */
import {
  MAX_OBJECTS, createMannequinObject, normalizeScene, validateDirectorPlan, validateScene,
} from './validate.js'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function nextId(scene) {
  const used = new Set((scene.objectList || []).map((o) => String(o.threeJsonId)))
  for (let i = 1; i <= MAX_OBJECTS + 1; i++) {
    const id = `obj${i}`
    if (!used.has(id)) return id
  }
  return `obj${Date.now()}`
}

/**
 * 对场景文档做一次改动。
 * @returns {{ok:true, scene:object, say:string, id?:string}|{ok:false, say:string, code:string}}
 */
export function applySceneOp(scene, op) {
  const checked = validateScene(scene)
  if (!checked.ok) return { ok: false, say: checked.error, code: 'bad-scene' }
  const doc = clone(checked.doc)
  const action = String(op?.action || '').trim()

  if (action === 'addObject') {
    if (doc.objectList.length >= MAX_OBJECTS) {
      return { ok: false, say: `场景里最多 ${MAX_OBJECTS} 个物体。`, code: 'too-many' }
    }
    const objType = String(op.objType || 'box')
    if (objType === 'mannequin') {
      const id = String(op.id || nextId(doc))
      doc.objectList.push({ ...createMannequinObject(id), position: op.position || { x: 0, y: 0, z: 0 } })
      return { ok: true, scene: doc, say: `加了一个人偶（${id}）。`, id }
    }
    const id = String(op.id || nextId(doc))
    doc.objectList.push({
      threeJsonId: id,
      name: String(op.name || '').slice(0, 100),
      objType,
      geometry: op.geometry && typeof op.geometry === 'object' ? { ...op.geometry } : {},
      position: op.position || { x: 0, y: 0, z: 0 },
      rotation: op.rotation || { x: 0, y: 0, z: 0 },
      scale: op.scale || { x: 1, y: 1, z: 1 },
      material: op.material && typeof op.material === 'object' ? { ...op.material } : {},
    })
    return { ok: true, scene: doc, say: `加了一个${objType}（${id}）。`, id }
  }

  if (action === 'removeObject') {
    const id = String(op.id || '')
    const before = doc.objectList.length
    doc.objectList = doc.objectList.filter((o) => o.threeJsonId !== id)
    if (doc.objectList.length === before) return { ok: false, say: `场景里没有 ${id}。`, code: 'not-found' }
    return { ok: true, scene: doc, say: `删掉了 ${id}。` }
  }

  if (action === 'patchObject') {
    const id = String(op.id || '')
    const target = doc.objectList.find((o) => o.threeJsonId === id)
    if (!target) return { ok: false, say: `场景里没有 ${id}。`, code: 'not-found' }
    for (const key of ['position', 'rotation', 'scale', 'geometry', 'material']) {
      if (op[key] && typeof op[key] === 'object') Object.assign(target[key], op[key])
    }
    if (op.pose && typeof op.pose === 'object') target.pose = { ...op.pose }
    if (Array.isArray(op.hiddenParts)) target.hiddenParts = op.hiddenParts.filter((x) => typeof x === 'string')
    if (op.name != null) target.name = String(op.name).slice(0, 100)
    const recheck = validateScene(doc)
    if (!recheck.ok) return { ok: false, say: recheck.error, code: 'bad-scene' }
    return { ok: true, scene: recheck.doc, say: `改了 ${id}。` }
  }

  if (action === 'patchCamera') {
    const cam = doc.sceneConfig.camera
    if (op.position && typeof op.position === 'object') Object.assign(cam.position, op.position)
    if (op.fov != null) cam.fov = Number(op.fov)
    if (op.near != null) cam.near = Number(op.near)
    if (op.far != null) cam.far = Number(op.far)
    if (op.target && typeof op.target === 'object') Object.assign(doc.sceneConfig.controls.target, op.target)
    const recheck = validateScene(doc)
    if (!recheck.ok) return { ok: false, say: recheck.error, code: 'bad-scene' }
    return { ok: true, scene: recheck.doc, say: '机位已更新。' }
  }

  if (action === 'patchLights') {
    if (Array.isArray(op.lights)) doc.sceneConfig.lights = op.lights.slice(0, 16)
    const recheck = validateScene(doc)
    if (!recheck.ok) return { ok: false, say: recheck.error, code: 'bad-scene' }
    return { ok: true, scene: recheck.doc, say: '灯光已更新。' }
  }

  if (action === 'setBackground') {
    doc.sceneConfig.scene.background = String(op.color || '#202024')
    const recheck = validateScene(doc)
    if (!recheck.ok) return { ok: false, say: recheck.error, code: 'bad-scene' }
    return { ok: true, scene: recheck.doc, say: '背景色已更新。' }
  }

  return { ok: false, say: `不认的场景操作：${action || '(空)'}`, code: 'unknown-action' }
}

/**
 * 对导演方案做一次改动。
 * @returns {{ok:true, plan:object, say:string}|{ok:false, say:string, code:string}}
 */
export function applyPlanOp(plan, op) {
  const checked = validateDirectorPlan(plan)
  if (!checked.ok) return { ok: false, say: checked.error, code: 'bad-plan' }
  const doc = clone(checked.plan)
  const action = String(op?.action || '').trim()

  if (action === 'setDuration') {
    const n = Number(op.duration)
    if (!Number.isFinite(n) || n < 0.2 || n > 300) {
      return { ok: false, say: '时长必须在 0.2 到 300 秒之间。', code: 'bad-duration' }
    }
    doc.duration = n
    // 关键帧和镜头不能超出新时长，否则方案立刻不合法
    for (const track of doc.tracks) {
      track.frames = track.frames.filter((f) => f.time <= n)
      if (track.frames.length < 2) {
        return { ok: false, say: `时长压到 ${n} 秒后，「${track.objectId}」的关键帧不够两个了。`, code: 'too-short' }
      }
    }
    doc.cameraFrames = doc.cameraFrames.filter((f) => f.time <= n)
    if (!doc.cameraFrames.length) doc.cameraFrames = [doc.cameraFrames[0] || plan.cameraFrames[0]]
  } else if (action === 'setCameraFrames') {
    doc.cameraFrames = Array.isArray(op.frames) ? op.frames.slice(0, 120) : doc.cameraFrames
  } else if (action === 'addTrack') {
    const objectId = String(op.objectId || '')
    const joint = op.joint ? String(op.joint) : null
    const exists = doc.tracks.some((t) => t.objectId === objectId && (t.joint || null) === joint)
    if (exists) return { ok: false, say: '同一物体或关节只能有一条轨道。', code: 'duplicate' }
    doc.tracks.push({ objectId, joint, frames: Array.isArray(op.frames) ? op.frames : [] })
  } else if (action === 'removeTrack') {
    const objectId = String(op.objectId || '')
    const joint = op.joint ? String(op.joint) : null
    doc.tracks = doc.tracks.filter((t) => !(t.objectId === objectId && (t.joint || null) === joint))
  } else if (action === 'setTrackFrames') {
    const objectId = String(op.objectId || '')
    const joint = op.joint ? String(op.joint) : null
    const track = doc.tracks.find((t) => t.objectId === objectId && (t.joint || null) === joint)
    if (!track) return { ok: false, say: '没有这条轨道。', code: 'not-found' }
    track.frames = Array.isArray(op.frames) ? op.frames : track.frames
  } else if (action === 'rename') {
    doc.name = String(op.name || doc.name).slice(0, 80)
  } else {
    return { ok: false, say: `不认的方案操作：${action || '(空)'}`, code: 'unknown-action' }
  }

  const recheck = validateDirectorPlan(doc)
  if (!recheck.ok) return { ok: false, say: recheck.error, code: 'bad-plan' }
  return { ok: true, plan: recheck.plan, say: '方案已更新。' }
}

export { normalizeScene }
