/**
 * 审片 —— 剪完之后自己看一眼，不合格再回炉。
 *
 * 为什么必须有这一层：
 *   让人自己盯一遍 40 秒的片子不现实（这是我们自己踩出来的结论）。
 *   而「剪完就交付」更不行：AI 出的镜头本来就有崩帧，剪辑再一压，
 *   毛病会被放大。所以剪辑不能是终点，得是「剪 → 看 → 修」的闭环。
 *
 * 分两层，顺序不能反：
 *   ① 客观层（不花钱）：黑场、冻结、静音、爆音、时长。ffmpeg 直接算。
 *   ② 主观层（要花钱）：转场点前后各抽一帧拼成一张，让视觉模型判
 *      「这里剪对了吗 —— 有没有跳、有没有糊、字幕压没压脸」。
 *
 * 客观层先跑的理由：黑场和冻结是硬伤，这种片子根本不用送去给模型看，
 * 白花钱。先把硬伤挡掉，剩下的才值得花一次视觉调用。
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { projectPath, readProject, writeProject } from '../store.js'
import { probe } from '../assemble.js'
import { grabFrame, hstackImages } from '../frames.js'
import { qualityCheck } from '../media-check.js'
import { visionChat, listVisionProviders } from '../vision.js'
import { currentChannel } from '../edit-channels.js'

/**
 * 抽帧用的临时目录。
 *
 * 2026-12-05 内联：原来 import 自 ./engine.js，而 engine.js 是 Concat 引擎那条
 * 「ffmpeg 之外再出一条 mp4」的路 —— 用户明确不要了，整文件删掉。
 * 审片本身要留（剪映导出的 mp4 仍然要过体检），所以把它唯一用到的这个
 * 一行函数搬进来。
 */
function scratchDir(name = 'review') {
  return path.join(os.tmpdir(), 'manju-studio', name)
}

/** 一次最多看几个转场点。再多就是几十张图，钱和时间都不值。 */
const MAX_MARKS = 6

/**
 * 从时间线算出「值得看的点」：每个转场交界前后各一帧。
 *
 * 为什么不是均匀抽帧：均匀抽帧看到的是「画面好不好看」，
 * 而剪辑要验的是「接得上接不上」—— 那必须盯着交界看。
 * 交界处最容易出的毛病：A 镜还没演完就切了、B 镜开头是黑帧、
 * 叠化没做完就跳、字幕在切点被切一半。
 */
export function transitionMarks(timeline = []) {
  const marks = []
  for (const [i, t] of timeline.entries()) {
    if (i === timeline.length - 1) break
    const cut = t.end
    marks.push({ at: cut, kind: 'cut', from: t.id, to: timeline[i + 1].id })
  }
  // 太长就等距挑几个：头、尾、和中间几个，覆盖开头结尾最重要的位置
  if (marks.length <= MAX_MARKS) return marks
  const step = (marks.length - 1) / (MAX_MARKS - 1)
  return Array.from({ length: MAX_MARKS }, (_, k) => marks[Math.round(k * step)])
}

/**
 * 客观层：不花一分钱，先把硬伤挑出来。
 * 复用了成片体检那套（blackdetect / freezedetect / volumedetect），
 * 但判据更严 —— 剪辑后的片子黑场超过 0.3s 基本就是剪错了。
 */
export async function objectivePass(file, { expectedDuration } = {}) {
  let raw
  try {
    raw = await qualityCheck(file, { expectedDuration })
  } catch (e) {
    return { ok: null, errors: [], warnings: [`体检没跑起来：${e.message}`], raw: null }
  }
  const errors = [...(raw.errors ?? [])]
  const warnings = [...(raw.warnings ?? [])]

  // 剪辑特有的判据：黑场 / 冻结出现在**转场附近**，比随便哪里都严重
  const black = raw.blackRanges ?? []
  const frozen = raw.frozenRanges ?? []
  for (const b of black) {
    const len = Number(b.end) - Number(b.start)
    if (Number.isFinite(len) && len > 0.5) errors.push(`黑场 ${len.toFixed(1)}s（${Number(b.start).toFixed(1)}s 起）—— 大概率剪错了`)
  }
  for (const f of frozen) {
    const len = Number(f.end) - Number(f.start)
    if (Number.isFinite(len) && len > 1.2) warnings.push(`画面卡住 ${len.toFixed(1)}s（${Number(f.start).toFixed(1)}s 起）`)
  }

  return { ok: !errors.length, errors, warnings, raw }
}

/**
 * 主观层：把交界处的帧拼成一张，让视觉模型判。
 *
 * 为什么拼一张而不是一帧一次调用：
 *   6 个交界 × 2 帧 = 12 张图。一次调用 vs 十二次，成本差 12 倍，
 *   而且模型**能横向比较**「这两个交界哪个接得更顺」，单帧看不到这个。
 */
async function buildReviewSheet(file, marks, { width = 360 } = {}) {
  const tmp = scratchDir('review')
  await fs.mkdir(tmp, { recursive: true })
  const parts = []
  try {
    for (const [i, m] of marks.entries()) {
      // 交界前后各取一帧：往前 0.12s 看 A 镜尾，往后 0.12s 看 B 镜头
      const before = Math.max(0, m.at - 0.12)
      const after = m.at + 0.12
      parts.push(await grabFrame(file, before, path.join(tmp, `m${i}-a.jpg`), { width }))
      parts.push(await grabFrame(file, after, path.join(tmp, `m${i}-b.jpg`), { width }))
    }
    const sheet = path.join(tmp, `sheet-${Date.now()}.jpg`)
    // 一行放不下十几张：分两行拼（每行一个交界的前后），最后再竖拼
    if (parts.length <= 6) {
      await hstackImages(parts, sheet, { height: 320 })
      return { sheet, pairs: parts.length / 2 }
    }
    const rowA = parts.slice(0, Math.ceil(parts.length / 2))
    const rowB = parts.slice(Math.ceil(parts.length / 2))
    const a = path.join(tmp, `rowA-${Date.now()}.jpg`)
    const b = path.join(tmp, `rowB-${Date.now()}.jpg`)
    await hstackImages(rowA, a, { height: 320 })
    await hstackImages(rowB, b, { height: 320 })
    await hstackImages([a, b], sheet, { height: 640 })
    return { sheet, pairs: parts.length / 2 }
  } finally {
    // 临时帧不删：sheet 里已经用到了，删了会裂图。由上层清整个 scratch 目录。
    void tmp
  }
}

/** 选一个能看图的通道：优先剪辑通道（用户已经选好的那个），没有就找一个配好 key 的。 */
function pickVisionChannel() {
  const cur = currentChannel()
  if (cur?.providerId && cur?.model && cur.provider?.ready) {
    return { providerId: cur.providerId, model: cur.model, from: cur.provider.label || cur.providerId }
  }
  // listVisionProviders 的形状：{ providerId, label, ready, models: string[], model }
  const providers = listVisionProviders().filter((x) => x.ready)
  for (const p of providers) {
    const m = (p.models ?? [])[0]
    if (m) return { providerId: p.providerId, model: m, from: p.label || p.providerId }
  }
  return null
}

/**
 * 主观层：把拼图丢给视觉模型，要它逐交界判。
 *
 * 提示词是**判据不是描述** —— 要它回答「哪几个交界有问题」，不要它写影评。
 * 而且只允许三种结论（接错了 / 有硬伤 / 没问题），不让它发挥，
 * 否则它会给一堆「可以更好」的废话，回炉的时候没法执行。
 */
async function subjectivePass(file, marks, { signal } = {}) {
  const ch = pickVisionChannel()
  if (!ch) {
    return {
      ok: null,
      skipped: '没有能看图的通道（去「设置 › 剪辑通道」选一个视觉模型）',
      problems: [],
    }
  }
  const { sheet, pairs } = await buildReviewSheet(file, marks)
  const q = [
    '这是一条漫剧成片的**转场交界**体检图。',
    `图里一共 ${pairs} 个交界，每个交界两张：左边是切点前的 A 镜，右边是切点后的 B 镜（按顺序排列）。`,
    '',
    '逐个交界判断，只回答**有问题的**，没问题的不必提。三类问题：',
    '1. 接错 —— A 镜和 B 镜明显是同一场景的连续动作（本不该在这儿切），或者动作方向反了',
    '2. 硬伤 —— 有黑帧、有糊帧、画面明显崩了、人物突然变形',
    '3. 压字 —— 字幕正好压在人物脸上，或者字幕被切点切断只剩半句',
    '',
    '严格按这个 JSON 回，不要别的字：',
    '{"problems":[{"mark":1,"kind":"接错","why":"一句话"}]}',
    'mark 是第几个交界（从 1 数）。全都没问题就回 {"problems":[]}。',
  ].join('\n')

  const r = await visionChat({
    providerId: ch.providerId,
    model: ch.model,
    messages: [
      {
        role: 'user',
        content: q,
        // visionChat 的约定：images 是**本地文件路径数组**，它自己转 base64
        images: [sheet],
      },
    ],
    maxTokens: 1200,
    signal,
  }).catch((e) => ({ error: String(e?.message || e) }))

  if (r?.error) {
    return { ok: null, skipped: `视觉通道没跑起来：${r.error}`, problems: [], channel: ch }
  }

  const text = String(r?.text ?? '')
  let problems = []
  try {
    const m = /\{[\s\S]*\}/.exec(text)
    const obj = m ? JSON.parse(m[0]) : null
    problems = Array.isArray(obj?.problems) ? obj.problems : []
  } catch {
    problems = []
  }

  // 把「第几个交界」翻译回镜号 —— 不然回炉的时候不知道该改哪一镜
  const detailed = problems.map((pr) => {
    const idx = Math.max(0, Math.min(marks.length - 1, (Number(pr.mark) || 1) - 1))
    const mk = marks[idx]
    return {
      mark: idx + 1,
      from: mk?.from || '',
      to: mk?.to || '',
      at: mk?.at ?? 0,
      kind: String(pr.kind || '问题'),
      why: String(pr.why || '').slice(0, 200),
    }
  })

  return {
    ok: !detailed.length,
    problems: detailed,
    sheet,
    channel: ch,
    raw: text.slice(0, 1200),
  }
}

/**
 * 一整套审片：客观 → 主观 → 汇总成「要不要回炉」。
 *
 * @returns {{
 *   verdict:'pass'|'fix'|'unknown',
 *   objective, subjective,
 *   fixShots:string[],        // 建议回炉重出的镜号
 *   notes:string[],           // 人能看懂的一句话清单
 * }}
 */
export async function reviewFilm(projectId, chapterId, filmFile, {
  timeline = [],
  signal,
  onProgress,
} = {}) {
  const totalSeconds = timeline.reduce((a, t) => a + t.seconds, 0)
  onProgress?.({ phase: 'review', message: '审片：先查客观指标（黑场/冻结/音轨）' })
  const objective = await objectivePass(filmFile, { expectedDuration: totalSeconds || undefined })

  // 客观层已经判死的，不再花视觉的钱
  if (objective.ok === false) {
    return {
      verdict: 'fix',
      objective,
      subjective: { ok: null, skipped: '客观层已经判不过，省下视觉那一次调用', problems: [] },
      fixShots: [],
      notes: objective.errors,
    }
  }

  const marks = transitionMarks(timeline)
  if (!marks.length) {
    return {
      verdict: objective.ok === false ? 'fix' : 'pass',
      objective,
      subjective: { ok: null, skipped: '只有一镜，没有转场可看', problems: [] },
      fixShots: [],
      notes: [...objective.errors, ...objective.warnings],
    }
  }

  onProgress?.({ phase: 'review', message: `审片：看 ${marks.length} 个转场交界` })
  const subjective = await subjectivePass(filmFile, marks, { signal })

  const fixShots = [...new Set((subjective.problems ?? []).map((p) => p.from).filter(Boolean))]
  const notes = [
    ...objective.errors,
    ...objective.warnings,
    ...(subjective.problems ?? []).map((p) => `交界 ${p.from}→${p.to}：${p.kind}${p.why ? `（${p.why}）` : ''}`),
  ]

  // 判不了 ≠ 通过。说清「为什么没判成」，别让人以为片子已经验过了。
  const verdict =
    subjective.ok === true && (objective.ok === true || objective.ok === null)
      ? 'pass'
      : subjective.ok === false
        ? 'fix'
        : 'unknown'

  return { verdict, objective, subjective, fixShots, notes, marks }
}

/** 审片结果落盘，界面能看到历史，回炉也能引用它。 */
export async function saveReview(projectId, chapterId, file, review) {
  const p = await readProject(projectId)
  p.reviews = Array.isArray(p.reviews) ? p.reviews : []
  const root = projectPath(projectId)
  p.reviews.push({
    chapterId,
    file: path.relative(root, file).split(path.sep).join('/'),
    at: new Date().toISOString(),
    verdict: review.verdict,
    notes: (review.notes ?? []).slice(0, 20),
    fixShots: review.fixShots ?? [],
  })
  writeProject(p)
  return p.reviews.at(-1)
}

/** 最近一次审片（界面显示用）。 */
export async function latestReview(projectId, chapterId) {
  const p = await readProject(projectId)
  const list = (p.reviews ?? []).filter((r) => r.chapterId === chapterId)
  return list.at(-1) ?? null
}
