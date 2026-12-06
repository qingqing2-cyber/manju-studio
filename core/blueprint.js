/**
 * 漫剧工坊 —— 小说模式：章节蓝图
 *
 * 蓝图不是正文大纲的复述。大纲说「第 12 章：沈月去当铺」，蓝图说「这一章只负责
 * 让读者怀疑玉佩是假的，不许顺手把钱的问题解决掉」。八格写完，它就是写正文时
 * 喂给模型的那张约束卡：模型知道该干什么、什么时候收手、结尾把读者往哪儿推。
 *
 * 为什么存在 <书>/蓝图.json 而不是塞进章纲的 front matter：
 * - 章纲是纯文本，用户会手改、会用别的编辑器打开，嵌套对象写进 YAML 会被那些
 *   工具压成一行 `[object Object]`，用户看不出坏在哪；
 * - 写正文那条链路要整体读出八格当一段结构化文本用，JSON 比 YAML 可靠。
 * 代价只是章纲和蓝图分成两个文件；界面上它们在同一屏，人感觉不到。
 */

import fs from 'node:fs'
import path from 'node:path'
import { novelRoot } from './novel-fs.js'

const FILE = '蓝图.json'

/**
 * 八格。`单行` 的那一格用输入框，其余用多行框。
 * 顺序就是界面上从上到下的顺序 —— 先「这章干什么」，最后「要收哪条线」。
 */
export const BLUEPRINT_FIELDS = Object.freeze([
  { key: 'role', label: '作用', single: true, ph: '铺垫 / 推进 / 高潮 / 收尾' },
  { key: 'purpose', label: '目的', ph: '这一章为整本书服务的那一件事。写不出一句就说明这章还不该写。' },
  { key: 'keyEvents', label: '关键事件', ph: '必须发生的事，一行一件，2–4 件。' },
  { key: 'characters', label: '出场人物', ph: '谁在这一章里。' },
  { key: 'relationships', label: '关系变化', ph: '谁和谁变了，怎么变。' },
  { key: 'hook', label: '结尾钩子', ph: '最后一句把读者往哪儿推。这一格永远必填 —— 读者就是靠它决定翻不翻下一页。' },
  { key: 'state', label: '章末状态', ph: '钱、伤、身份、天气 —— 下一章从这里接着写。' },
  { key: 'threads', label: '要回收的伏笔', ph: '这一章该处理的线，一行一条。' },
])

const KEYS = BLUEPRINT_FIELDS.map((f) => f.key)

function limit(v, max = 4000) {
  return String(v ?? '').slice(0, max)
}

export function emptyBlueprint() {
  const o = {}
  for (const k of KEYS) o[k] = ''
  return o
}

/** 洗一遍：只认八格，字符串截断，其余字段丢掉（蓝图不该长别的东西）。 */
export function normalizeBlueprint(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const o = emptyBlueprint()
  for (const k of KEYS) o[k] = limit(src[k])
  return o
}

/** 有内容就算填过 —— 八格全空等于没填，界面上不显示「已填」。 */
export function isFilled(bp) {
  if (!bp) return false
  return KEYS.some((k) => String(bp[k] || '').trim())
}

/** 必经的那一格：钩子。缺了它这一章等于没写完。 */
export function missingRequired(bp) {
  return String(bp?.hook || '').trim() ? [] : ['结尾钩子']
}

function file(projectId) {
  return path.join(novelRoot(projectId), FILE)
}

/**
 * 读。读不出来按空处理，**不写盘** —— 蓝图是用户一格一格填出来的，
 * 为了一次读失败把它覆盖成空的，比这一次界面空着糟得多。
 */
export function readBlueprints(projectId) {
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(file(projectId), 'utf8'))
  } catch {
    raw = null
  }
  const src = raw && typeof raw === 'object' ? raw : {}
  const byId = {}
  const from = src.byId && typeof src.byId === 'object' ? src.byId : {}
  for (const [id, bp] of Object.entries(from)) {
    if (!id) continue
    // 全空的条目不留：删了章纲之后这里会剩下空壳，留着只会让「已填 N 章」算错
    if (!isFilled(bp)) continue
    byId[id] = normalizeBlueprint(bp)
  }
  return { schema: 1, byId, updatedAt: Number(src.updatedAt) || 0 }
}

export function writeBlueprints(projectId, all) {
  const src = all && typeof all === 'object' ? all : {}
  const out = { schema: 1, byId: {} }
  for (const [id, bp] of Object.entries(src.byId || {})) {
    if (!id || !isFilled(bp)) continue
    out.byId[id] = normalizeBlueprint(bp)
  }
  out.updatedAt = Date.now()
  const f = file(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  // 先写临时文件再改名：中途崩掉不会留下半份 JSON（那份会让下次读整本失败）
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return out
}

/** 改一章（八格整体替换，界面每次保存就整份这章的八格）。 */
export function patchBlueprint(projectId, chapterId, patch = {}) {
  const all = readBlueprints(projectId)
  const cur = all.byId[chapterId] || emptyBlueprint()
  const next = normalizeBlueprint({ ...cur, ...patch })
  if (isFilled(next)) all.byId[chapterId] = next
  else delete all.byId[chapterId]
  return { all: writeBlueprints(projectId, all), blueprint: next }
}

export function removeBlueprint(projectId, chapterId) {
  const all = readBlueprints(projectId)
  delete all.byId[chapterId]
  return writeBlueprints(projectId, all)
}

/**
 * 这一章的蓝图 = 喂给模型的那一段。
 * 返回空串表示没填 —— 调用方据此决定是「不注入」还是「提醒用户去填」。
 * `threads` 单独拎出来是因为它要跟线索板对账（见 core/threads.js 的 syncFromBlueprint）。
 */
export function blueprintDigest(bp) {
  const b = normalizeBlueprint(bp)
  if (!isFilled(b)) return ''
  const lines = ['【本章蓝图】']
  for (const f of BLUEPRINT_FIELDS) {
    const v = String(b[f.key] || '').trim()
    if (!v) continue
    lines.push(`- ${f.label}：${v.replace(/\n+/g, '；')}`)
  }
  return lines.join('\n')
}

/** 蓝图里「要回收的伏笔」一行一条 → 数组。给线索板对账用。 */
export function blueprintThreadNames(bp) {
  const text = String(bp?.threads || '')
  return text
    .split(/\r?\n/)
    .map((s) => s.replace(/^[-*·•\d.、\s]+/, '').trim())
    .filter((s) => s && s.length <= 120)
}