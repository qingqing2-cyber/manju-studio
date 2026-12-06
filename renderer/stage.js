/**
 * 白模预演台。
 *
 * 页面只做三件事：把场景摆出来、把机位调好、把方案出成片。
 * 3D 全在 renderer/vendor/stage.bundle.js 里（three + 我们自己的 core/stage/*），
 * 这个文件只管交互和跟主进程说话。
 *
 * 零网络：不 fetch、不 WebSocket、不引 CDN。所有落盘都走 window.manju。
 */
import {
  createStage, disposeStage, renderFrame, captureCamera, capturePreview,
  updateSunShadow, applyLighting, getSceneLighting, sizeFor,
} from './vendor/stage.bundle.js'
import { renderImage, renderVideo } from './vendor/stage.bundle.js'
import { askConfirmUi } from './confirm-ui.js'
import { createEmptyScene, createMannequinObject, validateDirectorPlan, validateScene } from './vendor/stage.bundle.js'

const $ = (sel) => document.querySelector(sel)
const api = window.manju || {}

const params = new URLSearchParams(location.search)
const projectId = params.get('project') || ''
/** 从主界面带过来的章节：预演台按这一章的镜头摆台子。 */
const chapterId = params.get('chapter') || ''

const state = {
  stage: null,
  runtime: null,
  aspect: 16 / 9,
  /** 轨道相机：绕着 target 转 */
  orbit: { target: { x: 0, y: 1, z: 0 }, distance: 6, azimuth: 35, elevation: 18 },
  selection: '',
  busy: false,
  saveTimer: null,
  keys: new Set(),
  /** 这一章的分镜铺台结果，只用来显示说明文字 */
  chapterStats: null,
}

function toast(text, ms = 2600) {
  const el = $('#st-toast')
  if (!el) return
  el.textContent = String(text || '')
  el.hidden = !text
  if (state.toastTimer) clearTimeout(state.toastTimer)
  if (text) state.toastTimer = setTimeout(() => { el.hidden = true }, ms)
}

function aspectNumber(text) {
  const [w, h] = String(text || '16:9').split(':').map(Number)
  return (w > 0 && h > 0) ? w / h : 16 / 9
}

// ── 存盘 ──────────────────────────────────────────────────────────────

function scheduleSave() {
  if (state.saveTimer) clearTimeout(state.saveTimer)
  state.saveTimer = setTimeout(() => { flushSave() }, 500)
}

async function flushSave() {
  state.saveTimer = null
  if (!state.stage || !projectId) return
  try {
    await api.stageSave(projectId, state.stage)
    setState('已存')
  } catch (error) {
    setState('存盘失败')
    toast(`存盘失败：${error?.message || error}`)
  }
}

function setState(text) {
  const el = $('#st-state')
  if (el) el.textContent = text
}

// ── 相机 ──────────────────────────────────────────────────────────────

/** 把 orbit 状态写进 runtime.camera。 */
function syncCamera() {
  const rt = state.runtime
  if (!rt) return
  const o = state.orbit
  const az = o.azimuth * Math.PI / 180
  const el = Math.max(-85, Math.min(85, o.elevation)) * Math.PI / 180
  const horizontal = Math.cos(el) * o.distance
  rt.camera.position.set(
    o.target.x + Math.sin(az) * horizontal,
    o.target.y + Math.sin(el) * o.distance,
    o.target.z + Math.cos(az) * horizontal,
  )
  rt.camera.lookAt(o.target.x, o.target.y, o.target.z)
  rt.camera.updateProjectionMatrix()
}

/** 从当前相机反推 orbit，这样"记录取景"之后再拖不会跳。 */
function adoptCamera() {
  const rt = state.runtime
  if (!rt) return
  const c = rt.camera
  const dx = c.position.x - state.orbit.target.x
  const dy = c.position.y - state.orbit.target.y
  const dz = c.position.z - state.orbit.target.z
  const distance = Math.hypot(dx, dy, dz) || 6
  state.orbit.distance = distance
  state.orbit.elevation = Math.asin(Math.max(-1, Math.min(1, dy / distance))) * 180 / Math.PI
  state.orbit.azimuth = Math.atan2(dx, dz) * 180 / Math.PI
}

function draw() {
  if (!state.runtime) return
  renderFrame(state.runtime)
}

/**
 * 让画布铺满中间那块地方。
 *
 * 以前 rebuildStage() 直接把 sizeFor() 算出来的设计尺寸（16:9 就是 960×540）
 * 写进 canvas 的 CSS 宽高 —— 窗口开到 1900 宽，画面还是中间一小块 960，四周
 * 全是黑底，用户第一反应就是「这也太小了」。
 *
 * 设计尺寸继续管比例（画幅不能变），显示尺寸交给容器：等比放到容器能容下的
 * 最大，同时把渲染缓冲一起放大（乘 devicePixelRatio，上限 2），不然 CSS 拉伸
 * 出来的是一张糊图。
 *
 * 注意：这里改的是预演台自己的 renderer，出片走 core/stage/renderMedia.js 里
 * 另建的一套 runtime，不受影响，成片分辨率仍是设计尺寸。
 */
function fitStageToBox() {
  const canvas = $('#st-canvas')
  const rt = state.runtime
  if (!canvas || !rt) return
  const box = canvas.parentElement
  if (!box) return
  const rect = box.getBoundingClientRect()
  if (!rect.width || !rect.height) return

  const design = sizeFor(state.aspect)
  const ratio = design.width / design.height
  // 先按宽度铺满，再看高度够不够 —— 取两者能容下的那个
  let w = rect.width
  let h = w / ratio
  if (h > rect.height) {
    h = rect.height
    w = h * ratio
  }
  const cssW = Math.max(1, Math.floor(w))
  const cssH = Math.max(1, Math.floor(h))
  canvas.style.width = `${cssW}px`
  canvas.style.height = `${cssH}px`

  const dpr = Math.min(2, window.devicePixelRatio || 1)
  rt.renderer.setPixelRatio(dpr)
  rt.renderer.setSize(cssW, cssH, false)
  // 宽高变了相机的 aspect 没变（画幅是用户选的），只要重新渲一帧
  rt.width = Math.round(cssW * dpr)
  rt.height = Math.round(cssH * dpr)
}

// ── 舞台 ──────────────────────────────────────────────────────────────

function rebuildStage() {
  const canvas = $('#st-canvas')
  if (!canvas || !state.stage) return
  if (state.runtime) {
    disposeStage(state.runtime)
    state.runtime = null
  }
  const settings = state.stage.settings || { gridVisible: true, skyVisible: true }
  const lighting = state.stage.lighting || null
  try {
    state.runtime = createStage(canvas, state.stage.scene, state.aspect, lighting, settings)
  } catch (error) {
    // 搭场景失败以前只 toast 一下，看不见也没法排查；顺手写进状态栏与 console，
    // 出问题至少能在窗口里看到一句真话。`__stageErr` 留给自动验收脚本读 ——
    // 状态栏随后会被 flushSave 的「已存」盖掉，只有这里留得住。
    const msg = `搭场景失败：${error?.message || error}`
    window.__stageErr = msg
    console.error('[stage] rebuildStage', error)
    setState(msg)
    toast(msg, 6000)
    return
  }
  // 画布尺寸：设计分辨率（960×540 之类）只用来定比例，显示时撑满中间的容器。
  // 以前这里直接写 `width px`，窗口放大到 1900 宽，画面还是中间 960 一小块，四周全黑。
  const { width, height } = sizeFor(state.aspect)
  fitStageToBox()
  const stat = $('#st-stat')
  if (stat) stat.textContent = `${width}×${height} · ${(state.stage.scene.objectList || []).length} 个物体`
  syncCamera()
  draw()
  renderList()
  renderInspect()
  renderFrames()
}

// ── 列表 / 检视 / 关键帧 ──────────────────────────────────────────────

const TYPE_LABEL = {
  mannequin: '人偶', box: '立方', sphere: '球', cylinder: '圆柱', cone: '圆锥',
  ring: '圆环面', torus: '甜甜圈', capsule: '胶囊', plane: '平面',
}

function renderList() {
  const box = $('#st-list')
  if (!box || !state.stage) return
  const list = state.stage.scene.objectList || []
  box.innerHTML = ''
  if (!list.length) {
    const empty = document.createElement('div')
    empty.className = 'st-empty'
    empty.textContent = '还没有东西。先加个人偶。'
    box.append(empty)
    return
  }
  for (const obj of list) {
    const row = document.createElement('div')
    row.className = `st-item${state.selection === obj.threeJsonId ? ' on' : ''}`
    row.dataset.id = obj.threeJsonId
    const id = document.createElement('span')
    id.className = 'st-item-id'
    id.textContent = obj.threeJsonId
    const name = document.createElement('span')
    name.textContent = obj.name || TYPE_LABEL[obj.objType] || obj.objType
    const tag = document.createElement('span')
    tag.className = 'st-item-tag'
    tag.textContent = TYPE_LABEL[obj.objType] || obj.objType
    row.append(id, name, tag)
    row.onclick = () => {
      state.selection = obj.threeJsonId
      state.stage.selection = obj.threeJsonId
      scheduleSave()
      renderList()
      renderInspect()
    }
    box.append(row)
  }
}

function kv(label, value) {
  const row = document.createElement('div')
  row.className = 'st-kv'
  const k = document.createElement('span')
  k.textContent = label
  const v = document.createElement('b')
  v.textContent = String(value)
  row.append(k, v)
  return row
}

function renderInspect() {
  const box = $('#st-inspect')
  if (!box || !state.stage) return
  box.innerHTML = ''
  const id = state.selection
  const obj = (state.stage.scene.objectList || []).find((o) => o.threeJsonId === id)
  if (!obj) {
    const empty = document.createElement('div')
    empty.className = 'st-empty'
    empty.textContent = '点左边列表里的东西。'
    box.append(empty)
    return
  }
  box.append(kv('编号', obj.threeJsonId))
  box.append(kv('类型', TYPE_LABEL[obj.objType] || obj.objType))
  box.append(kv('位置', `${obj.position.x.toFixed(2)}, ${obj.position.y.toFixed(2)}, ${obj.position.z.toFixed(2)}`))
  box.append(kv('朝向', `${(obj.rotation.x * 180 / Math.PI).toFixed(0)}°, ${(obj.rotation.y * 180 / Math.PI).toFixed(0)}°, ${(obj.rotation.z * 180 / Math.PI).toFixed(0)}°`))
  box.append(kv('颜色', obj.material?.color || '—'))
  const del = document.createElement('button')
  del.className = 'btn ghost mini'
  del.textContent = '删掉它'
  del.onclick = () => removeObject(obj.threeJsonId)
  box.append(del)
}

function renderFrames() {
  const box = $('#st-frames')
  if (!box || !state.stage) return
  box.innerHTML = ''
  const frames = state.stage.plan?.cameraFrames || []
  if (!frames.length) {
    const empty = document.createElement('div')
    empty.className = 'st-empty'
    empty.textContent = '还没有关键帧。'
    box.append(empty)
    return
  }
  frames.forEach((f, i) => {
    const row = document.createElement('div')
    row.className = 'st-item'
    const idx = document.createElement('span')
    idx.className = 'st-item-id'
    idx.textContent = `#${i + 1}`
    const t = document.createElement('span')
    t.textContent = `${Number(f.time).toFixed(2)} 秒`
    const tag = document.createElement('span')
    tag.className = 'st-item-tag'
    tag.textContent = f.easing || 'linear'
    row.append(idx, t, tag)
    row.onclick = () => {
      // 点关键帧 = 把相机搬过去看一眼
      const cam = f.view?.camera
      if (!cam) return
      state.orbit.target = { ...(f.view.controls?.target || { x: 0, y: 0, z: 0 }) }
      const rt = state.runtime
      if (rt) {
        rt.camera.position.set(cam.position.x, cam.position.y, cam.position.z)
        rt.camera.lookAt(state.orbit.target.x, state.orbit.target.y, state.orbit.target.z)
        rt.camera.updateProjectionMatrix()
        adoptCamera()
        draw()
      }
      toast(`跳到第 ${i + 1} 帧的机位`)
    }
    box.append(row)
  })
}

// ── 动作 ──────────────────────────────────────────────────────────────

function addObject(objType) {
  if (!state.stage) return
  const scene = state.stage.scene
  const used = new Set((scene.objectList || []).map((o) => o.threeJsonId))
  let id = ''
  for (let i = 1; i <= 220; i++) {
    if (!used.has(`obj${i}`)) { id = `obj${i}`; break }
  }
  if (!id) { toast('场景里的物体太多了。'); return }
  const pos = { x: Math.round(state.orbit.target.x * 100) / 100, y: 0, z: Math.round(state.orbit.target.z * 100) / 100 }
  if (objType === 'mannequin') {
    scene.objectList.push({ ...createMannequinObject(id), position: pos })
  } else {
    scene.objectList.push({
      threeJsonId: id,
      name: TYPE_LABEL[objType] || objType,
      objType,
      geometry: objType === 'plane' ? { width: 4, height: 4 } : {},
      position: pos,
      rotation: objType === 'plane' ? { x: -Math.PI / 2, y: 0, z: 0 } : { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      material: { type: 'standard', color: '#9a8c7e', roughness: 0.8 },
    })
  }
  const checked = validateScene(scene)
  if (!checked.ok) {
    scene.objectList.pop()
    toast(checked.error)
    return
  }
  state.stage.scene = checked.doc
  state.selection = id
  state.stage.selection = id
  scheduleSave()
  rebuildStage()
  toast(`加了一个${TYPE_LABEL[objType] || objType}（${id}）`)
}

function removeObject(id) {
  if (!state.stage) return
  const before = state.stage.scene.objectList.length
  state.stage.scene.objectList = state.stage.scene.objectList.filter((o) => o.threeJsonId !== id)
  if (state.stage.scene.objectList.length === before) return
  if (state.selection === id) state.selection = ''
  state.stage.selection = state.selection
  scheduleSave()
  rebuildStage()
  toast(`删掉了 ${id}`)
}

function addCameraFrame() {
  if (!state.stage) return
  const view = captureCamera(state.runtime)
  const frames = state.stage.plan.cameraFrames || []
  const last = frames.length ? Number(frames[frames.length - 1].time) : -1
  const duration = Number(state.stage.plan.duration) || 3
  // 新帧时间 = 上一帧 + 一秒，夹在时长内；时间必须严格递增，塞不进去就报错
  const time = Math.min(duration, Math.max(0, last + 1))
  if (frames.length && time <= last) {
    toast(`时长只剩到 ${duration} 秒，加不了新关键帧了。把时长调长一点。`)
    return
  }
  frames.push({ time, view, easing: 'smooth' })
  state.stage.plan.cameraFrames = frames
  const checked = validateDirectorPlan(state.stage.plan)
  if (!checked.ok) {
    frames.pop()
    toast(checked.error)
    return
  }
  state.stage.plan = checked.plan
  scheduleSave()
  renderFrames()
  toast(`加了第 ${frames.length} 个关键帧（${time.toFixed(2)} 秒）`)
}

function setDuration(value) {
  if (!state.stage) return
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0.2 || n > 300) { toast('时长必须在 0.2 到 300 秒之间。'); return }
  const plan = { ...state.stage.plan, duration: n }
  // 关键帧不能超出时长
  plan.cameraFrames = (plan.cameraFrames || []).filter((f) => Number(f.time) <= n)
  if (!plan.cameraFrames.length) {
    plan.cameraFrames = [{ time: 0, view: captureCamera(state.runtime), easing: 'linear' }]
  }
  plan.tracks = (plan.tracks || []).map((t) => ({
    ...t,
    frames: (t.frames || []).filter((f) => Number(f.time) <= n),
  })).filter((t) => t.frames.length >= 2)
  const checked = validateDirectorPlan(plan)
  if (!checked.ok) { toast(checked.error); return }
  state.stage.plan = checked.plan
  scheduleSave()
  renderFrames()
}

function applyLightingFromInputs() {
  if (!state.stage) return
  const lighting = {
    globalEnabled: true,
    globalIntensity: Number($('#st-ambient').value) || 0,
    sunEnabled: true,
    azimuth: Number($('#st-azimuth').value) || 0,
    elevation: Number($('#st-elevation').value) || 0,
    color: '#ffffff',
    intensity: Number($('#st-sun').value) || 0,
  }
  state.stage.lighting = lighting
  if (state.runtime) {
    applyLighting(state.runtime, lighting)
    updateSunShadow(state.runtime)
    draw()
  }
  scheduleSave()
}

// ── 按这一章的分镜铺台子 ──────────────────────────────────────────────

/**
 * 读这一章的分镜，铺一台白模上去。
 *
 * 换掉的是「场景 + 方案」，灯光和画幅留着 —— 那是你调过的，跟分镜无关。
 * `confirmReplace` 为真时，台子上已经有东西会先问一句，免得辛苦摆的被一键冲掉。
 */
async function layoutFromChapter({ silent = false, confirmReplace = false } = {}) {
  if (!projectId || !chapterId) {
    if (!silent) toast('这个窗口没带章节，铺不了。从主界面的「白模预演」按钮进来。')
    return false
  }
  if (state.busy) { if (!silent) toast('正在忙，等这一下过去。'); return false }
  if (confirmReplace && (state.stage?.scene?.objectList || []).length) {
    const ok = await askConfirmUi({
      title: '台子上已经有东西了',
      body: '按分镜重摆会把它们全换掉（灯光和画幅留着）。',
      okText: '按分镜重摆',
    })
    if (!ok) return false
  }
  state.busy = true
  setState('按分镜铺台子…')
  try {
    const r = await api.stageFromChapter(projectId, chapterId, {})
    if (!r?.ok) throw new Error(r?.error || '铺台子失败')
    const d = r.data || {}
    const next = {
      ...(state.stage || {}),
      scene: d.scene,
      plan: d.plan,
      selection: '',
      aspect: state.stage?.aspect || '16:9',
      settings: state.stage?.settings || { gridVisible: true, skyVisible: true },
      lighting: state.stage?.lighting || null,
    }
    state.stage = next
    state.selection = ''
    state.chapterStats = d.stats || null
    // 时长跟着方案走，别让它停在 3 秒把机位截断
    const durEl = $('#st-duration')
    if (durEl) durEl.value = String(next.plan?.duration ?? 3)
    renderChapterNote()
    rebuildStage()
    await flushSave()
    if (!silent) {
      const st = d.stats || {}
      toast(`铺好了：${st.shots || 0} 镜 / ${st.objects || 0} 个人偶 / ${st.frames || 0} 个机位 · ${(st.seconds || 0).toFixed(1)} 秒`)
    }
    return true
  } catch (error) {
    setState('铺台子失败')
    toast(`铺台子失败：${error?.message || error}`, 6000)
    return false
  } finally {
    state.busy = false
    if (state.stage) setState('已存')
  }
}

function renderChapterNote() {
  const box = $('#st-from-chapter-note')
  if (!box) return
  const st = state.chapterStats
  if (!st) {
    box.textContent = chapterId
      ? '还没铺。点上面那颗按钮，用这一章的分镜先搭一版。'
      : '这个窗口没带章节。从主界面的「白模预演」按钮进来，才会按章铺。'
    return
  }
  const bits = [`${st.chapterName || st.chapterId}：${st.shots} 镜`]
  bits.push(`${st.objects} 个人偶`)
  bits.push(`${st.frames} 个机位`)
  bits.push(`${Number(st.seconds || 0).toFixed(1)} 秒`)
  if (st.skipped > 0) bits.push(`另有 ${st.skipped} 镜没铺（超出机位上限或时长）`)
  box.textContent = bits.join(' · ')
}

// ── 出片 ──────────────────────────────────────────────────────────────

function progress(pct, text) {
  const box = $('#st-progress')
  const fill = $('#st-progress-fill')
  const label = $('#st-progress-text')
  if (!box || !fill || !label) return
  box.hidden = false
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`
  label.textContent = text
}

function hideProgress() {
  const box = $('#st-progress')
  if (box) box.hidden = true
}

async function captureShot() {
  if (state.busy || !state.runtime) return
  state.busy = true
  try {
    setState('正在拍…')
    const dataUrl = capturePreview(state.runtime, 0.92)
    const r = await api.stageShot(projectId, { dataUrl, name: `stage-${Date.now()}` })
    if (!r?.ok) throw new Error(r?.error || '存图失败')
    setState('已拍')
    toast(`拍好了：${r.data.file || r.data.name || '已存进项目'}`)
  } catch (error) {
    setState('拍照失败')
    toast(`拍照失败：${error?.message || error}`)
  } finally {
    state.busy = false
  }
}

async function exportVideo() {
  if (state.busy || !state.stage) return
  state.busy = true
  const exportBtn = $('#st-export')
  if (exportBtn) exportBtn.disabled = true
  try {
    setState('正在出片…')
    progress(0, '准备编码…')
    // 先存一次，保证出片用的就是盘上这份
    await flushSave()
    const r = await renderVideo(state.stage.scene, state.stage.plan, state.aspect, {
      lighting: state.stage.lighting,
      settings: state.stage.settings,
      onProgress: (pct, info) => {
        progress(pct, `编码中 ${pct}%（第 ${info?.frame || 0}/${info?.frames || 0} 帧）`)
      },
    })
    progress(100, '正在存文件…')
    const base64 = await blobToBase64(r.blob)
    const saved = await api.stageEncode(projectId, {
      base64,
      name: `stage-${Date.now()}.mp4`,
      width: r.width,
      height: r.height,
      frames: r.frames,
      fps: r.fps,
      ms: r.ms,
    })
    if (!saved?.ok) throw new Error(saved?.error || '存视频失败')
    setState(`已出片 · ${(r.ms / 1000).toFixed(1)} 秒`)
    toast(`出好了：${r.frames} 帧 / ${(r.ms / 1000).toFixed(1)} 秒。逐帧编码，不是录屏。`, 4200)
  } catch (error) {
    setState('出片失败')
    toast(`出片失败：${error?.message || error}`, 5200)
  } finally {
    state.busy = false
    if (exportBtn) exportBtn.disabled = false
    hideProgress()
  }
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

// ── 交互 ──────────────────────────────────────────────────────────────

function bindCanvas() {
  const canvas = $('#st-canvas')
  if (!canvas) return
  let drag = null

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    // 右键：记录当前取景（存进方案里第一帧，或者加一个新关键帧）
    const frames = state.stage?.plan?.cameraFrames || []
    if (!frames.length) {
      frames.push({ time: 0, view: captureCamera(state.runtime), easing: 'linear' })
      state.stage.plan.cameraFrames = frames
      scheduleSave()
      renderFrames()
      toast('记下了第一帧机位')
    } else {
      addCameraFrame()
    }
  })

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    drag = { x: e.clientX, y: e.clientY, azimuth: state.orbit.azimuth, elevation: state.orbit.elevation }
    canvas.focus()
  })

  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    state.orbit.azimuth = drag.azimuth - dx * 0.4
    state.orbit.elevation = Math.max(-85, Math.min(85, drag.elevation + dy * 0.3))
    syncCamera()
    draw()
  })

  const end = (e) => {
    if (!drag) return
    drag = null
    try { canvas.releasePointerCapture(e.pointerId) } catch { /* 已经放了 */ }
  }
  canvas.addEventListener('pointerup', end)
  canvas.addEventListener('pointercancel', end)

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    const factor = e.deltaY > 0 ? 1.12 : 1 / 1.12
    state.orbit.distance = Math.max(0.6, Math.min(120, state.orbit.distance * factor))
    syncCamera()
    draw()
  }, { passive: false })

  canvas.setAttribute('tabindex', '0')
}

/**
 * 窗口/侧栏变宽变窄时把画面重新铺满。
 *
 * 侧栏是能拖宽的（st-left / st-right），窗口也能拉伸，只靠 rebuildStage 那一次
 * 定尺寸的话，拖完侧栏画面就留一条黑边。这里只重算显示尺寸、再渲一帧，
 * 不动场景内容，所以随便拖不会丢东西。
 */
function bindStageResize() {
  let timer = null
  const run = () => {
    fitStageToBox()
    draw()
  }
  const refit = () => {
    window.__stageRefitN = (window.__stageRefitN || 0) + 1
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      run()
    }, 80)
  }
  // 验收脚本用：不经过事件，直接按当前容器重算一次，用来区分
  // 「函数算错」和「监听没绑上/没触发」这两种完全不同的毛病。
  window.__stageFitNow = run
  window.addEventListener('resize', refit)
  // 侧栏宽度变化不会触发 window.resize，得自己盯容器尺寸
  const box = $('#st-canvas')?.parentElement
  if (box && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(refit)
    ro.observe(box)
    state.stageRO = ro
  }
}

function bindKeys() {
  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return
    const key = e.key.toLowerCase()
    if (!['w', 'a', 's', 'd', ' ', 'shift'].includes(key)) return
    e.preventDefault()
    state.keys.add(key)
    stepKeys()
  })
  window.addEventListener('keyup', (e) => {
    state.keys.delete(e.key.toLowerCase())
  })
}

function stepKeys() {
  if (!state.keys.size || !state.runtime) return
  const step = Math.max(0.1, state.orbit.distance * 0.04)
  const az = state.orbit.azimuth * Math.PI / 180
  const forward = { x: Math.sin(az), z: Math.cos(az) }
  const right = { x: Math.cos(az), z: -Math.sin(az) }
  const t = state.orbit.target
  if (state.keys.has('w')) { t.x += forward.x * step; t.z += forward.z * step }
  if (state.keys.has('s')) { t.x -= forward.x * step; t.z -= forward.z * step }
  if (state.keys.has('a')) { t.x -= right.x * step; t.z -= right.z * step }
  if (state.keys.has('d')) { t.x += right.x * step; t.z += right.z * step }
  if (state.keys.has(' ')) t.y += step
  if (state.keys.has('shift')) t.y -= step
  syncCamera()
  draw()
}

function bindUI() {
  for (const btn of document.querySelectorAll('[data-add]')) {
    btn.onclick = () => addObject(btn.dataset.add)
  }
  $('#st-grid').onchange = (e) => {
    if (!state.stage) return
    state.stage.settings.gridVisible = e.target.checked
    if (state.runtime?.grid) state.runtime.grid.visible = e.target.checked
    draw()
    scheduleSave()
  }
  $('#st-sky').onchange = (e) => {
    if (!state.stage) return
    state.stage.settings.skyVisible = e.target.checked
    rebuildStage()
    scheduleSave()
  }
  $('#st-addframe').onclick = () => addCameraFrame()
  const fromCh = $('#st-from-chapter')
  if (fromCh) fromCh.onclick = () => layoutFromChapter({ confirmReplace: true })
  $('#st-duration').onchange = (e) => setDuration(e.target.value)
  $('#st-aspect').onchange = (e) => {
    if (!state.stage) return
    state.stage.aspect = e.target.value
    state.aspect = aspectNumber(e.target.value)
    scheduleSave()
    rebuildStage()
  }
  for (const id of ['#st-azimuth', '#st-elevation', '#st-sun', '#st-ambient']) {
    const el = $(id)
    if (el) el.onchange = () => applyLightingFromInputs()
  }
  $('#st-shot').onclick = () => captureShot()
  $('#st-export').onclick = () => exportVideo()
  $('#st-close').onclick = async () => {
    await flushSave()
    window.close()
  }
}

function initTheme() {
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

// ── 启动 ──────────────────────────────────────────────────────────────

async function boot() {
  initTheme()
  if (!projectId) {
    // 2026-12-06 审计：与 canvas.js 同一个毛病 —— 没有项目就早退，而「关闭」
    // 按钮的绑定在 bindUI() 里，用户只能 Alt+F4。这一条分支上单独接一次。
    $('#st-close')?.addEventListener('click', () => window.close())
    const sub = $('#st-sub')
    if (sub) sub.textContent = '没带项目 id，预演台开不了'
    toast('没带项目 id，预演台开不了；关掉这个窗口回主界面打开一个项目', 5200)
    return
  }
  try {
    const r = await api.stageLoad(projectId)
    if (!r?.ok) throw new Error(r?.error || '读预演台失败')
    const data = r.data || {}
    state.stage = data.stage || { scene: createEmptyScene(), plan: { name: '预演', duration: 3, tracks: [], cameraFrames: [] }, settings: { gridVisible: true, skyVisible: true }, lighting: null }
    state.aspect = aspectNumber(state.stage.aspect)
    state.selection = state.stage.selection || ''

    const nameEl = $('#st-name')
    if (nameEl) nameEl.textContent = data.title ? `白模预演台 · ${data.title}` : '白模预演台'
    const subEl = $('#st-sub')
    if (subEl) subEl.textContent = data.existed ? '接着上次的摆' : '新开的台子'
    if (data.broken) toast(data.error || 'stage.json 坏了，已换成空台子。', 5200)

    const durEl = $('#st-duration')
    if (durEl) durEl.value = String(state.stage.plan?.duration ?? 3)
    const aspEl = $('#st-aspect')
    if (aspEl) aspEl.value = state.stage.aspect || '16:9'
    const gridEl = $('#st-grid')
    if (gridEl) gridEl.checked = state.stage.settings?.gridVisible !== false
    const skyEl = $('#st-sky')
    if (skyEl) skyEl.checked = state.stage.settings?.skyVisible !== false

    const lighting = state.stage.lighting || getSceneLighting(state.stage.scene)
    if ($('#st-azimuth')) $('#st-azimuth').value = String(Math.round(lighting.azimuth ?? 45))
    if ($('#st-elevation')) $('#st-elevation').value = String(Math.round(lighting.elevation ?? 45))
    if ($('#st-sun')) $('#st-sun').value = String(lighting.intensity ?? 2)
    if ($('#st-ambient')) $('#st-ambient').value = String(lighting.globalIntensity ?? 0.8)

    bindUI()
    bindCanvas()
    bindKeys()
    bindStageResize()
    rebuildStage()
    setState('本地 · 零余额')

    // 新开的台子（stage.json 还没有）又带了章节：直接按这一章的分镜铺上去，
    // 省得用户进来看到一片空，还得自己找人偶和机位。
    renderChapterNote()
    if (!data.existed && chapterId) {
      await layoutFromChapter({ silent: true })
    } else if (chapterId) {
      // 老台子不自动冲掉，但先把这一章有几镜写在旁边，方便决定要不要重摆
      try {
        const r = await api.stageFromChapter(projectId, chapterId, {})
        if (r?.ok) { state.chapterStats = r.data?.stats || null; renderChapterNote() }
      } catch {
        // 读不到分镜只是少一句说明，不影响台子
      }
    }
  } catch (error) {
    toast(`打不开：${error?.message || error}`, 6000)
    setState('打开失败')
  }
}

window.addEventListener('beforeunload', () => {
  if (state.saveTimer) { clearTimeout(state.saveTimer); flushSave() }
})

boot().then(
  () => window.__markBooted?.(),
  () => window.__markBooted?.(),
)
