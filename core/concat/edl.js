/**
 * EDL —— 剪辑决定书（Edit Decision List）。
 *
 * 这是剪辑师 Agent 和「真正剪片的那台机器」之间**唯一的接口**。
 *
 * 为什么要多这一层，而不是让模型直接吐 Concat 的命令流：
 *   模型不知道时间轴现在几秒、不知道 clipId 是什么、不知道 addClip 之后
 *   后面的段落会怎么移位。让它直接排命令，它必然编出不存在的 id、算错时间。
 *
 * 所以切成两半：
 *   模型 → 只能产出 EDL（留/砍/取哪段/多长/什么转场/为什么），人话级别的东西
 *   本地 → 把 EDL 编译成确定性的命令流（纯函数，可以校验、可以预览、可以回滚）
 *
 * EDL 是**纯数据**，没有副作用、没有引用悬空的可能 —— 它只认镜号（C01-S07）。
 * 镜号 → 文件 → clipId 的映射全在本地编译器里做，模型永远碰不到 id。
 *
 * 版本号是为了以后能加字段而不炸老数据：读到 v 不认识的直接拒绝，别猜。
 */

export const EDL_VERSION = 1

/** 转场只允许这三种。模型吐别的（比如「闪白」「推镜」）会被校验挡住并告诉它改。 */
export const TRANSITIONS = ['cut', 'fade', 'dip']

/** 倍速上下界。超出范围基本都是模型在胡说。 */
const SPEED_MIN = 0.5
const SPEED_MAX = 2

/** 一镜最短能留多长（秒）。再短就是闪帧，观感上等于 bug。 */
const MIN_KEEP = 0.8

/** 中文每秒读几个字 —— 判断「这一镜压短后台词还念不念得完」。 */
export const CHARS_PER_SECOND = 4.8

export function emptyEdl(chapterId = '') {
  return {
    v: EDL_VERSION,
    chapterId,
    targetSeconds: 0,
    shots: [],
    notes: '',
  }
}

/**
 * 一镜在 EDL 里的形状。
 *
 * @typedef {object} EdlShot
 * @property {string} id           镜号，如 'C01-S07'。**必填，且必须真实存在**
 * @property {'keep'|'cut'} keep   留还是砍
 * @property {number} [in]         源内起点（秒）。缺省 0 = 从这一镜的开头
 * @property {number} [out]        源内终点（秒）。缺省 = 这一镜的完整长度
 * @property {number} [speed]      倍速 0.5–2.0。缺省 1
 * @property {'cut'|'fade'|'dip'} [transition]  到**下一镜**的转场。缺省 cut
 * @property {string} [reason]     一句话理由。给人看的，也是审片不过时回炉的线索
 */

/** 这一镜的完整长度（秒）。优先 duration，回退 durations 表。 */
function shotSeconds(shot) {
  const d = Number(shot?.duration)
  if (Number.isFinite(d) && d > 0) return d
  const alt = Number(shot?.durations?.length ? shot.durations[0] : 0)
  return Number.isFinite(alt) && alt > 0 ? alt : 0
}

/** 这一镜的台词总字数 —— 用来判「压短后念不念得完」。 */
function lineChars(shot) {
  const lines = Array.isArray(shot?.lines) ? shot.lines : []
  return lines.reduce((n, l) => n + String(l?.text ?? '').replace(/\s+/g, '').length, 0)
}

/** 一镜在 EDL 里实际占多少成片秒数（含倍速）。 */
export function keptSeconds(d) {
  const inS = Number(d?.in) || 0
  const outS = Number.isFinite(Number(d?.out)) ? Number(d.out) : Number(d?.srcSeconds) || 0
  const raw = Math.max(0, outS - inS)
  const sp = Number(d?.speed) > 0 ? Number(d.speed) : 1
  return raw / sp
}

/**
 * 校验。**这是整条链最重要的一道闸**，不能省。
 *
 * 校验不过时不要自己偷偷改 —— 把 errs 原样喂回模型让它重写。
 * 模型改自己的错比人替它猜要准得多，而且下一轮它知道错在哪。
 *
 * @param {object} edl
 * @param {Array<object>} shots  项目里这一章的真实镜头（只读）
 * @returns {{ok:boolean, errs:string[], warns:string[], kept:Array, totalSeconds:number, cut:number}}
 */
export function validateEdl(edl, shots = []) {
  const errs = []
  const warns = []

  if (!edl || typeof edl !== 'object') {
    return { ok: false, errs: ['EDL 不是对象'], warns, kept: [], totalSeconds: 0, cut: 0 }
  }
  if (Number(edl.v) !== EDL_VERSION) {
    errs.push(`EDL 版本是 ${edl.v}，这一版只认 ${EDL_VERSION}`)
  }
  if (!Array.isArray(edl.shots) || !edl.shots.length) {
    return { ok: false, errs: ['EDL 里一条镜头都没有'], warns, kept: [], totalSeconds: 0, cut: 0 }
  }

  const byId = new Map(shots.map((s) => [String(s.id), s]))
  const seen = new Set()
  const kept = []

  for (const [i, d] of edl.shots.entries()) {
    const at = `第 ${i + 1} 条`
    const id = String(d?.id ?? '').trim()
    if (!id) {
      errs.push(`${at} 没写镜号 id`)
      continue
    }
    const shot = byId.get(id)
    if (!shot) {
      errs.push(`${at} 指向不存在的镜 ${id}（这一章只有：${[...byId.keys()].slice(0, 12).join('、')}${byId.size > 12 ? ' 等' : ''}）`)
      continue
    }
    if (seen.has(id)) errs.push(`${id} 在 EDL 里出现了两次`)
    seen.add(id)

    if (d.keep !== 'keep' && d.keep !== 'cut') {
      errs.push(`${id} 的 keep 只能是 "keep" 或 "cut"，现在是 ${JSON.stringify(d.keep)}`)
      continue
    }
    if (d.keep === 'cut') {
      if (!String(d.reason ?? '').trim()) warns.push(`${id} 被砍了但没写理由`)
      continue
    }

    const src = shotSeconds(shot)
    const inS = Number(d.in) || 0
    const outS = Number.isFinite(Number(d.out)) ? Number(d.out) : src
    const sp = d.speed === undefined || d.speed === null ? 1 : Number(d.speed)

    if (!Number.isFinite(inS) || inS < 0) errs.push(`${id} 的 in 是 ${d.in}，必须 ≥ 0`)
    if (!Number.isFinite(outS)) errs.push(`${id} 的 out 不是数字`)
    if (src > 0 && outS > src + 0.05) errs.push(`${id} 的 out=${outS}s 超出这一镜的实际长度 ${src}s`)
    if (outS <= inS) errs.push(`${id} 的 out(${outS}s) 没有大于 in(${inS}s)`)

    if (!Number.isFinite(sp) || sp < SPEED_MIN || sp > SPEED_MAX) {
      errs.push(`${id} 的倍速 ${d.speed} 越界（只允许 ${SPEED_MIN}–${SPEED_MAX}）`)
    }

    const tr = d.transition === undefined || d.transition === null ? 'cut' : String(d.transition)
    if (!TRANSITIONS.includes(tr)) {
      errs.push(`${id} 的转场 "${tr}" 不认识（只有 ${TRANSITIONS.join(' / ')}）`)
    }

    // 长度：太短 = 闪帧
    const secs = keptSeconds({ in: inS, out: outS, speed: sp })
    if (secs > 0 && secs < MIN_KEEP) {
      errs.push(`${id} 压到 ${secs.toFixed(2)}s，太短了（最少 ${MIN_KEEP}s）`)
    }

    // 台词够不够念：只警告不拦 —— 有时候就是要压短做节奏
    const chars = lineChars(shot)
    if (chars > 0 && secs > 0) {
      const need = chars / CHARS_PER_SECOND
      if (need > secs + 0.15) {
        warns.push(`${id} 有 ${chars} 字台词，压到 ${secs.toFixed(1)}s 只够念 ${(secs * CHARS_PER_SECOND).toFixed(0)} 字`)
      }
    }

    kept.push({
      id,
      shot,
      in: inS,
      out: outS,
      speed: sp,
      transition: tr,
      reason: String(d.reason ?? '').trim(),
      seconds: secs,
      srcSeconds: src,
    })
  }

  if (!kept.length) errs.push('一镜都没留下 —— 成片会是空的')

  const totalSeconds = kept.reduce((a, k) => a + k.seconds, 0)
  if (!errs.length && edl.targetSeconds > 0) {
    const diff = Math.abs(totalSeconds - edl.targetSeconds) / edl.targetSeconds
    if (diff > 0.3) warns.push(`成片 ${totalSeconds.toFixed(1)}s，离目标 ${edl.targetSeconds}s 差 ${(diff * 100).toFixed(0)}%`)
  }

  return { ok: !errs.length, errs, warns, kept, totalSeconds, cut: edl.shots.length - kept.length }
}

/**
 * 把校好的 EDL 摊成一条**线性的时间轴**（纯算术，不碰文件）。
 *
 * 成片的真实时间轴和「各段时长之和」不是一回事：开了叠化之后，
 * 相邻两段会重叠 TS 秒，后面每一镜的起点都要往前挪。
 * 配音和字幕必须按这个真实时间轴算，否则越往后偏得越多（这是实测踩过的坑）。
 *
 * @param {Array} kept            validateEdl 返回的 kept
 * @param {number} fadeSeconds    叠化时长
 * @returns {Array<{id,start,end,seconds,sourceIn,sourceOut,speed,transition,shot}>}
 */
export function layoutTimeline(kept = [], fadeSeconds = 0.4) {
  const out = []
  let cursor = 0
  for (const [i, k] of kept.entries()) {
    const last = i === kept.length - 1
    const fade = !last && (k.transition === 'fade' || k.transition === 'dip') ? fadeSeconds : 0
    const start = cursor
    const end = start + k.seconds
    out.push({
      id: k.id,
      shot: k.shot,
      start,
      end,
      seconds: k.seconds,
      sourceIn: k.in,
      sourceOut: k.out,
      speed: k.speed,
      transition: k.transition,
      fadeSeconds: fade,
    })
    cursor = end - fade // 下一镜从叠化的中点之后开始
  }
  return out
}

/** 只有 keep 的镜号数组（给界面画勾用）。 */
export function keptIds(edl) {
  return (edl?.shots ?? []).filter((d) => d.keep === 'keep').map((d) => String(d.id))
}

/**
 * 从模型回复里抠 EDL。容错：允许它包一层 {edl:{...}} 或 {shots:[...]}。
 * 抠不出来返回 null（上层当「它没给决定」处理，不要瞎猜）。
 */
export function coerceEdl(obj, chapterId = '') {
  if (!obj || typeof obj !== 'object') return null
  const raw = obj.edl && typeof obj.edl === 'object' ? obj.edl : obj
  const shots = Array.isArray(raw.shots) ? raw.shots : Array.isArray(obj.shots) ? obj.shots : null
  if (!shots) return null
  return {
    v: Number(raw.v) || EDL_VERSION,
    chapterId: String(raw.chapterId || obj.chapterId || chapterId || ''),
    targetSeconds: Number(raw.targetSeconds) || 0,
    shots: shots.map((d) => ({
      id: String(d?.id ?? '').trim(),
      keep: d?.keep === 'cut' ? 'cut' : 'keep',
      in: d?.in === undefined ? undefined : Number(d.in),
      out: d?.out === undefined ? undefined : Number(d.out),
      speed: d?.speed === undefined ? undefined : Number(d.speed),
      transition: d?.transition ? String(d.transition) : undefined,
      reason: String(d?.reason ?? ''),
    })),
    notes: String(raw.notes ?? ''),
  }
}

/** 给模型看的一行摘要（也进 prompt 的历史）。 */
export function edlSummary(edl, check) {
  const kept = check?.kept?.length ?? 0
  const cut = check?.cut ?? 0
  const secs = (check?.totalSeconds ?? 0).toFixed(1)
  return `留 ${kept} 镜 / 砍 ${cut} 镜 / 成片约 ${secs}s`
}
