/**
 * 一次性验收脚本：同一章原文，旧法（前 1200 字）vs 新法（整章）。
 * 只读项目数据，不写任何文件。
 *
 * 用法：node scripts/verify-chapter-digest.mjs 第4章
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chat } from '../core/llm.js'
import { loadConfig, resolveLlm } from '../core/store.js'
import { promptChapterCards } from '../core/prompt.js'
import { buildChapters } from '../core/novel.js'
import { extractJson } from '../core/prompt.js'

const DEFAULT_CHAPTER = '第4章'
const want = process.argv[2] || DEFAULT_CHAPTER

/**
 * 找一本有 novel.txt 的项目。
 *
 * 以前是写死「月的回归线-副本-mw1j9kcd」——那个测试项目删掉之后，
 * 这个脚本就每次都以 ENOENT 失败，看着像功能坏了，其实只是没数据。
 * 现在改成：环境变量 > 老路径（还在就用）> projects 下第一个带 novel.txt 的。
 * 一个都没有就明确跳过，而不是抛异常。
 */
function findNovel() {
  const forced = String(process.env.MANJU_DIGEST_NOVEL || '').trim()
  if (forced) return fs.existsSync(forced) ? forced : ''
  const legacy = path.join(os.homedir(), 'manju-studio', 'projects', '月的回归线-副本-mw1j9kcd', 'novel.txt')
  if (fs.existsSync(legacy)) return legacy
  const dir = path.join(os.homedir(), 'manju-studio', 'projects')
  if (!fs.existsSync(dir)) return ''
  for (const name of fs.readdirSync(dir)) {
    const f = path.join(dir, name, 'novel.txt')
    if (fs.existsSync(f)) return f
  }
  return ''
}

const forcedNovel = String(process.env.MANJU_DIGEST_NOVEL || '').trim()
const projPath = findNovel()
if (!projPath) {
  if (forcedNovel) console.log(`跳过：MANJU_DIGEST_NOVEL 指的原文不存在（${forcedNovel}）。`)
  else console.log('跳过：本机没有带 novel.txt 的项目，这个脚本没东西可比。')
  console.log('  想指定原文就设环境变量 MANJU_DIGEST_NOVEL=<novel.txt 的绝对路径>。')
  process.exit(0)
}
console.log(`用的是原文：${projPath}`)

const text = fs.readFileSync(projPath, 'utf8')
const { chapters } = buildChapters(text)
let ch = chapters.find((c) => c.name.startsWith(want))
if (!ch) {
  if (want !== DEFAULT_CHAPTER) {
    console.error('没找到这一章。可用的：', chapters.slice(0, 8).map((c) => c.name).join(' / '))
    process.exit(1)
  }
  // 默认的「第4章」不是每本书都有，退回第一章，别因为这个失败
  ch = chapters[0]
  if (!ch) {
    console.log('跳过：这本原文一章都切不出来。')
    process.exit(0)
  }
  console.log(`这本没有「${want}」，改用第一章「${ch.name}」。`)
}

console.log(`\n=== 测试章：${ch.name}（${ch.chars} 字）`)
console.log(`旧法会喂：${Math.min(1200, ch.text.length)} 字（${Math.round(Math.min(1200, ch.text.length) / ch.chars * 100)}%）`)
console.log(`新法会喂：${ch.text.length} 字（100%）`)

/** 只验证「找文件 / 切章」这段，不花模型额度：MANJU_DIGEST_DRY=1。 */
if (process.env.MANJU_DIGEST_DRY === '1') {
  console.log('\n[dry] 只跑到这里，没有调模型。')
  process.exit(0)
}

async function ask(digest, tag) {
  const cfg = loadConfig()
  const llm = resolveLlm()
  const spec = promptChapterCards({ title: '月的回归线', summary: '', digest, count: 1 })
  const r = await chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: { temperature: 0.7, maxTokens: cfg.llm.maxTokens },
    jsonMode: true,
  })
  const raw = extractJson(r.text)
  const list = Array.isArray(raw) ? raw : raw?.chapters
  const ai = list?.[0]
  console.log(`\n--- ${tag}（模型：${llm.label} / ${llm.model}）`)
  console.log('概要：', ai?.summary)
  console.log('时长：', ai?.duration)
  return ai?.summary || ''
}

const oldSummary = await ask(`【${ch.id} ${ch.name}】\n${ch.text.trim().slice(0, 1200)}`, '旧法：只喂前 1200 字')
const newSummary = await ask(`【${ch.id} ${ch.name}】\n${ch.text.trim()}`, '新法：整章喂')

// 章节后半段才出现的内容，看两版概要能不能反映
const tail = ch.text.slice(1500)
const tailKeywords = tail
  .split(/[，。！？、\n]/)
  .map((s) => s.trim())
  .filter((s) => s.length >= 3 && s.length <= 8)
console.log(`\n=== 对照（这一章后半段的关键词，旧法看不到）`)
console.log('旧法概要长度:', oldSummary.length, '| 新法概要长度:', newSummary.length)
for (const kw of tailKeywords.slice(0, 12)) {
  const inOld = oldSummary.includes(kw)
  const inNew = newSummary.includes(kw)
  if (!inOld && inNew) console.log(`  只在新法提到：[${kw}]`)
}
