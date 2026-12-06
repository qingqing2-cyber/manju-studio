/**
 * 白模预演校验层测试。
 *
 * 只测纯函数（validate.js + joints.js），不碰 three、不碰 GPU——出错的
 * 九成是"文档长什么样"这类规则，那些必须能在 Node 里跑。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_CAMERA_FRAMES, MAX_LIGHTS, MAX_OBJECTS, MAX_SEGMENTS,
  createEmptyScene, createMannequinObject, normalizeScene, sizeFor,
  validateCameraFrames, validateDirectorPlan, validateScene,
} from './validate.js'
import { MANNEQUIN_JOINTS } from './joints.js'

function sceneWith(objectList, lights) {
  const doc = createEmptyScene()
  doc.objectList = objectList
  if (lights) doc.sceneConfig.lights = lights
  return doc
}

test('[1] 空场景合法，相机是 55°、背景 #202024、两盏灯', () => {
  const r = validateScene(createEmptyScene())
  assert.equal(r.ok, true)
  assert.equal(r.doc.version, 'next')
  assert.equal(r.doc.sceneConfig.camera.fov, 55)
  assert.deepEqual(r.doc.sceneConfig.camera.position, { x: 10, y: 8, z: 12 })
  assert.equal(r.doc.sceneConfig.scene.background, '#202024')
  assert.equal(r.doc.sceneConfig.lights.length, 2)
  assert.equal(r.doc.objectList.length, 0)
})

test('[1b] 人偶物体：16 个关节名齐全、默认色 #c7a77b', () => {
  assert.equal(MANNEQUIN_JOINTS.length, 16)
  assert.ok(MANNEQUIN_JOINTS.includes('hips'))
  assert.ok(MANNEQUIN_JOINTS.includes('rightAnkle'))
  const obj = createMannequinObject('m1')
  assert.equal(obj.objType, 'mannequin')
  assert.equal(obj.material.color, '#c7a77b')
  assert.equal(obj.material.roughness, 0.75)
  assert.equal(validateScene(sceneWith([obj])).ok, true)
})

test('[2] 九种 objType 都认；第十种报中文错并列出支持项', () => {
  for (const t of ['box', 'sphere', 'cylinder', 'cone', 'ring', 'torus', 'capsule', 'plane']) {
    const r = validateScene(sceneWith([{ threeJsonId: 'a', objType: t, geometry: {} }]))
    assert.equal(r.ok, true, `${t} 应该认`)
  }
  const bad = validateScene(sceneWith([{ threeJsonId: 'a', objType: 'pyramid' }]))
  assert.equal(bad.ok, false)
  assert.match(bad.error, /类型不认识：pyramid/)
  assert.match(bad.error, /只支持 box、sphere/)
})

test('[2b] segments 超过 64 报「细分段数必须是 1～64 的整数」', () => {
  const r = validateScene(sceneWith([{ threeJsonId: 'a', objType: 'sphere', geometry: { widthSegments: MAX_SEGMENTS + 36 } }]))
  assert.equal(r.ok, false)
  assert.match(r.error, /细分段数必须是 1～64 的整数/)
})

test('[2c] segments 是小数也报错（必须整数）', () => {
  const r = validateScene(sceneWith([{ threeJsonId: 'a', objType: 'sphere', geometry: { widthSegments: 8.5 } }]))
  assert.equal(r.ok, false)
  assert.match(r.error, /细分段数必须是 1～64 的整数/)
})

test('[2d] 物体 ID 不能重复', () => {
  const r = validateScene(sceneWith([
    { threeJsonId: 'same', objType: 'box' },
    { threeJsonId: 'same', objType: 'sphere' },
  ]))
  assert.equal(r.ok, false)
  assert.match(r.error, /物体 ID 不能重复：same/)
})

test('[2e] 物体最多 200 个', () => {
  const list = Array.from({ length: MAX_OBJECTS + 1 }, (_, i) => ({ threeJsonId: `o${i}`, objType: 'box' }))
  const r = validateScene(sceneWith(list))
  assert.equal(r.ok, false)
  assert.match(r.error, /物体最多 200 个/)
})

test('[2f] 只有人偶能带 pose / hiddenParts', () => {
  const r = validateScene(sceneWith([{ threeJsonId: 'b', objType: 'box', pose: { hips: { x: 0, y: 0, z: 0 } } }]))
  assert.equal(r.ok, false)
  assert.match(r.error, /仅人偶支持关节姿态和部位隐藏/)
})

test('[3] 灯光：最多 16 盏、强度 0~100、颜色必须 #rrggbb', () => {
  const many = Array.from({ length: MAX_LIGHTS + 1 }, () => ({ type: 'ambient', intensity: 1 }))
  assert.match(validateScene(sceneWith([], many)).error, /灯光最多 16 盏/)

  const hot = validateScene(sceneWith([], [{ type: 'ambient', intensity: 200 }]))
  assert.equal(hot.ok, false)
  assert.match(hot.error, /强度必须在 0 到 100 之间/)

  const badColor = validateScene(sceneWith([], [{ type: 'ambient', intensity: 1, color: 'red' }]))
  assert.equal(badColor.ok, false)
  assert.match(badColor.error, /颜色要写成 #rrggbb/)
})

test('[4] 相机：fov 10~120、near 0.01~10、far 20~10000、far > near', () => {
  const fov = createEmptyScene()
  fov.sceneConfig.camera.fov = 5
  assert.match(validateScene(fov).error, /视角必须在 10 到 120 度之间/)

  const near = createEmptyScene()
  near.sceneConfig.camera.near = 0.001
  assert.match(validateScene(near).error, /近裁剪面必须在 0.01 到 10 之间/)

  const far = createEmptyScene()
  far.sceneConfig.camera.far = 5
  assert.match(validateScene(far).error, /远裁剪面必须在 20 到 10000 之间/)

  const order = createEmptyScene()
  order.sceneConfig.camera.near = 5
  order.sceneConfig.camera.far = 25
  assert.equal(validateScene(order).ok, true)
  order.sceneConfig.camera.near = 5
  order.sceneConfig.camera.far = 4
  assert.match(validateScene(order).error, /远裁剪面必须在 20 到 10000 之间|远裁剪面必须大于近裁剪面/)
})

test('[5] 机位关键帧：必须递增、最多 120 帧、时间 0~300', () => {
  const view = (z) => ({ camera: { position: { x: 0, y: 2, z }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } })
  const ok = validateCameraFrames([{ time: 0, view: view(5) }, { time: 1, view: view(6) }])
  assert.equal(ok.ok, true)
  assert.equal(ok.frames.length, 2)
  assert.equal(ok.frames[0].easing, 'linear', '没给 easing 默认 linear')

  const backwards = validateCameraFrames([{ time: 1, view: view(5) }, { time: 1, view: view(6) }])
  assert.equal(backwards.ok, false)
  assert.match(backwards.error, /镜头时间必须递增/)

  const tooMany = validateCameraFrames(Array.from({ length: MAX_CAMERA_FRAMES + 1 }, (_, i) => ({ time: i, view: view(5) })))
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.error, /运镜最多 120 帧/)

  const tooLate = validateCameraFrames([{ time: 301, view: view(5) }])
  assert.equal(tooLate.ok, false)
  assert.match(tooLate.error, /时间必须在 0 到 300 秒之间/)

  const noView = validateCameraFrames([{ time: 0 }])
  assert.equal(noView.ok, false)
  assert.match(noView.error, /缺少机位/)

  const empty = validateCameraFrames([])
  assert.equal(empty.ok, false)
  assert.match(empty.error, /至少要有一帧机位/)
})

test('[5b] easing 只认 linear / smooth / cut，别的落回 linear', () => {
  const view = { camera: { position: { x: 0, y: 2, z: 5 }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } }
  const r = validateCameraFrames([
    { time: 0, view, easing: 'smooth' },
    { time: 1, view, easing: 'cut' },
    { time: 2, view, easing: 'bogus' },
  ])
  assert.equal(r.ok, true)
  assert.equal(r.frames[0].easing, 'smooth')
  assert.equal(r.frames[1].easing, 'cut')
  assert.equal(r.frames[2].easing, 'linear')
})

test('[6] 导演方案：时长 0.2~300、镜头必须从 0 开始、不超过时长', () => {
  const view = { camera: { position: { x: 0, y: 2, z: 5 }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } }
  const base = {
    name: '测试',
    duration: 3,
    tracks: [{ objectId: 'm1', frames: [{ time: 0, rotation: { x: 0, y: 0, z: 0 } }, { time: 3, rotation: { x: 0, y: 1, z: 0 } }] }],
    cameraFrames: [{ time: 0, view }],
  }
  assert.equal(validateDirectorPlan(base).ok, true)

  const tooShort = { ...base, duration: 0.1 }
  assert.match(validateDirectorPlan(tooShort).error, /方案时长必须在 0.2 到 300 秒之间/)

  const lateCamera = { ...base, cameraFrames: [{ time: 1, view }] }
  assert.match(validateDirectorPlan(lateCamera).error, /镜头时间必须从 0 开始/)

  const beyondCamera = { ...base, cameraFrames: [{ time: 0, view }, { time: 5, view }] }
  assert.match(validateDirectorPlan(beyondCamera).error, /镜头时间必须从 0 开始，且不超过方案时长/)
})

test('[6b] 同物体同关节只能一条轨道；关节名必须认识', () => {
  const view = { camera: { position: { x: 0, y: 2, z: 5 }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } }
  const frames = [{ time: 0, rotation: { x: 0, y: 0, z: 0 } }, { time: 1, rotation: { x: 0, y: 1, z: 0 } }]
  const dup = {
    name: 'x', duration: 2,
    tracks: [
      { objectId: 'm1', joint: 'head', frames },
      { objectId: 'm1', joint: 'head', frames },
    ],
    cameraFrames: [{ time: 0, view }],
  }
  assert.match(validateDirectorPlan(dup).error, /同一物体或关节只能有一条轨道/)

  const badJoint = {
    name: 'x', duration: 2,
    tracks: [{ objectId: 'm1', joint: 'tail', frames }],
    cameraFrames: [{ time: 0, view }],
  }
  assert.match(validateDirectorPlan(badJoint).error, /关节名不认识：tail/)
})

test('[6c] 关节动画不许写 position / scale', () => {
  const view = { camera: { position: { x: 0, y: 2, z: 5 }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } }
  const plan = {
    name: 'x', duration: 2,
    tracks: [{
      objectId: 'm1', joint: 'head',
      frames: [
        { time: 0, rotation: { x: 0, y: 0, z: 0 } },
        { time: 1, rotation: { x: 0, y: 1, z: 0 }, position: { x: 0, y: 1, z: 0 } },
      ],
    }],
    cameraFrames: [{ time: 0, view }],
  }
  assert.match(validateDirectorPlan(plan).error, /关节动画仅填写 rotation/)
})

test('[6d] 关键帧必须从 0 开始、严格递增', () => {
  const view = { camera: { position: { x: 0, y: 2, z: 5 }, fov: 55, near: 0.1, far: 1000 }, controls: { target: { x: 0, y: 0, z: 0 } } }
  const make = (frames) => ({ name: 'x', duration: 5, tracks: [{ objectId: 'm1', frames }], cameraFrames: [{ time: 0, view }] })
  assert.match(validateDirectorPlan(make([{ time: 1, rotation: { x: 0, y: 0, z: 0 } }, { time: 2, rotation: { x: 0, y: 0, z: 0 } }])).error, /关键帧时间必须从 0 开始/)
  assert.match(validateDirectorPlan(make([{ time: 0, rotation: { x: 0, y: 0, z: 0 } }, { time: 0, rotation: { x: 0, y: 0, z: 0 } }])).error, /关键帧时间必须从 0 开始/)
  assert.match(validateDirectorPlan(make([{ time: 0, rotation: { x: 0, y: 0, z: 0 } }])).error, /关键帧必须是 2 到 120 个/)
})

test('[7] 坏输入不炸：null / 字符串 / 空对象都返回 ok:false', () => {
  for (const bad of [null, undefined, 'x', 42, {}, { sceneConfig: null }]) {
    const r = validateScene(bad)
    assert.equal(r.ok, false, `${String(bad)} 应该被拒`)
    assert.ok(r.error.length > 0)
  }
  assert.equal(validateDirectorPlan(null).ok, false)
  assert.equal(validateDirectorPlan('x').ok, false)
})

test('[8] normalizeScene 补全缺省：scale 缺省成 1、材质缺省成 standard + #c7a77b', () => {
  const doc = normalizeScene({
    sceneConfig: { camera: {}, controls: {}, lights: [] },
    objectList: [{ threeJsonId: 'a', objType: 'box' }],
  })
  const o = doc.objectList[0]
  assert.deepEqual(o.scale, { x: 1, y: 1, z: 1 })
  assert.equal(o.material.type, 'standard')
  assert.equal(o.material.color, '#c7a77b')
  assert.equal(o.material.opacity, 1)
  assert.equal(o.material.transparent, false)
  assert.deepEqual(o.position, { x: 0, y: 0, z: 0 })
  assert.equal(doc.sceneConfig.lights.length, 2, '没给灯就补两盏默认灯')
})

test('[9] sizeFor：短边固定 960、长边按画幅、都是偶数', () => {
  assert.deepEqual(sizeFor(16 / 9), { width: 960, height: 540 })
  assert.deepEqual(sizeFor(9 / 16), { width: 540, height: 960 })
  assert.deepEqual(sizeFor(1), { width: 960, height: 960 })
  for (const a of [16 / 9, 9 / 16, 1, 4 / 3, 21 / 9]) {
    const s = sizeFor(a)
    assert.equal(s.width % 2, 0, `${a} 宽必须是偶数`)
    assert.equal(s.height % 2, 0, `${a} 高必须是偶数`)
  }
})
