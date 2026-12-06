/**
 * 剪辑：把这一章写成剪映能打开的草稿。
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * 原来这里还有一条 Concat 引擎路（直接出 mp4）+ 各种 backend 参数与兜底逻辑，
 * 连同 core/concat/engine.js、core/concat/compiler.js 一起删掉了。
 * 现在只有一条路：写剪映草稿 → 在剪映里继续改 → 在剪映里导出。
 * 剪映不可用就直说，不偷偷出一版少效果的片子。
 *
 * 保留的三个导出都在被用：
 *   chapterShots      main.js 的 edit:previewEdl / edit:reviewFilm
 *   currentVideoRel   剪映草稿导出时挑这一镜用哪份视频（提升画质那份优先）
 *   defaultEdl        没给 EDL 时的默认决定书（全留 + 相邻镜叠化）
 *   renderFilm        剪辑师工具 render_film 调它写草稿
 */

// 只用 readProject（挑章节、挑镜头）；写回 project.json 的活儿归 exportDraft 自己干。
import { readProject } from '../store.js'
import { layoutTimeline } from './edl.js'

/** 这一章里「有视频」的镜头，按镜号数字排序（S10 不排到 S1 后面）。 */
export function chapterShots(p, chapterId) {
  const list = (p.shots ?? []).filter((s) => (s.chapterId || chapterId) === chapterId)
  const withVideo = list.filter((s) => {
    const v = s.video?.versions?.length
      ? s.video.versions.find((x) => x.n === s.video.current) || s.video.versions.at(-1)
      : null
    return Boolean(v?.file)
  })
  return withVideo.sort((a, b) => {
    const na = Number(String(a.id).match(/S(\d+)/)?.[1] ?? 0)
    const nb = Number(String(b.id).match(/S(\d+)/)?.[1] ?? 0)
    return na - nb
  })
}

/** 这一镜当前选中的视频文件（相对项目目录）。提升画质那份优先。 */
export function currentVideoRel(shot, { preferHq = true } = {}) {
  const pick = (card) => {
    if (!card?.versions?.length) return ''
    const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
    return v?.file || ''
  }
  return (preferHq ? pick(shot.videoHq) : '') || pick(shot.video)
}

/**
 * 没给 EDL 时的默认决定书：全留、原样、相邻镜之间叠化。
 *
 * 原来这里是全 `cut`（硬切），结果「导剪映草稿」导出来永远没有转场，
 * 用户得在剪映里一镜一镜手动加 —— 那正是这套东西要省掉的活。
 * 现在默认给每两镜之间挂一个转场：EDL 里写 `fade`，剪映侧按「叠化」落。
 * 最后一镜没有「下一镜」，所以留 `cut`（validateEdl 也会把末镜的转场清掉）。
 *
 * @param {Array} shots
 * @param {string} chapterId
 * @param {{transition?:'cut'|'fade'|'dip', fadeSeconds?:number}} [o]
 */
export function defaultEdl(shots, chapterId, { transition = 'fade', fadeSeconds = 0.4 } = {}) {
  const n = shots.length
  return {
    v: 1,
    chapterId,
    targetSeconds: 0,
    notes:
      transition === 'cut'
        ? '默认：全部留下，原样拼接，硬切'
        : '默认：全部留下，原样拼接，相邻镜之间叠化',
    shots: shots.map((s, i) => ({
      id: s.id,
      keep: 'keep',
      transition: i === n - 1 ? 'cut' : transition,
      ...(i === n - 1 ? {} : { fadeSeconds }),
      reason: '默认全留',
    })),
  }
}

/**
 * 把这一章写成剪映草稿。
 *
 * 不渲染：只把时间线写成剪映能打开的草稿文件夹，
 * 转场/关键帧/调色/花字/贴纸都在剪映里继续改，最后在剪映里导出。
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {{edl?:object, withVoice?:boolean, withSubtitles?:boolean, subtitleMode?:'sentence'|'phrase',
 *          bgmPath?:string, extras?:object, onProgress?:Function}} opts
 */
export async function renderFilm(
  projectId,
  chapterId,
  {
    edl = null,
    withVoice = true,
    withSubtitles = true,
    subtitleMode = 'sentence',
    bgmPath = '',
    extras = null,
    onProgress,
  } = {},
) {
  const p = await readProject(projectId)
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || (p.chapters ?? [])[0]
  if (!ch) throw new Error('这个项目还没有章节，先把小说拆成章')

  const shots = chapterShots(p, ch.id)
  if (!shots.length) throw new Error('这一章还没有出好的视频，先把镜头生成成片再剪')

  const useEdl = edl || defaultEdl(shots, ch.id)
  const { validateEdl } = await import('./edl.js')
  const check = validateEdl(useEdl, shots)
  if (!check.ok) throw new Error(`剪辑决定书没通过校验：${check.errs.join('；')}`)
  for (const w of check.warns ?? []) onProgress?.({ phase: 'plan', message: w })

  const timeline = layoutTimeline(check.kept, 0.4)
  if (!timeline.length) throw new Error('剪辑决定书把镜头全剪掉了，没有可剪的东西')
  const totalSeconds = timeline.reduce((a, t) => a + t.seconds, 0)

  onProgress?.({
    phase: 'plan',
    message: `这一章留 ${timeline.length} 镜，约 ${totalSeconds.toFixed(1)} 秒`,
  })

  // —— 剪映草稿：唯一的一条路
  const { exportDraft, availability } = await import('../jianying/index.js')
  const av = availability()
  if (!av.ok) {
    throw new Error(
      av.reason === 'no-draft-root'
        ? '找不到剪映草稿目录。先在「设置 → 开发者 → 本地服务」里指定剪映草稿目录，或打开一次剪映让它自己记下来。'
        : '找不到剪映安装目录（缺 videoeditor.dll）。在「设置 → 开发者 → 本地服务」里指定剪映安装目录。',
    )
  }
  const r = await exportDraft(projectId, ch.id, {
    edl: useEdl,
    withVoice,
    withSubtitles,
    subtitleMode,
    bgmPath,
    extras: extras || {},
    onProgress,
  })
  const result = {
    ok: true,
    backend: 'jianying',
    dir: r.dir,
    name: r.name,
    seconds: r.seconds,
    placed: r.placed,
    skipped: r.missing ?? [],
    tracks: r.tracks,
    warned: r.warned ?? [],
  }

  // —— 记账不在这里做：exportDraft 自己已经往 p.jianyingDrafts 里写了一条
  // （core/jianying/index.js:304-318）。这里再往 p.films 写一条会多出一张卡：
  // filmsOf() 按 dir 去重只在两条 dir 完全相同时才合并，而这边记的 dir
  // 跟那边记的是同一个字符串，运气好能合并、运气不好就变成一张打不开的「成片」卡
  // （那种卡没有 file 字段，封面读不出来、播放/下载都点不动）。
  // 2026-12-05 用户要求砍掉 ffmpeg 直出之后，p.films 只剩历史老成片，不再有新入口往里写。

  onProgress?.({
    phase: 'done',
    message: `剪映草稿已导出：${result.name}（在剪映里双击打开）`,
  })

  return { ...result, warned: result.warned, totalSeconds, edlCheck: check, timeline }
}
