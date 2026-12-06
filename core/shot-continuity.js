/**
 * 分镜「跨镜连续性」工具（2026-11-13 用户报：
 * 「老张和沈月好多张图的形象都不一样……好像就和换了一个场景一样的，难道要换别的模型才行吗」）
 *
 * 结论先说：不用换模型。本地 MOSS 的柔光画风用户已经认可；换 Qwen_Image 是
 * 平涂赛璐璐且约 14 分钟/张，会把已定标的画风全丢掉。
 * 真正让「像换了一个场景」的是两件事：
 *   ① 同一间小卖部的每一镜，文本 AI 都重写一遍光位/道具/色温；
 *   ② core/image.js 不传 seed 时 `Math.floor(Math.random()*1e9)`，
 *      每镜一个全新的噪声底子 —— 哪怕 prompt 一字不差也不会是同一张脸。
 *
 * 这里三个纯函数 + 一条负向，全部确定性、不调模型、不花余额：
 *   · continuityAnchorForShot  —— 按场景给一段共享的光位/色温/常驻道具串；
 *   · stableShotSeed           —— hash(项目+章+场景) 作基数 + 镜序，同场景段噪声同源；
 *   · stripIdentityConflicts   —— 把 visualEn 里与角色卡打架的年龄/体型/五官 tag 剔掉，
 *                                 人物只由 charTags 的 [性别, 年龄, 外貌锚] 描述；
 *   · SHOT_HAND_GUARD          —— 反「凭空多一只手」。S09 那种连续动作串
 *                                 (reaching / picking up first / picking up second / holding)
 *                                 会被 MOSS 拆成三只手，光靠人数锁管不到。
 */

import { sceneAnchorForShot } from './shot-scene.js'

/**
 * 同场景段的「常驻画面」。每段都写死同一组光位、色温和至少两件常驻道具，
 * 这样 S02~S12 全在同一间店、S24~S28 全在同一间浴室，而不是每镜换装修。
 * 长度刻意压在 ~120 字符内：ComfyUI CLIPTextEncode 是 77 token 硬截断，
 * 写太长会把后面的分镜动作挤出去。
 */
const CONTINUITY = {
  'grocery': 'same shop continuity, warm doorway daylight from the right, dark wooden counter, rusty steel shelf, glass freezer chest, dusty ceiling fan, warm brown and grey-green palette',
  'bathroom': 'same bathroom continuity, cold white ceiling light, pale ceramic tiles, fogged mirror, white sink with chipped rim, damp towel, cool grey-blue palette',
  'kitchen': 'same kitchen continuity, cold daylight from the left window, old cooking stove, worn wooden table, enamel bowls, chipped plates, warm brown and muted grey palette',
  'home-room': 'same room continuity, dark wooden doorframe, warm yellow ceiling lamp, plain beige wall, old calendar, modest wooden furniture, warm grey and amber palette',
  'courtyard': 'same courtyard continuity, wide open gate, bare cement yard, tricycle shed against the wall, low grey brick house, late afternoon sunlight, warm yellow and grey-blue palette',
  'rural-gate': 'same rural gate continuity, packed yellow-earth road with cart ruts, low adobe wall, wooden farm tools leaning on the wall, dry soil, warm side sunlight',
  'construction': 'same construction site continuity, grey overcast sky, cement dust in the air, chipped folding table, yellow safety helmet, unfinished grey building, desaturated earth palette',
  'roadside-stall': 'same roadside stall continuity, tricycle cart with goods, worn blue plaid display cloth, old desk lamp, evening streetlight, asphalt road edge, warm amber and deep blue palette',
  'street': 'same street continuity, low two-story shopfronts, faded old signboards, wide asphalt road, utility poles, strong midday sun, long shadows, warm beige and grey-blue palette',
}

/**
 * 近景/特写专用的连续性锚（2026-11-28 新增）。
 *
 * 起因：用户报 C01-S32（镜头表写「特写」）出成腰以上中景、脸只占 1/4。
 * 实测排除法（全部跑过，别再重复）：把景别 tag 放第 21 位无效；首尾双写无效；
 * 加负面词（full body / wide shot / waist / legs）无效；参考图本身已是裁脸特写。
 * 真正有效的是**删掉场景道具词** —— 柜台/货架/冷柜/秤/算盘这些名词要求画面里
 * 放下它们，模型只好把镜头拉远，而一个 close-up tag 敌不过五个「要看得见」的名词。
 *
 * 所以近景只保留：场景身份（一眼知道在哪）+ 光位 + 色板。道具全部改成虚化。
 */
const CONTINUITY_NEAR = {
  'grocery': 'same shop continuity, warm doorway daylight from the right, shelves and a glass freezer far out of focus behind him, warm brown and grey-green palette',
  'bathroom': 'same bathroom continuity, cold white ceiling light, pale tiles blurred behind him, cool grey-blue palette',
  'kitchen': 'same kitchen continuity, cold daylight from the left window, blurred stove and bowls behind him, warm brown and muted grey palette',
  'home-room': 'same room continuity, warm yellow ceiling lamp, plain beige wall blurred behind him, warm grey and amber palette',
  'courtyard': 'same courtyard continuity, wide open gate light behind him, late afternoon sunlight, warm yellow and grey-blue palette',
  'rural-gate': 'same rural gate continuity, packed yellow-earth road blurred behind him, dry dusty air, warm side sunlight',
  'construction': 'same construction site continuity, grey overcast sky, cement dust in the air blurred behind him, desaturated earth palette',
  'roadside-stall': 'same roadside stall continuity, evening streetlight, street blurred behind him, warm amber and deep blue palette',
  'street': 'same street continuity, faded shopfronts blurred behind him, strong midday sun, warm beige and grey-blue palette',
}

// 这些景别必须用 near 版锚（与 shot-scene.js 的 NEAR_SIZES 保持一致）。
const NEAR_SIZES = ['大特写', '特写', '近景转特写', '近景', '中近景']

/** 给一张分镜卡取该场景段的连续性锚。没识别到场景就返回空串（不硬塞）。 */
export function continuityAnchorForShot(shot, p) {
  const key = sceneAnchorForShot(shot).key
  const size = String(shot?.shotSize || '').trim()
  const isNear = NEAR_SIZES.some((k) => size.includes(k))
  if (isNear && CONTINUITY_NEAR[key]) return CONTINUITY_NEAR[key]
  return CONTINUITY[key] || ''
}

/** 32 位 FNV-1a，足够稳定且不用依赖 crypto（浏览器/Node 通用）。 */
function fnv(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/**
 * 稳定 seed：同一个场景段共用一个基数，镜序只做小步偏移。
 *
 * 为什么要「相近但不相同」：完全同一个 seed 会让同一场景的几张图构图雷同；
 * 完全随机则噪声底子不同、脸和材质每镜都变。基数按场景表下标错开 10000，
 * 保证不同场景段差得远；hash 只用来在同一个场景内加一点项目/章节区分。
 */
export function stableShotSeed(shot, p) {
  const keys = Object.keys(CONTINUITY)
  const key = sceneAnchorForShot(shot).key || 'unknown'
  const slot = Math.max(0, keys.indexOf(key))
  const chapter = String(shot?.chapterId || shot?.id || '').split('-')[0] || 'C01'
  const tag = `${String(p?.id || '')}|${chapter}|${key}`
  const base = 100000 + slot * 10000 + (fnv(tag) % 900)
  // 镜序：同章内按 id 在 p.shots 里的位置，避免 S12b 这种后缀 id 解析出 NaN
  const idx = (p?.shots || []).findIndex((s) => String(s.id) === String(shot?.id))
  const seq = idx >= 0 ? idx : 0
  return base + Math.max(0, Math.min(seq, 99)) * 7
}

/** 永远不该出现在分镜 subject 里的人物词（角色卡会给出正确版本）。 */
const ALWAYS_CONFLICT = /\byoung adult\b|\byouthful\b|\byoung (?:chinese )?(?:man|male|girl|boy|woman)\b|\byoung man's face\b|\bchildhood memory\b|\bsmall slender\b|\bshort slender build\b|\bslim body\b|\bslender young man\b|\blittle kid\b|\bworn tin toy\b|\btin toy\b/i

/**
 * 该镜出现「中年/老年形态」时，额外剔掉文本 AI 自己写的一套年轻外貌。
 * 目的：人物只由 charTags 描述，避免 S03 的 `young adult ... slim build`
 * 与 CH282「42 岁、灰色鬓角、旧工装」两套信息打架 —— 那就是老张每镜换脸的原因。
 */
const FORM_CONFLICT = /\bslim build\b|\bslim body\b|\bshort slender build\b|\bslender young man\b|\bnarrow shoulders\b|\bsoft oval face\b|\bangular oval face\b|\bdelicate features\b|\blarge eyes\b|\bsmall nose\b|\byoung man's face\b|\bpetite\b/i
const OLDER_FORM = /中年|老年|成年|middle[-_ ]?aged|older|elder/i

/**
 * 逐 tag 剥掉与角色卡冲突的身份/外貌词，动作、场景、光线、道具全部保留。
 * 不碰 `exactly two people in frame` 这类人数锁（S17b 双人定稿靠它）。
 */
export function stripIdentityConflicts(text, shot, p) {
  const older = Object.values(shot?.forms || {}).some((v) => OLDER_FORM.test(String(v || '')))
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !ALWAYS_CONFLICT.test(t))
    .filter((t) => !(older && FORM_CONFLICT.test(t)))
    .join(', ')
}

/**
 * 反多余肢体。必须排在负向最前 —— CLIPTextEncode 77 token 硬截断。
 *
 * 2026-12-04 瘦身：原 14 条 / 248 字 / 53 token，单独跑就把 75 token 窗口吃掉七成，
 * 分镜负向叠上人数锁与发光锁后活下来的只剩这一批，连 lowres / watermark 都进不去。
 * 砍到 6 条 / 约 80 字 / 17 token：
 * - floating hand / multiple hands / duplicated hand 与 extra hand 语义重叠，模型认一个就够；
 * - off-frame hand / hand entering from frame edge / foreground cropped hand /
 *   partial hand at frame edge 是「边缘裁切的手」，而近景与特写本来就该裁到手，
 *   留着会把正常构图当成多余肢体压掉（用户抱怨过特写手被抹平）。
 * 保留 extra hand 与 disembodied hand —— 这两条是 verify-shot-continuity 钉住的。
 */
export const SHOT_HAND_GUARD = [
  'extra hand',
  'extra arm',
  'disembodied hand',
  'extra fingers',
  'fused fingers',
  'third person hand',
].join(', ')
/**
 * 短身份签名（2026-11-13 第二轮）。
 *
 * 前 10 张试点目视：场景/手都达标，老张仍是五张不同脸。原因不是模型不行，
 * 而是 charTags 单人 723 字符 / 双人 1406 字符，排在 2500-3100 字符 prompt 的
 * 中后段；MOSS 纯文生图走 CLIPTextEncode，身份锚位置权重太低。
 *
 * 这里只取「名字 + 性别 + 年龄 + 3 张脸 tag + 2 条发型/服装 tag」，
 * 控制在 320 字符内，由 core/image-graph.js 单独 CLIPTextEncode 后
 * ConditioningConcat 到正向条件上 —— 独立占一条 conditioning，不被长 prompt 稀释。
 *
 * 硬规则：不含角色 id、不含中文（模型会把它们当画面文字印出来）。
 */
const NAME_EN = {
  '沈月': 'Shen Yue',
  '老张': 'Lao Zhang',
  '沈国安': 'Shen Guoan',
  '刘爱萍': 'Liu Aiping',
}

function cnNum(v) {
  const d = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
  const t = String(v || '').trim()
  if (!t) return 0
  if (/^\d+$/.test(t)) return Number(t)
  const i = t.indexOf('十')
  if (i < 0) return d[t] || 0
  const a = i === 0 ? 1 : (d[t.slice(0, i)] || 0)
  const b = i === t.length - 1 ? 0 : (d[t.slice(i + 1)] || 0)
  return a * 10 + b
}

/** 只要绝对年龄，不引 project-flow.js 的 ageTagOf（避免循环依赖）。 */
function ageOf(ch, forced) {
  const f = Number(forced)
  if (Number.isFinite(f) && f > 0) return f
  const hay = [ch?.lookEn, ch?.look, ch?.appearance, ch?.identity, ch?.identityEn, ch?.formDelta, ch?.formDeltaEn, ch?.formLabel]
    .map((v) => String(v || '')).join(' ')
  let m = hay.match(/(\d{1,2})\s*[-_ ]?\s*(?:years?|yrs?)\s*[-_ ]?\s*old/i)
  if (m) return Number(m[1])
  m = hay.match(/(\d{1,2})\s*(?:岁|周岁)/)
  if (m) return Number(m[1])
  m = hay.match(/([一二两三四五六七八九十]{1,3})\s*(?:来|多)?\s*(?:岁|周岁)/)
  if (m) return cnNum(m[1]) + (/[来多]/.test(m[0]) ? 4 : 0)
  m = hay.match(/年近\s*([一二两三四五六七八九十]{1,3})/)
  if (m) return cnNum(m[1]) - 2
  if (/中年|middle[-_ ]?aged/.test(hay)) return 45
  if (/老年|elderly/.test(hay)) return 70
  return 0
}

/** 同名多形态：form 命中就用那张，否则默认形态。与 core/cards.js:313 findCharacter 同语义。 */
function pickChar(p, name, form) {
  const arr = Array.isArray(p?.characters) ? p.characters : []
  const want = String(name || '').trim()
  const same = arr.filter((c) => String(c?.name || '').trim() === want)
  if (!same.length) return null
  const f = String(form || '').trim()
  if (f) return same.find((c) => String(c?.form || c?.formLabel || '').trim() === f) || null
  return same.find((c) => !String(c?.form || c?.formLabel || '').trim()) || same[0]
}

function tags(text) {
  return String(text || '').split(',').map((t) => t.trim()).filter(Boolean)
}

const FORM_KEYS = /grey temples|navy blue|dark khaki|shoulder-length|light grey zip-up|white crew-neck|faded white|salt-and-pepper|canvas work jacket|straight-leg jeans|canvas waist pouch|work boots|linen blouse|charcoal blazer/i

export function shotIdentityPrefix(shot, p) {
  const refs = Array.isArray(shot?.refCharacters) ? shot.refCharacters : []
  const out = []
  for (const name of refs) {
    const ch = pickChar(p, name, shot?.forms?.[name])
    if (!ch) continue
    const enName = NAME_EN[String(name).trim()] || String(name).replace(/[^A-Za-z0-9 ]/g, '').trim() || 'character'
    const hay = [ch.lookEn, ch.look, ch.identityEn, ch.formDeltaEn].map((v) => String(v || '')).join(' ')
    const gender = (hay.match(/\b1(?:boy|girl|woman|man)\b/) || [])[0] || (/男/.test(hay) ? '1boy' : /女/.test(hay) ? '1girl' : '')
    const age = ageOf(ch, shot?.ageOverrides?.[name])
    const face = tags(ch.faceEn).slice(0, 3)
    const form = tags(ch.formDeltaEn).filter((t) => FORM_KEYS.test(t)).slice(0, 2)
    out.push([`${enName}:`, gender, age ? `${age}-year-old` : '', ...face, ...form].filter(Boolean).join(', '))
  }
  return out.join(' | ')
}
