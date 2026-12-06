/**
 * 白模预演的校验层：全部是纯函数，不 import three。
 *
 * 单独抽出来有两个原因：
 *   1. Node 里能直接跑测试。three 一旦进来，测试就得装浏览器环境，太重了；
 *      而真正会出错的恰恰是这些"文档长什么样"的规则。
 *   2. 渲染层（scene.js / sceneAnimation.js）只需要"已经校验过的干净文档"，
 *      不用自己再判断一次。
 *
 * 规则与 Toonflow 的 zod schema 等价，错误信息保持中文。
 */
import { MANNEQUIN_JOINTS } from './joints.js'

export const SCENE_VERSION = 'next'
export const OBJ_TYPES = ['box', 'sphere', 'cylinder', 'cone', 'ring', 'torus', 'capsule', 'plane', 'mannequin']
export const MATERIAL_TYPES = ['standard', 'basic', 'phong', 'lambert']
export const EASINGS = ['linear', 'smooth', 'cut']
export const MAX_OBJECTS = 200
export const MAX_LIGHTS = 16
export const MAX_SEGMENTS = 64
export const MAX_CAMERA_FRAMES = 120
export const MAX_TIME = 300
export const MAX_TRACKS = 200
export const MAX_FRAMES_PER_TRACK = 120
export const MAX_TOTAL_FRAMES = 2000

const COLOR_RE = /^#[\da-f]{6}$/i

function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function inRange(value, min, max) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min && n <= max
}

/** 取一个三维点，缺字段补 0。 */
export function readVec3(value, fallback = { x: 0, y: 0, z: 0 }) {
  if (!value || typeof value !== 'object') return { ...fallback }
  return { x: num(value.x, fallback.x), y: num(value.y, fallback.y), z: num(value.z, fallback.z) }
}

/** 输出尺寸：短边固定 960，长边按画幅走，取偶数。 */
export function sizeFor(aspect) {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9
  const width = Math.round(960 * Math.min(1, a) / 2) * 2
  const height = Math.round(960 / Math.max(1, a) / 2) * 2
  return { width, height }
}

// ── 运镜 ──────────────────────────────────────────────────────────────

/**
 * 校验并规范化一组机位关键帧。
 * @returns {{ok:true, frames:Array}|{ok:false, error:string}}
 */
export function validateCameraFrames(value) {
  if (!Array.isArray(value)) return { ok: false, error: '运镜关键帧必须是一个数组。' }
  if (!value.length) return { ok: false, error: '至少要有一帧机位。' }
  if (value.length > MAX_CAMERA_FRAMES) return { ok: false, error: `运镜最多 ${MAX_CAMERA_FRAMES} 帧。` }
  const frames = []
  for (let i = 0; i < value.length; i++) {
    const raw = value[i]
    if (!raw || typeof raw !== 'object') return { ok: false, error: `第 ${i + 1} 帧机位不是对象。` }
    const time = num(raw.time, NaN)
    if (!Number.isFinite(time) || time < 0 || time > MAX_TIME) {
      return { ok: false, error: `第 ${i + 1} 帧的时间必须在 0 到 ${MAX_TIME} 秒之间。` }
    }
    if (i > 0 && time <= frames[i - 1].time) return { ok: false, error: '镜头时间必须递增。' }
    const view = raw.view
    if (!view || typeof view !== 'object' || !view.camera) {
      return { ok: false, error: `第 ${i + 1} 帧缺少机位（view.camera）。` }
    }
    const fov = num(view.camera.fov, 55)
    if (fov < 10 || fov > 120) return { ok: false, error: `第 ${i + 1} 帧的视角必须在 10 到 120 度之间。` }
    const near = num(view.camera.near, 0.1)
    const far = num(view.camera.far, 1000)
    if (near < 0.01 || near > 10) return { ok: false, error: `第 ${i + 1} 帧的近裁剪面必须在 0.01 到 10 之间。` }
    if (far < 20 || far > 10000) return { ok: false, error: `第 ${i + 1} 帧的远裁剪面必须在 20 到 10000 之间。` }
    if (far <= near) return { ok: false, error: `第 ${i + 1} 帧的远裁剪面必须大于近裁剪面。` }
    frames.push({
      time,
      easing: EASINGS.includes(raw.easing) ? raw.easing : 'linear',
      view: {
        camera: { position: readVec3(view.camera.position, { x: 10, y: 8, z: 12 }), fov, near, far },
        controls: { target: readVec3(view.controls?.target) },
      },
    })
  }
  return { ok: true, frames }
}

// ── 场景文档 ──────────────────────────────────────────────────────────

/**
 * 校验一份场景文档。
 * @returns {{ok:true, doc:object}|{ok:false, error:string}}
 */
export function validateScene(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: '场景文档不是对象。' }
  const config = input.sceneConfig
  if (!config || typeof config !== 'object') return { ok: false, error: '场景缺少 sceneConfig。' }

  const camera = config.camera || {}
  const fov = num(camera.fov, 55)
  if (fov < 10 || fov > 120) return { ok: false, error: '视角必须在 10 到 120 度之间。' }
  const near = num(camera.near, 0.1)
  if (near < 0.01 || near > 10) return { ok: false, error: '近裁剪面必须在 0.01 到 10 之间。' }
  const far = num(camera.far, 1000)
  if (far < 20 || far > 10000) return { ok: false, error: '远裁剪面必须在 20 到 10000 之间。' }
  if (far <= near) return { ok: false, error: '远裁剪面必须大于近裁剪面。' }

  const lights = Array.isArray(config.lights) ? config.lights : []
  if (lights.length > MAX_LIGHTS) return { ok: false, error: `灯光最多 ${MAX_LIGHTS} 盏。` }
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i]
    if (!l || typeof l !== 'object') return { ok: false, error: `第 ${i + 1} 盏灯不是对象。` }
    if (l.intensity != null && !inRange(l.intensity, 0, 100)) {
      return { ok: false, error: `第 ${i + 1} 盏灯的强度必须在 0 到 100 之间。` }
    }
    if (l.color != null && !COLOR_RE.test(String(l.color))) {
      return { ok: false, error: `第 ${i + 1} 盏灯的颜色要写成 #rrggbb。` }
    }
  }

  const list = Array.isArray(input.objectList) ? input.objectList : []
  if (list.length > MAX_OBJECTS) return { ok: false, error: `物体最多 ${MAX_OBJECTS} 个。` }
  const seen = new Set()
  for (let i = 0; i < list.length; i++) {
    const o = list[i]
    const at = `第 ${i + 1} 个物体`
    if (!o || typeof o !== 'object') return { ok: false, error: `${at}不是对象。` }
    const id = String(o.threeJsonId ?? '').trim()
    if (!id || id.length > 100) return { ok: false, error: `${at}的 ID 必须是 1 到 100 个字符。` }
    if (seen.has(id)) return { ok: false, error: `物体 ID 不能重复：${id}` }
    seen.add(id)
    if (!OBJ_TYPES.includes(o.objType)) {
      return { ok: false, error: `${at}的类型不认识：${o.objType ?? '(空)'}。只支持 ${OBJ_TYPES.join('、')}。` }
    }
    if (o.geometry != null) {
      if (typeof o.geometry !== 'object') return { ok: false, error: `${at}的 geometry 必须是对象。` }
      for (const [key, value] of Object.entries(o.geometry)) {
        if (!/^[a-zA-Z]+$/.test(key)) return { ok: false, error: `${at}的 geometry 参数名只能用字母：${key}` }
        if (typeof value !== 'number' && typeof value !== 'boolean') {
          return { ok: false, error: `${at}的 geometry.${key} 只能是数字或开关。` }
        }
        if (typeof value === 'number' && (value < 0 || value > 10000)) {
          return { ok: false, error: `${at}的 geometry.${key} 超出 0 到 10000。` }
        }
        if (key.endsWith('Segments') || key === 'capSegments') {
          if (!Number.isInteger(value) || value < 1 || value > MAX_SEGMENTS) {
            return { ok: false, error: `${at}的细分段数必须是 1～${MAX_SEGMENTS} 的整数。` }
          }
        }
      }
    }
    if (o.objType !== 'mannequin' && (o.pose || o.hiddenParts)) {
      return { ok: false, error: `${at}：仅人偶支持关节姿态和部位隐藏。` }
    }
    const m = o.material
    if (m != null) {
      if (typeof m !== 'object') return { ok: false, error: `${at}的 material 必须是对象。` }
      if (m.type != null && !MATERIAL_TYPES.includes(m.type)) {
        return { ok: false, error: `${at}的材质类型不认识：${m.type}。只支持 ${MATERIAL_TYPES.join('、')}。` }
      }
      if (m.color != null && !COLOR_RE.test(String(m.color))) {
        return { ok: false, error: `${at}的材质颜色要写成 #rrggbb。` }
      }
    }
    for (const key of ['position', 'rotation', 'scale']) {
      const v = o[key]
      if (v == null) continue
      if (typeof v !== 'object') return { ok: false, error: `${at}的 ${key} 必须是对象。` }
      for (const axis of Object.values(v)) {
        if (!Number.isFinite(Number(axis)) || Math.abs(Number(axis)) > 10000) {
          return { ok: false, error: `${at}的 ${key} 超出 ±10000。` }
        }
      }
    }
  }

  return { ok: true, doc: normalizeScene(input) }
}

/** 补齐缺省字段，得到一份可以直接用的文档。 */
export function normalizeScene(input) {
  const config = input.sceneConfig || {}
  const lights = (Array.isArray(config.lights) ? config.lights : []).map((l) => ({
    type: ['ambient', 'directional', 'hemisphere'].includes(l.type) ? l.type : 'ambient',
    color: COLOR_RE.test(String(l.color ?? '')) ? String(l.color) : '#ffffff',
    intensity: num(l.intensity, l.type === 'directional' ? 2 : 0.8),
    position: readVec3(l.position, { x: 10, y: 16, z: 12 }),
  }))
  const list = (Array.isArray(input.objectList) ? input.objectList : []).map((o) => {
    const mat = o.material || {}
    const scale = readVec3(o.scale, { x: 1, y: 1, z: 1 })
    return {
      threeJsonId: String(o.threeJsonId).trim(),
      name: o.name ? String(o.name).slice(0, 100) : '',
      objType: o.objType,
      geometry: o.geometry && typeof o.geometry === 'object' ? { ...o.geometry } : {},
      position: readVec3(o.position),
      rotation: readVec3(o.rotation),
      scale: { x: scale.x || 1, y: scale.y || 1, z: scale.z || 1 },
      pose: o.pose && typeof o.pose === 'object' ? o.pose : null,
      hiddenParts: Array.isArray(o.hiddenParts) ? o.hiddenParts.filter((x) => typeof x === 'string') : [],
      material: {
        type: MATERIAL_TYPES.includes(mat.type) ? mat.type : 'standard',
        color: COLOR_RE.test(String(mat.color ?? '')) ? String(mat.color) : '#c7a77b',
        roughness: num(mat.roughness, 0.75),
        metalness: num(mat.metalness, 0),
        opacity: Math.min(1, Math.max(0, num(mat.opacity, 1))),
        transparent: mat.transparent === true,
        wireframe: mat.wireframe === true,
      },
    }
  })
  return {
    version: SCENE_VERSION,
    sceneConfig: {
      scene: { background: COLOR_RE.test(String(config.scene?.background ?? '')) ? String(config.scene.background) : '#202024' },
      camera: {
        position: readVec3(config.camera?.position, { x: 10, y: 8, z: 12 }),
        fov: num(config.camera?.fov, 55),
        near: num(config.camera?.near, 0.1),
        far: num(config.camera?.far, 1000),
      },
      controls: { target: readVec3(config.controls?.target) },
      lights: lights.length ? lights : [
        { type: 'ambient', color: '#ffffff', intensity: 0.8, position: { x: 0, y: 0, z: 0 } },
        { type: 'directional', color: '#ffffff', intensity: 2, position: { x: 10, y: 16, z: 12 } },
      ],
    },
    objectList: list,
  }
}

/** 空场景：一台 55° 相机 + 环境光 + 主光，什么都没有。 */
export function createEmptyScene() {
  return normalizeScene({
    version: SCENE_VERSION,
    sceneConfig: {
      scene: { background: '#202024' },
      camera: { position: { x: 10, y: 8, z: 12 }, fov: 55, near: 0.1, far: 1000 },
      controls: { target: { x: 0, y: 0, z: 0 } },
      lights: [
        { type: 'ambient', color: '#ffffff', intensity: 0.8 },
        { type: 'directional', color: '#ffffff', intensity: 2, position: { x: 10, y: 16, z: 12 } },
      ],
    },
    objectList: [],
  })
}

/** 新加一个人偶物体的默认描述。 */
export function createMannequinObject(id) {
  return {
    threeJsonId: id,
    name: '关节人偶',
    objType: 'mannequin',
    geometry: {},
    position: { x: 0, y: 0, z: 0 },
    material: { type: 'standard', color: '#c7a77b', roughness: 0.75 },
  }
}

// ── 导演方案 ──────────────────────────────────────────────────────────

/**
 * 校验一份导演方案。
 * @returns {{ok:true, plan:object}|{ok:false, error:string}}
 */
export function validateDirectorPlan(input) {
  if (!input || typeof input !== 'object') return { ok: false, error: '导演方案不是对象。' }
  const name = String(input.name ?? '').trim()
  if (!name || name.length > 80) return { ok: false, error: '方案名必须是 1 到 80 个字符。' }
  const duration = num(input.duration, NaN)
  if (!Number.isFinite(duration) || duration < 0.2 || duration > 300) {
    return { ok: false, error: '方案时长必须在 0.2 到 300 秒之间。' }
  }

  const cameraChecked = validateCameraFrames(input.cameraFrames)
  if (!cameraChecked.ok) return { ok: false, error: cameraChecked.error }
  const cameraFrames = cameraChecked.frames
  // 最后一个镜头保持到结束，无需重复添加结束帧；单帧表示固定镜头。
  if (cameraFrames[0].time !== 0 || cameraFrames.some((f) => f.time > duration)) {
    return { ok: false, error: '镜头时间必须从 0 开始，且不超过方案时长。' }
  }

  const rawTracks = Array.isArray(input.tracks) ? input.tracks : []
  if (rawTracks.length > MAX_TRACKS) return { ok: false, error: `轨道最多 ${MAX_TRACKS} 条。` }
  const trackKeys = new Set()
  let totalFrames = 0
  const tracks = []

  for (let i = 0; i < rawTracks.length; i++) {
    const t = rawTracks[i]
    const at = `第 ${i + 1} 条轨道`
    if (!t || typeof t !== 'object') return { ok: false, error: `${at}不是对象。` }
    const objectId = String(t.objectId ?? '').trim()
    if (!objectId || objectId.length > 100) return { ok: false, error: `${at}的物体 ID 必须是 1 到 100 个字符。` }
    const joint = t.joint == null || t.joint === '' ? null : String(t.joint)
    if (joint && !MANNEQUIN_JOINTS.includes(joint)) {
      return { ok: false, error: `${at}的关节名不认识：${joint}。` }
    }
    const key = JSON.stringify([objectId, joint])
    if (trackKeys.has(key)) return { ok: false, error: '同一物体或关节只能有一条轨道。' }
    trackKeys.add(key)

    const rawFrames = Array.isArray(t.frames) ? t.frames : []
    if (rawFrames.length < 2 || rawFrames.length > MAX_FRAMES_PER_TRACK) {
      return { ok: false, error: `${at}的关键帧必须是 2 到 ${MAX_FRAMES_PER_TRACK} 个。` }
    }
    const frames = []
    for (let k = 0; k < rawFrames.length; k++) {
      const f = rawFrames[k]
      if (!f || typeof f !== 'object') return { ok: false, error: `${at}的第 ${k + 1} 个关键帧不是对象。` }
      const time = num(f.time, NaN)
      if (!Number.isFinite(time) || time < 0 || time > duration) {
        return { ok: false, error: '关键帧时间必须从 0 开始、严格递增，且不超过场景时长。' }
      }
      if (k === 0 && time !== 0) return { ok: false, error: '关键帧时间必须从 0 开始、严格递增，且不超过场景时长。' }
      if (k > 0 && time <= frames[k - 1].time) {
        return { ok: false, error: '关键帧时间必须从 0 开始、严格递增，且不超过场景时长。' }
      }
      if (joint && (f.position || f.scale)) {
        return { ok: false, error: '关节动画仅填写 rotation，位置和缩放由骨架固定。' }
      }
      frames.push({
        time,
        rotation: readVec3(f.rotation),
        position: f.position ? readVec3(f.position) : null,
        scale: f.scale ? readVec3(f.scale) : null,
      })
    }
    totalFrames += frames.length
    tracks.push({ objectId, joint, frames })
  }
  if (totalFrames > MAX_TOTAL_FRAMES) {
    return { ok: false, error: `场景动画最多包含 ${MAX_TOTAL_FRAMES} 个关键帧。` }
  }

  return { ok: true, plan: { name, duration, tracks, cameraFrames } }
}
