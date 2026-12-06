/**
 * 剪辑建议打分 —— 「这份建议能不能直接拿去剪」。
 *
 * 抄的是 OpenMontage `skills/pipelines/clip-factory/script-director.md`（74 行）里
 * 那套**五维评分 + 独立成片测试**。原版是给「候选片段」打分的（从长素材里挑 5 条），
 * 许愿台没有长素材，能打分的是**一份剪辑决定**：这一章这么剪，成片能不能看。
 *
 * 所以维度保留、判据换成本项目的真实约束：
 *
 *   hook          开头抓不抓人     → 首镜有没有被删、首镜多长、有没有台词
 *   coherence     前后连不连得上   → 删了多少镜、有没有连着删、有没有把中间掏空
 *   value         信息量够不够     → 留下的镜里有多少是带台词的（短剧的剧情靠台词走）
 *   energy        节奏拖不拖       → 平均镜长、镜长起伏
 *   platform_fit  平台合不合适     → 总时长是否落在短剧单集的常见区间
 *
 * 独立成片测试（原版四条否决，这里是五条）——**这是「能不能发」的闸**，
 * 不是「好不好」的评价：任何一条不过，这份建议就不该直接导成片。
 *
 * 这个文件是纯函数：给数据、出分数，不读盘、不写盘。
 */

/**
 * 短剧单集的**参考**时长区间（秒）。只用来给一句提示，不是硬线 ——
 * 平台不同（15 秒竖屏 / 60 秒中视频 / 3 分钟剧情号）差别很大，够不够由 AI 和人判断。
 */
const DURATION_MIN = 45
const DURATION_MAX = 240

/** 理想镜长区间（秒）。短剧的节奏基本在 2.5–5 秒之间。 */
const SHOT_MIN = 2.0
const SHOT_MAX = 6.5

const clamp = (n, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n))

/** 一镜的台词字数。 */
function charsOf(shot) {
  return (shot?.lines ?? []).reduce((n, l) => n + String(l?.text ?? '').replace(/\s+/g, '').length, 0)
}

/**
 * 给一份剪辑建议打分。
 *
 * @param {object} plan    state.project.editPlans 里的一条（decisions 必填）
 * @param {object} ctx
 * @param {Array}  ctx.shots     这一章**全部**镜头（含没被 AI 提到的）
 * @param {object} [ctx.chapter] 章节（用 duration 判目标时长）
 * @param {object} [ctx.project] 项目（画幅）
 * @returns {{scores:object, total:number, grade:string, verdicts:Array, pass:boolean}}
 */
/** 这一镜有没有能进成片的视频（跟 core/concat/render.js 的 chapterShots 同一判据）。 */
function hasVideo(s) {
  const card = s?.video
  if (!card?.versions?.length) return false
  const v = card.versions.find((x) => x.n === card.current) || card.versions.at(-1)
  return Boolean(v?.file)
}

/** 按镜号排（S01 < S02 < S10）；认不出镜号的排后面，保持原相对顺序。 */
function byShotNo(a, b) {
  const na = Number(String(a?.id ?? '').match(/S(\d+)/)?.[1] ?? Number.POSITIVE_INFINITY)
  const nb = Number(String(b?.id ?? '').match(/S(\d+)/)?.[1] ?? Number.POSITIVE_INFINITY)
  if (na === nb) return 0
  return na < nb ? -1 : 1
}

export function rankPlan(plan, { shots = [], chapter = null, project = null } = {}) {
  const byId = new Map(shots.map((s) => [String(s.id), s]))
  // 2026-12-06 补：**按镜头顺序铺满**，不按 decisions 走。
  //
  // 原来直接 `decisions = plan.decisions.filter(在 shots 里)`，于是「建议没提到的镜」
  // 既不算留、也不算删 —— keptSeconds 少算，成片时长被低估，于是可能误报「太短」；
  // 而 first/last 也可能不是真的第一镜/最后一镜，hook 和「末镜被删」的判定跟着错。
  // 现在没提到的按「整镜保留」补上；没有视频的镜进不了成片，不参与打分。
  const decided = new Map()
  for (const d of plan?.decisions ?? []) {
    const k = String(d?.id ?? '')
    if (!k || !byId.has(k) || decided.has(k)) continue
    decided.set(k, d)
  }
  const decisions = [...shots]
    .sort(byShotNo)
    .filter((s) => decided.has(String(s.id)) || hasVideo(s))
    .map((s) => decided.get(String(s.id)) ?? {
      id: s.id,
      keep: 'full',
      seconds: Number(s.duration) || 0,
    })
  const kept = decisions.filter((d) => d.keep !== 'cut')
  const cut = decisions.filter((d) => d.keep === 'cut')

  const keptSeconds = kept.reduce((a, d) => a + (Number(d.seconds) || Number(byId.get(String(d.id))?.duration) || 0), 0)
  const srcSeconds = decisions.reduce((a, d) => a + (Number(byId.get(String(d.id))?.duration) || 0), 0)
  const cutRatio = decisions.length ? cut.length / decisions.length : 0
  const avgShot = kept.length ? keptSeconds / kept.length : 0

  const verdicts = []
  const fail = (code, msg) => verdicts.push({ code, level: 'fail', msg })
  const warn = (code, msg) => verdicts.push({ code, level: 'warn', msg })

  // ---- 1. hook：开头
  let hook = 60
  const first = decisions[0]
  if (!first) {
    hook = 0
    fail('no-decisions', '这份建议一条决策都没有')
  } else if (first.keep === 'cut') {
    hook = 0
    fail('first-cut', `开头那一镜（${first.id}）被删了 —— 观众不知道从哪看起`)
  } else {
    const fs = byId.get(String(first.id))
    const fd = Number(first.seconds) || Number(fs?.duration) || 0
    if (fd > 0 && fd <= 6) hook += 20
    else if (fd > 9) hook -= 20
    if (first.keep === 'trim') hook += 8
    if (charsOf(fs) > 0) hook += 12
    if (first.keep === 'trim' && Number(first.seconds) < 2.2) hook -= 15
  }
  hook = clamp(hook)

  // ---- 2. coherence：连不连得上
  let coherence = 100
  if (cutRatio > 0.2) {
    coherence -= Math.round((cutRatio - 0.2) * 300) // 删超 20% 开始明显扣
    warn('cut-heavy', `删了 ${Math.round(cutRatio * 100)}% 的镜（超过 20% 就不像同一章了）`)
  }
  // 连着删：一次删 3 镜以上，中间那段剧情就断了
  let streak = 0
  let worstStreak = 0
  for (const d of decisions) {
    streak = d.keep === 'cut' ? streak + 1 : 0
    worstStreak = Math.max(worstStreak, streak)
  }
  if (worstStreak >= 3) {
    coherence -= (worstStreak - 2) * 12
    warn('cut-streak', `连续删了 ${worstStreak} 镜 —— 中间那段剧情会断`)
  }
  coherence = clamp(coherence)

  // ---- 3. value：信息量
  const withLines = kept.filter((d) => charsOf(byId.get(String(d.id))) > 0).length
  const lineRatio = kept.length ? withLines / kept.length : 0
  // 全章都没有台词时（纯画面段）不惩罚 —— 那是风格，不是缺陷
  const chapterHasLines = decisions.some((d) => charsOf(byId.get(String(d.id))) > 0)
  let value = chapterHasLines ? Math.round(lineRatio * 100) : 70
  if (chapterHasLines && lineRatio < 0.4) {
    warn('low-value', `留下的镜里只有 ${withLines}/${kept.length} 镜有台词，剧情可能不连贯`)
  }
  value = clamp(value)

  // ---- 4. energy：节奏
  let energy = 100
  if (avgShot > SHOT_MAX) energy -= Math.round((avgShot - SHOT_MAX) * 12)
  if (avgShot > 0 && avgShot < SHOT_MIN) energy -= Math.round((SHOT_MIN - avgShot) * 20)
  const longOnes = kept.filter((d) => (Number(d.seconds) || Number(byId.get(String(d.id))?.duration) || 0) > 10).length
  if (longOnes) {
    energy -= longOnes * 8
    warn('long-shots', `有 ${longOnes} 镜超过 10 秒 —— 短剧这个长度容易掉完播`)
  }
  energy = clamp(energy)

  // ---- 5. platform_fit：平台
  //
  // 2026-12-06：长度**不设硬线**。
  // 原来这里把「短于 45 秒」「长于 240 秒」判成硬伤，等于替用户定了片子该多长 ——
  // 15 秒竖屏、60 秒中视频、三分钟剧情号都存在，素材本身也可能就 30 秒。
  // 现在只给一句参考区间，够不够、要不要拆集，交给 AI 和人来判断；
  // 这两条都不再影响 pass，也不再把分数压到不及格。
  let platform = 100
  if (keptSeconds < DURATION_MIN) {
    platform = Math.round(clamp(60 + 40 * (keptSeconds / DURATION_MIN)))
    warn('length-short', `成片 ${keptSeconds.toFixed(0)} 秒，比常见短剧单集（${DURATION_MIN}–${DURATION_MAX} 秒）短 —— 够不够，按你要发的平台和这一章的剧情判断`)
  } else if (keptSeconds > DURATION_MAX) {
    platform = Math.round(clamp(100 - (keptSeconds - DURATION_MAX) / 6))
    warn('length-long', `成片 ${keptSeconds.toFixed(0)} 秒，比常见短剧单集（${DURATION_MIN}–${DURATION_MAX} 秒）长 —— 要不要拆集，按平台判断`)
  }
  // 竖屏项目按 9:16 出片是常态，这里只在横屏项目上提示一句
  const ar = String(project?.aspectRatio || '')
  if (ar && /^16\s*[:：]\s*9$/.test(ar)) warn('landscape', '这个项目是横屏画幅，发竖屏平台要重新构图')
  platform = clamp(platform)

  // ---- 独立成片测试（否决项）
  const last = decisions[decisions.length - 1]
  if (last && last.keep === 'cut') fail('last-cut', `收尾那一镜（${last.id}）被删了 —— 结局悬着`)

  for (const d of kept) {
    if (d.keep !== 'trim') continue
    const speech = Number(d.speechSeconds) || 0
    const sec = Number(d.seconds) || 0
    if (speech > 0 && sec > 0 && sec + 0.05 < speech) {
      fail('speech-cut', `${d.id} 压到 ${sec}s，但这一镜的台词要 ${speech}s —— 话被切断了`)
    }
  }

  const scores = { hook, coherence, value, energy, platform_fit: platform }
  // 加权：节奏和连贯最影响观感，信息量次之，平台适配只在越界时才有意义
  const total = Math.round(
    hook * 0.25 + coherence * 0.25 + value * 0.2 + energy * 0.2 + platform * 0.1,
  )

  const grade = total >= 85 ? 'A' : total >= 70 ? 'B' : total >= 55 ? 'C' : 'D'
  const pass = !verdicts.some((v) => v.level === 'fail')

  return {
    scores,
    total,
    grade,
    verdicts,
    pass,
    stats: {
      decisions: decisions.length,
      kept: kept.length,
      cut: cut.length,
      keptSeconds: Number(keptSeconds.toFixed(2)),
      srcSeconds: Number(srcSeconds.toFixed(2)),
      avgShot: Number(avgShot.toFixed(2)),
    },
  }
}

/** 一行摘要，给卡片徽标用。 */
export function rankSummary(r) {
  if (!r) return ''
  return `${r.grade} ${r.total}`
}
