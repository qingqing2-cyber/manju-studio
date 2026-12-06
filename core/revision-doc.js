/**
 * 修改稿导出 —— 一部小说 → 一份 .docx，章节正文后面跟红色的【修改建议】。
 *
 * 为什么单独一个模块而不是塞进 manuscript.export：manuscript 只管「正文文件」，
 * 这里是「给人看的稿子」——要目录、要章标题分页、要把 Agent 提的修改意见标红，
 * 这些跟磁盘上的 .md 无关，混进去会让那个文件开始关心排版。
 *
 * 建议从哪来：project.json 里 chapters[].revise（数组，每项一句话）。
 * 没有就只排正文，不空造一行「暂无建议」。
 */
import path from 'node:path'
import fs from 'node:fs'
import * as store from './store.js'
import * as novelFs from './novel-fs.js'
import * as manuscript from './manuscript.js'
import { makeZip } from './zip.js'

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** 一个段落。style 缺省是正文；h1 是章标题；suggest 是红字建议。 */
function para(text, { style = '', bold = false, color = '' } = {}) {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''
  const rPr = `<w:rPr>${bold ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}</w:rPr>`
  const runs = String(text)
    .split('\n')
    .map((line, i) => `${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${esc(line)}</w:t>`)
    .join('')
  return `<w:p>${pPr}<w:r>${rPr}${runs}</w:r></w:p>`
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr>
    <w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体" w:hAnsi="Times New Roman"/>
    <w:sz w:val="24"/><w:szCs w:val="24"/>
  </w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr>
    <w:rPr><w:rFonts w:eastAsia="黑体"/><w:b/><w:sz w:val="44"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="360" w:after="180"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:rFonts w:eastAsia="黑体"/><w:b/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:rFonts w:eastAsia="黑体"/><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:pPr><w:spacing w:line="360" w:lineRule="auto"/><w:ind w:firstLine="480"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Suggest"><w:name w:val="Suggest"/><w:pPr><w:spacing w:before="120" w:after="60"/><w:ind w:left="240"/></w:pPr>
    <w:rPr><w:color w:val="C00000"/><w:sz w:val="22"/></w:rPr></w:style>
</w:styles>`

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

/**
 * @param {{ title:string, author?:string, chapters:{name:string, volume?:number, text:string, revise?:string[]}[], intro?:string }} book
 * @returns {Buffer} .docx
 */
export function buildDocx(book) {
  const body = []
  body.push(para(book.title || '未命名作品', { style: 'Title' }))
  if (book.author) body.push(para(`${book.author} 著`, { style: 'Body', color: '666666' }))
  if (book.intro) {
    body.push(para('内容简介', { style: 'Heading2' }))
    for (const p of String(book.intro).split(/\n\s*\n/)) if (p.trim()) body.push(para(p.trim(), { style: 'Body' }))
  }
  for (const ch of book.chapters || []) {
    body.push(para(ch.name || '未命名章', { style: 'Heading1' }))
    for (const p of String(ch.text || '').split(/\n\s*\n/)) if (p.trim()) body.push(para(p.trim(), { style: 'Body' }))
    const notes = (ch.revise || []).filter((s) => String(s || '').trim())
    if (notes.length) {
      body.push(para('【修改建议】', { style: 'Suggest', bold: true }))
      for (const n of notes) body.push(para(`· ${n}`, { style: 'Suggest' }))
    }
  }
  // 空稿也要能打开：至少有一个空段落
  if (body.length <= 1) body.push(para(''))

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body.join('')}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
</w:body></w:document>`

  return makeZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: DOC_RELS },
    { name: 'word/styles.xml', data: STYLES },
  ])
}

/** 从项目读出整本书：章节按卷排序，正文从磁盘读。 */
export function collectBook(projectId, opts = {}) {
  const project = store.readProject(projectId)
  if (!project) throw new Error('找不到这本书')
  const list = manuscript.listManuscript(projectId)
  // 修改建议存在 project.json 的 writing.revise[章节id] —— 界面写的是这里，
  // 不由 chapters 数组带（那个数组是短剧的镜头卡结构，别混用）。
  const reviseMap = project.writing?.revise || {}
  const chapters = []
  for (const c of list.chapters || []) {
    const text = (opts.textOf ? opts.textOf(c) : '') || manuscript.readChapterText(projectId, c.id) || ''
    const rev = reviseMap[String(c.id)]
    chapters.push({
      name: c.name,
      volume: Number(c.volume) || 1,
      text,
      revise: Array.isArray(rev) ? rev : rev ? [String(rev)] : [],
    })
  }
  const detail = (() => {
    try {
      return novelFs.readDetail(projectId) || {}
    } catch {
      return {}
    }
  })()
  return {
    title: project.title || detail.title || '未命名作品',
    author: project.author || detail.author || '',
    intro: detail.logline || detail.intro || '',
    chapters,
  }
}

/** 写文件：<书根>/导出/修改稿-YYYYMMDD-HHmm.docx */
export function exportRevision(projectId) {
  const book = collectBook(projectId)
  const buf = buildDocx(book)
  const root = store.projectPath(projectId)
  const dir = path.join(root, '导出')
  fs.mkdirSync(dir, { recursive: true })
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const file = path.join(dir, `修改稿-${stamp}.docx`)
  fs.writeFileSync(file, buf)
  return { file, bytes: buf.length, chapters: book.chapters.length }
}