/**
 * 白模预演台的数据落盘。
 *
 * 一个项目一份 `stage.json`，和 `canvas.json` 一个思路：只存"预演台自己的东西"，
 * 绝不碰 project.json。里面是场景文档、导演方案、灯光/网格开关、当前选中项。
 *
 * 为什么不分文件：这份数据天然是一体的——场景挪了物体，方案里的轨道就得跟着改；
 * 拆开写两个文件反而会出现"场景是新的、方案是旧的"这种半截状态。
 */
import fs from 'node:fs'
import path from 'node:path'
import { projectPath } from '../store.js'
import { createEmptyScene, normalizeScene, validateScene } from './validate.js'

export const STAGE_SCHEMA = 1
export const STAGE_FILE = 'stage.json'

export function stagePath(projectId) {
  const id = String(projectId || '').trim()
  if (!id) throw new Error('没有项目 id，读不了预演台')
  return path.join(projectPath(id), STAGE_FILE)
}

/** 一份空预演台：空场景 + 一段 3 秒的固定机位方案。 */
export function emptyStage() {
  const scene = createEmptyScene()
  const view = {
    camera: { position: { ...scene.sceneConfig.camera.position }, fov: scene.sceneConfig.camera.fov, near: scene.sceneConfig.camera.near, far: scene.sceneConfig.camera.far },
    controls: { target: { ...scene.sceneConfig.controls.target } },
  }
  return {
    schema: STAGE_SCHEMA,
    scene,
    plan: { name: '预演', duration: 3, tracks: [], cameraFrames: [{ time: 0, view, easing: 'linear' }] },
    lighting: null,
    settings: { gridVisible: true, skyVisible: true },
    selection: '',
    aspect: '16:9',
    updatedAt: '',
  }
}

function readAspect(value) {
  const s = String(value || '')
  if (s === '9:16' || s === '1:1' || s === '4:3' || s === '16:9') return s
  return '16:9'
}

/** 16:9 → 16/9 这样的数值。 */
export function aspectNumber(aspect) {
  const s = readAspect(aspect)
  const [w, h] = s.split(':').map(Number)
  return w / h
}

/** 把任何形状的输入收成合法预演台。坏字段丢弃，不抛错。 */
export function normalizeStage(raw) {
  const base = emptyStage()
  if (!raw || typeof raw !== 'object') return base

  const sceneChecked = validateScene(raw.scene)
  base.scene = sceneChecked.ok ? sceneChecked.doc : normalizeScene(base.scene)

  const plan = raw.plan && typeof raw.plan === 'object' ? raw.plan : {}
  const cameraFrames = Array.isArray(plan.cameraFrames) && plan.cameraFrames.length
    ? plan.cameraFrames.slice(0, 120)
    : base.plan.cameraFrames
  base.plan = {
    name: String(plan.name || '预演').slice(0, 80),
    duration: (() => {
      const n = Number(plan.duration)
      return Number.isFinite(n) && n >= 0.2 && n <= 300 ? n : 3
    })(),
    tracks: Array.isArray(plan.tracks) ? plan.tracks.slice(0, 200) : [],
    cameraFrames,
  }

  base.lighting = raw.lighting && typeof raw.lighting === 'object' ? { ...raw.lighting } : null
  const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {}
  base.settings = {
    gridVisible: settings.gridVisible !== false,
    skyVisible: settings.skyVisible !== false,
  }
  base.selection = String(raw.selection || '').slice(0, 100)
  base.aspect = readAspect(raw.aspect)
  base.updatedAt = String(raw.updatedAt || '')
  return base
}

/**
 * 读一个项目的预演台。
 * @returns {{ok:true, existed:boolean, stage:object, broken?:boolean, error?:string}}
 */
export function readStage(projectId) {
  const file = stagePath(projectId)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: true, existed: false, stage: emptyStage() }
  }
  try {
    const parsed = JSON.parse(text)
    return { ok: true, existed: true, stage: normalizeStage(parsed) }
  } catch (error) {
    // 文件坏了不能让预演台打不开：给一份空的，并把原因带回去显示
    return {
      ok: true,
      existed: true,
      broken: true,
      error: `stage.json 读不动（${error?.message || error}），已换成空预演台。`,
      stage: emptyStage(),
    }
  }
}

/** 写预演台。只动 stage.json。 */
export function writeStage(projectId, payload) {
  const stage = normalizeStage(payload)
  stage.updatedAt = new Date().toISOString()
  const file = stagePath(projectId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(stage, null, 2), 'utf8')
  return stage
}
