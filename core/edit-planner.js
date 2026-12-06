/**
 * AI 剪辑决策（方案 1：选段与节奏）。
 *
 * 边界说清楚：AI 只**给建议**，不乱动东西。
 *   - 它读分镜表，输出每镜「全留 / 缩短到 N 秒 / 丢掉」+ 转场 + 卡点
 *   - 输出落成一份 review，人在界面上看得到、可以推翻
 *   - 真正执行仍然走 film.renderChapter（人点「照这个剪」才动）
 *
 * 为什么不直接让它剪：本地 8B 模型的节奏判断不稳，让它直接改文件等于
 * 把成片质量押在一个不可靠的决策上。先给建议、人点头，是这个成本下最稳的做法。
 */

import { readProject } from './store.js'
import { chat } from './llm.js'
import { sizeFor } from './project-flow.js'

/**
 * 给模型看的分镜摘要：只发现场信息，不发全文，省 token。
 *
 * 重点是把**台词的真实时间点**带上（转录或字幕卡算出来的），
 * 因为模型原来只知道「这一镜 6 秒有 2 句台词」，不知道每句实际占多久 ——
 * 它会把「压到 4 秒」建议出来，结果把那句 5 秒的台词截断。
 * 有了 start/end，它才能算出「压到几秒不会切掉话」。
 */
function shotsForPrompt(shots) {
  return shots.map((s, i) => {
    const dur = Number(s.duration) || 0
    const lines = (s.lines ?? []).filter((l) => String(l.text ?? '').trim())

    // 字幕卡的时间点是**最权威的**：它是用户在字幕标签里看着改过的，
    // 转录只填了 lines[].start/end，而字幕卡两条都有。所以先把字幕卡读出来。
    const cueCues = (s.subtitleCard?.cues ?? []).filter((c) => String(c.text ?? '').trim())
    const cueSec = cueCues.reduce((a, c) => a + Math.max(0, Number(c.end) - Number(c.start)), 0)

    // 台词带时间点：优先 lines 上的转录结果，其次字幕卡（按顺序对应）
    const timed = lines.map((l, idx) => {
      const fromLine = Number.isFinite(Number(l.start)) && Number.isFinite(Number(l.end))
        ? { start: Number(l.start), end: Number(l.end) }
        : null
      const fromCue = cueCues[idx]
        ? { start: Number(cueCues[idx].start), end: Number(cueCues[idx].end) }
        : null
      const span = fromLine || fromCue || { start: null, end: null }
      return {
        who: l.who || '',
        text: String(l.text).slice(0, 60),
        start: span.start,
        end: span.end,
      }
    })

    const hasTiming = timed.some((l) => l.end != null)
    const speech = timed.map((l) => {
      const span = l.end != null && l.start != null ? `（${l.start.toFixed(1)}-${l.end.toFixed(1)}s）` : ''
      return `${l.who}：${l.text}${span}`
    }).join('；').slice(0, 200)

    // 说话总时长：优先台词的时间点，其次字幕卡整体
    let speechSeconds = 0
    if (hasTiming) {
      speechSeconds = timed.reduce((a, l) => a + Math.max(0, (l.end ?? 0) - (l.start ?? 0)), 0)
    } else if (cueSec > 0) {
      speechSeconds = cueSec
    }

    return {
      n: i + 1,
      id: s.id,
      seconds: dur,
      shotSize: s.shotSize || '',
      camera: s.cameraMove || '',
      visual: String(s.visualZh || '').slice(0, 120),
      lines: speech,
      // 只在有话要说的时候给这两个字段，空镜带上去反而干扰
      ...(speechSeconds > 0
        ? {
          speechSeconds: Number(speechSeconds.toFixed(2)),
          // 这一镜最短能压到多少（留 0.3 秒余量，别把话切掉）
          minSeconds: Number(Math.min(dur, speechSeconds + 0.3).toFixed(2)),
        }
        : {}),
      sfx: String(s.sfx || '').slice(0, 60),
      transition: String(s.transition || ''),
    }
  })
}

const SYSTEM = `你是漫剧剪辑师。你的任务不是写剧本，是给出**剪辑决策**：
哪些镜头留全场、哪些该缩短、哪些该整段丢掉，以及镜头之间用什么转场。
判据只有四条：
1. 观众看不懂就完蛋 —— 情节必需的镜头不能删。
2. 拖沓就没人看 —— 超过 8 秒还没新信息的镜头要缩短。
3. 节奏要有起伏 —— 连续多镜都是同一景别时，中间插一刀不同的。
4. **台词不能被切掉** —— 分镜里带 speechSeconds / minSeconds 的镜头，
   缩到比 minSeconds 还短就会把话切断，那是废片。

只输出 JSON，不要解释。`

function buildPrompt({ shots, targetSeconds, styleId, visualHints }) {
  const list = shotsForPrompt(shots)
  const total = list.reduce((a, s) => a + s.seconds, 0)
  const timedCount = list.filter((s) => s.speechSeconds != null).length

  // 视觉审片的结论：只有跑过「看画面」才有。它的价值是让模型知道
  // 「实际拍出来的画面」和「剧本写的描述」可能不一样。
  const visualBlock = visualHints?.size
    ? `\n【实际画面（视觉模型看抽帧后说的）】\n这些是**真实拍出来的画面**，和上面的「画面描述」（剧本写的）可能不一样。看到缺陷的镜优先考虑删或压短。\n${JSON.stringify(
      Object.fromEntries([...visualHints.entries()].map(([id, ans]) => [id, String(ans).replace(/\s+/g, ' ').slice(0, 200)])), null, 0,
    )}\n`
    : ''

  return `给下面这一章的分镜做剪辑决策。

【现状】
共 ${list.length} 镜，合计 ${Math.round(total)} 秒。目标控制在 ${targetSeconds} 秒左右。
${timedCount ? `其中 ${timedCount} 镜带台词真实时间点（speechSeconds = 这一镜里说话总时长，minSeconds = 压到这么多就会切到话）。` : ''

}【分镜】
${JSON.stringify(list, null, 1)}
${visualBlock}

【要输出的 JSON】
{
  "decisions": [
    {
      "id": "C01-S01",
      "keep": "full" | "trim" | "cut",
      "seconds": 数字（keep=trim 时给缩短后的秒数；full/cut 可以省略）,
      "transition": "硬切 | 叠化" ,
      "reason": "一句话说清为什么（要具体到画面内容，别写「节奏需要」这种空话）"
    }
  ],
  "notes": "整体节奏的一句话说明（例如「前三镜铺垫偏慢，建议把 S02 压到 4 秒」)"
}

【要求】
- 每个分镜都要有一条 decision，一个都不能漏，id 必须和上面完全一致。
- 全部 keep=full 的秒数相加要接近 ${targetSeconds} 秒；超了就靠 trim / cut 压下来。
- **trim 的秒数绝不能小于那一镜的 minSeconds**（有 minSeconds 字段的镜）。
  那会把正在说的话切断，观众听到半句话 —— 这是硬错误，不是风格问题。
- 有台词说有话的镜优先靠「压掉说话前后的空白」来省时间，而不是砍话。
- cut 最多删 20%（再多就不是同一章了）。
- 说话人正在讲话的镜头不要 cut（台词必须让人听见）。
- transition 只能写「硬切」或「叠化」两种，别发明别的手法。`
}

/**
 * 跑一次剪辑决策。
 *
 * @returns {{decisions:Array, notes:string, originalSeconds:number, plannedSeconds:number}}
 */
export async function planEdit(projectId, chapterId, { targetSeconds = 0, signal, onProgress, visualHints = null, llmOverride = null } = {}) {
  const p = readProject(projectId)
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || p.chapters?.[0]
  if (!ch) throw new Error('这一章不存在')

  // 只对已经有视频的镜头做决策 —— 没出片的镜没法剪
  const all = (p.shots ?? []).filter((s) => (s.chapterId || ch.id) === ch.id)
  const shots = all.filter((s) => s.video?.versions?.length)
  if (!shots.length) throw new Error('这一章还没有出好的视频，先出完再让 AI 排剪')

  const total = shots.reduce((a, s) => a + (Number(s.duration) || 0), 0)
  const target = Number(targetSeconds) > 0 ? Number(targetSeconds) : (Number(ch.duration) > 0 ? ch.duration : total)

  onProgress?.({ message: 'AI 正在看这一章的分镜…' })
  // 排剪用**剪辑通道选中的那个模型**，不是全局文本通道 ——
  // 剪辑通道的承诺是「选中的视觉模型同时干看画面和排剪两件事」，
  // 如果这里还去借文本通道，就变成两家在干活，跟界面上的说明对不上。
  const r = await chat({
    llm: llmOverride,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: buildPrompt({ shots, targetSeconds: target, styleId: p.style, visualHints }) },
    ],
    jsonMode: true,
    signal,
  })

  let parsed = null
  try {
    parsed = JSON.parse(String(r.text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim())
  } catch {
    throw new Error(`AI 给的不是合法 JSON：${String(r.text).slice(0, 200)}`)
  }

  const raw = Array.isArray(parsed?.decisions) ? parsed.decisions : []
  if (!raw.length) throw new Error('AI 没给出任何剪辑决策')

  // 收敛成一份可执行的清单：没被提到的镜头按 full 处理（宁可不剪，也不让 AI 的遗漏吃掉一镜）
  const byId = new Map(shots.map((s) => [s.id, s]))
  const decisions = []
  const seen = new Set()
  for (const d of raw) {
    const s = byId.get(d?.id)
    if (!s || seen.has(s.id)) continue
    seen.add(s.id)
    const keep = ['full', 'trim', 'cut'].includes(d.keep) ? d.keep : 'full'
    const sec = Number(d.seconds)
    const orig = Number(s.duration) || 0
    // 台词真实占用的秒数：这一镜压到比它还短就会把话切断。
    // 优先转录（lines[].end），其次字幕卡。都没有就是 0（这道保护不生效）。
    const lineSec = (s.lines ?? []).reduce((a, l) => {
      const e = Number(l.end); const b = Number(l.start)
      return (Number.isFinite(e) && Number.isFinite(b)) ? a + Math.max(0, e - b) : a
    }, 0)
    const cueSec = (s.subtitleCard?.cues ?? []).reduce((a, c) => a + Math.max(0, Number(c.end) - Number(c.start)), 0)
    // 说话总时长取「转录」和「字幕卡」里更大的那个 —— 两个来源都可能有，
    // 取大的才安全（宁可少压一点，也不切到话）
    const speech = Math.max(Number(lineSec) || 0, Number(cueSec) || 0)
    // 有 0.3 秒余量：别让一个刚好切在字尾上的值把最后一个字吃掉
    const floor = speech > 0 ? Math.min(orig, Number((speech + 0.3).toFixed(2))) : 1

    let sec2 = keep === 'trim' ? Math.max(1, Math.min(orig, Number.isFinite(sec) ? sec : orig)) : orig
    let clamped = false
    if (keep === 'trim' && sec2 < floor) {
      // 模型的秒数会切断台词 —— 提到下限，并把这个事实写进理由里，
      // 否则用户看到的是「AI 说 2 秒，实际 4 秒」，会以为软件算错了
      sec2 = floor
      clamped = true
    }

    decisions.push({
      id: s.id,
      name: s.name || '',
      keep,
      seconds: sec2,
      originalSeconds: orig,
      transition: String(d.transition || '').includes('叠化') ? '叠化' : '硬切',
      reason: clamped
        ? `AI 建议 ${Number(d.seconds) || '?'}s，但这一镜的台词要 ${Number(speech.toFixed(1))}s，压到那里会切断台词，已提到 ${sec2}s。原理由：${String(d.reason || '').slice(0, 120)}`
        : String(d.reason || '').slice(0, 160),
      // 让界面和导出都能看见「这镜其实压不下去」
      ...(clamped ? { clampedBy: 'speech', speechSeconds: Number(speech.toFixed(2)) } : {}),
    })
  }
  for (const s of shots) {
    if (seen.has(s.id)) continue
    decisions.push({
      id: s.id, name: s.name || '', keep: 'full', seconds: Number(s.duration) || 0,
      originalSeconds: Number(s.duration) || 0, transition: '硬切', reason: '（AI 没提到这一镜，按原样保留）',
    })
  }
  // 保持镜号顺序，人看得顺
  decisions.sort((a, b) => (Number(a.id.match(/S(\d+)$/)?.[1] ?? 0)) - (Number(b.id.match(/S(\d+)$/)?.[1] ?? 0)))

  const planned = decisions.filter((d) => d.keep !== 'cut').reduce((a, d) => a + d.seconds, 0)

  // 落盘：留着给人看、给后面执行用
  p.editPlans = Array.isArray(p.editPlans) ? p.editPlans : []
  const plan = {
    // 用「现有最大号 + 1」，不能用 length + 1：删掉中间某条之后 length 会回退，
    // 再跑一遍就会生成一个已存在的 id，界面上两张卡同一个号、删除时一起被删。
    id: `EP${p.editPlans.reduce((mx, x) => Math.max(mx, Number(String(x?.id || '').replace(/^EP/, '')) || 0), 0) + 1}`,
    chapterId: ch.id,
    at: new Date().toISOString(),
    targetSeconds: target,
    originalSeconds: total,
    plannedSeconds: planned,
    decisions,
    notes: String(parsed?.notes || '').slice(0, 300),
    model: r.raw?.model || r.raw?.message?.model || '',
  }
  // 打分：这份建议能不能直接拿去剪。
  // 抄 OpenMontage 的五维评分 + 独立成片测试（core/concat/rank.js），
  // 存在建议里 —— 界面靠它显示徽标，采纳时靠它提醒「这几条不过别硬导」。
  const { rankPlan } = await import('./concat/rank.js')
  plan.score = rankPlan(plan, { shots: all, chapter: ch, project: p })

  p.editPlans.push(plan)

  const { writeProject } = await import('./store.js')
  writeProject(p)
  onProgress?.({ message: '剪辑建议好了' })
  return plan
}

/**
 * 删掉几张剪辑建议卡。
 *
 * 只删「建议」本身 —— 分镜、图片、视频一个都不动。
 * 建议是 AI 给出的方案记录，删掉它不代表要按它删镜头（真按它剪要走 film.renderChapter）。
 */
export async function deleteEditPlans(projectId, planIds = []) {
  const ids = new Set((planIds || []).map((x) => String(x || '').trim()).filter(Boolean))
  if (!ids.size) return { removed: 0 }
  const p = await readProject(projectId)
  const before = Array.isArray(p.editPlans) ? p.editPlans.length : 0
  p.editPlans = (p.editPlans ?? []).filter((x) => !ids.has(String(x?.id || '').trim()))
  const removed = before - p.editPlans.length
  if (!removed) return { removed: 0 }
  const { writeProject } = await import('./store.js')
  writeProject(p)
  return { removed }
}

/**
 * 把剪辑建议换算成具体的时间线（给执行用）。
 * 纯函数，不碰文件，方便先预览。
 */
export function planToTimeline(plan, shots) {
  const byId = new Map(shots.map((s) => [s.id, s]))
  let cursor = 0
  return plan.decisions.filter((d) => d.keep !== 'cut').map((d) => {
    const s = byId.get(d.id)
    const item = {
      id: d.id,
      start: cursor,
      duration: d.seconds,
      sourceIn: 0,
      transition: d.transition,
      originalSeconds: Number(s?.duration) || 0,
    }
    cursor += d.seconds
    return item
  })
}

void sizeFor
