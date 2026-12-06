/**
 * 漫剧工坊 —— 画风提示词的中英双轨（2026-12-03，用户 m07771 要求）
 *
 * 问题：风格管理里的「正向 tag / 负向 tag」只收英文 Danbooru tag，中文用户填不了。
 * 但直接把中文塞进 composePrompt 会坏事 —— 下游三处纯英文正则全部失效：
 *   · styleEmphasis() 的 EMPHASIS_RE 挑不出画法词 → 尾部强调为空
 *   · stripPortraitAtmosphere() / stripShowcaseAtmosphere() 的黑名单全是英文
 *     → 立绘/展示图会把雾、柔光、透光皮肤、腮红重新吃回去
 *
 * 做法：**允许写中文，出图前自动翻成英文 tag**（用户 m07771 原话：「加一道检查，
 * 如果写的是中文那就再发送的时候先翻译成英文再发送」）。
 *
 * 三条规矩：
 *   1. 只在**出图前**翻译，不在保存时翻 —— 用户看到的永远是自己写的中文。
 *   2. 翻译结果按「原文哈希」缓存到 <userData>/style-i18n.json；原文一改哈希就变，
 *      下次出图自动重翻。同一套风格只翻一次，不占每次出图的等待。
 *   3. 翻译失败**不阻断出图**：退回原文（中文照发）。能画总比卡住好，但会打日志。
 *
 * 为什么按 styleId 存而不是按哈希存：composePrompt 是同步函数，出图流程里
 * 拿不到 await。ensureStyleTranslated() 先异步把缓存焐热，composePrompt 再
 * 用 enOf() 同步取 —— 取不到就用原文，行为与今天完全一致。
 *
 * 注意：本模块只依赖 core/llm.js，**不许** import core/prompt.js 或 core/styles.js
 * （那两个都直接或间接 import 本模块，会成环）。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { chat } from './llm.js'

/** 中日韩统一表意文字 + 全角标点。命中即认为「这段里有中文」。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/

export function hasCjk(text) {
  return CJK_RE.test(String(text || ''))
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------- 缓存

/** styleId -> { h, positive, negative, at } */
let store = {}
let filePath = ''

/**
 * 主进程启动时调一次：把缓存读进内存。
 * 缓存文件坏了 / 不存在都不报错 —— 退化成「每次都翻」，不影响出图。
 */
export function initStyleI18n(dir) {
  filePath = path.join(String(dir || ''), 'style-i18n.json')
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const obj = JSON.parse(raw)
    store = obj && typeof obj === 'object' ? obj : {}
  } catch {
    store = {}
  }
}

function saveStore() {
  if (!filePath) return
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(store, null, 2), 'utf8')
  } catch (e) {
    console.warn('[style-i18n] 缓存写盘失败：' + (e?.message || e))
  }
}

/** 原文哈希（正负向一起算）—— 任一字段改动都会让旧译文失效。 */
function hashOf(st) {
  return sha1(`${st?.positive || ''}\u0000${st?.negative || ''}`)
}

/**
 * 同步取英文版。**没缓存 / 缓存过期 / 原文本来就全英文 → 返回 null**，
 * 调用方（composePrompt）此时应当直接用原文。
 *
 * 必须把当前风格对象传进来：只按 id 取会把「改了中文但还没重译」的旧译文发出去，
 * 用户看到的是自己新写的词、出图用的却是上一版，最难查的一类错。
 */
export function enOf(styleId, style) {
  const rec = store[String(styleId || '')]
  if (!rec || !rec.positive) return null
  if (style && rec.h !== hashOf(style)) return null
  return rec
}

export function translationOf(styleId) {
  const rec = store[String(styleId || '')]
  return rec ? { positive: rec.positive || '', negative: rec.negative || '', at: rec.at || 0 } : null
}

/** 哪些风格已经有译文（前端显示「已译成英文」用）。 */
export function translatedIds() {
  return Object.keys(store)
}

export function forgetStyle(styleId) {
  if (store[String(styleId || '')]) {
    delete store[String(styleId || '')]
    saveStore()
  }
}

// ---------------------------------------------------------------- 翻译

/**
 * 把一段中文画风翻成英文 Danbooru tag。
 *
 * 只翻「写到的内容」，不许补画风词 / 质量词 —— 补了就变成替用户改风格，
 * 而且和 composePrompt 末尾的风格锁打架（那套锁已经有自己的强调词）。
 */
async function translateOnce({ label = '', desc = '', positive = '', negative = '' }) {
  const r = await chat({
    messages: [
      {
        role: 'system',
        content:
          '你是画风提示词的翻译器。把中文画风描述翻成出图模型能用的英文 Danbooru 风格 tag 串。' +
          '只做翻译，不做创作：中文没写的画法、渲染、影调、画质、质量词一个都不许加，也不许加解释、标题、编号、句子。',
      },
      {
        role: 'user',
        content: `把下面这套画风的中文描述翻成英文 Danbooru tag。

【风格名】${String(label || '').trim() || '（未命名）'}
【一句话说明】${String(desc || '').trim() || '（空）'}

【正向（中文）】
${String(positive || '').trim() || '（空）'}

【负向（中文）】
${String(negative || '').trim() || '（空）'}

【要产出的 JSON】
{ "positive": "english danbooru tags, comma separated", "negative": "english danbooru tags, comma separated" }

要求（严格遵守）：
- 逗号分隔的原子 tag，不要句子、不要小标题、不要编号、不要解释。
- **逐项翻译**：中文点到的画法、线条、上色、光影、色调、材质、氛围，一项都不许漏。
- **不许自己加**：中文没写的画法、渲染方式、影调、画质词、质量标签（masterpiece / best quality / 8k 这类）一个都不许写。
- 已经是英文的部分原样保留，不要改写。
- 负向那段同理；中文负向是空的就返回空字符串 ""。
- 只输出上面这一个 JSON 对象。`,
      },
    ],
    jsonMode: true,
  })
  const txt = String(r?.text || '').trim()
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(txt)
  const body = m ? m[1] : txt
  let obj
  try {
    obj = JSON.parse(body)
  } catch {
    const a = body.indexOf('{')
    const b = body.lastIndexOf('}')
    if (a < 0 || b <= a) throw new Error('翻译没有返回 JSON')
    obj = JSON.parse(body.slice(a, b + 1))
  }
  const pos = String(obj?.positive || '').trim()
  const neg = String(obj?.negative || '').trim()
  if (!pos && !negative) throw new Error('翻译结果为空')
  return { positive: pos, negative: neg }
}

/** 正在翻的风格（避免同一套并发触发两次请求）。 */
const inflight = new Map()

/**
 * 确保某套风格有可用的英文版。**必须在 composePrompt 之前 await 一次。**
 *
 * 返回 true 表示「出图时能用英文」；false 表示「原文全英文（本来就不用翻）」
 * 或者「翻译失败，将按原文发」。
 *
 * @param {string} styleId
 * @param {object} style  该风格的完整字段（从 getStyle 取）
 * @param {object} [opts] { force } 强制重翻（前端「重新翻译」按钮用）
 */
export async function ensureStyleTranslated(styleId, style, opts = {}) {
  const id = String(styleId || '')
  if (!id || !style) return false
  const positive = String(style.positive || '')
  const negative = String(style.negative || '')
  // 全英文：不需要翻，composePrompt 直接用原文，行为和以前一模一样。
  if (!hasCjk(positive) && !hasCjk(negative)) {
    if (store[id]) {
      delete store[id]
      saveStore()
    }
    return false
  }
  const h = hashOf({ positive, negative })
  const rec = store[id]
  if (!opts.force && rec && rec.h === h && rec.positive) return true
  if (inflight.has(id)) return inflight.get(id)

  const job = (async () => {
    try {
      const out = await translateOnce({ label: style.label, desc: style.desc, positive, negative })
      store[id] = { h, positive: out.positive, negative: out.negative, at: Date.now() }
      saveStore()
      return true
    } catch (e) {
      console.warn(`[style-i18n] 风格「${style.label || id}」翻成英文失败，本次按原文发送：${e?.message || e}`)
      return false
    } finally {
      inflight.delete(id)
    }
  })()
  inflight.set(id, job)
  return job
}

/** 前端「重新翻译」按钮：强制重翻并回包结果。 */
export async function retranslateStyle(styleId, style) {
  await ensureStyleTranslated(styleId, style, { force: true })
  return translationOf(styleId)
}
