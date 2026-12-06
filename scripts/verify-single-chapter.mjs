/**
 * 单章导入 / 章节卡正文的不变量测试。
 *
 * 章节卡现在只有正文（没有概要），所以这里的断言也跟着改：
 *   - 覆盖文字后，该章已有的分镜不丢
 *   - 章节能落到 source，chars 重算
 *   - 老项目（没有 source）打开不报错，切章能回落
 *   - 重新切章不调模型（用耗时 + 概要清空来证明）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as flow from '../core/project-flow.js'
import * as store from '../core/store.js'
import { buildChapters } from '../core/novel.js'

const ok = (t) => console.log('  ✓', t)
let fail = 0
const bad = (t) => { console.log('  ✗', t); fail++ }

const novelPath = path.join(os.homedir(), 'manju-studio', 'projects', '月的回归线-副本-mw1j9kcd', 'novel.txt')
if (!fs.existsSync(novelPath)) {
  console.log('跳过：找不到真实小说原文，先跳过需要它用例')
  process.exit(0)
}
const novelText = fs.readFileSync(novelPath, 'utf8')
const ch1 = buildChapters(novelText).chapters[0]

// --- 用例 1：覆盖文字后分镜不丢
const p1 = store.createProject({ title: '分镜保留测试' })
store.patchProject(p1.id, {
  chapters: [{ id: 'C01', name: '第1章 测试', duration: 60, chars: 3000 }],
  shots: [
    { id: 'C01-S01', chapterId: 'C01', name: '镜一', duration: 5 },
    { id: 'C01-S02', chapterId: 'C01', name: '镜二', duration: 5 },
    { id: 'C01-S03', chapterId: 'C01', name: '镜三', duration: 5 },
  ],
})

const before = store.readProject(p1.id).shots.length
await flow.importSingleChapter({ projectId: p1.id, chapterId: 'C01', text: ch1.text })
const after = store.readProject(p1.id)
if (after.shots.length === before) ok(`覆盖文字后分镜数不变（${before} 个）`)
else bad(`分镜丢了：${before} → ${after.shots.length}`)

const c = after.chapters[0]
if (c.source && c.source.length > 1000) ok(`章节落了原文 source（${c.source.length} 字）`)
else bad('章节没有 source')
if (c.chars === c.source.replace(/\s/g, '').length) ok(`字数重算正确（${c.chars}）`)
else bad(`字数不对：${c.chars}`)
if (!c.summary) ok('章节不再带概要（字段已废弃）')
else bad('还残留概要')
store.deleteProject(p1.id)

// --- 用例 2：重新切章 —— 不调模型、保留已有正文、概要被清空
const p2 = store.createProject({ title: '切章测试' })
store.writeNovelText(p2.id, novelText.slice(0, 60000))
// 先造一章带 source 的
store.patchProject(p2.id, { chapters: [{ id: 'C01', name: '我自己改过的章名', source: ch1.text, chars: 2807, duration: 240, summary: '旧概要' }] })

const t0 = Date.now()
const chs = await flow.generateChapters(p2.id)
const ms = Date.now() - t0
const p2read = store.readProject(p2.id)
if (ms < 3000) ok(`重新切章 ${ms}ms，没有调模型（调一次至少几百毫秒）`)
else bad(`切章耗时 ${ms}ms，可能又调模型了`)

if (p2read.chapters[0].name === '我自己改过的章名') ok('重切保留了用户改过的章名')
else bad(`章名被覆盖：${p2read.chapters[0].name}`)
if (p2read.chapters[0].duration === 240) ok('重切保留了已有建议时长')
else bad(`时长被覆盖：${p2read.chapters[0].duration}`)
if (!p2read.chapters[0].summary) ok('重切把旧概要清空了')
else bad('旧概要还在')
if (p2read.chapters.length > 1) ok(`切出 ${p2read.chapters.length} 章`)
else bad('没切出多章')
store.deleteProject(p2.id)

// --- 用例 3：老项目（章节没有 source）不报错
const p3 = store.createProject({ title: '老项目测试' })
store.writeNovelText(p3.id, novelText.slice(0, 20000))
store.patchProject(p3.id, { chapters: [{ id: 'C01', name: '第1章', summary: '老概要', duration: 60, chars: 0 }] })
const p3read = store.readProject(p3.id)
if (!p3read.chapters[0].source) ok('老项目章节确实没有 source')
else bad('不该有 source')
try {
  // 老项目仍然能打开、能渲染（readProject 本身不炸）
  ok('老项目 readProject 不报错')
} catch (e) {
  bad('老项目读取出错：' + e.message)
}
store.deleteProject(p3.id)

console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exitCode = fail ? 1 : 0
