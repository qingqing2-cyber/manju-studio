/**
 * 漫剧工坊 —— 小说导入与切章
 *
 * 只做「读文本」和「切章」这两件确定性的事；调模型的部分在 project-flow 里。
 * 不碰配置、不碰项目，方便单测。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const MAX_BYTES = 30 * 1024 * 1024 // 30MB，超过就不收了
export const MAX_CHAPTERS = 300
const FALLBACK_CHUNK = 6000 // 没有章节标记时，按这个字数均分

/**
 * 读一个 TXT：先按 UTF-8，失败退回 GB18030（中文小说常见），都不行就带替换符硬读。
 * 返回 { title, text, chars, encoding }。
 */
export async function readNovelFile(filePath) {
  const st = await fs.stat(filePath)
  if (st.size > MAX_BYTES) {
    throw new Error(`文件太大（${(st.size / 1048576).toFixed(1)}MB），先切成几份再导。`)
  }
  const buf = await fs.readFile(filePath)
  const { text, encoding } = decodeBuffer(buf)
  const clean = normalizeText(text)
  if (!clean.trim()) throw new Error('这个文件里没有文字，可能不是纯文本。')
  return {
    title: path.basename(filePath, path.extname(filePath)).trim() || '未命名小说',
    text: clean,
    chars: clean.replace(/\s/g, '').length,
    encoding,
  }
}

function decodeBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }
  } catch {
    /* 不是合法 UTF-8，往下试 GBK */
  }
  try {
    return { text: new TextDecoder('gb18030', { fatal: true }).decode(buf), encoding: 'gb18030' }
  } catch {
    /* 也不是 GBK */
  }
  return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8（有乱码）' }
}

function normalizeText(s) {
  return String(s)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u3000]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ------------------------------------------------------------------ 切章

/** 章节标题：第X章 / 第X节 / 第X回 / 第X卷 / Chapter N，整行不超过 40 字。 */
const CHAPTER_RE =
  /^[ \t\u3000]*((?:第[0-9零一二三四五六七八九十百千万两]{1,9}[章节回卷篇][^\n]{0,28})|(?:Chapter[ \t]+\d+[^\n]{0,28}))[ \t\u3000]*$/gim

export function detectChapterMarks(text) {
  const marks = []
  CHAPTER_RE.lastIndex = 0
  let m
  while ((m = CHAPTER_RE.exec(text))) {
    marks.push({ index: m.index, name: m[1].trim() })
    if (marks.length > MAX_CHAPTERS + 5) break
    if (m.index === CHAPTER_RE.lastIndex) CHAPTER_RE.lastIndex++
  }
  return marks
}

/**
 * 把正文切成章。有章节标记就按标记切，没有就按字数均分。
 * 返回 [{ id, name, text, chars, excerpt }]。
 */
export function buildChapters(text, { maxChapters = MAX_CHAPTERS } = {}) {
  const marks = detectChapterMarks(text)
  let list = []

  if (marks.length >= 2) {
    // 第一个章节标记之前的内容，绝大多数是「简介 / 目录 / 作者的话」，
    // 只有看着像正文（序 / 引子 / 楔子 且不是简介口吻）才单独成章。
    const pre = text.slice(0, marks[0].index).trim()
    if (pre.length > 30) {
      // 开头一行是「序 / 引子 / 楔子 / 前言」这类标题 → 视为正文段落
      const firstLine = pre.split('\n')[0].trim()
      const preName = /^(序|引子|楔子|前言|自序|卷首语)\s*$/.test(firstLine) ? firstLine : null
      // 关键词判断是不是「简介/目录」这类非正文；是就丢掉，不是才留
      const looksLikeFront = /简介|内容介绍|作品简介|作者简介|目录|版权|版权所有|本章导读/.test(pre)
      if (preName && !looksLikeFront) list.push({ name: preName, text: pre })
      // looksLikeFront = 简介/目录 → 丢弃
    }
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].index
      const end = i + 1 < marks.length ? marks[i + 1].index : text.length
      const seg = text.slice(start, end)
      const bodyChars = seg.replace(/[^一-龥a-zA-Z0-9]/g, '').length
      // 两个章节标题之间几乎没有正文（像目录：标题接标题）→ 跳过这一条
      if (bodyChars < 20) continue
      list.push({ name: marks[i].name, text: seg })
    }
  } else {
    list = splitByLength(text)
  }

  const truncated = list.length > maxChapters
  if (truncated) list = list.slice(0, maxChapters)

  return {
    chapters: list.map((c, i) => ({
      id: `C${String(i + 1).padStart(2, '0')}`,
      name: c.name,
      text: c.text,
      chars: c.text.replace(/\s/g, '').length,
      excerpt: excerpt(c.text),
    })),
    truncated,
    byMarker: marks.length >= 2,
  }
}

function splitByLength(text) {
  const out = []
  let i = 0
  let n = 0
  while (i < text.length) {
    let end = Math.min(text.length, i + FALLBACK_CHUNK)
    if (end < text.length) {
      const cut = text.lastIndexOf('\n\n', end)
      if (cut > i + FALLBACK_CHUNK / 2) end = cut
    }
    n++
    out.push({ name: `第 ${n} 段`, text: text.slice(i, end) })
    i = end
  }
  return out
}

/** 摘要用的片段：开头 1100 字 + 结尾 300 字，太短就整段给。 */
function excerpt(text, head = 1100, tail = 300) {
  const t = text.trim()
  if (t.length <= head + tail) return t
  return `${t.slice(0, head)}\n……\n${t.slice(-tail)}`
}

/** 模型没给时长时的兜底：中文朗读约 5 字/秒，一集 60–600 秒。 */
export function estimateDuration(chars) {
  const n = Math.max(0, Number(chars) || 0)
  const sec = Math.round(n / 60 / 5) * 5
  return Math.min(600, Math.max(60, sec || 60))
}
