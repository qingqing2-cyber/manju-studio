/**
 * 剪映草稿导出 —— 对外只有一个入口。
 *
 * 它取代了原来「ffmpeg 直出」的主力地位：
 * ffmpeg 那条路只能切、淡入淡出、叠化、0.5–2 倍速、烧字幕，
 * 想加转场库、贴纸、特效、滤镜、关键帧、踩点，全靠它做不到。
 * 剪映草稿这条路把「剪」的活交给剪映自己 —— 我们只负责把时间线写对，
 * 用户（和剪辑 Agent）拿到的是可以继续改的工程，不是一段压死的 mp4。
 *
 * 一条硬规矩：**先看剪映能不能用，不能就明确报错，不偷偷降级**。
 * 静默降级会让人以为拿到的是能改的工程，实际是一段不能改的片子。
 */

import fs from 'node:fs'
import path from 'node:path'

import { projectPath, readProject } from '../store.js'
import { layoutTimeline } from '../concat/edl.js'
import { planDraft } from './planner.js'
import { writeDraft, removeDraft } from './writer.js'
import { appDir, draftRoot, fontDir, status as rootStatus, isRunning } from './root.js'
import { clearMediaCache } from './media.js'
import { kinds, list } from './resources.js'

export { status, draftRoot, appDir, fontDir } from './root.js'
export { kinds, list, find } from './resources.js'

/**
 * 界面用的「可选效果清单」。
 *
 * 只给免费卡（VIP 卡打开会弹开会员，等于白导），同名只留一张，
 * 每类最多 40 项 —— 下拉里塞几百条没人选得动。
 * 某一类一张免费卡都没有就整类不出现（滤镜只有「复古-3」，文字特效全是 VIP）。
 */
export function catalog() {
  const out = []
  for (const k of kinds()) {
    const names = []
    const seen = new Set()
    for (const c of list(k.kind)) {
      const n = String(c.name || '').trim()
      if (!n || seen.has(n)) continue
      seen.add(n)
      names.push(n)
      if (names.length >= 40) break
    }
    if (!names.length) continue
    out.push({ kind: k.kind, free: k.free, options: names })
  }
  return out
}

/** 项目里这一章的默认草稿名。 */
export function draftNameOf(project, chapter) {
  const pn = String(project?.name || project?.title || '未命名').trim()
  const cn = String(chapter?.name || chapter?.title || chapter?.id || '').trim()
  const raw = cn ? `${pn}-${cn}` : pn
  // 只清掉路径非法字符，别的原样保留（中文、空格、括号都留着）
  return raw.replace(/[\\/:*?"<>|]/g, '-').slice(0, 80) || '未命名草稿'
}

/**
 * 把「项目 + 章节」摊成时间线，并跑一遍 EDL 校验。
 *
 * 抽出来是为了让「写之前先预览」和「真的写」走同一段逻辑 ——
 * 预览要是另写一份，两边的判断迟早会不一样，那预览就成了骗人的。
 *
 * @returns {Promise<{shots:Array, useEdl:object|null, check:object, timeline:Array}>}
 */
async function prepareTimeline(p, ch, { edl = null, extras = {} } = {}) {
  const { chapterShots } = await import('../concat/render.js')
  const shots = chapterShots(p, ch.id)
  if (!shots.length) throw new Error('这一章还没有出好的视频，先出镜头')

  const useEdl = edl || p.edl?.[ch.id] || null
  const { validateEdl } = await import('../concat/edl.js')

  if (useEdl) {
    const check = validateEdl(useEdl, shots)
    if (!check.ok) throw new Error(`EDL 没通过校验：\n- ${check.errs.join('\n- ')}`)
    return { shots, useEdl, check, timeline: layoutTimeline(check.kept, 0.4) }
  }

  // 没决定书：全留、原样，转场跟 extras 走（默认硬切）
  const wantFade = !!String(extras?.transition || '').trim()
  const n = shots.length
  const all = shots.map((s, i) => ({
    id: s.id,
    shot: s,
    in: 0,
    out: Number(s.duration) || 0,
    speed: 1,
    transition: wantFade && i < n - 1 ? 'fade' : 'cut',
    reason: '',
    seconds: Number(s.duration) || 0,
    srcSeconds: Number(s.duration) || 0,
  }))
  const check = { ok: true, errs: [], warns: [], kept: all, totalSeconds: all.reduce((a, k) => a + k.seconds, 0), cut: 0 }
  return { shots, useEdl: null, check, timeline: layoutTimeline(all, 0.4) }
}

/**
 * 写之前的预览 —— 一份「会发生什么」的清单，**一个字节都不落盘**。
 *
 * 为什么要有它：草稿写出去是剪映里多一个工程，删了还会有回收站痕迹；
 * 更要紧的是「少了几个镜」「字幕切成几条」「素材缺了哪几个」这些事，
 * 写完才发现就得重来一遍。预览把这些先摊开，代价只有跑一遍 planner。
 *
 * 它跟 exportDraft 走的是同一个 prepareTimeline + planDraft，
 * 所以预览说什么，写出来就是什么 —— 不会出现「预览说 12 镜、实际 10 镜」。
 *
 * @returns {Promise<{
 *   ok:boolean, name:string, seconds:number, shots:number,
 *   tracks:{video:number,voice:number,bgm:number,text:number},
 *   missing:Array<string>, warned:Array<string>,
 *   cues:Array<{text:string,start:number,end:number}>,
 *   size:{width:number,height:number}, fps:number,
 *   warns:Array<string>, errs:Array<string>
 * }>}
 */
export async function previewDraft(projectId, chapterId, {
  edl = null,
  name = '',
  withVoice = true,
  withSubtitles = true,
  subtitleMode = 'sentence',
  bgmPath = '',
  style = {},
  extras = {},
  draftRoot: rootOverride = '',
  onProgress,
} = {}) {
  const p = await readProject(projectId)
  if (!p) throw new Error('项目不存在')
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')

  // 预览不要求剪映目录存在 —— 用户可能就是想先看看，再决定装不装剪映。
  // 但目录存在时要把「剪映开着」这件事告诉他，因为那会影响写入结果。
  const root = draftRoot(rootOverride)
  const dir = appDir()
  if (root && dir && isRunning()) {
    onProgress?.({ phase: 'jianying', message: '剪映正在运行 —— 建议先关掉它，否则它退出时可能覆盖草稿索引' })
  }

  const { shots, check, timeline } = await prepareTimeline(p, ch, { edl, extras })
  const finalName = name || draftNameOf(p, ch)

  clearMediaCache()
  const planned = await planDraft({
    project: p,
    root: projectPath(projectId),
    timeline,
    name: finalName,
    withVoice,
    withSubtitles,
    subtitleMode,
    bgmPath,
    style,
    extras,
    appDir: dir || '',
    fontDir: fontDir(),
    fps: Number(p.fps) || 30,
    onProgress,
  })

  // 把字幕 cue 从草稿里读出来，让用户能一眼看到「字幕会被切成这样」。
  // 直接从 materials.texts 按 id 查 —— 片段只存 material_id，
  // 而 planner 刚建好的这份草稿里 texts 就是全部字幕素材。
  const cues = []
  const textById = new Map((planned.draft.materials?.texts ?? []).map((m) => [String(m.id), m]))
  const tTrack = planned.draft.tracks.find((t) => t.type === 'text')
  for (const seg of tTrack?.segments ?? []) {
    const mat = textById.get(String(seg.material_id))
    const text = String(mat?.content || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    cues.push({
      text,
      start: Number(seg.target_timerange?.start || 0) / 1e6,
      end: (Number(seg.target_timerange?.start || 0) + Number(seg.target_timerange?.duration || 0)) / 1e6,
    })
  }
  cues.sort((a, b) => a.start - b.start)

  const rows = []
  if (withVoice && !planned.tracks.voice) {
    rows.push('这一章没有配音文件，配音轨是空的 —— 想要配音先跑一遍配音')
  }
  if (withSubtitles && !planned.tracks.text) {
    rows.push('这一章没有台词/字幕卡，字幕轨是空的')
  }
  if (planned.missing.length) {
    rows.push(`这些镜没有画面文件，不会进草稿：${planned.missing.join('、')}`)
  }

  return {
    ok: true,
    name: finalName,
    seconds: planned.seconds,
    shots: planned.placed,
    tracks: planned.tracks,
    missing: planned.missing,
    warned: planned.warned ?? [],
    notes: rows,
    cues,
    size: { width: planned.draft.width, height: planned.draft.height },
    fps: Number(p.fps) || 30,
    warns: check.warns ?? [],
    errs: check.errs ?? [],
    // 剪映能不能用，顺带说清 —— 不能写的话预览再漂亮也白搭
    available: Boolean(root && dir),
  }
}

/**
 * 导出一份剪映草稿。
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {object} [o]
 * @param {object} [o.edl]           不给就用项目里存的 / 默认全留硬切
 * @param {string} [o.name]          草稿名
 * @param {boolean} [o.withVoice=true]
 * @param {boolean} [o.withSubtitles=true]
 * @param {'sentence'|'phrase'} [o.subtitleMode='sentence'] 字幕切法（见 planner.js）
 * @param {string} [o.bgmPath]
 * @param {object} [o.style]         字幕样式
 * @param {object} [o.extras]        转场/动画/特效/滤镜/贴纸
 * @param {string} [o.draftRoot]     覆盖草稿根目录（设置里填的那个）
 * @param {(e:object)=>void} [o.onProgress]
 * @param {()=>boolean} [o.shouldStop] 返回 true 就中止（前端「取消」按钮接这个）
 * @returns {Promise<object>}
 */
// 软取消按项目查（懒加载，避免循环依赖）
async function flowCanceled(projectId) {
  try {
    const mod = await import('../project-flow.js')
    return mod.isSoftCanceled(projectId)
  } catch {
    return false
  }
}

export async function exportDraft(projectId, chapterId, {
  edl = null,
  name = '',
  withVoice = true,
  withSubtitles = true,
  subtitleMode = 'sentence',
  bgmPath = '',
  style = {},
  extras = {},
  draftRoot: rootOverride = '',
  onProgress,
  shouldStop,
} = {}) {
  const p = await readProject(projectId)
  if (!p) throw new Error('项目不存在')
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')

  // 剪映必须可用 —— 这里不降级
  const root = draftRoot(rootOverride)
  if (!root) {
    throw new Error(
      '找不到剪映的草稿目录。先在「设置 → 开发者 → 本地服务」里指定剪映草稿目录；' +
      '或者打开一次剪映，它会把自己的草稿路径记下来。',
    )
  }
  const dir = appDir()
  if (!dir) {
    throw new Error('找不到剪映安装目录（缺 videoeditor.dll）。草稿写出去剪映也读不了，先在设置里指定剪映安装目录。')
  }
  if (isRunning()) {
    // 不是硬错误：剪映开着也能读新草稿，只是它退出时会用自己的索引覆盖一次。
    // 提示一句就够，不拦。
    onProgress?.({ phase: 'jianying', message: '剪映正在运行 —— 建议先关掉它，否则它退出时可能覆盖草稿索引' })
  }

  const { shots, check, timeline } = await prepareTimeline(p, ch, { edl, extras })

  onProgress?.({
    phase: 'jianying',
    message: `编时间线：${timeline.length} 镜 / 约 ${timeline.reduce((a, t) => a + t.seconds, 0).toFixed(1)}s`,
  })

  clearMediaCache()
  const rootDir = projectPath(projectId)
  const planned = await planDraft({
    project: p,
    root: rootDir,
    timeline,
    name,
    withVoice,
    withSubtitles,
    subtitleMode,
    bgmPath,
    style,
    extras,
    appDir: dir,
    fontDir: fontDir(),
    fps: Number(p.fps) || 30,
    // 取消：默认接主进程的软取消位。前端点「取消」→ flow:abortTask → 这里
    // 下一段开头就跳出。不打断正在读的那个文件（读一个文件是毫秒级的事）。
    shouldStop: shouldStop || (() => flowCanceled(projectId)),
    onProgress,
  })

  const finalName = name || draftNameOf(p, ch)
  onProgress?.({ phase: 'jianying', message: `写草稿「${finalName}」…` })
  const written = await writeDraft(planned.draft, { root, name: finalName })

  // 记一笔到项目上：以后能在界面上看到「这份草稿在哪」
  const p2 = await readProject(projectId)
  p2.jianyingDrafts = Array.isArray(p2.jianyingDrafts) ? p2.jianyingDrafts : []
  p2.jianyingDrafts.push({
    chapterId: ch.id,
    dir: written.dir,
    name: written.name,
    at: new Date().toISOString(),
    seconds: written.durationSeconds,
    shots: planned.placed,
    tracks: planned.tracks,
    missing: planned.missing,
    warned: planned.warned ?? [],
  })
  const { writeProject } = await import('../store.js')
  writeProject(p2)

  onProgress?.({ phase: 'done', message: `草稿写好了：${written.name}（${written.durationSeconds.toFixed(1)}s）` })

  return {
    ok: true,
    backend: 'jianying',
    dir: written.dir,
    name: written.name,
    contentFile: written.contentFile,
    seconds: written.durationSeconds,
    placed: planned.placed,
    tracks: planned.tracks,
    missing: planned.missing,
    edlCheck: check,
    warned: [
      ...(planned.missing.length ? [`这些镜没有素材，没进草稿：${planned.missing.join('、')}`] : []),
      ...(planned.warned ?? []).map((w) => `${w} 在本机没下载过，剪映打开时可能退回默认效果 —— 先在剪映里手动用一次它会自己下`),
    ],
  }
}

/** 打开草稿所在目录（给界面的「在文件夹里看」用）。 */
export function revealDir(dir) {
  return { ok: true, dir: String(dir || '') }
}

/**
 * 把一份剪映草稿读回来，转成 EDL（决定书）。
 *
 * 这是 planner.js 的逆运算：planner 把 EDL 写成草稿，这里把草稿读成 EDL。
 * 有了它才能「写 → 在剪映里改 → 读回 → 比对 → 决定要不要再导」闭环。
 *
 * 三件事一次做完，上层只调这一个函数：
 *   ① 读草稿目录（readDraftDir）
 *   ② 摊成时间线（draftToTimeline）
 *   ③ 视频段按素材路径对回镜号（matchToShots），再转 EDL（timelineToEdl）
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {string} dir 草稿目录
 * @param {object} [o]
 * @param {boolean} [o.save=false] 读回来要不要直接覆盖项目里的 EDL
 * @returns {Promise<{ok, dir, name, timeline, edl, check, diff, unmatched, summary}>}
 */
export async function readDraft(projectId, chapterId, dir, { save = false } = {}) {
  const { readDraftDir, draftToTimeline, matchToShots, timelineToEdl, diffEdl, timelineSummary } =
    await import('./readDraft.js')

  const got = await readDraftDir(dir)
  const timeline = draftToTimeline(got.content)

  const p = await readProject(projectId)
  if (!p) throw new Error('项目不存在')
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')

  const { chapterShots, currentVideoRel } = await import('../concat/render.js')
  const shots = chapterShots(p, ch.id)
  const root = projectPath(projectId)
  const { matched, unmatched } = matchToShots(timeline, shots, root, currentVideoRel)

  const edl = timelineToEdl(timeline, matched, ch.id)
  const { validateEdl } = await import('../concat/edl.js')
  const check = validateEdl(edl, shots)

  // 跟项目里现有的 EDL 比一比，说清「剪映里改了什么」
  const before = p.edl?.[ch.id] ?? null
  const diff = before ? diffEdl(before, edl) : []

  if (save && check.ok) {
    const p2 = await readProject(projectId)
    p2.edl = p2.edl && typeof p2.edl === 'object' ? p2.edl : {}
    p2.edl[ch.id] = edl
    const { writeProject } = await import('../store.js')
    writeProject(p2)
  }

  return {
    ok: true,
    dir: got.dir,
    name: got.name,
    timeline,
    edl,
    check,
    diff,
    unmatched,
    summary: timelineSummary(timeline),
    saved: Boolean(save && check.ok),
  }
}

export { removeDraft }

/**
 * 删草稿：磁盘目录 + 项目里的记录一起清。
 *
 * 为什么必须带项目 id（2026-12-05 用户实测「删除点了一点效果都没有」）：
 * `removeDraft` 只把文件夹删掉，`project.json` 里的 `jianyingDrafts` 记录还在。
 * 界面删完会 `refreshProject()` 重读项目 → 那条记录又把卡片画回来，
 * 表现为「点了删掉、提示说删了、卡片还在」。成片那条路 `film:delete` 是
 * 先 splice 记录再删文件，所以只有草稿卡坏。
 *
 * 同一个 dir 可能对应多条记录（重复导出过），这里一次全清掉 ——
 * 文件夹没了，留着指向它的记录只会让人以为草稿还在。
 *
 * @param {string} projectId 项目 id（为空则只删目录，不动记录）
 * @param {string} dir 草稿目录
 * @returns {Promise<{ok:boolean, dir:string, removedRecord:boolean, left:number}>}
 */
export async function removeDraftWithRecord(projectId, dir) {
  const target = path.resolve(String(dir || ''))
  let res
  try {
    res = await removeDraft(target)
  } catch (e) {
    // 兜底：目录已经不在了（用户自己在剪映里删了、或删到一半被杀）就照常清记录。
    // 目录还在、只是不像草稿的那种仍然要报错 —— 那是别人的项目，不能当垃圾删。
    // 2026-12-05 用户实测「剩最后一个删不掉」：那条记录指向的文件夹早没了，
    // 旧代码在这里抛错，于是记录永远清不掉。
    if (!fs.existsSync(target)) res = { ok: true, dir: target, gone: true }
    else throw e
  }
  if (!projectId) return { ...res, removedRecord: false, left: -1 }

  // Windows 上路径不分大小写；两边都 resolve + 小写再比，免得记的是另一种写法
  const norm = (v) => {
    const s = path.resolve(String(v || ''))
    return process.platform === 'win32' ? s.toLowerCase() : s
  }
  const p = await readProject(projectId)
  if (!p) return { ...res, removedRecord: false, left: -1 }
  const list = Array.isArray(p.jianyingDrafts) ? p.jianyingDrafts : []
  const keep = list.filter((d) => norm(d?.dir) !== norm(target))
  const removedRecord = keep.length !== list.length
  // p.films 里也可能有同 dir 的历史记录（那阵子 renderFilm 自己往里写过一条）。
  // 不清它，界面刷新后那张卡又画回来 —— 同一个「删了卡片还在」的坑。
  const films = Array.isArray(p.films) ? p.films : []
  const keepFilms = films.filter((f) => norm(f?.dir) !== norm(target))
  const removedFilmRecord = keepFilms.length !== films.length
  if (removedRecord || removedFilmRecord) {
    p.jianyingDrafts = keep
    if (removedFilmRecord) p.films = keepFilms
    const { writeProject } = await import('../store.js')
    writeProject(p)
  }
  return { ...res, removedRecord: removedRecord || removedFilmRecord, left: keep.length }
}

/**
 * 草稿里素材路径失效时，把素材接回去。
 *
 * 什么时候会失效：项目目录挪了盘、镜头重出一版旧文件被清、草稿从别的机器拷过来。
 * 三种都会让剪映打开草稿时满屏红框「媒体丢失」。
 *
 * 它只改素材路径，时间线一个字节不碰 —— 那是用户在剪映里剪的。
 *
 * @param {string} projectId
 * @param {string} dir 草稿目录
 * @param {object} [o]
 * @param {boolean} [o.dryRun=false] true = 只回报会改什么，不写盘
 * @returns {Promise<{ok, changed, dryRun, rows, missing, ambiguous}>}
 */
export async function relinkDraft(projectId, dir, { dryRun = false } = {}) {
  const { indexMedia, planRelink, applyRelink } = await import('./relink.js')
  const { readDraftDir } = await import('./readDraft.js')

  const got = await readDraftDir(dir)
  const index = await indexMedia(projectPath(projectId), { depth: 4 })
  const plan = planRelink(got.content, index)

  const done = await applyRelink(dir, plan.fixable, { dryRun })
  return {
    ok: true,
    dir: got.dir,
    name: got.name,
    changed: done.changed,
    dryRun: done.dryRun,
    rows: done.rows,
    // 接不上的也要报：用户得知道哪些还得手工指定
    missing: plan.missing,
    ambiguous: plan.ambiguous,
  }
}

/**
 * 已经写好的草稿，给一份人话概览。
 *
 * 跟 previewDraft 的分工：preview 是「还没写，先看会发生什么」，
 * 这个是「已经写了，回头看它到底写了什么」。后者读的是磁盘上的真实文件，
 * 所以用户在剪映里改过之后再调它，看到的是改过之后的样子。
 *
 * @returns {Promise<{ok, name, seconds, summary, tracks, clips, files, missingFiles}>}
 */
export async function describeDraft(dir) {
  const { readDraftDir, draftToTimeline, timelineSummary } = await import('./readDraft.js')

  const got = await readDraftDir(dir)
  const timeline = draftToTimeline(got.content)

  // 素材文件在不在 —— 这一项最有用：剪映里满屏红框之前，这里就能看到
  const files = []
  for (const bucket of ['videos', 'audios', 'images']) {
    for (const m of got.content?.materials?.[bucket] ?? []) {
      const p = String(m?.path || '')
      if (!p) continue
      files.push({ path: p, name: path.basename(p), exists: fs.existsSync(p) })
    }
  }
  const missingFiles = files.filter((f) => !f.exists)

  return {
    ok: true,
    dir: got.dir,
    name: got.name,
    seconds: timeline.durationSeconds,
    size: { width: timeline.width, height: timeline.height },
    fps: timeline.fps,
    summary: timelineSummary(timeline),
    tracks: timeline.tracks.map((t) => ({
      type: t.type,
      label: t.label,
      clips: t.clips.length,
    })),
    clips: timeline.tracks.reduce((a, t) => a + t.clips.length, 0),
    files: files.length,
    missingFiles,
  }
}

/** 剪映这条路能不能用，一句话说清。 */
export function availability(override = '') {
  const st = rootStatus()
  const root = draftRoot(override)
  if (!root) {
    return { ok: false, reason: 'no-draft-root', detail: '找不到剪映草稿目录：设置 → 开发者 → 本地服务 → 剪映草稿目录' }
  }
  if (!st.appDir) {
    return { ok: false, reason: 'no-app-dir', detail: '找不到剪映安装目录（缺 videoeditor.dll）：设置 → 开发者 → 本地服务 → 剪映安装目录' }
  }
  return { ok: true, draftRoot: root, appDir: st.appDir, version: st.version, running: isRunning() }
}

/** 草稿目录里现在有哪些项目（给界面列清单）。 */
export async function listDrafts(override = '') {
  const root = draftRoot(override)
  if (!root) return []
  let entries = []
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = path.join(root, e.name)
    const metaFile = path.join(dir, 'draft_meta_info.json')
    let meta = null
    try {
      meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8'))
    } catch {
      meta = null
    }
    out.push({
      name: meta?.draft_name || e.name,
      dir,
      seconds: Number(meta?.tm_duration) / 1e6 || 0,
      modified: Number(meta?.tm_draft_modified) / 1000 || 0,
      ours: Boolean(meta && !meta.draft_cloud_purchase_info),
    })
  }
  return out.sort((a, b) => b.modified - a.modified)
}
