/**
 * 白模场景：搭舞台、摆物体、打灯、算阴影。
 *
 * 搬自 Toonflow 的 director3dNode/scene.ts，改动三处：
 *   1. zod 校验抽到 validate.js（纯函数，Node 里能直接测）；
 *   2. threejson 的 createJsonScene 换成这里直接拼 Scene + WebGLRenderer
 *      （我们只要九种基础几何体 + 内置人偶，不需要那层通用 JSON 渲染器）；
 *   3. getObjectByThreeJsonId 换成 runtime.objects 这张 Map。
 *
 * 渲染循环故意是"按需"的：不跑 requestAnimationFrame，谁要出帧谁自己调
 * renderFrame()。出片时逐帧推进，比让浏览器自己转圈可控得多。
 */
import {
  AmbientLight, Box3, Color, DirectionalLight, GridHelper, HemisphereLight,
  Mesh, MeshBasicMaterial, MeshLambertMaterial, MeshPhongMaterial, MeshStandardMaterial,
  PCFSoftShadowMap, PerspectiveCamera, PlaneGeometry, Scene, ShadowMaterial,
  Sphere as ThreeSphere, WebGLRenderer,
} from 'three'
import { Sky } from 'three/examples/jsm/objects/Sky.js'
import { createMannequin, applyPose } from './mannequin.js'
import { createPrimitiveMesh } from './primitive.js'
import {
  createEmptyScene, createMannequinObject, normalizeScene,
  sizeFor, validateScene, SCENE_VERSION, OBJ_TYPES, MATERIAL_TYPES,
  MAX_OBJECTS, MAX_LIGHTS, MAX_SEGMENTS,
} from './validate.js'

export {
  createEmptyScene, createMannequinObject, normalizeScene, sizeFor,
  validateScene, SCENE_VERSION, OBJ_TYPES, MATERIAL_TYPES,
  MAX_OBJECTS, MAX_LIGHTS, MAX_SEGMENTS,
}

function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function makeMaterial(spec) {
  const common = {
    color: new Color(spec.color),
    transparent: spec.transparent,
    opacity: spec.opacity,
    wireframe: spec.wireframe,
  }
  switch (spec.type) {
    case 'basic':
      return new MeshBasicMaterial(common)
    case 'phong':
      return new MeshPhongMaterial({ ...common, shininess: 30 })
    case 'lambert':
      return new MeshLambertMaterial(common)
    default:
      return new MeshStandardMaterial({ ...common, roughness: spec.roughness, metalness: spec.metalness })
  }
}

/**
 * 搭一个舞台。
 * @param {HTMLCanvasElement} canvas
 * @param {object} document 场景文档（会先过 validateScene）
 * @param {number} aspect 画幅
 * @param {object|null} lighting 灯光覆盖（导演台的灯盘）
 * @param {{gridVisible?:boolean, skyVisible?:boolean}} settings
 */
export function createStage(canvas, document, aspect = 16 / 9, lighting = null, settings = {}) {
  const checked = validateScene(document)
  if (!checked.ok) throw new Error(checked.error)
  const doc = checked.doc
  const gridVisible = settings.gridVisible !== false
  const skyVisible = settings.skyVisible !== false
  const { width, height } = sizeFor(aspect)

  const scene = new Scene()
  scene.background = new Color(doc.sceneConfig.scene.background)

  const camera = new PerspectiveCamera(doc.sceneConfig.camera.fov, aspect, doc.sceneConfig.camera.near, doc.sceneConfig.camera.far)
  camera.position.set(doc.sceneConfig.camera.position.x, doc.sceneConfig.camera.position.y, doc.sceneConfig.camera.position.z)
  camera.lookAt(doc.sceneConfig.controls.target.x, doc.sceneConfig.controls.target.y, doc.sceneConfig.controls.target.z)

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true })
  renderer.setPixelRatio(1)
  renderer.setSize(width, height, false)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap

  for (const spec of doc.sceneConfig.lights) {
    let light = null
    if (spec.type === 'directional') {
      light = new DirectionalLight(new Color(spec.color), spec.intensity)
      light.position.set(spec.position.x, spec.position.y, spec.position.z)
      light.castShadow = true
    } else if (spec.type === 'hemisphere') {
      light = new HemisphereLight(new Color(spec.color), new Color('#202024'), spec.intensity)
    } else {
      light = new AmbientLight(new Color(spec.color), spec.intensity)
    }
    scene.add(light)
  }

  // 地面阴影 + 网格：预演要看见"人站在地上"，纯黑背景看不出脚底高度
  const shadowGround = new Mesh(new PlaneGeometry(200, 200), new ShadowMaterial({ opacity: 0.35 }))
  shadowGround.rotation.x = -Math.PI / 2
  shadowGround.position.y = -0.01
  shadowGround.receiveShadow = true
  shadowGround.name = 'stage:shadow-ground'
  scene.add(shadowGround)

  const grid = new GridHelper(200, 200, 0x666670, 0x3d3d45)
  grid.name = 'stage:grid'
  grid.visible = gridVisible
  scene.add(grid)

  let sky = null
  if (skyVisible) {
    sky = new Sky()
    sky.name = 'stage:sky'
    sky.scale.setScalar(450000)
    sky.material.uniforms.sunPosition.value.set(10, 16, 12)
    // 单独压缩天空的 HDR 高亮，保留模型原有亮度
    sky.material.fragmentShader = sky.material.fragmentShader.replace(
      '#include <tonemapping_fragment>',
      'gl_FragColor.rgb = gl_FragColor.rgb / (gl_FragColor.rgb + vec3(2.0));',
    )
    sky.material.needsUpdate = true
    scene.add(sky)
  }

  const runtime = { scene, camera, renderer, sky, grid, shadowGround, sun: null, objects: new Map(), width, height, aspect, disposed: false }

  for (const object of doc.objectList) {
    const material = makeMaterial(object.material)
    let node = null
    if (object.objType === 'mannequin') {
      node = createMannequin(object.threeJsonId, object.material.color, object.hiddenParts)
      if (object.pose) applyPose(node, object.pose)
      const appearance = {
        roughness: object.material.roughness,
        metalness: object.material.metalness,
        opacity: object.material.opacity,
        transparent: object.material.transparent,
        wireframe: object.material.wireframe,
      }
      node.traverse((part) => {
        if (part.isMesh) Object.assign(part.material, appearance)
      })
    } else {
      node = createPrimitiveMesh(object.objType, object.geometry, material)
      if (!node) throw new Error(`物体 ${object.threeJsonId} 的类型造不出来：${object.objType}`)
      node.name = `object:${object.threeJsonId}`
    }
    node.position.set(object.position.x, object.position.y, object.position.z)
    node.rotation.set(object.rotation.x, object.rotation.y, object.rotation.z)
    node.scale.set(object.scale.x, object.scale.y, object.scale.z)
    node.userData.threeJsonId = object.threeJsonId
    node.userData.objType = object.objType
    node.userData.objJson = object
    node.traverse((part) => {
      if (part.isMesh) {
        part.castShadow = true
        part.receiveShadow = true
      }
    })
    scene.add(node)
    runtime.objects.set(object.threeJsonId, node)
  }

  applyLighting(runtime, lighting || getSceneLighting(doc))
  applySceneSettings(runtime, { gridVisible, skyVisible })
  updateSunShadow(runtime)
  return runtime
}

export function applySceneSettings(runtime, settings = {}) {
  if (!runtime) return
  if (runtime.grid) runtime.grid.visible = settings.gridVisible !== false
  if (runtime.sky) runtime.sky.visible = settings.skyVisible !== false
}

/** 从文档里读出灯光盘的位置。 */
export function getSceneLighting(document) {
  const lights = document?.sceneConfig?.lights || []
  const main = lights.find((l) => l.type === 'directional')
  const ambient = lights.find((l) => l.type === 'ambient' || l.type === 'hemisphere')
  const dir = main ? main.position : { x: 10, y: 16, z: 12 }
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1
  const normalized = { x: dir.x / len, y: dir.y / len, z: dir.z / len }
  return {
    globalEnabled: true,
    globalIntensity: ambient ? ambient.intensity : 0.8,
    sunEnabled: Boolean(main),
    azimuth: (Math.atan2(normalized.x, normalized.z) * 180 / Math.PI + 360) % 360,
    elevation: Math.asin(Math.max(-1, Math.min(1, normalized.y))) * 180 / Math.PI,
    color: main ? main.color : '#ffffff',
    intensity: main ? main.intensity : 2,
  }
}

export function applyLighting(runtime, lighting) {
  if (!runtime || !lighting) return
  runtime.scene.traverse((node) => {
    if (node.isAmbientLight || node.isHemisphereLight) {
      node.visible = lighting.globalEnabled !== false
      node.intensity = num(lighting.globalIntensity, 0.8)
    }
  })
  let main = runtime.sun
  if (!main) {
    runtime.scene.traverse((node) => {
      if (!main && node.isDirectionalLight) main = node
    })
  }
  if (!main) {
    main = new DirectionalLight(new Color('#ffffff'), 2)
    main.castShadow = true
    runtime.scene.add(main)
  }
  runtime.sun = main
  main.visible = lighting.sunEnabled !== false
  main.color = new Color(lighting.color || '#ffffff')
  main.intensity = num(lighting.intensity, 2)
  main.shadow.mapSize.set(2048, 2048)
  main.shadow.normalBias = 0.04
  main.shadow.bias = -0.0001
  const azimuth = num(lighting.azimuth, 45) * Math.PI / 180
  const elevation = Math.max(-1, Math.min(1, Math.sin(num(lighting.elevation, 45) * Math.PI / 180)))
  const horizontal = Math.sqrt(Math.max(0, 1 - elevation * elevation))
  const distance = main.position.distanceTo(main.target.position) || 20
  main.position.set(
    Math.sin(azimuth) * horizontal * distance,
    elevation * distance,
    Math.cos(azimuth) * horizontal * distance,
  )
}

/** 阴影相机跟着场景包围球走：物体挪远了阴影还在。 */
export function updateSunShadow(runtime) {
  const sun = runtime?.sun
  if (!sun) return
  const bounds = new Box3()
  let any = false
  runtime.scene.traverse((node) => {
    if (!node.isMesh) return
    if (node.material?.isShadowMaterial) return
    bounds.expandByObject(node)
    any = true
  })
  if (!any) return
  const sphere = new ThreeSphere()
  bounds.getBoundingSphere(sphere)
  const radius = Math.max(5, sphere.radius * 1.5)
  const direction = sun.position.clone().sub(sun.target.position).normalize()
  sun.target.position.copy(sphere.center)
  sun.position.copy(sphere.center).addScaledVector(direction, radius * 2)
  const cam = sun.shadow.camera
  cam.left = -radius
  cam.right = radius
  cam.top = radius
  cam.bottom = -radius
  cam.near = 0.1
  cam.far = radius * 4
  cam.updateProjectionMatrix()
  sun.target.updateMatrixWorld()
}

/** 当前相机取景，存成关键帧。 */
export function captureCamera(runtime) {
  const c = runtime.camera
  return {
    camera: {
      position: { x: c.position.x, y: c.position.y, z: c.position.z },
      fov: c.fov,
      near: c.near,
      far: c.far,
    },
    controls: { target: { x: 0, y: 0, z: 0 } },
  }
}

/** 出一张 JPEG 预览（data URL）。只用于导演台里"看一眼"，不是成片。 */
export function capturePreview(runtime, quality = 0.85) {
  runtime.renderer.render(runtime.scene, runtime.camera)
  const url = runtime.renderer.domElement.toDataURL('image/jpeg', quality)
  if (!url.startsWith('data:image/jpeg;base64,')) throw new Error('镜头截图失败')
  return url
}

/** 渲一帧到画布上（不读像素，出片循环用）。 */
export function renderFrame(runtime) {
  runtime.renderer.render(runtime.scene, runtime.camera)
}

export function disposeStage(runtime) {
  if (!runtime || runtime.disposed) return
  runtime.disposed = true
  runtime.scene.traverse((node) => {
    if (node.isMesh || node.isLine) {
      node.geometry?.dispose?.()
      const m = node.material
      if (Array.isArray(m)) m.forEach((x) => x?.dispose?.())
      else m?.dispose?.()
    }
  })
  runtime.sky?.geometry?.dispose?.()
  runtime.sky?.material?.dispose?.()
  runtime.renderer.dispose()
  // 这里**不能** forceContextLoss()：同一张 canvas 上重搭场景（boot 先搭空台、
  // 紧接着按分镜再搭一次）会走 dispose → new WebGLRenderer(canvas) 这条路，
  // context 一旦被强制丢掉，同一张 canvas 拿不回来，createStage 抛错被上层吞掉，
  // 表现就是「铺好了 5 个人偶，界面还写 0 个物体」。只 dispose 不丢 context，
  // 同一张 canvas 反复 getContext 拿到的是同一个，也不会堆 context。
  runtime.objects.clear()
}
