/**
 * 漫剧工坊 —— 分镜输出的「确定性自检」+ 一次有界重做决策
 *
 * 为什么用代码查而不是再问一次模型：模型自查会顺着自己的错一路圆下去，
 * 而且每查一次都花钱。这里只查「一眼就能判定为坏」的硬伤，全是纯字符串判断。
 *
 * 边界（很重要）：
 *   - 只在「这一批是新生成的（fresh）」时才允许追加模型调用；缓存回放不重花钱。
 *   - 一批最多追加 **一次** 模型调用，不叠加到 badShots(2 次) / missingQuotes(3 轮) 之上。
 *   - 重做结果必须「硬伤更少 + 没有空镜 + 台词没丢」才采用，否则原样保留第一版。
 *   - 中↔英逐项覆盖是启发式代理（不可能真做跨语言语义等价），只进提示、不单独触发重做。
 *
 * 本模块不 import 任何东西：纯函数，验收脚本可以直接 vm 抽出来跑。
 */

const CJK = /[\u3400-\u9fff]/
const EN_QUALITY = /\b(best\s*quality|masterpiece|8k|4k|ultra[\s-]?detailed|highly[\s-]?detailed|highres|hd\s*quality|unreal\s*engine|octane\s*render)\b/i
const ZH_QUALITY = /氛围感拉满|电影感拉满|画质拉满|质感拉满/
const NUMBERED = /[①②③④⑤⑥⑦⑧⑨⑩]|^\s*(镜头|画面|主体|字幕|标题)\s*[:：]/m

/** 中文点名的概念 → 英文里应该出现的 tag 关键词。只用于「提示」，不当硬伤。 */
const CONCEPTS = [
  { zh: /前景/, en: /foreground/ },
  { zh: /中景/, en: /midground|middle ground/ },
  { zh: /背景|远处|远景/, en: /background|distant|far/ },
  { zh: /逆光|背光/, en: /backlight|rim light|backlit/ },
  { zh: /侧光|侧逆光/, en: /side light|side[- ]?lit/ },
  { zh: /顶光/, en: /top light|overhead light/ },
  { zh: /夜晚|夜里|深夜/, en: /night|nighttime/ },
  { zh: /黄昏|傍晚|夕阳/, en: /dusk|sunset|golden hour/ },
  { zh: /雨天|下雨|雨中/, en: /rain|rainy/ },
  { zh: /雪|飘雪/, en: /snow|snowy/ },
  { zh: /雾/, en: /fog|mist|haze/ },
]

// visualEn 的 tag 数量只作参考、不设硬指标：画面里有多少样东西就写多少个。
// 2026-11-10 实测：visualZh 中位 218 字，拆到底约 33-45 个概念；硬要求 60-75 个，
// 模型只能靠堆同义词（beautiful / stunning）或编造细节凑数 —— 这两条恰好都被规则禁止。
// 所以这里只留一条平铺的软下限，低于它提示「可能漏了东西」，不判硬伤。
export const VISUALEN_SOFT_MIN = 25

/** 把 tag 串按逗号/顿号切成词数（空串算 0）。 */
export function tagCount(s) {
  return String(s || '').split(/[,，]/).map((t) => t.trim()).filter(Boolean).length
}

/** 一块文本里有没有明显的「堆画质标签 / 空词 / 编号小标题」。 */
export function junkIn(s) {
  const t = String(s || '')
  if (EN_QUALITY.test(t)) return '堆了画质标签（best quality / masterpiece / 8k 这类）'
  if (ZH_QUALITY.test(t)) return '写了「氛围感拉满 / 电影感」这类空词'
  if (NUMBERED.test(t)) return '带了编号或小标题（① / 镜头： 这类）'
  return ''
}

/**
 * 查一批分镜。
 * @param {Array} part 模型给出的 shots 数组
 * @returns {{hard:Array, soft:Array, total:number}} 每条 {shot, code, detail}
 */
export function auditShots(part) {
  const hard = []
  const soft = []
  const list = Array.isArray(part) ? part : []
  const push = (arr, shot, code, detail) => arr.push({ shot, code, detail })

  for (const s of list) {
    if (!s || typeof s !== 'object') {
      push(hard, '?', 'NOT_OBJECT', '这一项不是对象')
      continue
    }
    const id = String(s.id || s.name || '?')
    const zh = String(s.visualZh || '').trim()
    const en = String(s.visualEn || '').trim()
    const video = String(s.videoPromptZh || '').trim()
    const sfx = String(s.sfx || '').trim()

    // —— 硬伤：一眼能判坏的 ——
    if (!video) push(hard, id, 'VIDEO_EMPTY', 'videoPromptZh 是空的')
    // 阈值刻意压到 60：200-360 是「要求」，模型常写不足，按目标值判硬伤会让每批都重做一次、白花钱。
    else if (video.replace(/\s+/g, '').length < 60) push(hard, id, 'VIDEO_THIN', `videoPromptZh 只有 ${video.length} 字，明显被截断`)
    if (!sfx) push(hard, id, 'SFX_EMPTY', 'sfx 是空的')
    if (!en) push(hard, id, 'VISUALEN_EMPTY', 'visualEn 是空的')
    else {
      if (CJK.test(en)) push(hard, id, 'VISUALEN_CJK', 'visualEn 里混了中文，出图会废')
      const n = tagCount(en)
      if (n < 12) push(hard, id, 'VISUALEN_THIN', `visualEn 只有 ${n} 个 tag，明显被截断`)
      else if (n < VISUALEN_SOFT_MIN) push(soft, id, 'VISUALEN_SHORT', `visualEn ${n} 个 tag，偏少，确认一下 visualZh 里的东西有没有漏`)
    }
    // subtitle 会被落盘前的 finalizeShotDialogue 确定性重算覆盖，模型写了也伤不到数据，
    // 所以只作软提示 —— 别为它单独花一次重做的钱。
    if (String(s.subtitle || '').trim()) push(soft, id, 'SUBTITLE_PRESENT', '模型擅自写了 subtitle（软件会按 lines 重算，但这次不合规）')
    // 堆画质标签 / 空词 / 编号只作软提示：为一句 stray "masterpiece" 重做整批
    // 不值当（用户对余额敏感），只在真有结构性硬伤触发重做时并进回压要求里。
    for (const field of ['visualZh', 'visualEn', 'videoPromptZh']) {
      const junk = junkIn(s[field])
      if (junk) push(soft, id, `JUNK_${field}`, junk)
    }

    // —— 软提示：中↔英逐项覆盖的启发式代理（≥2 项全缺才提，避免误报）——
    if (zh && en) {
      const misses = CONCEPTS.filter((c) => c.zh.test(zh) && !c.en.test(en)).map((c) => c.zh.source)
      if (misses.length >= 2) {
        push(soft, id, 'ZH_EN_MISMATCH', `中文点名的 ${misses.length} 类概念在 visualEn 里找不到对应 tag（${misses.slice(0, 4).join('/')}），逐项核一遍别漏`)
      }
    }
  }
  return { hard, soft, total: hard.length + soft.length }
}

/** 把自检结果写成回压给模型的 extraNote（只列前若干条，别把整批灌回去）。 */
export function buildQaNote(report, limit = 12) {
  const rows = [...report.hard, ...report.soft].slice(0, limit)
  const lines = rows.map((r) => `- 【${r.shot}】${r.detail}`)
  const more = report.total > rows.length ? `\n（另有 ${report.total - rows.length} 条同类问题，一并自查）` : ''
  return '【输出自检没过，按下面逐条改到合格再输出；字段结构、台词、镜号一律不许动】\n'
    + lines.join('\n') + more
    + '\n- visualEn 必须是英文 tag、逐项覆盖 visualZh、每个 tag 只写一件事（并列拆原子、空间关系别拆）、数量按画面内容定，不许漏也不许加中文里没有的。'
    + '\n- videoPromptZh 200-360 字、六段齐全、物理细节/环境反馈/转场衔接各一句，不要小标题不要编号。'
    + '\n- 不许出现 subtitle 字段，不许堆画质标签或写「氛围感拉满」「电影感」这类空词。'
    + '\n- 台词（lines）一句都不许丢，原话照抄。'
}

/** 台词条数（重做不能把台词弄丢）。 */
export function linesCountOf(part) {
  return (Array.isArray(part) ? part : []).reduce((a, s) => {
    const ls = Array.isArray(s?.lines) ? s.lines.filter((l) => String(l?.text ?? '').trim()) : []
    return a + ls.length
  }, 0)
}

/** 有没有空镜（visualZh / visualEn 空）—— 重做结果必须没有。 */
export function hasEmptyShot(part) {
  return (Array.isArray(part) ? part : []).some((s) =>
    !String(s?.visualZh || '').trim() || !String(s?.visualEn || '').trim())
}

/**
 * 要不要采用重做结果。硬伤必须「严格更少」才换，避免为了一次重做把好的换坏。
 * @returns {{adopt:boolean, reason:string}}
 */
export function chooseBetter(before, after, beforeReport, afterReport) {
  if (!Array.isArray(after) || !after.length) return { adopt: false, reason: '重做返回空，保留第一版' }
  if (hasEmptyShot(after)) return { adopt: false, reason: '重做结果有空镜，保留第一版' }
  if (linesCountOf(after) < linesCountOf(before)) return { adopt: false, reason: '重做把台词弄丢了，保留第一版' }
  if (afterReport.hard.length >= beforeReport.hard.length) {
    return { adopt: false, reason: `重做硬伤没减少（${beforeReport.hard.length} → ${afterReport.hard.length}），保留第一版` }
  }
  return { adopt: true, reason: `重做把硬伤从 ${beforeReport.hard.length} 条降到 ${afterReport.hard.length} 条，采用重做结果` }
}

/** 把最终 part 写回 raw（保持原来的数组 / {shots:[]} 形状），供 writeCache 存好版本。 */
export function withShots(raw, part) {
  if (Array.isArray(raw)) return part.slice()
  if (raw && typeof raw === 'object') return { ...raw, shots: part.slice() }
  return part.slice()
}
