import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  plainCanvas,
  plainWorkflow,
  plainMethods,
  plainDescribe,
  plainEngine,
  plainTimeline,
  parseEditIntent,
} from './plain.js'

const canvas = {
  ok: true,
  capability: 'canvas',
  projectId: 'p1',
  counts: { chapters: 108, shots: 176, characters: 152, nodes: 437, edges: 522 },
  nodes: [
    { id: 'shot:C01-S01', type: 'shot', label: 'C01-S01', data: { hasVisual: true } },
    { id: 'shot:C01-S02', type: 'shot', label: 'C01-S02', data: { hasVisual: false } },
    { id: 'chapter:C01', type: 'chapter', label: '第1章 南市小城' },
  ],
  edges: [],
}

test('plainCanvas：把画布 JSON 讲成人话，不再吐原始节点', () => {
  const t = plainCanvas(canvas)
  assert.match(t, /108 章/)
  assert.match(t, /176 个?镜头/)
  assert.match(t, /152 个角色/)
  assert.match(t, /1 镜还没写画面描述/)
  assert.match(t, /C01-S02/)
  assert.ok(!/"[a-zA-Z]+":/.test(t), '不能把 JSON 键值直接摊给人看')
})

test('plainWorkflow：步骤结果讲成人话', () => {
  const t = plainWorkflow({
    ok: true,
    capability: 'workflow',
    workflowId: 'canvas-audit',
    steps: [
      { id: 'collect-chapters', label: '收章节', result: { chapters: ['C01', 'C02'] } },
      { id: 'find-empty-visual', label: '找空画面', result: { emptyVisualShots: ['C02-S01'] } },
    ],
  })
  assert.match(t, /2 章/)
  assert.match(t, /C02-S01/)
  assert.ok(!/"[a-zA-Z]+":/.test(t))
})

test('plainMethods：方法论讲成人话', () => {
  const t = plainMethods({ ok: true, total: 36, methods: [{ path: 'canvas/SKILL.md' }] })
  assert.match(t, /36 篇/)
  assert.match(t, /canvas\/SKILL\.md/)
})

test('plainDescribe：能力清单讲成人话', () => {
  const t = plainDescribe({ ok: true, capabilities: [{ name: 'readCanvas', label: '读项目画布', description: '看结构' }] })
  assert.match(t, /读项目画布/)
  assert.match(t, /看结构/)
})

test('plainTimeline：这一章有哪些镜能剪，讲成人话', () => {
  const t = plainTimeline({
    count: 3,
    totalSeconds: 12.5,
    shots: ['S01｜4.0s·全景·有配音', 'S02｜4.0s·中景·无配音', 'S03｜4.5s·近景·有配音'],
  })
  assert.match(t, /3 镜能剪/)
  assert.match(t, /12\.5 秒/)
  assert.match(t, /S01/)
  assert.match(t, /同一个函数/)
  assert.ok(!/"[a-zA-Z]+":/.test(t), '不能把 JSON 摊给人看')

  const empty = plainTimeline({ count: 0 })
  assert.match(empty, /还没有出好的视频/)
})

test('plainEngine：引擎状态讲成人话，说明能剪什么', () => {
  const t = plainEngine({ ok: true, path: 'E:\\bin\\concat.exe', bundled: true })
  assert.match(t, /随软件/)
  assert.match(t, /可用/)
})

test('parseEditIntent：把中文剪辑要求拆成能执行的指令', () => {
  const a = parseEditIntent('把过场压短一点，第 3 镜砍掉，总共压到 90 秒')
  assert.equal(a.cutShots.includes('S03') || a.cutShots.includes('C01-S03'), true)
  assert.equal(a.targetSeconds, 90)
  assert.equal(a.tightenPassing, true)

  const b = parseEditIntent('全部保留，原样拼')
  assert.deepEqual(b.cutShots, [])
  assert.equal(b.targetSeconds, 0)
})
