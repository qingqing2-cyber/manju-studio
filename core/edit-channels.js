/**
 * 剪辑通道 —— 决定「这一章怎么剪」。
 *
 * 只有一种形态：**一个视觉模型，兼管「看画面」和「排剪」**。
 *
 * 为什么把两条路合成一条：
 *   以前是「文字模型排剪」+「另配一个视觉模型看画面」两个独立配置，
 *   用起来要跑两次、点两个按钮，而且很容易只跑一半（看不出画面就排剪，
 *   或者看完画面忘了再排剪）。这本来就是同一条链路的两个步骤，
 *   合成一条才对，也才能让「看过画面」这件事不会漏。
 *
 * 服务商 = 能看图的供应商（智谱 / OpenAI / Claude / Gemini / OpenRouter / OpenCode Go）
 * 模型   = 该家的视觉型号
 *
 * 边界没变：**只产出建议，不动任何视频文件**。剪是用户在剪映里自己做的事。
 */

import path from 'node:path'
import { existsSync } from 'node:fs'
import { readProject, writeProject, projectPath, loadConfig } from './store.js'
import { planEdit } from './edit-planner.js'
import { shotContactSheet } from './frames.js'
import * as vision from './vision.js'

// ==================================================================== 通道信息

/**
 * 剪辑通道的「供应商清单」= 能看图的那些（由 vision.js 探测得出）。
 * 每个供应商带上它的视觉型号，界面上先选供应商再选模型。
 */
export function listEditProviders() {
  const cfg = loadConfig()
  const vs = vision.listVisionProviders()
  return vs.map((p) => ({
    id: p.providerId,
    label: p.label,
    kind: 'vision',
    // ready 来自「这家配没配 key」，不是硬编码 —— 没 key 的照样列，标未配置
    ready: p.ready,
    model: p.models[0] || '',
    models: p.models,
    note: p.ready
      ? '这家能看图，选中的模型会同时负责看画面和排剪。'
      : '这家还没配 key。填上之后它就能看画面并排剪了。',
    // 这台机器的实测事实（2026-11-05）：豆包 vision / Qwen-VL 当前账号不可用（404 / 无 key）
    docs: '',
    active: cfg.edit?.providerId === p.providerId,
  }))
}

/** 当前选中的剪辑通道（供应商 + 型号）。 */
export function currentChannel() {
  const cfg = loadConfig()
  const e = cfg.edit ?? {}
  const vs = vision.listVisionProviders()
  const providerId = e.providerId || ''
  const p = vs.find((x) => x.providerId === providerId)
  return {
    providerId,
    model: e.model || (p?.models?.[0] ?? ''),
    frames: Number(e.frames ?? 3) || 3,
    // 思考强度：剪辑通道自己存一份（cfg.edit.reasoningEffort），
    // 跟文本通道分开 —— 看画面要的是「快」，排剪要的是「想清楚」，两者诉求不同。
    effort: String(e.reasoningEffort || 'default'),
    provider: p || null,
  }
}

/** 这条通道能不能真跑（有供应商、有模型、且这家配了 key）。 */
export function channelStatus() {
  const c = currentChannel()
  if (!c.providerId) return { ok: false, reason: '还没选剪辑通道（设置 → 剪辑通道）' }
  if (!c.provider) return { ok: false, reason: `通道 ${c.providerId} 现在没有能看图的模型` }
  if (!c.model) return { ok: false, reason: '还没选模型' }
  if (!c.provider.ready) {
    return { ok: false, reason: `${c.provider.label} 还没配 key，到「文本模型」里填上就能用` }
  }
  return { ok: true, detail: `${c.provider.label} · ${c.model} · 每镜 ${c.frames} 帧` }
}

// ==================================================================== 分镜整理

/** 这一章里有视频的镜头，按镜号排序（和 film.filmShots 同一套排序语义）。 */
export function readyShots(p, chapterId) {
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')
  const all = (p.shots ?? []).filter((s) => (s.chapterId || ch.id) === ch.id)
  const withVideo = all.filter((s) => {
    const v = s.video?.versions?.length
      ? (s.video.versions.find((x) => x.n === s.video.current) || s.video.versions.at(-1))
      : null
    return Boolean(v?.file)
  })
  withVideo.sort((a, b) => {
    const na = Number(String(a.id).match(/S(\d+)$/)?.[1] ?? 0)
    const nb = Number(String(b.id).match(/S(\d+)$/)?.[1] ?? 0)
    return na - nb
  })
  return { ch, shots: withVideo }
}

/** 这一镜当前用的那个视频文件（相对项目根的路径）。 */
function curVideoFile(shot) {
  const v = shot?.video?.versions?.length
    ? (shot.video.versions.find((x) => x.n === shot.video.current) || shot.video.versions.at(-1))
    : null
  return v?.file || ''
}

// ==================================================================== 主流程

/**
 * 跑一遍剪辑通道：**先看画面，再排剪**。
 *
 * 两步是同一次调用里的两段，中间不需要用户再点一次 ——
 * 这是「一个模型兼管两件事」最直接的好处。
 *
 * @returns {{review, plan}}
 */
export async function runChannel(projectId, chapterId, { targetSeconds = 0, signal, onProgress } = {}) {
  const st = channelStatus()
  if (!st.ok) throw new Error(st.reason)

  const c = currentChannel()
  const p = readProject(projectId)
  const { ch, shots } = readyShots(p, chapterId)
  if (!shots.length) throw new Error('这一章还没有出好的视频，先出完再来排剪')

  // ---- 1. 看画面
  onProgress?.({ phase: 'vision', message: `用 ${c.provider.label} 看 ${shots.length} 镜的画面…` })
  const review = await reviewShotVisuals(projectId, chapterId, {
    providerId: c.providerId,
    model: c.model,
    frames: c.frames,
    effort: c.effort,
    signal,
    onProgress: (o) => onProgress?.({ phase: 'vision', ...o }),
  })

  // ---- 2. 带着画面结论排剪（用的是同一个模型，不是全局文本通道）
  onProgress?.({ phase: 'plan', message: '画面看完了，正在排剪…' })
  const plan = await planEdit(projectId, chapterId, {
    targetSeconds,
    signal,
    onProgress: (o) => onProgress?.({ phase: 'plan', ...o }),
    visualHints: reviewToHints(review),
    // 把选中的通道「摊平」成 chat() 认的形状：它只认 baseUrl/key/model/kind 这些
    llmOverride: {
      providerId: c.providerId,
      label: c.provider?.label || c.providerId,
      baseUrl: cfgBaseUrl(c.providerId),
      apiKey: cfgApiKey(c.providerId),
      model: c.model,
      kind: cfgKind(c.providerId),
      needsKey: true,
      temperature: 0.4,
      reasoningEffort: c.effort,
      // 智谱 4v 系列的 max_tokens 上限是 2048（实测 400 报「限制数值范围[1,2048]」），
      // 31 镜的决策 JSON 大约 1200-1800 token，2048 够用。超了会被整条拒掉。
      maxTokens: 2048,
    },
  })

  return { review, plan, channel: { providerId: c.providerId, model: c.model, frames: c.frames } }
}

/** 审片结果 → 排剪提示词用的 Map（镜号 → 一句话结论）。 */
function reviewToHints(review) {
  const byShot = new Map()
  for (const r of review.results ?? []) {
    if (r.ok && r.answer) byShot.set(r.id, r.answer)
  }
  return byShot
}

// 剪辑通道的 key/baseUrl/kind 都存在「文本模型」那一份里（同一家共用），
// 这里按 providerId 取出来，拼成 chat() 认的形状。
function cfgOf(providerId) {
  const cfg = loadConfig()
  return cfg.llm?.providers?.[providerId] ?? {}
}
function cfgBaseUrl(providerId) { return String(cfgOf(providerId).baseUrl || '') }
function cfgApiKey(providerId) { return String(cfgOf(providerId).apiKey || '') }
function cfgKind(providerId) { return cfgOf(providerId).kind || 'openai' }

// ==================================================================== 视觉审片

/**
 * 给每一镜抽几帧拼一张图，交给视觉模型判断「这镜画面有没有问题」。
 *
 * 它的产出不是剪辑决策，而是**给剪辑决策的额外依据**：
 *   模型原来只知道剧本上写着「烈日下空荡的柏油路」，
 *   现在知道「这一镜实际拍出来糊了 / 黑屏 / 人物走形」——
 *   那它才会建议把这镜删掉或者别用。
 */
export async function reviewShotVisuals(projectId, chapterId, {
  providerId, model, frames = 3, effort = '', onProgress, signal,
} = {}) {
  const p = readProject(projectId)
  const { ch, shots } = readyShots(p, chapterId)
  if (!shots.length) throw new Error('这一章还没有出好的视频')

  const vid = providerId || currentChannel().providerId
  if (!vid) throw new Error('还没选剪辑通道。到「设置 → 剪辑通道」里选一个能看图的模型')
  const mdl = model || currentChannel().model || ''

  const root = projectPath(p.id)
  const sheetDir = path.join(root, 'sheets')
  const results = []

  for (const [i, s] of shots.entries()) {
    if (signal?.aborted) throw new Error('已取消')
    const rel = curVideoFile(s)
    const abs = rel ? path.join(root, rel) : ''
    if (!abs || !existsSync(abs)) {
      results.push({ id: s.id, ok: false, error: '视频文件不在了' })
      continue
    }
    onProgress?.({ message: `看画面 ${s.id}`, index: i, total: shots.length })
    try {
      const dir = path.join(sheetDir, s.id)
      const { sheetPath } = await shotContactSheet(abs, dir, { frames, signal })
      const answer = await vision.visionChat({
        providerId: vid,
        model: mdl,
        messages: [{
          role: 'user',
          content: [
            '这是一段视频里抽的几帧（从左到右：开头、中间、结尾）。',
            '请用中文，按下面的编号一行一条，不要展开、不要客套：',
            '1) 画面：画面里有什么（只写关键对象和场景）',
            '2) 景别：特写/近景/中景/全景/远景，选一个',
            '3) 情绪：平静/紧张/温馨/悲伤/愤怒/搞笑/其他，选一个',
            '4) 动作：人物在做什么；没有人就写「无人物」',
            '5) 变化：这几帧之间画面有没有明显变化（有/没有）',
            '6) 缺陷：模糊/黑屏/人物变形/肢体错乱/文字乱码，没有就写「无」',
            '7) 同人：这几帧里的人物看起来是不是同一个角色（是/否/无人物）',
          ].join('\n'),
          images: [sheetPath],
        }],
        maxTokens: 700,
        reasoningEffort: effort,
        signal,
      })
      results.push({
        id: s.id,
        ok: true,
        sheet: path.relative(root, sheetPath).split(path.sep).join('/'),
        answer: String(answer.text || '').trim().slice(0, 600),
        model: answer.model,
      })
    } catch (e) {
      results.push({ id: s.id, ok: false, error: String(e.message).slice(0, 200) })
    }
  }

  const review = {
    id: `VR${(p.visualReviews ?? []).length + 1}`,
    chapterId: ch.id,
    at: new Date().toISOString(),
    providerId: vid,
    model: mdl,
    frames,
    results,
  }
  p.visualReviews = Array.isArray(p.visualReviews) ? p.visualReviews : []
  p.visualReviews.push(review)
  writeProject(p)
  onProgress?.({ message: `看完了：${results.filter((r) => r.ok).length}/${results.length} 镜` })
  return review
}

/**
 * 把排剪建议换算成「成片时间线」——纯函数，不碰文件。
 *
 * 跟 planToTimeline 的区别：**这一版不删镜**。
 * 用户明确要求过「不允许删分镜」，所以模型建议 cut 的镜不丢，
 * 只压成一个 0.6–1.0 秒的过场；其余镜按时长和起点从原片里取。
 *
 * @returns {Array<{id,start,duration,sourceIn,transition,cut,originalSeconds}>}
 */
export function planToFilmTimeline(plan, shots = []) {
  const byId = new Map((shots || []).map((s) => [s.id, s]))
  let cursor = 0
  const out = []
  for (const d of plan?.decisions || []) {
    const s = byId.get(d.id)
    if (!s) continue
    const orig = Number(s.duration) > 0 ? Number(s.duration) : (Number(d.originalSeconds) || 5)
    const isCut = d.keep === 'cut'
    const want = isCut
      ? Math.max(0.6, Math.min(1.0, orig))
      : Math.max(0.4, Math.min(Number(d.seconds) || orig, orig))
    // 起点不能越界，否则会取到空白
    const from = Math.min(Math.max(0, Number(d.sourceIn) || 0), Math.max(0, orig - want))
    out.push({
      id: d.id,
      start: cursor,
      duration: want,
      sourceIn: from,
      // 被压成过场的镜不参与转场，否则一闪一淡会更乱
      transition: isCut ? '硬切' : String(d.transition || '硬切'),
      cut: isCut,
      originalSeconds: orig,
    })
    cursor += want
  }
  return out
}

/** 最近一次审片结果（给界面显示、给排剪取用）。 */
export function latestReview(projectId, chapterId) {
  const p = readProject(projectId)
  const list = (p.visualReviews ?? []).filter((x) => x.chapterId === chapterId)
  return list.at(-1) ?? null
}

/**
 * 把 plan 换算成具体时间线（给「照这个剪」执行用）。纯函数，不碰文件。
 * sourceIn 是「从原片第几秒开始取」。
 */
export function planToTimeline(plan, shots) {
  const byId = new Map((shots || []).map((s) => [s.id, s]))
  let cursor = 0
  return (plan.decisions || []).filter((d) => d.keep !== 'cut').map((d) => {
    const s = byId.get(d.id)
    const item = {
      id: d.id,
      start: cursor,
      duration: d.seconds,
      sourceIn: Number(d.sourceIn) || 0,
      transition: d.transition || '硬切',
      originalSeconds: Number(s?.duration) || d.originalSeconds || 0,
    }
    cursor += d.seconds
    return item
  })
}
