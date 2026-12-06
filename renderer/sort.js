/**
 * 通道排序 —— 按拼音首字母、再按英文字母 A→Z。
 *
 * 为什么不用 Intl.Collator('zh')：
 *   它给的是**完整拼音序**（"阿" < "波" < "词"…），拿不到首字母，
 *   也没法把中文和英文通道混在同一个 A-Z 分组里（"硅基流动" 和 "Google"
 *   都得落在 G 组，Collator 混排时不一定这么放）。
 *   所以自己算首字母，同组内再用 Collator 细排。
 *
 * 汉字首字表是手工维护的：只收录实际出现的首字，查不到就归到 '#' 组排最后。
 * 新通道加进来如果落在 # 组，把它的首字补进 HAN_INITIAL 就行。
 */

/** 首字 → 拼音首字母。只收实际会出现的那些字，够用且可控。 */
const HAN_INITIAL = {
  阿: 'A',
  百: 'B', 本: 'B', 博: 'B',
  词: 'C', 楚: 'C',
  大: 'D', 豆: 'D', 电: 'D',
  二: 'E',
  方: 'F',
  硅: 'G', 谷: 'G', 国: 'G',
  火: 'H', 华: 'H', 海: 'H',
  阶: 'J', 静: 'J', 九: 'J', 极: 'J',
  快: 'K', 可: 'K',
  联: 'L', 流: 'L', 灵: 'L', 龙: 'L',
  魔: 'M', 面: 'M', 秒: 'M',
  南: 'N', 能: 'N',
  欧: 'O',
  千: 'Q', 轻: 'Q', 启: 'Q', 七: 'Q',
  人: 'R', 睿: 'R',
  商: 'S', 深: 'S', 思: 'S', 索: 'S',
  通: 'T', 天: 'T', 突: 'T', 腾: 'T',
  万: 'W', 网: 'W', 文: 'W', 无: 'W',
  星: 'X', 讯: 'X', 小: 'X',
  言: 'Y', 月: 'Y', 云: 'Y', 易: 'Y',
  智: 'Z', 自: 'Z', 字: 'Z', 知: 'Z', 中: 'Z',
}

/**
 * 取一个 label 的排序首字母。英文/数字直接取，中文查表。本地通道单独一组。
 *
 * 判据是「**标签里任何位置**出现本地/本机」而不是只看开头：
 * 有些通道的名字主语是产品名，本地属性写在括号里 ——
 * 比如「MOSS（本地 · 按描述造音色）」「IndexTTS2（本机 · 情绪配音）」。
 * 只匹配开头的话它们会按 M / I 散进拼音组，和云端通道混在一起
 * （2026-11-09 用户发现 MOSS 没进「本机」组就是这么来的）。
 */
export function initialOf(label) {
  const s = String(label || '').trim()
  if (!s) return '#'
  // 本地通道归一组，和云端按拼音排的组区分开 —— 它们混进 M 组会把
  // MiniMax / MOSS 这类挤乱，而且「不用配 key、跑在本机」才是它们共同的识别特征
  if (/本地|本机|\bLocal\b/i.test(s)) return '★'
  // 云端通道单独一组，排在本地下面、A-Z 前面 —— 「云端 T4 · Kaggle（Wan2.2）」按首字会落 Y 组，
  // 和「有道」「云雀」这类混在一起，但它们共同的识别特征是「要联网、要配 key、跑在别人机器上」。
  if (/云端|\bCloud\b/i.test(s)) return '☆'
  const ch = [...s][0]
  // 英文字母
  if (/[A-Za-z]/.test(ch)) return ch.toUpperCase()
  // 数字
  if (/[0-9]/.test(ch)) return '#'
  // 中文
  if (HAN_INITIAL[ch]) return HAN_INITIAL[ch]
  // 表里没有就现算拼音首字母（边界法）。手工表永远是漏的 ——
  // 2026-11-13 用户要求「每个通道都按首字母排，别写其他」，所以不再靠补表兜。
  return pinyinInitial(s)
}

// 同字母组内按拼音细排（中文按拼音、英文按字母，Collator 处理得比手工好）
const collator = new Intl.Collator(['zh-Hans-CN', 'en'], { sensitivity: 'base', numeric: true })

/**
 * 把一个 {id: provider} 对象按「首字母 A-Z + 组内拼音」排成数组。
 *
 * 两条额外规则（都是实际用下来发现的）：
 *   1. **本地通道排在最前**：「本地 ComfyUI」「本地 GPT-SoVITS」这类，
 *      按首字「本」会散落到 B 组和「百川」「百度」混在一起，读起来别扭。
 *      它们的共同性质是「不用配 key、跑在本机」，单独一组比按拼音更合理。
 *   2. '#' 组（认不出首字母的）排最后。
 *
 * 「本地」只由 initialOf 判定（它返回 ★），这里不再另设一套正则。
 * 曾经这里有个 LOCAL_PREFIX = /^本地|本机|^Local/ 做二次判断，和 initialOf
 * 各写一套 —— 改了一边忘了另一边就会出现「排在最前但显示在别的组」的错位。
 * 一个判据一个来源。
 */
export function sortProviders(providers) {
  const entries = Object.entries(providers ?? {})
  return entries.sort((a, b) => {
    const la = String(a[1]?.label ?? a[0])
    const lb = String(b[1]?.label ?? b[0])
    const ia = initialOf(la)
    const ib = initialOf(lb)
    if (ia !== ib) {
      // 「本地」组的 ★ 永远最前，'#' 永远最后，其余按字母序
      if (ia === '★') return -1
      if (ib === '★') return 1
      if (ia === '☆') return -1
      if (ib === '☆') return 1
      if (ia === '#') return 1
      if (ib === '#') return -1
      return ia < ib ? -1 : 1
    }
    // 同组：按完整标签细排
    const c = collator.compare(la, lb)
    return c !== 0 ? c : String(a[0]).localeCompare(String(b[0]))
  })
}

/** 只排一组字符串（模型名 / 产品名），规则同上。 */
export function sortLabels(list) {
  return [...(list ?? [])].sort((a, b) => {
    const ia = initialOf(a)
    const ib = initialOf(b)
    if (ia !== ib) {
      if (ia === '★') return -1
      if (ib === '★') return 1
      if (ia === '☆') return -1
      if (ib === '☆') return 1
      if (ia === '#') return 1
      if (ib === '#') return -1
      return ia < ib ? -1 : 1
    }
    return collator.compare(String(a), String(b))
  })
}

/**
 * 排一组对象（不是字符串）。总览的 chip 是 [{label,...}]，得按 label 排。
 * @param {Array} list
 * @param {(item) => string} keyOf
 */
export function sortLabelsBy(list, keyOf) {
  const keyed = (list ?? []).map((item) => ({ item, key: String(keyOf(item) ?? '') }))
  keyed.sort((a, b) => {
    const ia = initialOf(a.key)
    const ib = initialOf(b.key)
    if (ia !== ib) {
      if (ia === '★') return -1
      if (ib === '★') return 1
      if (ia === '☆') return -1
      if (ib === '☆') return 1
      if (ia === '#') return 1
      if (ib === '#') return -1
      return ia < ib ? -1 : 1
    }
    return collator.compare(a.key, b.key)
  })
  return keyed.map((x) => x.item)
}

// ---------------------------------------------------------------- 拼音首字母（通用）
//
// 通道名那种能穷举的用 HAN_INITIAL 查表就够了；但角色名是人名，
// 首字成千上万，查表查不过来。这里用「拼音序边界字」通用方案：
// 给每个字母段记一个起始字，用 Intl.Collator('zh-Hans-CN-u-co-pinyin')
// 拿完整拼音序，看目标首字落在哪个字母段的区间里。
// （实测对 63 个角色名全对：沈→S、张→Z、邹→Z、阿→A……）

/** 拼音序下每个字母段的第一个字（A-Z，跳过没有汉字拼音的 I/U/V）。 */
const PINYIN_LETTERS = ['A','B','C','D','E','F','G','H','J','K','L','M','N','O','P','Q','R','S','T','W','X','Y','Z']
const PINYIN_BOUNDS = ['阿','八','擦','搭','蛾','发','嘎','哈','击','咖','拉','妈','拿','哦','啪','七','然','撒','他','挖','西','压','匝']

let _pinyinCollator = null
function pinyinCollator() {
  if (_pinyinCollator === null) {
    try { _pinyinCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { sensitivity: 'base' }) }
    catch { _pinyinCollator = null }
  }
  return _pinyinCollator
}

/**
 * 取一个 label 的拼音首字母（通用边界法）。
 * 英文/数字直接取，中文按拼音序落段；环境不支持 Collator 时退回 HAN_INITIAL 查表，
 * 都拿不到就归 '#'。
 */
export function pinyinInitial(label) {
  const s = String(label || '').trim()
  if (!s) return '#'
  const ch = [...s][0]
  if (/[A-Za-z]/.test(ch)) return ch.toUpperCase()
  if (/[0-9]/.test(ch)) return '#'
  const coll = pinyinCollator()
  if (!coll) return HAN_INITIAL[ch] || '#'
  let idx = 0
  for (let i = 0; i < PINYIN_BOUNDS.length; i++) {
    if (coll.compare(ch, PINYIN_BOUNDS[i]) >= 0) idx = i
  }
  return PINYIN_LETTERS[idx] || '#'
}
