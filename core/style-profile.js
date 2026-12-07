/**
 * 漫剧工坊 —— 小说模式：文风档案
 *
 * 一个 80 字的 `style` 字段管不了「这本书怎么说话」：节奏、句式、对话密度、
 * 描写多少、场景怎么推进、情绪怎么走、结构怎么搭、哪些写法这本书里不能出现 ——
 * 八件事，八个地方。混成一段散文，模型读到的是一团形容词，写出来的是通用腔。
 *
 * 所以拆成八格，每格一句话到一段话，存 <书>/文风档案.json。
 * 写正文时整份注入（profileDigest），不参与分配的字段留空就行。
 *
 * 取样规则（照 Pagekin 的做法）：最近 5 章各取前 2000 字；不足 5 章就全取。
 * 为什么取前 2000 字而不是全章：一章 8000 字里，能定性文风的是开头和对话最密的
 * 那一段；整章塞进去，抽出来的是「这一章写了什么」而不是「怎么写」。
 */

import fs from 'node:fs'
import path from 'node:path'
import { novelRoot } from './novel-fs.js'
import * as manuscript from './manuscript.js'

const FILE = '文风档案.json'

/**
 * 八格。key 是存储字段，label 是界面上那一行字，ph 是占位（写给人看的一句话示范）。
 * 界面不另抄一份 —— 抄了就迟早和后端不一致。
 */
export const STYLE_FIELDS = Object.freeze([
  {
    key: 'pacing',
    label: '节奏结构',
    ph: '一章三千字里，几个场景？事件推进是快刀还是慢炖？',
    opts: ['三场景快推', '单场景深挖', '双线交替', '一章一事件', '多线并进'],
  },
  {
    key: 'sentence',
    label: '句式与段落',
    ph: '长句还是短句？一段几行？多用逗号连缀还是句号切开？',
    opts: ['短句为主', '长短交错', '长句铺陈', '口语短打'],
  },
  {
    key: 'dialogue',
    label: '对话与情绪',
    ph: '对话占比多少？人物说话是直给还是绕着说？情绪外露还是压着？',
    opts: ['对话过半', '对话三成', '少对话多叙述', '直给', '绕着说', '情绪压着'],
  },
  {
    key: 'description',
    label: '描写密度',
    ph: '环境、外貌、动作各写多少？有没有大段五感描写？',
    opts: ['描写克制', '五感细描', '只写动作', '环境点到为止'],
  },
  {
    key: 'sceneMove',
    label: '场景推进',
    ph: '换场靠什么切？时间跳跃怎么交代？一章里推进几件事？',
    opts: ['硬切换场', '时间跳跃', '一镜到底', '章内两三次换场'],
  },
  {
    key: 'emotionCurve',
    label: '情绪曲线',
    ph: '一章之内从哪里起、哪里落？爽点/虐点在第几成位置？',
    opts: ['低开高走', '先扬后抑', '全程紧绷', '松紧交替'],
  },
  {
    key: 'structure',
    label: '结构模板',
    ph: '这本书习惯的开章方式（先动作 / 先对话 / 先场景）与收尾方式。',
    opts: ['先动作开场', '先对话开场', '先场景开场', '章末留钩'],
  },
  {
    key: 'avoid',
    label: '仿写避坑',
    ph: '这本书里绝不出现的写法：心理独白、成语堆叠、章节末尾大段总结…',
    opts: ['不写心理独白', '不堆成语', '章末不总结', '不写大段回忆'],
  },
])

const KEYS = STYLE_FIELDS.map((f) => f.key)

export function emptyProfile() {
  const o = {}
  for (const k of KEYS) o[k] = ''
  return o
}

export function normalizeProfile(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const o = emptyProfile()
  for (const k of KEYS) o[k] = String(src[k] ?? '').slice(0, 4000)
  return o
}

function file(projectId) {
  return path.join(novelRoot(String(projectId)), FILE)
}

/** 读。读不出来返回空档案（不会写盘）——没填过就是没填过，不是错误。 */
export function readProfile(projectId) {
  try {
    const raw = JSON.parse(fs.readFileSync(file(projectId), 'utf8'))
    return normalizeProfile(raw?.fields ?? raw)
  } catch {
    return emptyProfile()
  }
}

export function writeProfile(projectId, patch = {}) {
  const next = normalizeProfile({ ...readProfile(projectId), ...patch })
  const f = file(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ schema: 1, fields: next, updatedAt: Date.now() }, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return next
}

/**
 * 八格填了几格（界面上那句「填了 3/8 格」用它）。
 *
 * 也收 projectId —— 和 profileDigest 一样认两种入参：调用方手上常常只有一个 id，
 * 传错一次就静默得到 0，界面永远是「还没填」。
 */
export function filledCount(projectIdOrProfile) {
  const p =
    typeof projectIdOrProfile === 'string' ? readProfile(projectIdOrProfile) : projectIdOrProfile
  return KEYS.filter((k) => String(p?.[k] ?? '').trim()).length
}

/**
 * 注入给模型的那一段。
 *
 * 全空返回 ''（不是一段空标题）：短剧项目、还没填的书都不该多出几百字噪声，
 * 也不能让「没填」看起来像「填了个空的」。
 */
export function profileDigest(projectIdOrProfile) {
  const p =
    typeof projectIdOrProfile === 'string' ? readProfile(projectIdOrProfile) : projectIdOrProfile
  const lines = []
  for (const f of STYLE_FIELDS) {
    const v = String(p?.[f.key] ?? '').trim()
    if (v) lines.push(`- ${f.label}：${v.replace(/\s*\n+\s*/g, '；')}`)
  }
  if (!lines.length) return ''
  return `【文风档案】写的时候按这个腔调走，别写成通用腔：\n${lines.join('\n')}`
}

/**
 * 取样：最近 want 章各取前 2000 字。
 *
 * 返回值带章名，方便把样本拼成「第 3 章 · 章名」这样的段，模型看得出章节边界；
 * 顺手把「取了几章、几字」报给界面，人点了抽取之后知道自己的样本有多薄。
 */
export function sampleText(projectId, want = 5, each = 2000) {
  let list = []
  try {
    // listManuscript 返回的是 { chapters, total, written, count }，不是数组 ——
    // 直接 .filter 会炸，取样就成了「永远取不到样本」。
    list = manuscript.listManuscript(String(projectId))?.chapters || []
  } catch {
    list = []
  }
  const written = list.filter((c) => (Number(c?.chars) || 0) > 0)
  const pick = written.length <= want ? written : written.slice(-want)
  const parts = []
  for (const c of pick) {
    let text = ''
    try {
      text = manuscript.readChapterText(String(projectId), c.id) || ''
    } catch {
      text = ''
    }
    if (!text.trim()) continue
    parts.push({ chapterId: c.id, name: c.name || c.id, text: text.slice(0, each) })
  }
  return {
    chapters: parts.length,
    chars: parts.reduce((n, p) => n + p.text.length, 0),
    parts,
    text: parts.map((p) => `【${p.name}】\n${p.text}`).join('\n\n'),
  }
}