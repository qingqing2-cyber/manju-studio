/**
 * 决定书（EDL）→ 剪映草稿。
 *
 * 这是整条链的中枢：上游是 core/concat/edl.js 校验过的时间轴（只认镜号），
 * 下游是 Draft（只认微秒和素材绝对路径）。中间这段必须**纯**：
 * 同一份 timeline 进来，永远出同一份草稿，不读时钟、不猜顺序。
 *
 * 轨道分配：
 *   视频轨 1 条      —— 每镜一段，掐头去尾/倍速照时间线写
 *   音频轨 1 条      —— 每镜的配音，落在这一镜的起点
 *   音频轨 1 条      —— BGM（可选），整段铺满
 *   文字轨 1 条      —— 字幕（可选），逐条来自字幕卡
 *
 * 为什么不把配音和 BGM 放同一条轨：剪映一条轨上两段不能重叠，
 * 配音一密集就会把 BGM 挤掉；而且用户想单独调 BGM 音量时找不到。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Draft } from './draft.js'
import { inspect } from './media.js'
import { find, templateOf, TRANSITION_FOR } from './resources.js'

/**
 * 效果包在本机缓存里吗。
 *
 * 剪映把转场/动画/特效/滤镜/贴纸的包下载到
 *   %LOCALAPPDATA%\JianyingPro\User Data\Cache\effect\<resource_id>\
 * 没下过就没有这个目录。草稿里写一个不存在的 id，剪映可能去下、也可能退回硬切，
 * 我们无法左右 —— 但必须让用户知道「这个转场要先让剪映下过一次」。
 *
 * 判据只看目录在不在，不看里面文件全不全：剪映自己会补。目录在就算「有」。
 */
export function effectCached(resourceId, cacheRoot = '') {
  const id = String(resourceId || '').trim()
  if (!id) return false
  const base = cacheRoot || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'JianyingPro', 'User Data', 'Cache', 'effect',
  )
  try {
    return fs.existsSync(path.join(base, id))
  } catch {
    return false
  }
}

/** 项目画幅 → 剪映画布。跟 core/project-flow.js 的 sizeFor 保持同一套比例。 */
export function canvasFor(project) {
  const ar = String(project?.aspectRatio || '9:16')
  const w = Number(project?.width) || 0
  const h = Number(project?.height) || 0
  if (w && h) return { width: w, height: h }
  switch (ar) {
    case '9:16': return { width: 1080, height: 1920 }
    case '1:1': return { width: 1080, height: 1080 }
    case '4:3': return { width: 1440, height: 1080 }
    case '3:4': return { width: 1080, height: 1440 }
    case '2.35:1': return { width: 1920, height: 817 }
    case '16:9':
    default: return { width: 1920, height: 1080 }
  }
}

/** 这一镜当前选中的视频（提升画质那份优先）。和 render.js 的规则一致。 */
export function currentVideo(shot, { preferHq = true } = {}) {
  const pick = (card) => {
    if (!card?.versions?.length) return ''
    const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
    return v?.file || ''
  }
  return (preferHq ? pick(shot.videoHq) : '') || pick(shot.video)
}

/** 这一镜当前选中的配音。 */
export function currentAudio(shot) {
  const card = shot?.audio
  if (!card?.versions?.length) return ''
  const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
  return v?.file || ''
}

/** 字幕文案：优先字幕卡，没有就回退台词。和 film.js 的老规矩一致。 */
export function subtitleTextOf(shot) {
  const t = String(shot?.subtitle || '').trim()
  if (t) return t
  return (shot?.lines ?? []).map((l) => l.text).filter(Boolean).join(' ')
}

/**
 * 把 extras.motion 翻译成关键帧点。
 *
 * 六种预设都是「从 A 到 B 的线性插值」，幅度小、起止都在片段内 —— 幅度大或
 * 首尾贴边都会在剪映里看出跳帧。手写 {keys} 则原样返回，不做任何修正：
 * 那时候坐标是调用方算的，我改它只会掩盖 bug。
 *
 * @param {string|object} motion
 * @param {number} dur  片段长度（秒）
 * @returns {Array<{prop:string, points:Array<{t:number,v:number}>}>}
 */
export function motionKeys(motion, dur) {
  const d = Number(dur) || 0
  if (!(d > 0.1)) return []
  const clampAmount = (v, fallback) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n === 0) return fallback
    // 0.5 已经是很猛的推镜了；超过这个数在竖屏里会明显糊
    return Math.min(0.5, Math.abs(n))
  }

  if (typeof motion === 'object' && Array.isArray(motion.keys)) {
    return motion.keys
      .filter((k) => k && k.prop && Array.isArray(k.points) && k.points.length >= 2)
      .map((k) => ({
        prop: String(k.prop),
        points: k.points.map((p) => ({ t: Number(p?.t) || 0, v: Number(p?.v) || 0 })),
      }))
  }

  const type = typeof motion === 'string' ? motion : String(motion?.type || '')
  const amount = clampAmount(motion?.amount, 0.12)
  const half = d / 2

  switch (type) {
    case 'zoom-in':
      return [{ prop: 'scale', points: [{ t: 0, v: 1 }, { t: d, v: 1 + amount }] }]
    case 'zoom-out':
      return [{ prop: 'scale', points: [{ t: 0, v: 1 + amount }, { t: d, v: 1 }] }]
    case 'pan-left':
      return [{ prop: 'x', points: [{ t: 0, v: 0 }, { t: d, v: -amount }] }]
    case 'pan-right':
      return [{ prop: 'x', points: [{ t: 0, v: 0 }, { t: d, v: amount }] }]
    case 'pan-up':
      return [{ prop: 'y', points: [{ t: 0, v: 0 }, { t: d, v: amount }] }]
    case 'pan-down':
      return [{ prop: 'y', points: [{ t: 0, v: 0 }, { t: d, v: -amount }] }]
    case 'punch-in':
      // 快推一半再稳住：短镜（<2s）用它比 zoom-in 更有劲
      return [{
        prop: 'scale',
        points: [
          { t: 0, v: 1 },
          { t: Math.min(half, d), v: 1 + amount },
          { t: d, v: 1 + amount },
        ],
      }]
    default:
      return []
  }
}

/**
 * 把一章的时间线编成草稿。
 *
 * @param {object} o
 * @param {object} o.project
 * @param {string} o.root            项目目录（素材相对路径的基准）
 * @param {Array}  o.timeline        core/concat/edl.js 的 layoutTimeline 产出
 * @param {string} [o.name]          草稿名
 * @param {boolean} [o.withVoice=true]
 * @param {boolean} [o.withSubtitles=true]
 * @param {'sentence'|'phrase'} [o.subtitleMode='sentence'] 字幕切法：
 *        sentence = 按标点切句、逐句落轨（阅读体验正常）；
 *        phrase   = 一镜一条（老行为，留作对照）
 * @param {string} [o.bgmPath]       绝对路径
 * @param {object} [o.style]         字幕样式 {size,color,strokeColor,strokeWidth,y,align,fontPath,fontId}
 * @param {object} [o.extras]        {transition:'叠化', inAnim:'', outAnim:'', effect:'', filter:'', sticker:''}
 * @param {string} [o.appDir]        剪映安装目录（效果包的 @app/ 前缀换成它）
 * @param {string} [o.fontDir]       剪映字体目录（字体卡的 @app/ 前缀换成它）
 * @param {(e:object)=>void} [o.onProgress] 进度回调：{phase, message, index, total}
 * @param {()=>boolean} [o.shouldStop] 返回 true 就中止（软取消）
 * @returns {Promise<{draft, missing:Array<string>, placed:number, seconds:number}>}
 */
export async function planDraft({
  project,
  root,
  timeline = [],
  name = '',
  withVoice = true,
  withSubtitles = true,
  subtitleMode = 'sentence',
  bgmPath = '',
  style = {},
  extras = {},
  appDir = '',
  fontDir = '',
  fps = 30,
  onProgress,
  shouldStop,
} = {}) {
  const canvas = canvasFor(project)
  const draft = new Draft({ name, width: canvas.width, height: canvas.height, fps })

  const vTrack = draft.track('video', { name: '主视频' })
  let aTrack = null
  let bgmTrack = null
  let tTrack = null

  const missing = []
  const warned = []
  const segs = []
  let placed = 0

  // ---- 1. 画面
  const total = timeline.length
  for (const [i, t] of timeline.entries()) {
    // 软取消：每段开头问一次。这里粒度是「一段视频」，不打断正在读的这一个文件。
    if (shouldStop?.()) {
      onProgress?.({ phase: 'jianying', message: `已取消（做到第 ${i + 1}/${total} 段）`, index: i, total, canceled: true })
      throw Object.assign(new Error('已取消'), { code: 'CANCELED' })
    }
    onProgress?.({ phase: 'jianying', message: `第 ${i + 1}/${total} 段：${t.id}`, index: i, total })
    const rel = currentVideo(t.shot)
    const abs = rel ? path.join(root, rel) : ''
    if (!abs || !fs.existsSync(abs)) {
      missing.push(t.id)
      segs.push(null)
      continue
    }
    const info = await inspect(abs)
    if (info.kind !== 'video' && info.kind !== 'photo' && info.kind !== 'gif') {
      missing.push(`${t.id}（不是画面文件）`)
      segs.push(null)
      continue
    }
    const seg = draft.addVisual(vTrack, {
      kind: info.kind === 'photo' ? 'photo' : 'video',
      path: abs,
      name: path.basename(abs),
      start: t.start,
      duration: t.seconds,
      sourceIn: Number(t.sourceIn) || 0,
      speed: Number(t.speed) || 1,
      info,
    })
    segs.push(seg)
    placed += 1
  }

  // ---- 2. 转场：EDL 里的 fade/dip 落到「这一段的末尾」
  const trName = String(extras.transition || '')
  for (const [i, t] of timeline.entries()) {
    const seg = segs[i]
    const next = segs[i + 1]
    if (!seg || !next) continue
    const want = t.transition === 'fade' || t.transition === 'dip'
    if (!want) continue
    const card = find('transition', trName || TRANSITION_FOR[t.transition] || '叠化')
    const tpl = templateOf(card, { appDir, fontDir })
    if (!tpl) continue
    if (card?.resource_id && !effectCached(card.resource_id)) {
      const tag = `转场「${card.name}」`
      if (!warned.includes(tag)) warned.push(tag)
    }
    draft.addTransition(seg, next, tpl, Number(t.fadeSeconds) || 0.4)
  }

  // ---- 3. 配音：落在每一镜的起点，最长不超过这一镜
  if (withVoice) {
    for (const [i, t] of timeline.entries()) {
      const seg = segs[i]
      if (!seg) continue
      const rel = currentAudio(t.shot)
      const abs = rel ? path.join(root, rel) : ''
      if (!abs || !fs.existsSync(abs)) continue
      const info = await inspect(abs)
      if (info.kind !== 'audio') continue
      const natural = info.durationUs / 1e6
      const dur = Math.min(natural, Number(t.seconds) || natural)
      if (!(dur > 0.05)) continue
      if (!aTrack) aTrack = draft.track('audio', { name: '配音' })
      draft.addAudio(aTrack, {
        path: abs,
        name: path.basename(abs),
        start: t.start,
        duration: dur,
        info,
        volume: 1,
      })
    }
  }

  // ---- 4. BGM：整段铺满，压低 + 首尾淡入淡出
  if (bgmPath && fs.existsSync(bgmPath)) {
    const info = await inspect(bgmPath)
    if (info.kind === 'audio') {
      const total = timeline.reduce((a, t) => a + (Number(t.seconds) || 0), 0)
      if (total > 0.1) {
        bgmTrack = draft.track('audio', { name: 'BGM' })
        const seg = draft.addAudio(bgmTrack, {
          path: bgmPath,
          name: path.basename(bgmPath),
          start: 0,
          duration: Math.min(total, info.durationUs / 1e6 || total),
          info,
          volume: 0.18,
        })
        draft.addFade(seg, { fadeIn: 0.6, fadeOut: 1.0 })
      }
    }
  }

  // ---- 5. 字幕
  //
  // 2026-12-05：从「整镜一条」改成「逐句落轨」。
  //
  // 原来的写法是：这一镜有几条 cue 就取它拼成一段（cuesForFilm），没有 cue 就
  // 拿整镜台词当一条 —— 结果 8 秒的镜里三句台词挤成一条 8 秒字幕，观众读不过来。
  // 现在走 splitCues（core/subtitles.js），它按 Concat 的规则切句、按阅读速度
  // 估时、再把差额摊回镜头时长。subtitleMode='phrase' 时退回老行为，留作对照。
  if (withSubtitles) {
    const { splitCues } = await import('../subtitles.js')
    const mode = String(subtitleMode || 'sentence') === 'phrase' ? 'phrase' : 'sentence'
    const cues = []
    for (const [i, t] of timeline.entries()) {
      const seg = segs[i]
      if (!seg) continue
      // 注意 offset 传 t.start：splitCues 产出的是**成片时间轴**上的绝对秒，
      // 不是镜内相对秒 —— 草稿里的 start 也是绝对秒，两边对齐。
      const got = splitCues(t.shot, { mode, offset: t.start })
      if (got.length) {
        cues.push(...got)
      } else {
        // 兜底：字幕卡和台词都没有，就别硬塞一条空的
        const text = subtitleTextOf(t.shot)
        if (text) cues.push({ start: t.start, end: t.start + (Number(t.seconds) || 0), text })
      }
    }
    const sorted = cues
      .filter((c) => c.text && c.end > c.start)
      .sort((a, b) => a.start - b.start)
    if (sorted.length) {
      tTrack = draft.track('text', { name: '字幕' })
      for (const c of sorted) {
        draft.addText(tTrack, {
          text: c.text,
          subtitle: true,
          start: c.start,
          duration: c.end - c.start,
          size: Number(style.size) || 8,
          color: style.color || '#FFFFFF',
          strokeColor: style.strokeColor || '#000000',
          strokeWidth: Number(style.strokeWidth) || 0.08,
          align: Number.isInteger(style.align) ? style.align : 1,
          y: style.y === undefined ? -0.72 : Number(style.y),
          x: Number(style.x) || 0,
          fontPath: style.fontPath || '',
          fontId: style.fontId || '',
          fontTitle: style.fontTitle || '',
        })
      }
    }
  }

  // ---- 6. 可选：入场动画 / 特效 / 滤镜 / 贴纸（给剪辑 Agent 留的扩展口）
  const animIn = String(extras.inAnim || '')
  if (animIn) {
    const card = find('animation', animIn)
    const tpl = templateOf(card, { appDir, fontDir })
    if (tpl && card?.resource_id && !effectCached(card.resource_id)) warned.push(`动画「${card.name}」`)
    if (tpl) {
      for (const seg of segs) if (seg) draft.addAnimation(seg, tpl, 'in', 0.5)
    }
  }

  // ---- 6.5 关键帧（推镜/拉镜/摇镜）
  //
  // 为什么放在这里而不是 EDL 里：EDL 是「剪哪些、留多长」的决定书，关键帧是
  // 「画面怎么动」的渲染参数，两者变更频率完全不同（前者一镜一策、后者是风格）。
  // 混进 EDL 会让 validateEdl 变复杂，也会让模型有机会乱写坐标。
  //
  // extras.motion 三种写法，按需选一个：
  //   'zoom-in' / 'zoom-out' / 'pan-left' / 'pan-right' / 'pan-up' / 'pan-down'
  //   { type: 'zoom-in', amount: 0.12 }        自定义幅度（0.12 = 放大 12%）
  //   { keys: [{ prop: 'scale', points: [{t:0,v:1},{t:3,v:1.15}] }] }  完全手写
  //
  // 只对**有画面的段**生效；照片段同样适用（照片是静态图，靠关键帧动起来）。
  const motion = extras.motion
  if (motion) {
    for (const [i, seg] of segs.entries()) {
      if (!seg) continue
      const dur = (Number(seg.target_timerange?.duration) || 0) / 1e6
      if (!(dur > 0.1)) continue
      const keys = motionKeys(motion, dur)
      for (const k of keys) {
        try {
          draft.addKeyframes(seg, k.prop, k.points)
        } catch (e) {
          // 关键帧写坏了不该让整份草稿失败 —— 记下来，草稿照出
          warned.push(`第 ${i + 1} 段关键帧没写进去：${e.message}`)
        }
      }
    }
  }

  // ---- 6.6 每段变速（EDL 的 speed 已经在 addVisual 里落了；这里补「段内变速」）
  //
  // extras.speedRamp = { from: 1, to: 1.6 } → 这一段从常速渐快到 1.6 倍。
  // 剪映的段内变速要写 curve_speed（速度曲线），比整段倍速复杂得多，
  // 且各版本格式不稳；所以这里只支持「整段倍速」的覆盖，写进 speeds 数组，
  // 真正的曲线留给人在剪映里拉 —— 宁可不做，也不写一个剪映认不出的结构。
  //
  // 【2026-12-05 修的 bug】原来这里写的是 `const arr = seg.speed || []` 然后 `arr[0].speed = …`。
  // 但 `seg.speed` 是**数字**（片段自己的倍速字段，draft.js `_segment` 里给的 1），
  // `1 || []` 得到 1，`1.length` 是 undefined → `if (arr.length)` 恒假 → speedRamp 从来没生效过，
  // 导出来的草稿倍速永远是 1，而且一句警告都没有（实测 C02 五段 speed 全是 1）。
  //
  // 剪映真正认的倍速在**素材**里：seg.extra_material_refs[0] 指向 materials.speeds 里的那条
  // （draft.js `_attachBasics` 注释写明「第一个当 speed」）。所以要改的是那条素材，
  // 同时把片段自己的 speed 字段一起改掉，免得两个地方不一致。
  const ramp = extras.speedRamp
  if (ramp && Number(ramp.to) > 0) {
    const to = Number(ramp.to)
    const speedById = new Map((draft.materials?.speeds ?? []).map((m) => [String(m.id), m]))
    // 照片段的 source_timerange 是固定长（STILL_DURATION_US），不随倍速变；
    // 视频段才要按倍速多取素材。靠 material 落在 images 桶还是 videos 桶来分辨。
    const photoIds = new Set((draft.materials?.images ?? []).map((m) => String(m.id)))
    for (const [i, seg] of segs.entries()) {
      if (!seg) continue
      let hit = 0
      for (const ref of seg.extra_material_refs ?? []) {
        const mat = speedById.get(String(ref))
        if (!mat) continue
        mat.speed = to
        hit += 1
      }
      if (!hit) {
        warned.push(`第 ${i + 1} 段没找到变速素材，倍速没改（请在剪映里手工调）`)
        continue
      }
      seg.speed = to
      // 倍速变了，源里要取的时长跟着变（慢放要多取素材），否则剪映会读到素材结尾之后。
      const isPhoto = photoIds.has(String(seg.material_id))
      if (!isPhoto && seg.source_timerange) {
        const durUs = Number(seg.target_timerange?.duration) || 0
        seg.source_timerange.duration = Math.round(durUs * to)
      }
    }
  }

  const effectName = String(extras.effect || '')
  if (effectName) {
    const card = find('effect', effectName)
    const tpl = templateOf(card, { appDir, fontDir })
    if (tpl && card?.resource_id && !effectCached(card.resource_id)) warned.push(`特效「${card.name}」`)
    if (tpl) {
      const total = timeline.reduce((a, t) => a + (Number(t.seconds) || 0), 0)
      const eTrack = draft.track('effect', { name: '特效' })
      draft.addTrackEffect(eTrack, tpl, 0, total)
    }
  }
  const filterName = String(extras.filter || '')
  if (filterName) {
    const card = find('filter', filterName)
    const tpl = templateOf(card, { appDir, fontDir })
    if (tpl && card?.resource_id && !effectCached(card.resource_id)) warned.push(`滤镜「${card.name}」`)
    if (tpl) {
      const total = timeline.reduce((a, t) => a + (Number(t.seconds) || 0), 0)
      const fTrack = draft.track('filter', { name: '滤镜' })
      draft.addTrackEffect(fTrack, tpl, 0, total)
    }
  }
  const stickerName = String(extras.sticker || '')
  if (stickerName) {
    const card = find('sticker', stickerName)
    const tpl = templateOf(card, { appDir, fontDir })
    if (tpl && card?.resource_id && !effectCached(card.resource_id)) warned.push(`贴纸「${card.name}」`)
    if (tpl) {
      const sTrack = draft.track('sticker', { name: '贴纸' })
      draft.addSticker(sTrack, tpl, { start: 0, duration: 2.5, scale: 0.4, x: 0.6, y: -0.6 })
    }
  }

  return {
    draft,
    missing,
    warned,
    placed,
    seconds: draft.durationUs() / 1e6,
    tracks: {
      video: vTrack.segments.length,
      voice: aTrack?.segments.length || 0,
      bgm: bgmTrack?.segments.length || 0,
      text: tTrack?.segments.length || 0,
    },
  }
}
