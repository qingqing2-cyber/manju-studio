/**
 * 分镜场景锚（2026-11-13 用户报「现在图片都场景和分镜卡不一样了，后面沈月都回家了」）
 *
 * 之前把 p.shotScene 当作「全章唯一地点」压在每一镜最前面 —— 结果 S18 之后
 * 明明剧本里沈月已经推车进院、进门、进浴室、进厨房，画面却还是旧小卖部。
 * 「场景一致」的正确含义是「同一个地点的一组镜头共享一段锚」，不是「34 镜一个地点」。
 *
 * 这里分两层：
 *   ① SCENE_TONE —— 全局基调（年代/质感/光线），对所有镜成立，保证整章一个时代、一套画风；
 *   ② sceneAnchorForShot() —— 逐镜地点锚，按分镜卡 visualZh 的地点关键词确定性映射，
 *      同一关键词必然得到同一段英文串，所以 S02~S12 的小卖部不会一镜画成现代超市、
 *      下一镜画成旧货铺；而 S18 之后会自动切到院 / 屋 / 浴室 / 厨房。
 *
 * 纯确定性规则，不调模型、不花积分。规则按顺序命中，越具体的地点排越前。
 */

// 全局基调：只写年代与质感，不写具体地点（具体地点交给逐镜锚）。
// p.shotScene 存的就是这一段，UI 里可以改。
export const SCENE_TONE_DEFAULT = [
  '1990s-2000s small-town China',
  'worn everyday textures',
  'quiet realistic period atmosphere',
  'natural light with readable shadows',
].join(', ')

// 逐镜地点锚表。re 命中分镜卡中文画面描述即采用，第一条命中生效。
//
// ★★ 2026-11-28：每条规则拆成 scene（远/中景用）与 near（近景/特写用）两版。
// 起因：用户报 C01-S32 镜头表写「特写」，出图却是腰以上中景，脸只占 1/4。
// 排查过程（全部实测，别再重复）：
//   ① shotSizeEn 已把 "close-up, cropped just below the chin at the collarbone,
//      the face takes up most of the picture" 写进 prompt 第 21 位，末尾还重复一遍 —— 无效；
//   ② 首尾双写 + 加负面词（full body, wide shot, waist, legs）—— 无效；
//   ③ 喂的参考图 .faceref-shot-CH282.png 本身是裁到脸的特写 —— 排除「参考图锁构图」；
//   ④ 把整套场景道具词删掉、只留「景别 + 人物 + 虚化背景」—— 立刻收成特写（脸占满画面高度）。
// 结论：不是权重问题，是**道具词要求画面里放下它们**。柜台、货架、冷柜、秤、算盘
// 这些东西必须被看见，模型只好把镜头拉到腰以上；而 close-up 只是一个 tag，
// 敌不过五个「要看得见」的名词。所以近景必须换一套只描述「地点身份 + 光线」的锚。
const SCENE_RULES = [
  {
    key: 'bathroom',
    re: /浴室|洗手台|洗手池|镜面|镜子|瓷砖|水雾|洗澡/,
    scene: 'cramped home bathroom, pale ceramic wall tiles, fogged bathroom mirror, cold white ceiling light, water droplets on glass, damp air',
    near: 'home bathroom, pale ceramic tiles blurred behind him, cold white ceiling light, damp air, shallow depth of field',
  },
  {
    key: 'kitchen',
    re: /厨房|灶台|红糖水|切好的菜|碗口|盘中/,
    scene: 'modest home kitchen, old cooking stove, cold daylight from a left window, worn wooden table, simple enamel bowls and cookware',
    near: 'home kitchen, cold daylight from a left window, blurred stove and bowls behind him, shallow depth of field',
  },
  {
    key: 'home-room',
    re: /房间|房门|门框|屋内|室内|门槛|旧木桌|存钱信封|医疗单据|顶灯/,
    scene: 'plain home interior, dark wooden doorframe with worn edges, warm yellow ceiling lamp, modest old furniture, quiet evening room',
    near: 'plain home interior, worn dark wooden doorframe blurred behind him, warm yellow ceiling lamp, quiet evening room, shallow depth of field',
  },
  {
    key: 'courtyard',
    re: /村院|院门|院子|车棚|院墙|推.*进院|三轮车进院/,
    scene: 'walled rural courtyard, wide open gate, bare cement yard, tricycle shed against the wall, late afternoon sunlight',
    near: 'rural courtyard, open gate light blurred behind him, late afternoon sunlight, shallow depth of field',
  },
  {
    key: 'rural-gate',
    re: /乡间院门|黄土路|锄刃|农具|干土块|碎土/,
    scene: 'rural courtyard gate in daytime, packed yellow-earth road with cart ruts, wooden farm tools leaning on the wall, dry soil',
    near: 'rural courtyard gate, packed yellow-earth road blurred behind him, dry dusty air, daytime, shallow depth of field',
  },
  {
    key: 'construction',
    re: /工地|安全帽|水泥灰|工伤|折叠桌|碎石地面/,
    scene: 'capital-city construction site edge, grey overcast sky, cement dust in the air, chipped folding table, gravel ground',
    near: 'construction site edge, grey overcast sky, cement dust in the air blurred behind him, shallow depth of field',
  },
  {
    key: 'roadside-stall',
    re: /三轮车|摊位|摊布|定点摊位|路边|街边|指示牌/,
    scene: 'small-town roadside vendor stall, tricycle cart with goods, worn display cloth, evening streetlight, asphalt road edge',
    near: 'small-town roadside, evening streetlight, street blurred behind him, shallow depth of field',
  },
  {
    key: 'street',
    re: /柏油路|沿街|街景|空镜|商铺|卷帘门|低矮的两层|沥青/,
    scene: 'small southern Chinese town street, low two-story shopfronts, faded old signboards, wide asphalt road, strong midday sun',
    near: 'small southern Chinese town street, faded shopfronts blurred behind him, strong midday sun, shallow depth of field',
  },
  {
    key: 'grocery',
    re: /商店|小卖部|柜台|冰柜|货架|店门|盐包|搪瓷缸|旧报纸|蒲扇|店内科/,
    scene: 'old-fashioned Chinese small-town grocery shop interior, dark wooden counter with worn paint, rusty steel shelving with snacks and bottled drinks, glass freezer chest with fogged lid, bare concrete floor, dusty ceiling fan',
    near: 'old-fashioned Chinese small-town grocery shop, warm doorway light from the right, shelves and a glass freezer far out of focus behind him, shallow depth of field',
  },
]

// 这些景别下必须用 near 版锚：画面里装不下柜台货架，硬写会把镜头拉远。
// 中景及以上（中景/中景偏全景/全景/远景/大远景）继续用完整 scene 版，那才是该看见环境的景别。
const NEAR_SIZES = ['大特写', '特写', '近景转特写', '近景', '中近景']

/** 给一张分镜卡挑地点锚。返回 { key, scene, near }；没命中返回 scene:''（让 visualEn 自己写）。
 *  一张卡的画面描述里常同时出现好几个地点的边角词（S05「木柜台」+「三轮车」+「门框」），
 *  所以用「命中关键词个数」打分取最高，平手时按表顺序（越具体的地点排越前）。
 */
export function sceneAnchorForShot(shot) {
  // 分镜卡可以显式钉死地点（sceneKey），避免「三轮车」这类跨界词把骑车回家
  // 误判成路边摊。值为 SCENE_RULES 里的 key，留空就继续走关键词打分。
  const forced = String(shot?.sceneKey || '').trim()
  if (forced) {
    const hitRule = SCENE_RULES.find((r) => r.key === forced)
    if (hitRule) return { key: hitRule.key, scene: hitRule.scene, near: hitRule.near || hitRule.scene }
  }
  const zh = [shot?.visualZh, shot?.scene, shot?.place, shot?.location, shot?.visualEn]
    .map((x) => String(x || ''))
    .join(' ')
  let best = { key: '', scene: '', near: '', score: 0 }
  for (const r of SCENE_RULES) {
    const hits = zh.match(new RegExp(r.re.source, 'g'))
    const score = hits ? hits.length : 0
    if (score > best.score) best = { key: r.key, scene: r.scene, near: r.near || r.scene, score }
  }
  return { key: best.key, scene: best.scene, near: best.near }
}

/**
 * 拼装分镜 subject 用的场景前缀。
 * 顺序：逐镜地点锚（按分镜卡） → 全局基调（年代/画风） → 分镜卡自己的动作/机位。
 * 全局基调由 p.shotScene 提供，为空时退回 SCENE_TONE_DEFAULT。
 *
 * 2026-11-28：按景别选锚。近景/特写用 near 版（只有地点身份 + 光线，道具全虚化），
 * 否则柜台货架会把镜头顶到腰以上 —— 详见 SCENE_RULES 上面的排查记录。
 */
export function shotScenePrefix(shot, p) {
  const hit = sceneAnchorForShot(shot)
  const size = String(shot?.shotSize || '').trim()
  const isNear = NEAR_SIZES.some((k) => size.includes(k))
  const anchor = (isNear && hit.near) || hit.scene
  const tone = String(p?.shotScene || '').trim() || SCENE_TONE_DEFAULT
  return [anchor, tone].filter(Boolean).join(', ')
}

/**
 * 近景/特写时，从 visualEn 里剔掉「要求画面放下空间」的短语（2026-11-28）。
 *
 * 实测链（C01-S32「特写」）：换了 near 场景锚只收到胸口以上，仍是中近景。
 * 因为 visualEn 自带 `metal scale edge in foreground` / `coin box on counter` /
 * `salt packets and soy sauce bottles on yellowed shelves in background` ——
 * 这些短语每一个都在要求画面里容纳一件道具或一整排货架，模型只能继续往后退。
 *
 * 规则：按逗号切段，丢掉同时含「道具/背景名词」且含「位置词」的段。
 * 只删段，不改其余顺序 —— 分镜的动作与情绪描述必须原样保留。
 * 中景及以上完全不动（那些景别本来就该看见环境）。
 */
const NEAR_DROP_PROP = /\b(?:counter|countertop|shelf|shelves|freezer|fridge|ceiling fan|abacus|scale|scale pan|coin box|concrete floor|floor|stove|furniture|doorframe|shopfront|signboard|road|asphalt|yard|table|bowls|plates|mirror|sink|towel|jars|bottles|packets|boxes|cans|basket|crate|cart|tricycle|posters|wall|walls|window|door|threshold|curtain|fan|lights?|lamp)\b/i
const NEAR_PLACE = /\b(?:in foreground|foreground|in background|background|behind|beside|next to|on the|on (?:a |his |her )?(?:counter|countertop|shelf|shelves|floor|table)|along the|in the corner|edge|edges|midground|left|right|far side|across)\b/i
// 段里没有动词 = 纯道具短语（`polished bamboo abacus`），近景里整段删掉。
const HAS_VERB = /\b(?:is|are|was|were|has|have|holding|holds|holding|resting|rests|lowered|raised|leaning|leans|standing|stands|sitting|sits|gazing|gaze|looking|looks|turning|turns|wiping|wipes|tucked|hanging|hangs|cast|casts|reflected|reflection|fogged|worn|yellowed|blurred|out of focus)\b/i

export function dropPropsForNear(visualEn, shotSize) {
  const size = String(shotSize || '').trim()
  if (!NEAR_SIZES.some((k) => size.includes(k))) return String(visualEn || '')
  const segs = String(visualEn || '').split(',').map((s) => s.trim()).filter(Boolean)
  const kept = []
  const dropped = []
  for (const s of segs) {
    const isProp = NEAR_DROP_PROP.test(s)
    const hasPlace = NEAR_PLACE.test(s)
    const hasVerb = HAS_VERB.test(s)
    const shortProp = isProp && !hasVerb && s.split(/\s+/).length <= 5
    if (isProp && (hasPlace || shortProp)) dropped.push(s)
    else kept.push(s)
  }
  if (!kept.length) return String(visualEn || '')
  return kept.join(', ')
}

/**
 * 近景/特写时裁掉角色锚里的「下半身 + 手持道具」（2026-11-28）。
 *
 * 为什么必须裁锚：`characterAnchor(CH282)` 的 formDeltaEn 里带着
 * `dark khaki pilled work trousers, dusty black canvas shoes, polished bamboo abacus`。
 * 删掉 visualEn 的道具之后，C01-S32（特写）反而画成了全身站姿 ——
 * 因为「裤子、鞋」这两个词在要求把腿和脚画进画面，模型只好拉到全身。
 * 围裙（navy blue cloth apron）保留：它在胸腹部，特写里看得见。
 */
const NEAR_ANCHOR_DROP = /\b(?:leg|legs|thigh|thighs|knee|knees|shoes?|boots?|sneakers?|trousers?|pants|jeans|abacus|cigarettes?|coin box|keys)\b/i

export function trimAnchorForNear(anchor, shotSize) {
  const size = String(shotSize || '').trim()
  if (!NEAR_SIZES.some((k) => size.includes(k))) return String(anchor || '')
  const segs = String(anchor || '').split(',').map((s) => s.trim()).filter(Boolean)
  const kept = segs.filter((s) => !NEAR_ANCHOR_DROP.test(s))
  if (!kept.length) return String(anchor || '')
  return kept.join(', ')
}
