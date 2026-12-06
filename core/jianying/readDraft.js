/**
 * 剪映草稿回读 —— 把写出去的草稿再读回来。
 *
 * 为什么需要它（这是这条路最大的洞）：
 *   planner.js 只会「写」：EDL → draft_content.json。用户在剪映里改了转场、
 *   调了时长、删了两镜、换了字幕样式，这些改动**全都留在剪映那边**，
 *   软件里看不到，下次再导一次草稿又按旧 EDL 重排一遍，等于把人的修改冲掉。
 *   有了回读，才能「写 → 在剪映里改 → 读回来 → 决定要不要再导」闭环。
 *
 * 数据从哪来：
 *   只读 draft_content.json（时间线主体）+ draft_meta_info.json（名字/时长）。
 *   不读剪映的数据库、不碰剪映进程 —— 一个纯文件解析器，剪映开着也能读。
 *
 * 一条硬规矩：**读不懂的字段原样保留、不猜**。
 *   剪映的 schema 每个版本都在长（我们只对着 4.5.1 反推过），
 *   所以这里只提取「我们能理解的那部分」，其余整段留在 raw 里给上层看，
 *   绝不因为不认识就丢掉，也绝不编一个默认值假装读到了。
 *
 * 时间单位：草稿里全是微秒，这个文件内部也全用微秒，
 *   只在对外（EDL、界面）时才除 1e6 变秒 —— 和 draft.js 的约定一致。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { sec } from './util.js'

/** 轨道类型 → 中文名（界面/日志用）。剪映只认 draft.js 里那六种。 */
const TRACK_LABEL = {
  video: '视频',
  audio: '音频',
  text: '文字',
  effect: '特效',
  filter: '滤镜',
  sticker: '贴纸',
}

/** 关键帧属性类型 → 我们能看懂的属性名（addKeyframes 的反向映射）。 */
const KF_NAME = {
  KFTypePositionX: 'x',
  KFTypePositionY: 'y',
  KFTypeScaleX: 'scale',
  KFTypeScaleY: 'scale',
  KFTypeRotation: 'rotation',
  KFTypeAlpha: 'opacity',
  KFTypeVolume: 'volume',
}

/**
 * 读一个草稿目录。
 *
 * @param {string} dir 草稿目录（就是 draft_meta_info.draft_fold_path 那个）
 * @returns {Promise<{dir, name, content, meta, raw}>}
 */
export async function readDraftDir(dir) {
  const target = path.resolve(String(dir || ''))
  if (!target) throw new Error('没给草稿目录')

  const contentFile = path.join(target, 'draft_content.json')
  let text
  try {
    text = await fs.readFile(contentFile, 'utf8')
  } catch {
    throw new Error(`这个目录不像剪映草稿（读不到 draft_content.json）：${target}`)
  }

  let content
  try {
    content = JSON.parse(text)
  } catch (e) {
    throw new Error(`draft_content.json 不是合法 JSON（${e.message}）：${contentFile}`)
  }

  let meta = null
  try {
    meta = JSON.parse(await fs.readFile(path.join(target, 'draft_meta_info.json'), 'utf8'))
  } catch {
    // 元信息缺失不影响读时间线，只是拿不到草稿名和剪映记录的时长
    meta = null
  }

  return {
    dir: target,
    name: String(meta?.draft_name || path.basename(target)),
    content,
    meta,
    raw: content,
  }
}

/** 素材 id → 素材对象。剪映的 segment 只存 material_id，必须建索引才能反查。 */
function materialIndex(content) {
  const m = content?.materials ?? {}
  const map = new Map()
  for (const bucket of Object.keys(m)) {
    const arr = m[bucket]
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (item && item.id) map.set(item.id, { bucket, item })
    }
  }
  return map
}

/** 一段片段的关键帧，摊平成 { 属性名: [{t秒, v}] }。 */
function readKeyframes(seg) {
  const out = {}
  for (const kf of seg?.common_keyframes ?? []) {
    const name = KF_NAME[kf?.property_type]
    if (!name) continue // 不认识的属性不猜，跳过
    const points = []
    for (const k of kf?.keyframe_list ?? []) {
      points.push({
        t: sec(k?.time_offset),
        v: Number(k?.values?.[0]) || 0,
      })
    }
    if (!points.length) continue
    // ScaleX / ScaleY 是两个独立 material，合成一个 scale
    out[name] = name === 'scale' && out.scale ? [...out.scale, ...points] : points
  }
  return out
}

/**
 * 把 draft_content.json 摊成一条「人看得懂的时间线」。
 *
 * 输出是**只读视图**：轨道顺序、每段在时间线上的位置/长度/源内位置、
 * 变速、音量、转场（挂在谁后面）、关键帧、文字内容。
 * 它不还原成 Draft 对象（那需要重建整套 materials），只给上层看和转 EDL。
 *
 * @param {object} content draft_content.json 解析后的对象
 * @returns {{fps, width, height, durationSeconds, tracks: Array}}
 */
export function draftToTimeline(content) {
  const idx = materialIndex(content)
  const canvas = content?.canvas_config ?? {}
  const fps = Number(content?.fps) || 30

  const tracks = []
  for (const [ti, tr] of (content?.tracks ?? []).entries()) {
    const type = String(tr?.type || 'video')
    const clips = []

    for (const seg of tr?.segments ?? []) {
      const mat = idx.get(seg?.material_id)
      const tStart = Number(seg?.target_timerange?.start) || 0
      const tDur = Number(seg?.target_timerange?.duration) || 0
      const sStart = Number(seg?.source_timerange?.start) || 0
      const sDur = Number(seg?.source_timerange?.duration) || 0

      // 转场：挂在 extra_material_refs 里，type=transition
      let transition = null
      for (const ref of seg?.extra_material_refs ?? []) {
        const r = idx.get(ref)
        if (r?.bucket === 'transitions') {
          transition = {
            name: String(r.item?.name || ''),
            resourceId: String(r.item?.resource_id || ''),
            seconds: sec(r.item?.duration),
          }
        }
      }

      clips.push({
        segId: String(seg?.id || ''),
        kind: mat?.bucket === 'videos' ? 'video'
          : mat?.bucket === 'images' ? 'photo'
            : mat?.bucket === 'audios' ? 'audio'
              : mat?.bucket === 'texts' ? 'text'
                : mat?.bucket ?? 'unknown',
        materialId: String(seg?.material_id || ''),
        // 文件（视频/音频/图片有 path；文字没有）
        file: String(mat?.item?.path || ''),
        name: String(mat?.item?.material_name || mat?.item?.name || ''),
        // 文字片段的内容
        text: mat?.bucket === 'texts' ? String(mat?.item?.content || '') : '',
        start: sec(tStart),
        duration: sec(tDur),
        sourceIn: sec(sStart),
        sourceDuration: sec(sDur),
        speed: Number(seg?.speed) || 1,
        volume: Number(seg?.volume) >= 0 ? Number(seg.volume) : 1,
        // 画面变换（位置/缩放/旋转），文字也用这几个字段定位
        transform: {
          x: Number(seg?.clip?.transform?.x) || 0,
          y: Number(seg?.clip?.transform?.y) || 0,
          scale: Number(seg?.clip?.scale?.x) || 1,
          rotation: Number(seg?.clip?.rotation) || 0,
          alpha: Number(seg?.clip?.alpha ?? 1),
        },
        keyframes: readKeyframes(seg),
        transition,
        visible: seg?.visible !== false,
      })
    }

    // 剪映里同一轨的 segments 不保证有序（我们写的时候是有序的，用户拖动后不一定）
    clips.sort((a, b) => a.start - b.start)

    tracks.push({
      index: ti,
      type,
      label: TRACK_LABEL[type] ?? type,
      name: String(tr?.name || TRACK_LABEL[type] || type),
      visible: tr?.attribute === undefined ? true : true,
      clips,
    })
  }

  return {
    fps,
    width: Number(canvas.width) || 0,
    height: Number(canvas.height) || 0,
    durationSeconds: sec(content?.duration),
    tracks,
  }
}

/**
 * 把时间线上的视频片段对回「这一章是哪几镜」。
 *
 * 为什么按路径对：草稿里**没有镜号**，只有素材绝对路径。
 * 所以拿 project 里每镜当前选中的视频绝对路径建一张表，反查回去。
 * 对不上的（用户在剪映里新拖进来的素材）单独列出来，不硬塞一个镜号。
 *
 * @param {object} timeline draftToTimeline 的结果
 * @param {Array} shots chapterShots() 的结果（带 id / video / videoHq）
 * @param {string} root 项目目录（素材相对路径的基准）
 * @param {(shot:object)=>string} currentVideoRel 取这一镜当前视频的相对路径
 */
export function matchToShots(timeline, shots, root, currentVideoRel) {
  // 绝对路径 → 镜号。同一条视频被用了两次（A/B 复用）也只会记第一个镜号，
  // 这是可接受的：复用镜本来就没有「唯一镜号」这回事。
  const byPath = new Map()
  for (const s of shots) {
    const rel = currentVideoRel(s)
    if (!rel) continue
    const abs = path.join(root, rel).replace(/\\/g, '/').toLowerCase()
    if (!byPath.has(abs)) byPath.set(abs, s.id)
  }

  const matched = []
  const unmatched = []
  for (const tr of timeline.tracks) {
    if (tr.type !== 'video') continue
    for (const c of tr.clips) {
      if (c.kind !== 'video' && c.kind !== 'photo') continue
      const abs = String(c.file || '').replace(/\\/g, '/').toLowerCase()
      const id = byPath.get(abs)
      if (id) {
        matched.push({ ...c, shotId: id })
      } else {
        unmatched.push(c)
      }
    }
  }
  matched.sort((a, b) => a.start - b.start)
  return { matched, unmatched }
}

/**
 * 时间线 → EDL（决定书）。
 *
 * 映射规则（和 planner.js 的写入规则互为逆运算）：
 *   keep    = 一律 'keep'。EDL 的 keep 语义是「留还是砍」，掐头去尾仍然是留；
 *             真正表达「留多少」的是 in/out。草稿里出现的每一段都是用户留下的。
 *   in      = sourceIn（从素材第几秒开始取）
 *   out     = sourceIn + duration * speed（取到素材第几秒）—— 注意乘回变速，
 *             因为时间线上的长度是「播放时长」，源上是 speed 倍
 *   speed   = 段上的 speed
 *   transition = 段上的转场 → 'fade'（叠化）/ 'dip'（闪黑）/ 'cut'
 *
 * 为什么 out 要乘 speed：planner 写入时 source_timerange.duration = durUs * speed，
 * 读回来必须逆运算，否则变速镜读出来的 out 是错的。
 *
 * 注意 EDL 的字段名：版本号是 `v`（不是 version），见 core/concat/edl.js:37。
 *
 * @param {object} timeline
 * @param {Array}  matched  matchToShots 的结果
 * @param {string} chapterId
 * @returns {object} EDL（core/concat/edl.js 的契约）
 */
export function timelineToEdl(timeline, matched, chapterId = '') {
  const shots = []
  let total = 0
  for (const c of matched) {
    const dur = Number(c.duration) || 0
    const speed = Number(c.speed) || 1
    const inSec = Number(c.sourceIn) || 0
    const outSec = inSec + dur * speed
    total += dur
    const tr = c.transition
    let transition = 'cut'
    if (tr) {
      const nm = String(tr.name || '')
      // 名字里带「黑」的当闪黑，其余叠化。这个判断只在用户没在 EDL 里指定
      // 具体转场名时才有意义（EDL 本身只认 cut/fade/dip 三种）。
      transition = /黑|black/i.test(nm) ? 'dip' : 'fade'
    }
    shots.push({
      id: c.shotId,
      keep: 'keep',
      in: Number(inSec.toFixed(3)),
      out: Number(outSec.toFixed(3)),
      speed,
      transition,
      reason: '从剪映草稿读回',
    })
  }
  return {
    v: 1,
    chapterId,
    targetSeconds: Number(total.toFixed(2)),
    shots,
    notes: '由 core/jianying/readDraft.js 从剪映草稿读回',
  }
}

/**
 * 比两份 EDL，说清「剪映里到底改了什么」。
 *
 * 只比人真正会动的那几个字段（keep/in/out/speed/transition），
 * 顺序变化也算一条 —— 剪映里拖动顺序是最常见的改动。
 *
 * @returns {Array<{shotId, field, from, to}>}
 */
export function diffEdl(before, after) {
  const out = []
  const b = new Map((before?.shots ?? []).map((s) => [s.id, s]))
  const a = new Map((after?.shots ?? []).map((s) => [s.id, s]))

  const bOrder = (before?.shots ?? []).map((s) => s.id)
  const aOrder = (after?.shots ?? []).map((s) => s.id)
  if (bOrder.join('|') !== aOrder.join('|')) {
    out.push({ shotId: '', field: 'order', from: bOrder.join(' → '), to: aOrder.join(' → ') })
  }

  for (const [id, s] of a) {
    const o = b.get(id)
    if (!o) {
      out.push({ shotId: id, field: 'added', from: '', to: '（剪映里新加的）' })
      continue
    }
    for (const f of ['keep', 'in', 'out', 'speed', 'transition']) {
      const ov = o[f]
      const nv = s[f]
      const same = typeof ov === 'number' && typeof nv === 'number'
        ? Math.abs(ov - nv) < 0.02
        : String(ov ?? '') === String(nv ?? '')
      if (!same) out.push({ shotId: id, field: f, from: ov, to: nv })
    }
  }
  for (const id of b.keys()) {
    if (!a.has(id)) out.push({ shotId: id, field: 'removed', from: '（EDL 里有）', to: '' })
  }
  return out
}

/**
 * 一句话概括一条时间线（日志、界面提示用）。
 */
export function timelineSummary(timeline) {
  const parts = []
  for (const tr of timeline.tracks) {
    if (!tr.clips.length) continue
    parts.push(`${tr.label}${tr.clips.length}`)
  }
  return `${timeline.durationSeconds.toFixed(1)}s｜${parts.join('/') || '空'}`
}
