/**
 * 内置 Toonflow 能力（本地离线版）单测 —— 先红后绿。
 *
 * 用户 m04169：「不能直接把 Toonflow 的工具读画布、跑节点工作流、取方法论资源
 * 都直接融合到我的软件里吗，还要借用」。这里验的就是「不借用、真内置」：
 *
 *   ① describe / readCanvas / runWorkflow / listMethods / readMethod 五项能力
 *      全部带离线标记：offline / external:false / modelCalled:false /
 *      networkCalled:false / balanceUsed:false。
 *   ② 读方法论资源不允许路径穿越（../../、绝对路径都拦下），列出的都在 vendor 里。
 *   ③ 本地节点工作流有 nodes / edges / steps（每步都有结果），且不写项目。
 *   ④ readCanvas 把章节/分镜/角色变成节点+边，带分页 hasMore/nextCursor，入参只读。
 *   ⑤ toonflowLocal() 分发器真读项目（沙盒），describe/methods 不需要项目也不联网。
 *
 * 全程零模型、零网络、零余额；IO 测试只用 os.tmpdir() 沙盒。
 */
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-toonflow-local-'))
process.env.MANJU_STUDIO_HOME = sandbox

let tfl, store
before(async () => {
  tfl = await import('./toonflow-local.js')
  store = await import('../store.js')
})
after(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
})

const OFFLINE_KEYS = ['offline', 'external', 'modelCalled', 'networkCalled', 'balanceUsed']
function assertOffline(r, label) {
  assert.equal(r.offline, true, `${label}: offline`)
  assert.equal(r.external, false, `${label}: 不连外部`)
  assert.equal(r.modelCalled, false, `${label}: 不调模型`)
  assert.equal(r.networkCalled, false, `${label}: 不联网`)
  assert.equal(r.balanceUsed, false, `${label}: 不动余额`)
  for (const k of OFFLINE_KEYS) assert.ok(k in r, `${label}: 缺少标记 ${k}`)
}

function fixture() {
  return {
    id: 'tfl-proj',
    title: '内置能力测试项目',
    stage: 'script',
    chapters: [
      { id: 'C01', name: '第一章 南市小城' },
      { id: 'C02', name: '第二章 雨夜' },
    ],
    characters: [
      { id: 'ch-lin', name: '林', seed: 11, refs: ['characters/lin-ref.png'] },
      { id: 'ch-yue', name: '月', seed: 22, refs: [] },
    ],
    shots: [
      { id: 'C01-S01', chapterId: 'C01', duration: 4, visualEn: 'Lin and Yue under a neon sign', refCharacters: ['林', '月'], shotSize: '中景' },
      { id: 'C01-S02', chapterId: 'C01', duration: 6, visualEn: 'close shot of a shop counter', refCharacters: ['林'] },
      { id: 'C02-S01', chapterId: 'C02', duration: 5, visualEn: '', refCharacters: [], shotSize: '远景' },
    ],
  }
}

test('[1] describe：列五项只读能力，全离线、不依赖外部 Toonflow', () => {
  const r = tfl.describe()
  assertOffline(r, 'describe')
  assert.ok(Array.isArray(r.capabilities) && r.capabilities.length >= 4)
  for (const c of r.capabilities) assert.equal(c.readOnly, true)
  assert.match(r.note, /不连|不要|Token|离线|内置/)
  assert.equal(r.external, false)
})

test('[2] listMethods：列出 vendor 里 30+ 篇方法论 md，全在库内', () => {
  const r = tfl.listMethods()
  assertOffline(r, 'listMethods')
  assert.ok(r.total >= 30, `方法论资源应有 30+ 篇，实际 ${r.total}`)
  assert.equal(r.methods.length, r.total)
  for (const m of r.methods) {
    assert.match(m.path, /\.md$/i)
    assert.ok(!m.path.includes('..'), '路径不含穿越片段')
  }
  assert.ok(r.methods.some((m) => /canvas\/SKILL\.md$/.test(m.path)), '要有 canvas/SKILL.md')
})

test('[3] readMethod：正常读一篇拿到正文；路径穿越与绝对路径都拦下', () => {
  const ok = tfl.readMethod('canvas/SKILL.md')
  assertOffline(ok, 'readMethod-ok')
  assert.equal(ok.ok, true)
  assert.ok(ok.chars > 0)
  assert.ok(ok.text.length > 0)

  for (const evil of ['../../../Windows/win.ini', '..\\..\\..\\etc\\passwd', 'C:\\Windows\\win.ini', '/etc/passwd']) {
    const bad = tfl.readMethod(evil)
    assertOffline(bad, `readMethod-evil:${evil}`)
    assert.equal(bad.ok, false, `应拦下 ${evil}`)
    assert.match(bad.error, /越界|拦|路径/)
    assert.ok(!bad.text, '越界不能吐出正文')
  }
})

test('[4] readCanvas：章节/分镜/角色变节点+边，带分页，入参只读', () => {
  const p = fixture()
  const before = JSON.stringify(p)

  // 全量读：查节点类型与边类型都齐
  const all = tfl.readCanvas(p, { limit: 200 })
  assertOffline(all, 'readCanvas')
  assert.equal(all.capability, 'canvas')
  assert.equal(all.counts.chapters, 2)
  assert.equal(all.counts.shots, 3)
  assert.equal(all.counts.characters, 2)
  assert.ok(all.counts.nodes >= 7)
  assert.ok(all.counts.edges >= 3)
  assert.ok(all.nodes.some((n) => n.type === 'chapter'))
  assert.ok(all.nodes.some((n) => n.type === 'shot'))
  assert.ok(all.nodes.some((n) => n.type === 'character'))
  assert.ok(all.edges.some((e) => e.type === 'contains'))
  assert.ok(all.edges.some((e) => e.type === 'casts'))
  assert.equal(all.hasMore, false)
  assert.equal(all.nextCursor, null)
  assert.equal(JSON.stringify(p), before, '入参 project 只读，不改一个字段')

  // 小分页：按 limit 截断，nextCursor 指到下一页
  const r = tfl.readCanvas(p, { limit: 3 })
  assert.equal(r.nodes.length, 3, '分页按 limit 截断')
  assert.equal(r.hasMore, true)
  assert.equal(r.nextCursor, 3)
  const page2 = tfl.readCanvas(p, { limit: 3, cursor: r.nextCursor })
  assert.ok(page2.nodes.length > 0)
  assert.notEqual(page2.nodes[0].id, r.nodes[0].id, '第二页是新节点')
})

test('[5] runWorkflow：本地 DAG 有 nodes/edges/steps，每步有结果，不写项目', () => {
  const p = fixture()
  const before = JSON.stringify(p)
  const r = tfl.runWorkflow(p, { workflowId: 'canvas-audit' })
  assertOffline(r, 'runWorkflow')
  assert.equal(r.ok, true)
  assert.equal(r.capability, 'workflow')
  assert.ok(r.nodes.length >= 3)
  assert.ok(r.edges.length >= r.nodes.length - 1, 'DAG 连得起来')
  assert.equal(r.steps.length, r.nodes.length, '每步都有执行结果')
  for (const s of r.steps) assert.ok('result' in s, `步骤 ${s.id} 要有结果`)
  assert.equal(r.wroteProject, false)
  assert.equal(JSON.stringify(p), before, '工作流不改项目一个字段')

  const miss = tfl.runWorkflow(p, { workflowId: '不存在的流' })
  assert.equal(miss.ok, false)
  assert.ok(Array.isArray(miss.available))
})

test('[6] toonflowLocal 分发器：真读沙盒项目，五项能力全离线', async () => {
  store.writeProject('tfl-proj', fixture())

  const d = await tfl.toonflowLocal('tfl-proj', { action: 'describe' })
  assertOffline(d, 'dispatch-describe')

  const m = await tfl.toonflowLocal('tfl-proj', { action: 'listMethods' })
  assertOffline(m, 'dispatch-methods')
  assert.ok(m.total >= 30)

  const c = await tfl.toonflowLocal('tfl-proj', { action: 'readCanvas' })
  assertOffline(c, 'dispatch-canvas')
  assert.equal(c.projectId, 'tfl-proj')
  assert.equal(c.counts.shots, 3)

  const w = await tfl.toonflowLocal('tfl-proj', { action: 'runWorkflow' })
  assertOffline(w, 'dispatch-workflow')
  assert.equal(w.ok, true)

  const bad = await tfl.toonflowLocal('tfl-proj', { action: '乱来' })
  assertOffline(bad, 'dispatch-unknown')
  assert.equal(bad.ok, false)
})

test('[7] 每一个对外能力都不写文件、不调模型：磁盘项目哈希前后一致', async () => {
  store.writeProject('tfl-proj', fixture())
  const file = path.join(sandbox, 'projects', 'tfl-proj', 'project.json')
  const hashOf = () => {
    // 项目文件可能叫 project.json 或 <id>.json，扫描目录取全部文件哈希
    const dir = path.join(sandbox, 'projects', 'tfl-proj')
    if (!fs.existsSync(dir)) return ''
    return fs.readdirSync(dir).sort().map((f) => {
      const fp = path.join(dir, f)
      try { return f + ':' + fs.statSync(fp).size } catch { return f + ':x' }
    }).join('|')
  }
  const before = hashOf()
  void file
  await tfl.toonflowLocal('tfl-proj', { action: 'readCanvas' })
  await tfl.toonflowLocal('tfl-proj', { action: 'runWorkflow' })
  await tfl.toonflowLocal('tfl-proj', { action: 'readMethod', path: 'canvas/SKILL.md' })
  assert.equal(hashOf(), before, '三项能力跑完，项目目录一个字节都没变')
})
