/**
 * 字幕卡 —— 一镜一张，卡里列这一镜的所有字幕条。
 *
 * 为什么需要它（三个环节原来各管一段、互相不通）：
 *   1. 台词卡存「谁说了什么」，但不知道说的那几秒落在哪
 *   2. 转录算出了真实起止时间（lines[].start/end），写完却没人用
 *   3. 成片烧字幕时读台词卡，**整镜一条**：8 秒镜里有 3 句台词，
 *      就出一条 8 秒长的字幕，三句挤在一起
 *
 * 这个模块把三段接起来：字幕卡是「这一镜屏幕上该出现什么字、什么时候出现」的
 * 唯一权威。card.cues 里每条 { start, end, text, source }，source 标清
 * 是台词卡（lines）、转录（asr）还是手填（manual）。
 *
 * 落盘位置：
 *   project.json 里 shots[i].subtitleCard.cues  ← 软件里编辑的权威数据
 *   projects/<id>/subtitles/<镜号>.srt          ← 磁盘上能直接打开/导入剪映的
 *
 * 两个文件分开存：成片字幕在 films/ 下（跟成片同名），这里的在 subtitles/ 下
 * （一镜一份，是「素材级」的），删成片不会把字幕卡的文件带走。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { existsSync } from 'node:fs'

import { projectPath, readProject, writeProject, subDir, subDirIn } from './store.js'

/**
 * 这一镜属于哪一章 —— 决定 SRT 落在哪个子目录。
 *
 * 和 core/project-flow.js 里的 chapterGroupOf 是同一套规矩（那边管图/视频/配音，
 * 这边管字幕）：优先用镜头自己标的 chapterId；老数据只有一个默认章时就用那一章；
 * 都拿不到就返回空串，退回一级目录，绝不写进一个叫 undefined 的文件夹。
 */
function chapterGroupOf(p, shot) {
  const cid = String(shot?.chapterId || '').trim()
  if (cid) return cid
  const list = Array.isArray(p?.chapters) ? p.chapters : []
  return list.length === 1 ? String(list[0].id || '').trim() : ''
}

/** 一镜的字幕时长上限：超过这个就不像「一句字幕」了，提醒人拆。 */
const MAX_CUE_SECONDS = 8

// ==================================================================== 断句

/**
 * 断句规则 —— 抄自 Concat 0.2.11 的 captions.rs:974-1057。
 *
 * 为什么要抄这一套（而不是随便按长度切）：
 *   Concat 那套是「标点断句 + 每行 42 字 + 阅读速度 14 字/秒 + 停留 1–7 秒」，
 *   四个数是一起调出来的：42 字是中文竖屏一行的舒适上限，14 字/秒是中文默读
 *   速度，1–7 秒是「太短来不及看、太长显得停住」的区间。自己拍脑袋定值，
 *   出来就是「一句 30 字糊在屏幕上 0.3 秒」或者「4 个字停 9 秒」。
 *
 * 和 Concat 的差异（有意为之）：
 *   Concat 的 sentence 模式是「按标点切，再按 42 字折行」—— 它折出来的每一行
 *   都是独立标题，因为它的时间线允许一条字幕只占一行。
 *   我们这边字幕卡是按「一条 cue 一句话」组织（cuesForFilm / writeShotSrt 都这么吃），
 *   所以这里**不折行**，只切句；超长句在 cue 内部用换行符分隔，
 *   剪映/字幕渲染时会自己换行（draft.js 的 addText 支持 \n）。
 */

/** 每行最多多少字。抄 Concat 的 CAPTION_CHARS。 */
export const CAPTION_CHARS = 42

/** 中文默读速度：每秒几个字。抄 Concat 的 CHARS_PER_SECOND。 */
export const CAPTION_CHARS_PER_SECOND = 14

/** 一条字幕最短 / 最长停留（秒）。抄 Concat 的 [1.0, 7.0]。 */
export const CAPTION_MIN_SECONDS = 1.0
export const CAPTION_MAX_SECONDS = 7.0

/**
 * 不该在句末断掉的英文缩写。
 *
 * Concat 原版只靠「点后面跟空白」判断，于是 `Mr. Smith` 会被切成两句
 * （`Mr.` 单独一条字幕，屏幕上很怪）。这里加一层白名单兜住最常见的几个，
 * 其余行为完全照 Concat。
 */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd', 'co',
  'no', 'vol', 'fig', 'eg', 'ie', 'approx', 'dept', 'est', 'min', 'max',
])

/** 这一句最后那个词是不是缩写（`Mr.` / `e.g.` 这种）。 */
function endsWithAbbreviation(sentence) {
  const s = String(sentence ?? '').trim()
  if (!s.endsWith('.')) return false
  // 取最后一个词，去掉末尾的点，全小写后查表
  const m = s.match(/([A-Za-z.]+)\.$/)
  if (!m) return false
  const word = m[1].replace(/\./g, '').toLowerCase()
  return ABBREVIATIONS.has(word)
}

/**
 * 把一段文本切成句子。
 *
 * 规则（抄 Concat captions.rs:995-1019 的 sentences()）：
 *   · `.` `!` `?` 后面跟空白或到结尾才断 —— 所以 `3.5`、`e.g.`、`Mr.` 不断
 *   · CJK 的 `。` `！` `？` `；` 直接断（中文没有「后面跟空格」这回事）
 *   · 省略号 `…` `...` 也算断句点
 *   · 手写的换行强制断（作者敲了回车就是想要断）
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
  const src = String(text ?? '')
  if (!src.trim()) return []

  const out = []
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    // 先按 CJK 标点切（这些字符本身是断点，切完保留在句尾）
    // 再按英文标点切（要求后面跟空白或结尾）
    let buf = ''
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      buf += ch
      // CJK 断句符：句号 问号 叹号 分号 省略号
      if ('。！？；…'.includes(ch)) {
        // 连续标点（如「？！」「……」）一起收进同一句
        while (i + 1 < line.length && '。！？；…'.includes(line[i + 1])) {
          buf += line[++i]
        }
        out.push(buf.trim())
        buf = ''
        continue
      }
      // 英文断句符：后面是空白 / 结尾 / 引号收尾
      if ('.!?'.includes(ch)) {
        const next = line[i + 1]
        const isEnd = next === undefined || /\s/.test(next) || /["'”’)）]/.test(next)
        // 「3.5」「e.g.」这种：前面是数字且后面是数字，不当断点
        const prev = line[i - 1]
        const numeric = /\d/.test(prev || '') && /\d/.test(next || '')
        // 连续点（...）走省略号分支，不在这里断
        if (isEnd && !numeric && ch !== '.') {
          out.push(buf.trim())
          buf = ''
        } else if (isEnd && ch === '.' && !numeric) {
          // 一个点后跟空白：是断点，但先看是不是连续点
          let j = i
          while (j + 1 < line.length && line[j + 1] === '.') j++
          if (j > i) {
            // 连续点：吃掉，一起作为省略号
            buf += line.slice(i + 1, j + 1)
            i = j
            out.push(buf.trim())
            buf = ''
          } else if (endsWithAbbreviation(buf)) {
            // 缩写（Mr. / Dr. / e.g.）：不断，继续往后拼
            buf += ' '
            i += 1 // 跳过后面那个空格，避免拼出两个空格
          } else {
            out.push(buf.trim())
            buf = ''
          }
        }
      }
    }
    if (buf.trim()) out.push(buf.trim())
  }
  return out.filter((s) => s.length > 0)
}

/**
 * 按阅读速度给一句文本估算该停多久。
 *
 * 抄 Concat captions.rs:985-987：字数 / 14，夹在 [1, 7] 秒。
 * 为什么下限不是 0：0.3 秒的字幕人眼抓不住，等于没写。
 * 为什么上限是 7：再长观众会以为卡住了。
 */
export function estimateSeconds(text) {
  const chars = String(text ?? '').replace(/\s+/g, '').length
  if (!chars) return CAPTION_MIN_SECONDS
  const raw = chars / CAPTION_CHARS_PER_SECOND
  return Math.min(CAPTION_MAX_SECONDS, Math.max(CAPTION_MIN_SECONDS, raw))
}

/**
 * 超长句子折行：每行不超过 CAPTION_CHARS 字。
 *
 * 抄 Concat captions.rs:1021-1057 的 wrap_caption()：
 *   · 有空格的语言按词折（不把词劈开）
 *   · 无空格的语言（中文/日文）按字符硬切
 * 折出来的行用 \n 连起来，仍然算**一条** cue —— 因为字幕卡是一条一句，
 * 折行只是显示层面的事，不该变成两条独立字幕（那样时间会被劈成两半）。
 */
export function wrapCaption(text, chars = CAPTION_CHARS) {
  const s = String(text ?? '').trim()
  if (!s) return ''
  if (s.length <= chars) return s

  const hasSpace = /\s/.test(s)
  const lines = []
  let cur = ''

  if (hasSpace) {
    for (const word of s.split(/\s+/)) {
      if (!cur) cur = word
      else if ((cur + ' ' + word).length <= chars) cur += ' ' + word
      else { lines.push(cur); cur = word }
      // 单个词就超长：硬切
      while (cur.length > chars) {
        lines.push(cur.slice(0, chars))
        cur = cur.slice(chars)
      }
    }
    if (cur) lines.push(cur)
  } else {
    for (let i = 0; i < s.length; i += chars) lines.push(s.slice(i, i + chars))
  }
  return lines.join('\n')
}

/**
 * 一句话 → 一条 cue（含时间）。
 *
 * @param {string} text
 * @param {number} start 起点秒
 * @param {number} maxEnd 这一镜最晚能到哪（秒）；超出就夹住
 * @param {'sentence'|'phrase'} mode
 */
function cueOf(text, start, maxEnd, mode) {
  const wrapped = mode === 'phrase' ? String(text).trim() : wrapCaption(text)
  const want = estimateSeconds(text)
  let end = start + want
  if (Number.isFinite(maxEnd) && maxEnd > start) end = Math.min(end, maxEnd)
  return {
    start: Number(start.toFixed(2)),
    end: Number(end.toFixed(2)),
    text: wrapped,
    source: 'split',
    who: '',
  }
}

/**
 * 把一镜的字幕卡按断句规则重排。
 *
 * 两种模式（对标 Concat 的 oneTitlePerSentence / oneTitlePerPhrase）：
 *   'sentence'（默认）—— 标点切句，每句一条，停留按阅读速度估（1–7s）。
 *                        这是观众真正读得舒服的那一档。
 *   'phrase'          —— 不切句，保持字幕卡原样（一镜一条）。
 *                        这是老行为，留作对照和「就想整段显示」的场合。
 *
 * 时间怎么排（这是最容易错的地方）：
 *   切出来的句子按顺序排，每句从上一句结束的地方开始；
 *   如果某一镜的总时长 > 所有句子估时之和，把差额**均摊**回去
 *   （不然整条字幕会缩在镜头前半段，后半段没人说话却很空）。
 *   如果估时之和 > 镜头时长，就按比例压缩，但每句不低于 0.6 秒
 *   （低于这个数根本看不清）。
 *
 * @param {object} shot
 * @param {object} [o]
 * @param {'sentence'|'phrase'} [o.mode='sentence']
 * @param {number} [o.offset=0] 这一镜在成片里的起点（秒）
 * @returns {Array<{start,end,text,source,who}>}
 */
export function splitCues(shot, { mode = 'sentence', offset = 0 } = {}) {
  const dur = Number(shot?.duration) || 0
  const card = shot?.subtitleCard

  // phrase 模式：原样返回字幕卡（或老逻辑生成的那份）
  if (mode === 'phrase') {
    const cues = card?.cues?.length ? card.cues : buildCues(shot).cues
    return cues.map((c) => ({
      start: Number(offset) + Number(c.start || 0),
      end: Number(offset) + Number(c.end || 0),
      text: String(c.text || '').trim(),
      source: c.source || 'card',
      who: c.who || '',
    })).filter((c) => c.text && c.end > c.start)
  }

  // sentence 模式：先拿到「这一镜该说什么」（优先字幕卡，其次台词）
  const base = card?.cues?.length
    ? card.cues.map((c) => String(c.text || '').trim()).filter(Boolean).join(' ')
    : (shot?.lines ?? []).map((l) => String(l.text || '').trim()).filter(Boolean).join(' ')

  const sentences = splitSentences(base)
  if (!sentences.length) return []

  // 先按阅读速度估一遍，拿到「理想总长」
  const ideals = sentences.map((s) => estimateSeconds(s))
  const idealSum = ideals.reduce((a, b) => a + b, 0)

  // 缩放系数：镜头比估时长就摊开，比估时短就压缩
  let scale = 1
  if (dur > 0 && idealSum > 0) {
    scale = dur / idealSum
    // 压缩时不让任何一句掉到 0.6 秒以下
    if (scale < 1) {
      const floorSum = sentences.length * 0.6
      if (floorSum > dur) scale = dur / floorSum
    }
  }

  const out = []
  let cursor = Number(offset) || 0
  for (const [i, s] of sentences.entries()) {
    const want = Math.max(0.6, ideals[i] * scale)
    const end = cursor + want
    out.push({
      start: Number(cursor.toFixed(2)),
      end: Number(end.toFixed(2)),
      text: wrapCaption(s),
      source: 'split',
      who: '',
    })
    cursor = end
  }

  // 最后一秒的零头别留：如果整镜还有余量，补给最后一条（观感上更自然）
  const tail = (Number(offset) || 0) + dur
  if (dur > 0 && out.length && cursor < tail - 0.05) {
    out[out.length - 1].end = Number(tail.toFixed(2))
  }
  return out
}

// ==================================================================== 生成

/**
 * 从这一镜的现有素材推出一版字幕条。
 *
 * 优先级（高到低）：
 *   1. 已经有手改过的 subtitleCard.cues（不覆盖，除非 force）
 *   2. 转录结果（lines[].start/end + transcript）—— 有真实时间点，最可靠
 *   3. 台词卡按顺序均分这一镜的时长 —— 没有转录时的兜底
 *
 * 剧本卡上的 subtitle 不参与生成：它只是 lines 台词原文的派生显示值。
 * 观众看到的字一律以台词原文为准（曾把「老板招呼小月」这种画面概括当字幕）。
 *
 * 为什么没有台词就不生成：用户明确要求「这一幕没人说话就不要字幕」。
 */
export function buildCues(shot, { force = false } = {}) {
  const card = shot.subtitleCard
  if (!force && card?.cues?.length) return { cues: card.cues, source: 'keep', skipped: false }

  const duration = Number(shot.duration) || 0
  const lines = (shot.lines ?? []).filter((l) => String(l.text ?? '').trim())

  // 没台词的镜：字幕就是空的。这是有意的，不是漏了。
  if (!lines.length) {
    return { cues: [], source: 'empty', skipped: true }
  }

  // ---- 优先用转录的真实时间点
  const hasTiming = lines.every((l) => Number.isFinite(Number(l.end)) && Number(l.end) > Number(l.start ?? 0))
  if (hasTiming) {
    return {
      source: 'asr',
      skipped: false,
      cues: lines.map((l) => ({
        start: Number(l.start),
        end: Number(l.end),
        // 字幕给观众看：有转录用转录原话，否则用台词原文
        text: String(l.transcript || l.text).trim(),
        source: l.transcript ? 'asr' : 'lines',
        who: l.who || '',
      })),
    }
  }

  // ---- 没有转录：按台词长度比例把这一镜的时长分给各句
  // 不等分的原因是：一句 20 字和一句 4 字不该占一样长的时间。
  const totalChars = lines.reduce((a, l) => a + String(l.text).length, 0) || 1
  let cursor = 0
  const cues = lines.map((l) => {
    const share = (String(l.text).length / totalChars) * duration
    const start = cursor
    cursor += share
    return {
      start: Number(start.toFixed(2)),
      end: Number(cursor.toFixed(2)),
      text: String(l.text).trim(),
      source: 'lines',
      who: l.who || '',
    }
  })

  return { cues, source: 'lines', skipped: false }
}

// ==================================================================== 落盘

/** SRT 时间戳：00:00:01,000 */
function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  // 2026-12-06 审计：原来分四段各自取整（秒 Math.floor、毫秒 Math.round），
  // 1.9996 秒会算成 `00:00:01,1000` —— 4 位毫秒，不是合法 SRT 时间戳，
  // 剪映/PotPlayer 读这一条要么错位要么整条丢掉；59.9995 这类跨分钟的
  // 也会各自进位不联动。改成先把总毫秒一次取整，再往下拆，进位自然正确。
  const totalMs = Math.round(s * 1000)
  const h = Math.floor(totalMs / 3600000)
  const m = Math.floor((totalMs % 3600000) / 60000)
  const ss = Math.floor((totalMs % 60000) / 1000)
  const ms = totalMs % 1000
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

/** 字幕条 → SRT 文本。 */
export function cuesToSrt(cues) {
  // 2026-12-06 审计：编号原来是 `map` 的原始下标 +1，空文本条被 filter 掉之后
  // 编号就断了（1 → 3）。SRT 的序号本该连续，断号会让一部分播放器/剪辑软件
  // 把后面几条当无效丢掉。改成先筛再编号。
  const out = []
  for (const c of cues || []) {
    const text = String(c.text || '').trim()
    if (!text) continue
    // 结束时间不晚于开始时间（数据坏了 / 时间戳是 NaN）时，SRT 里是一条
    // 零长度字幕，部分播放器会直接跳过整条。给一个最短 0.2 秒的兜底，
    // 至少让这句话能被看到。
    const start = Math.max(0, Number(c.start) || 0)
    const rawEnd = Number(c.end)
    const end = Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + 0.2
    out.push(`${out.length + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${text}\n`)
  }
  return out.join('\n')
}

/**
 * 这一镜的字幕文件在磁盘上的位置（相对项目根）。
 *
 * 带章节时落在章节目录里：subtitles/C01/S01.srt —— 和视频/图片保持同一套
 * 「按章分目录」的规矩，一集几十上百个字幕文件才不至于全铺在一个目录。
 * chapterId 缺省 = 老的一级目录，老项目原样能读。
 */
export function srtRelPath(shotId, chapterId = '') {
  const grp = String(chapterId || '').trim()
  return grp ? `subtitles/${grp}/${shotId}.srt` : `subtitles/${shotId}.srt`
}

/** 把一镜的字幕写进磁盘（subtitles/<章节>/<镜号>.srt）。返回相对路径。 */
export async function writeShotSrt(projectId, shotId, cues, chapterId = '') {
  const grp = String(chapterId || '').trim()
  const dir = grp ? subDirIn(projectId, 'subtitles', grp) : subDir(projectId, 'subtitles')
  const abs = path.join(dir, `${shotId}.srt`)
  await fs.writeFile(abs, cuesToSrt(cues), 'utf8')
  return srtRelPath(shotId, grp)
}

// ==================================================================== 编辑接口

/**
 * 重新生成这一镜的字幕卡（从台词/转录推一版），并落盘 SRT。
 * @param {boolean} force true = 覆盖现有的手改内容
 */
export async function regenSubtitleCard(projectId, shotId, { force = false } = {}) {
  const p = readProject(projectId)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)

  const built = buildCues(shot, { force })
  const now = new Date().toISOString()
  shot.subtitleCard = {
    cues: built.cues,
    source: built.source,
    at: now,
    versions: appendVersion(shot.subtitleCard?.versions, built.cues),
  }

  // 落盘 SRT：空字幕也写空文件 —— 「这一镜没人说话」是个事实，值得留档
  shot.subtitleSrt = await writeShotSrt(projectId, shotId, built.cues, chapterGroupOf(p, shot))
  writeProject(p)

  return {
    shotId,
    cues: built.cues,
    source: built.source,
    skipped: built.skipped,
    srt: shot.subtitleSrt,
    warnings: warningsOf(built.cues, shot.duration),
  }
}

/** 批量：这一章所有镜。 */
export async function regenChapterSubtitles(projectId, chapterId, { force = false, onProgress } = {}) {
  const p = readProject(projectId)
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')
  const shots = (p.shots ?? []).filter((s) => (s.chapterId || ch.id) === ch.id)
  if (!shots.length) throw new Error('这一章还没有分镜')

  const results = []
  for (const [i, s] of shots.entries()) {
    onProgress?.({ message: `生成字幕 ${s.id}（${i + 1}/${shots.length}）` })
    try {
      results.push(await regenSubtitleCard(projectId, s.id, { force }))
    } catch (e) {
      results.push({ shotId: s.id, error: e.message })
    }
  }
  return { count: results.length, results }
}

/** 改某一条字幕（改字 / 改起止）。 */
export async function patchCue(projectId, shotId, index, patch = {}) {
  const p = readProject(projectId)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const card = shot.subtitleCard
  if (!card?.cues?.length) throw new Error('这一镜还没有字幕卡，先点生成')

  const i = Number(index)
  if (!Number.isInteger(i) || i < 0 || i >= card.cues.length) throw new Error('这条字幕不存在')
  const cur = card.cues[i]
  const next = { ...cur }

  if (typeof patch.text === 'string') next.text = patch.text.trim()
  if (patch.start !== undefined) {
    const v = Number(patch.start)
    if (!Number.isFinite(v) || v < 0) throw new Error('起点要是不小于 0 的数字')
    next.start = Number(v.toFixed(2))
  }
  if (patch.end !== undefined) {
    const v = Number(patch.end)
    if (!Number.isFinite(v) || v <= 0) throw new Error('终点要是大于 0 的数字')
    next.end = Number(v.toFixed(2))
  }
  // 起点翻过终点就是错的数据，直接拒掉，别写进去等人踩
  if (next.end <= next.start) throw new Error(`这条字幕的终点（${next.end}s）要在起点（${next.start}s）之后`)

  card.cues[i] = next
  card.source = 'manual'
  card.at = new Date().toISOString()
  shot.subtitleSrt = await writeShotSrt(projectId, shotId, card.cues, chapterGroupOf(p, shot))
  writeProject(p)
  return { cues: card.cues, srt: shot.subtitleSrt }
}

/** 加一条字幕。 */
export async function addCue(projectId, shotId, cue = {}) {
  const p = readProject(projectId)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  shot.subtitleCard = shot.subtitleCard || { cues: [], source: 'manual', versions: [] }

  const duration = Number(shot.duration) || 5
  const last = shot.subtitleCard.cues.at(-1)
  // 夹到这一镜的时长内：超出镜头的字幕在成片里是看不见的，
  // 写进去只会让人以为「我加了啊怎么没显示」。镜尾已满就往前挤 2 秒。
  let start = Number(cue.start ?? last?.end ?? 0)
  if (duration > 0 && start >= duration) start = Math.max(0, duration - 2)
  const end = Math.min(duration > 0 ? duration : start + 2, Number(cue.end ?? start + 2))
  if (!(end > start)) throw new Error('这一镜的时长不够放下新字幕了（加在镜尾会看不见）')

  shot.subtitleCard.cues.push({
    start: Number(start.toFixed(2)),
    end: Number(end.toFixed(2)),
    text: String(cue.text ?? '').trim(),
    source: 'manual',
    who: String(cue.who ?? ''),
  })
  shot.subtitleCard.source = 'manual'
  shot.subtitleCard.at = new Date().toISOString()
  shot.subtitleSrt = await writeShotSrt(projectId, shotId, shot.subtitleCard.cues, chapterGroupOf(p, shot))
  writeProject(p)
  return { cues: shot.subtitleCard.cues, srt: shot.subtitleSrt }
}

/** 删一条字幕。 */
export async function deleteCue(projectId, shotId, index) {
  const p = readProject(projectId)
  const shot = (p.shots ?? []).find((s) => s.id === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const cues = shot.subtitleCard?.cues ?? []
  const i = Number(index)
  if (!Number.isInteger(i) || i < 0 || i >= cues.length) throw new Error('这条字幕不存在')
  cues.splice(i, 1)
  shot.subtitleCard.source = 'manual'
  shot.subtitleCard.at = new Date().toISOString()
  shot.subtitleSrt = await writeShotSrt(projectId, shotId, cues, chapterGroupOf(p, shot))
  writeProject(p)
  return { cues, srt: shot.subtitleSrt }
}

// ==================================================================== 成片取值

/**
 * 成片时按「这一镜在成片里的起始时间」把字幕卡的时间点平移上去。
 *
 * 字幕卡的 start/end 是**这一镜自己的时间轴**（从 0 开始），
 * 成片里这一镜可能从第 12 秒开始，所以要整体加上 cursor。
 */
export function cuesForFilm(shot, cursorSeconds) {
  const cues = shot.subtitleCard?.cues ?? []
  const base = Number(cursorSeconds) || 0
  return cues
    .map((c) => ({
      start: base + Number(c.start || 0),
      end: base + Number(c.end || 0),
      text: String(c.text || '').trim(),
    }))
    .filter((c) => c.text && c.end > c.start)
}

// ==================================================================== 杂项

function appendVersion(versions, cues) {
  const arr = Array.isArray(versions) ? versions : []
  // 只留最近 5 版，别把 project.json 撑大
  const next = [...arr, { at: new Date().toISOString(), cues }].slice(-5)
  return next
}

/** 眼睛看得出来的问题：太长的、叠在一起的。 */
function warningsOf(cues, duration) {
  const w = []
  const dur = Number(duration) || 0
  for (const [i, c] of (cues || []).entries()) {
    const len = Number(c.end) - Number(c.start)
    if (len > MAX_CUE_SECONDS) w.push(`第 ${i + 1} 条有 ${len.toFixed(1)} 秒，一句话字幕通常不超过 ${MAX_CUE_SECONDS} 秒`)
    if (dur > 0 && Number(c.end) > dur + 0.05) w.push(`第 ${i + 1} 条结束在 ${Number(c.end).toFixed(2)}s，超出这一镜的 ${dur}s`)
  }
  // 相邻重叠
  for (let i = 1; i < (cues || []).length; i++) {
    if (Number(cues[i].start) < Number(cues[i - 1].end) - 0.01) {
      w.push(`第 ${i} 条和第 ${i + 1} 条时间叠在一起了`)
    }
  }
  return w
}
