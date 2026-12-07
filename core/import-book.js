/**
 * 导入已有小说 —— 把一份长文本按章节切开，变成一本书。
 *
 * 切章是这件事里唯一有风险的一步：切错一次，整本书的章卡都是废的，
 * 人还得一章一章删。所以这里**不猜**：只认几类明确的章标题行，
 * 认不出就老老实实报「只切出 1 章」，把决定权交回给人 ——
 * 按字数平均切看着聪明，实际上把作者的章全毁了。
 *
 * 原文一个字不改：切开只是加了一层边界，正文照原样进 章节/Cxx.md。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as store from './store.js'
import * as manuscript from './manuscript.js'

const MAX_CHARS = 8 * 1024 * 1024
const HEADING_MAX = 48

/**
 * 章标题的四类写法。都是「一行里只有标题」的形态，
 * 所以正文里出现的「第三回他走了」不会命中 —— 那一行太长，或不止一个词。
 */
const PATTERNS = [
  { id: 'cn', label: '中文「第 N 章 / 回」', re: /^第\s*[0-9０-９〇零一二三四五六七八九十百千两]{1,6}\s*[章节回卷篇部]\s*.{0,28}$/ },
  { id: 'md', label: 'Markdown 标题（# 第 1 章）', re: /^#{1,2}\s+\S.{0,40}$/ },
  { id: 'num', label: '数字编号（12. 雨夜）', re: /^(?:第)?\s*[0-9０-９]{1,4}\s*[.、．]\s*\S.{0,26}$/ },
  { id: 'en', label: 'Chapter 1', re: /^(?:CHAPTER|Chapter|chapter)\s+[0-9IVXL]{1,6}\b.{0,30}$/ },
]

function matchHeading(line) {
  if (!line || line.length > HEADING_MAX) return null
  for (const p of PATTERNS) if (p.re.test(line)) return p
  return null
}

/**
 * 切章。返回 { chapters:[{title,text,chars}], totalChars, rule, warnings }。
 *
 * 规则只选一条：同一本书的章标题风格基本统一。混着用会让「第一章」和
 * 正文里的「12.」都变成章，切出来几百章。
 */
export function splitChapters(text) {
  const all = String(text || '').replace(/\r\n?/g, '\n')
  if (!all.trim()) return { chapters: [], totalChars: 0, rule: '', warnings: ['这份文本是空的'] }

  const lines = all.split('\n')
  const byRule = new Map()
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    const hit = matchHeading(l)
    if (!hit) continue
    const list = byRule.get(hit.id) || []
    list.push({ i, title: l.replace(/^#{1,2}\s+/, '').trim() })
    byRule.set(hit.id, list)
  }

  let rule = ''
  let marks = []
  for (const [id, list] of byRule) {
    if (list.length > marks.length) {
      rule = id
      marks = list
    }
  }

  // 太密 = 认错了（平均一章不到 200 字，正常章节不会这么短）：
  // 退回中文「第 N 章」再试一次，还不行就整篇算一章。
  // 2026-12-06 审计：这个判断挪到「目录行去掉之后」再做 —— 带目录的 txt
  // 会把平均字数拉低，原来的位置会把一本正常的书误报成「可能认错了」。
  const warnings = []
  if (marks.length) {
    const avg = all.length / (marks.length + 1)
    if (avg < 200) {
      const cn = byRule.get('cn') || []
      if (cn.length && cn.length !== marks.length) {
        rule = 'cn'
        marks = cn
      }
    }
  }

  const label = PATTERNS.find((p) => p.id === rule)?.label || ''
  if (!marks.length) {
    return {
      chapters: [{ title: '正文', text: all.trim() }].map((c) => ({ ...c, chars: manuscript.countChars(c.text) })),
      totalChars: manuscript.countChars(all),
      rule: '',
      warnings: ['没认出章标题，整篇算一章。进书之后可以自己加章、把正文分过去。'],
    }
  }

  const chapters = []
  const first = marks[0].i
  const preface = lines.slice(0, first).join('\n').trim()
  // 标题之前的内容（书名、简介、作者的话）不丢：单列一章放在最前面。
  if (preface) chapters.push({ title: '前言', text: preface })
  for (let k = 0; k < marks.length; k++) {
    const from = marks[k].i
    const to = k + 1 < marks.length ? marks[k + 1].i : lines.length
    const body = lines.slice(from + 1, to).join('\n').trim()
    chapters.push({ title: marks[k].title, text: body })
  }
  for (const c of chapters) c.chars = manuscript.countChars(c.text)

  // ── 目录行去重（2026-12-06 审计）────────────────────────────
  // 网文 txt 最常见的形态是开头先列一串章名（目录），后面才是正文。
  // 原来这些目录行会被当成章，用户导进来先看到 20 张 0 字的空章卡，
  // 而且一句提示都没有。
  //
  // 判据：这一章几乎是空的，但**后面**还有一章叫同样的名字、并且那章有正文
  // —— 那前面这张就是目录行，丢掉。只丢前面那个，正文那章要留。
  const kept = []
  let tocDropped = 0
  for (let k = 0; k < chapters.length; k++) {
    const c = chapters[k]
    const t = String(c.title || '').trim()
    if (c.chars < 20 && t) {
      const hasRealLater = chapters
        .slice(k + 1)
        .some((o) => String(o.title || '').trim() === t && o.chars >= 20)
      if (hasRealLater) {
        tocDropped += 1
        continue
      }
    }
    kept.push(c)
  }
  if (tocDropped > 0) {
    chapters.length = 0
    chapters.push(...kept)
    warnings.push(`开头有 ${tocDropped} 行看着是目录（只有章名、没有正文），已经自动跳过`)
  }

  // 去掉目录之后再看密度：此时还密，才是真的认错了。
  // 但「章节本来就短」是合法情况（短篇合集、微小说），所以只提醒、不拦。
  if (chapters.length > 1) {
    const body = chapters.filter((c) => c.title !== '前言')
    const real = body.filter((c) => c.chars > 0)
    const avg = real.length ? real.reduce((s, c) => s + c.chars, 0) / real.length : 0
    if (real.length > 1 && avg < 200) {
      warnings.push(
        `平均每章只有 ${Math.round(avg)} 字，章可能切得太碎（也可能是短篇集，那就没问题）。` +
          '导进来先看一眼章卡对不对',
      )
    }
  }

  // 切完还剩空章，说明标题认出来了但正文没跟上（分卷标题、或者切错），
  // 不提示的话用户会以为是软件坏了。
  const emptyOnes = chapters.filter((c) => c.chars === 0)
  if (emptyOnes.length) {
    const names = emptyOnes.slice(0, 3).map((c) => `「${c.title}」`).join('、')
    warnings.push(
      `有 ${emptyOnes.length} 章是空的（${names}${emptyOnes.length > 3 ? ' 等' : ''}），` +
        '一般是「第一卷」这类分卷标题被当成章了，不影响正文',
    )
  }

  for (const c of chapters) {
    if (c.chars > 60000) warnings.push(`「${c.title}」有 ${c.chars} 字，像是没切开`)
  }

  return { chapters, totalChars: manuscript.countChars(all), rule: label, warnings }
}

/** 读一个文件来做预览。只收文本类，别的直接报清楚。 */
export function readFileForImport(absPath) {
  const p = String(absPath || '')
  if (!p) throw new Error('没选文件')
  const ext = path.extname(p).toLowerCase()
  const okExt = ['.txt', '.md', '.markdown', '.text']
  if (!okExt.includes(ext)) throw new Error(`只认 .txt / .md 这类纯文本，这个是 ${ext || '没有扩展名'}`)
  // 2026-12-06 审计：文件不在了 / 没权限时，原来直接把 Node 的英文原文
  // （`ENOENT: no such file or directory, stat 'D:\…'`）甩到界面上。
  // 这条路径是用户手选文件后最常见的失败，必须说人话，并且把路径带上，
  // 否则用户不知道是哪一个文件出了问题。
  let st
  try {
    st = fs.statSync(p)
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`这个文件找不到了，可能刚被删掉或改名：${p}`)
    if (e && (e.code === 'EACCES' || e.code === 'EPERM')) throw new Error(`没有权限读这个文件：${p}`)
    if (e && e.code === 'EISDIR') throw new Error(`这是一个文件夹，不是文件：${p}`)
    throw new Error(`读不了这个文件：${p}（${(e && e.code) || '未知原因'}）`)
  }
  if (st.isDirectory()) throw new Error(`这是一个文件夹，不是文件：${p}`)
  if (st.size > MAX_CHARS) throw new Error(`文件 ${(st.size / 1048576).toFixed(1)}MB，太大了；先拆成几份再导`)
  const text = (() => {
    try {
      return fs.readFileSync(p, 'utf8')
    } catch (e) {
      if (e && (e.code === 'EACCES' || e.code === 'EPERM')) throw new Error(`没有权限读这个文件：${p}`)
      throw new Error(`读不了这个文件：${p}（${(e && e.code) || '未知原因'}）`)
    }
  })()
  if (text.includes('\u0000')) throw new Error('这个文件看着是二进制（可能是 docx / pdf），先另存成 .txt 再导')
  return { path: p, name: path.basename(p, ext), text, chars: manuscript.countChars(text) }
}

/**
 * 建书。章序按切出来的顺序，原文一字不改写进 章节/Cxx.md。
 * 失败中途不回滚 —— 半本书也是书，人能自己删章；清空重来会连已写的正文一起毁掉。
 */
export async function createBookFromText({ title = '', author = '', text = '', root = '', onProgress } = {}) {
  const split = splitChapters(text)
  if (!split.chapters.length) throw new Error('这份文本是空的')
  const first = split.chapters[0]
  // 建书时就带上第一章卡：不这么做，newBook 的 starterChapters 会先占掉 C01，
  // 导入的第一章只能排到 C02，书的最前面永远挂着一张空的「第 1 章」。
  const project = await store.createProject({
    title: String(title || '').trim() || '未命名',
    author: String(author || '').trim(),
    mode: 'novel',
    root: String(root || ''),
    chapters: [
      { id: 'C01', name: first.title, summary: '', chars: 0, duration: 0, shotIds: [] },
    ],
  })
  const made = []
  const total = split.chapters.length
  onProgress?.({ phase: 'import', stage: 'create', index: 1, total, message: `正在建书：写第 1/${total} 章…` })
  if (first.text) manuscript.writeChapterText(project.id, 'C01', first.text)
  made.push({ id: 'C01', title: first.title, chars: first.chars })
  for (const c of split.chapters.slice(1)) {
    // 每 5 章报一次：114 章的书建书本身要几秒，不报进度会被当成卡住（用户 m34871）。
    if (made.length % 5 === 0) {
      onProgress?.({ phase: 'import', stage: 'create', index: made.length + 1, total, message: `正在建书：写第 ${made.length + 1}/${total} 章…` })
    }
    const ch = manuscript.addChapter(project.id, { name: c.title })
    if (c.text) manuscript.writeChapterText(project.id, ch.id, c.text)
    made.push({ id: ch.id, title: c.title, chars: c.chars })
  }
  return {
    projectId: project.id,
    title: project.title,
    chapters: made,
    chars: split.totalChars,
    rule: split.rule,
    warnings: split.warnings,
  }
}