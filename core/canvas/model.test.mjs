import test from 'node:test'
import assert from 'node:assert/strict'

import { buildCanvas } from './model.js'
import { layoutCanvas, findOverlaps, boundsOf, LAYER_ORDER } from './layout.js'
import { emptyOverlay, normalizeOverlay, patchNodePos, addNote, addGroup, removeItem } from './overlay.js'
import { validateEdge, planDrop, planDelete, edgeToProjectPatch } from './validate.js'

// ---------------------------------------------------------------- fixture

function fixture() {
  const chapters = [
    { id: 'C01', name: '第1章 南市小城', shotIds: ['C01-S01', 'C01-S02', 'C01-S03', 'C01-S04'] },
    { id: 'C02', name: '第2章 月下' },
    { id: 'C03', name: '第3章 归途' },
  ]
  const shots = []
  for (let i = 1; i <= 4; i++) {
    shots.push({ id: `C01-S0${i}`, chapterId: 'C01', shotSize: '中景', visualEn: 'a girl', refCharacters: ['沈月'] })
  }
  for (let i = 1; i <= 4; i++) {
    shots.push({ id: `C02-S0${i}`, chapterId: 'C02', shotSize: '近景', visualEn: 'moon', refCharacters: ['沈月', '陆行'] })
  }
  for (let i = 1; i <= 4; i++) {
    shots.push({ id: `C03-S0${i}`, chapterId: 'C03', shotSize: '远景', visualEn: '', refCharacters: [] })
  }
  const characters = [
    { id: 'ch1', name: '沈月', refs: [] },
    { id: 'ch2', name: '陆行', refs: [] },
    { id: 'ch3', name: '老周', refs: [] },
    { id: 'ch4', name: '阿七', refs: [] },
  ]
  return { id: 'p1', title: '测试项目', stage: 'shots', chapters, shots, characters }
}

// ---------------------------------------------------------------- [1] 合成

test('[1] 3 章 / 12 镜 / 4 角色 → 20 节点、27 条边', () => {
  const view = buildCanvas(fixture(), emptyOverlay())

  assert.equal(view.ok, true)
  assert.equal(view.counts.chapters, 3)
  assert.equal(view.counts.shots, 12)
  assert.equal(view.counts.characters, 4)

  // 1 项目 + 3 章 + 12 镜 + 4 角色 = 20
  assert.equal(view.nodes.length, 20)
  assert.equal(view.counts.nodes, 20)

  // project→chapter 3 条 + chapter→shot 12 条 + shot→character：
  // C01 四镜各 1 个角色 = 4；C02 四镜各 2 个 = 8；C03 四镜各 0 = 0 → 12
  // 合计 3 + 12 + 12 = 27
  assert.equal(view.edges.length, 27)
  assert.equal(view.counts.edges, 27)
})

test('[1b] 节点类型齐全，且每个节点都有坐标与尺寸', () => {
  const view = buildCanvas(fixture(), emptyOverlay())
  const types = new Set(view.nodes.map((n) => n.type))
  for (const t of ['project', 'chapter', 'shot', 'character']) assert.ok(types.has(t), `缺 ${t}`)

  for (const n of view.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `${n.id} 没有坐标`)
    assert.ok(n.w > 0 && n.h > 0, `${n.id} 没有尺寸`)
    assert.ok(LAYER_ORDER.includes(n.layer), `${n.id} 的 layer 不合法：${n.layer}`)
  }
})

test('[1c] 边的两端必须都在节点集合里', () => {
  const view = buildCanvas(fixture(), emptyOverlay())
  const ids = new Set(view.nodes.map((n) => n.id))
  for (const e of view.edges) {
    assert.ok(ids.has(e.source), `边的 source 不存在：${e.source}`)
    assert.ok(ids.has(e.target), `边的 target 不存在：${e.target}`)
  }
})

// ---------------------------------------------------------------- [2] 布局

test('[2] 四层横向排列：project 在最左，character 在最右', () => {
  const view = buildCanvas(fixture(), emptyOverlay())
  const xOf = (t) => view.nodes.filter((n) => n.type === t).map((n) => n.x)
  const maxProject = Math.max(...xOf('project'))
  const minChapter = Math.min(...xOf('chapter'))
  const minShot = Math.min(...xOf('shot'))
  const minChar = Math.min(...xOf('character'))
  assert.ok(maxProject < minChapter, 'project 应该在 chapter 左边')
  assert.ok(minChapter < minShot, 'chapter 应该在 shot 左边')
  assert.ok(minShot < minChar, 'shot 应该在 character 左边')
})

test('[2b] 同层节点不重叠', () => {
  const view = buildCanvas(fixture(), emptyOverlay())
  const positions = {}
  for (const n of view.nodes) positions[n.id] = { x: n.x, y: n.y }
  const overlaps = findOverlaps(view.nodes, positions)
  assert.deepEqual(overlaps, [], `有 ${overlaps.length} 处重叠：${JSON.stringify(overlaps.slice(0, 3))}`)
})

test('[2c] 已经被拖过的节点不参与布局，坐标原样保留', () => {
  const ov = emptyOverlay()
  ov.nodes['shot:C01-S01'] = { x: 999, y: 888, pinned: true, collapsed: false }
  const view = buildCanvas(fixture(), ov)
  const n = view.nodes.find((x) => x.id === 'shot:C01-S01')
  assert.equal(n.x, 999)
  assert.equal(n.y, 888)
  assert.equal(n.pinned, true)
  assert.equal(view.layoutStats.kept, 1)
})

test('[2d] bounds 覆盖全部节点', () => {
  const view = buildCanvas(fixture(), emptyOverlay())
  const positions = {}
  for (const n of view.nodes) positions[n.id] = { x: n.x, y: n.y }
  const b = boundsOf(view.nodes, positions)
  for (const n of view.nodes) {
    assert.ok(n.x >= b.x && n.y >= b.y, `${n.id} 在 bounds 左/上之外`)
    assert.ok(n.x + n.w <= b.x + b.w + 1, `${n.id} 在 bounds 右之外`)
    assert.ok(n.y + n.h <= b.y + b.h + 1, `${n.id} 在 bounds 下之外`)
  }
})

// ---------------------------------------------------------------- [3] 覆盖层

test('[3] 覆盖层只存位置/折叠/便签/分组，不存业务字段', () => {
  const ov = normalizeOverlay({
    schema: 1,
    viewport: { x: 10, y: 20, k: 1.5 },
    nodes: { 'shot:C01-S01': { x: 100, y: 200 } },
    notes: [{ id: 'n1', x: 5, y: 6, text: '这里要补一个空镜' }],
    groups: [{ id: 'g1', x: 1, y: 2, label: '第一章', members: ['shot:C01-S01'] }],
  })
  assert.deepEqual(Object.keys(ov.nodes['shot:C01-S01']).sort(), ['collapsed', 'pinned', 'x', 'y'])
  assert.equal(ov.notes[0].tone, 'accent') // 默认色
  assert.equal(ov.groups[0].label, '第一章')
  // 业务字段一律不存在
  assert.equal(ov.nodes['shot:C01-S01'].label, undefined)
  assert.equal(ov.nodes['shot:C01-S01'].data, undefined)
})

test('[3b] 坏字段被丢掉，不抛错', () => {
  const ov = normalizeOverlay({
    viewport: { k: 999 },              // 会被夹到 3
    nodes: { a: { x: 'x' }, b: { x: 1, y: 2 } }, // a 非法
    notes: [{ x: 1 }, { id: 'ok', x: 1, y: 2 }], // 第一条缺 id
    groups: 'not-an-array',
  })
  assert.equal(ov.viewport.k, 3)
  assert.deepEqual(Object.keys(ov.nodes), ['b'])
  assert.equal(ov.notes.length, 1)
  assert.equal(ov.notes[0].id, 'ok')
  assert.deepEqual(ov.groups, [])
})

test('[3c] patchNodePos 只改指定节点，其余不动', () => {
  let ov = emptyOverlay()
  ov = patchNodePos(ov, 'shot:C01-S01', { x: 50, y: 60 })
  ov = patchNodePos(ov, 'shot:C01-S02', { x: 70, y: 80 })
  ov = patchNodePos(ov, 'shot:C01-S01', { pinned: true })
  assert.deepEqual(ov.nodes['shot:C01-S01'], { x: 50, y: 60, pinned: true, collapsed: false })
  assert.deepEqual(ov.nodes['shot:C01-S02'], { x: 70, y: 80, pinned: false, collapsed: false })
})

test('[3d] 便签和分组能加能删，业务节点删不掉', () => {
  let ov = emptyOverlay()
  ov = addNote(ov, { x: 1, y: 2, text: '空镜' })
  ov = addGroup(ov, { x: 3, y: 4, label: '第一章' })
  assert.equal(ov.notes.length, 1)
  assert.equal(ov.groups.length, 1)

  const r1 = removeItem(ov, ov.notes[0].id)
  assert.equal(r1.ok, true)
  assert.equal(r1.overlay.notes.length, 0)

  const r2 = removeItem(ov, 'shot:C01-S01')
  assert.equal(r2.ok, false)
  assert.match(r2.error, /只能删便签和分组/)
})

// ---------------------------------------------------------------- [4] 连线校验

test('[4] 合法连线：shot→character 是 casts', () => {
  const r = validateEdge('shot:C01-S01', 'character:沈月', [])
  assert.equal(r.ok, true)
  assert.equal(r.type, 'casts')
})

test('[4b] 拒绝自连', () => {
  const r = validateEdge('shot:C01-S01', 'shot:C01-S01', [])
  assert.equal(r.ok, false)
  assert.equal(r.code, 'self')
})

test('[4c] 拒绝 shot→chapter（镜头不能连章节）', () => {
  const r = validateEdge('shot:C01-S01', 'chapter:C01', [])
  assert.equal(r.ok, false)
  assert.equal(r.code, 'bad-pair')
  assert.match(r.error, /镜头只能连角色/)
})

test('[4d] 拒绝重复连线', () => {
  const existing = [{ id: 'e1', type: 'casts', source: 'shot:C01-S01', target: 'character:沈月' }]
  const r = validateEdge('shot:C01-S01', 'character:沈月', existing)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'duplicate')
})

test('[4e] 便签不参与连线', () => {
  const r = validateEdge('note:n1', 'shot:C01-S01', [])
  assert.equal(r.ok, false)
  assert.equal(r.code, 'not-connectable')
})

test('[4f] 合法连线翻译成 setShotRef', () => {
  const r = validateEdge('shot:C01-S01', 'character:沈月', [])
  const patch = edgeToProjectPatch(r)
  assert.equal(patch.action, 'setShotRef')
  assert.equal(patch.shotId, 'C01-S01')
  assert.equal(patch.characterName, '沈月')
})

// ---------------------------------------------------------------- [5] 反向编辑

test('[5] 拖镜头跨章节要改项目，同章节只摆位置', () => {
  const cross = planDrop('shot:C01-S01', 'C01', 'C02')
  assert.equal(cross.touchesProject, true)
  assert.deepEqual(cross.patch, { chapterId: 'C02' })

  const same = planDrop('shot:C01-S01', 'C01', 'C01')
  assert.equal(same.touchesProject, false)
})

test('[5b] 拖章节/角色/便签不改项目', () => {
  assert.equal(planDrop('chapter:C01', 'C01', 'C02').touchesProject, false)
  assert.equal(planDrop('character:沈月', '', 'C02').touchesProject, false)
  assert.equal(planDrop('note:n1', '', 'C02').touchesProject, false)
})

test('[5c] 删业务节点一律拒绝', () => {
  for (const id of ['project:p1', 'chapter:C01', 'shot:C01-S01', 'character:沈月']) {
    const r = planDelete(id)
    assert.equal(r.ok, false, `${id} 不该允许删`)
    assert.equal(r.code, 'project-data')
  }
})

test('[5d] 删便签和分组允许', () => {
  assert.equal(planDelete('note:n1').ok, true)
  assert.equal(planDelete('group:g1').ok, true)
})

// ---------------------------------------------------------------- [6] 空项目

test('[6] 空项目不炸：0 节点 0 边', () => {
  const view = buildCanvas({ id: 'empty', title: '空项目', chapters: [], shots: [], characters: [] }, emptyOverlay())
  assert.equal(view.ok, true)
  assert.equal(view.nodes.length, 1) // 只有 project 自己
  assert.equal(view.edges.length, 0)
  assert.equal(view.counts.shots, 0)
})

test('[6b] project 为 null 也不炸', () => {
  const view = buildCanvas(null, null)
  assert.equal(view.ok, true)
  assert.equal(view.nodes.length, 1)
  assert.deepEqual(view.notes, [])
})

// ---------------------------------------------------------------- [7] 布局独立性

test('[7] layoutCanvas 不改入参', () => {
  const nodes = [
    { id: 'project:p1', type: 'project' },
    { id: 'chapter:C01', type: 'chapter' },
  ]
  const snapshot = JSON.stringify(nodes)
  layoutCanvas(nodes, emptyOverlay())
  assert.equal(JSON.stringify(nodes), snapshot)
})

// ---------------------------------------------------------------- [8] 大项目翻页

test('[8] 超过 200 个节点也要收全（readCanvas 单页上限 200）', () => {
  const shots = []
  for (let i = 1; i <= 260; i++) {
    shots.push({ id: `C01-S${String(i).padStart(3, '0')}`, chapterId: 'C01', refCharacters: [] })
  }
  const p = {
    id: 'big', title: '大项目',
    chapters: [{ id: 'C01', name: '第1章' }],
    shots,
    characters: [],
  }
  const view = buildCanvas(p, emptyOverlay())
  // 1 项目 + 1 章 + 260 镜 = 262
  assert.equal(view.nodes.length, 262, `实际只画了 ${view.nodes.length} 个节点`)
  assert.equal(view.counts.nodes, 262)
  // project→chapter 1 条 + chapter→shot 260 条 = 261
  assert.equal(view.edges.length, 261)
  // 边不能因为翻页重复
  const ids = view.edges.map((e) => e.id)
  assert.equal(new Set(ids).size, ids.length, '边翻页后重复了')
})
