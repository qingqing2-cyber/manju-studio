/**
 * 章板（中栏画布模式）数据层测试。
 *
 * 只测纯函数与文件读写，不启 Electron、不联网、不调模型。
 * 用 node --test 直接跑：node --test core/board/board.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// projectPath 走 store.js，它会读 userdata 根目录；测试里换成临时目录，
// 免得在真实项目目录里造垃圾。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-board-'))
process.env.MANJU_DATA_ROOT = TMP

const { cardIdOf, parseCardId, emptyBoard, normalizeBoard, normalizeChapter, CARD_SIZE, chapterOf, setChapter } = await import('./store.js')
const { seedChapter, castOfChapter, shotsOfChapter, lineRefOf, parseLineRef } = await import('./seed.js')
const bind = await import('./bind.js')

// ---------- 假项目 ----------
function fakeProject() {
  return {
    id: 'p1',
    title: '测试项目',
    characters: [
      { name: '沈月', form: '女装' },
      { name: '老张' },
      { name: '路人甲' },
    ],
    chapters: [
      { id: 'C01', name: '第一章', shotIds: ['C01-S02', 'C01-S01'] }, // 故意乱序：要按 shotIds 排
      { id: 'C02', name: '第二章', shotIds: ['C02-S01'] },
    ],
    shots: [
      { id: 'C01-S01', chapterId: 'C01', name: '巷口', visualZh: '女生站在巷口', people: ['沈月'], lines: [{ who: '沈月', text: '我回来了。' }] },
      { id: 'C01-S02', chapterId: 'C01', name: '回头', visualZh: '她回头', refCharacters: ['沈月', '老张'], lines: [{ who: '老张', text: '你终于回来了。' }, { who: '沈月', text: '嗯。' }] },
      { id: 'C02-S01', chapterId: 'C02', name: '别章', visualZh: '别章画面', people: ['路人甲'], lines: [] },
    ],
  }
}

test('cardId / parseCardId 能处理镜头 id 里的冒号与井号', () => {
  assert.equal(cardIdOf('shot', 'C01-S01'), 'shot:C01-S01')
  assert.deepEqual(parseCardId('shot:C01-S01'), { kind: 'shot', ref: 'C01-S01' })
  assert.equal(cardIdOf('line', 'C01-S01#2'), 'line:C01-S01#2')
  assert.deepEqual(parseCardId('line:C01-S01#2'), { kind: 'line', ref: 'C01-S01#2' })
  assert.deepEqual(parseCardId('没有冒号'), { kind: '', ref: '' })
})

test('lineRef 往返一致', () => {
  const ref = lineRefOf('C01-S02', 1)
  assert.equal(ref, 'C01-S02#1')
  assert.deepEqual(parseLineRef(ref), { shotId: 'C01-S02', index: 1 })
  assert.deepEqual(parseLineRef('C01-S02'), { shotId: 'C01-S02', index: 0 })
})

test('shotsOfChapter 按 chapter.shotIds 的顺序，不按 shots 数组顺序', () => {
  const p = fakeProject()
  const ids = shotsOfChapter(p, 'C01').map((s) => s.id)
  assert.deepEqual(ids, ['C01-S02', 'C01-S01'])
})

test('castOfChapter 只收这一章出场的，去重保序', () => {
  const p = fakeProject()
  // C01-S02 在 shotIds 里排第一，它的 people 空 → 用 refCharacters（沈月、老张）
  assert.deepEqual(castOfChapter(p, 'C01'), ['沈月', '老张'])
  // 路人甲只在 C02，不能出现在 C01
  assert.ok(!castOfChapter(p, 'C01').includes('路人甲'))
})

test('seedChapter 导三类卡：角色 / 分镜 / 台词，台词一镜一句一张', () => {
  const p = fakeProject()
  const { nodes, edges } = seedChapter(p, 'C01')
  assert.equal(edges.length, 0, '初始不该有连线')
  const byKind = (k) => nodes.filter((n) => n.kind === k)
  assert.equal(byKind('character').length, 2)
  assert.equal(byKind('shot').length, 2)
  assert.equal(byKind('line').length, 3) // 1 + 2
  // 角色卡标题带形态
  assert.ok(byKind('character').some((n) => n.title === '沈月（女装）'))
  // 分镜卡用 name 当标题
  assert.ok(byKind('shot').some((n) => n.title === '巷口'))
  // 台词卡是「谁：话」
  assert.ok(byKind('line').some((n) => n.title === '沈月：我回来了。'))
  // 三种卡分三列摆，不叠
  const xs = new Set(byKind('character').map((n) => n.x))
  assert.equal(xs.size, 1, '同种卡同一列')
  const shotX = byKind('shot')[0].x
  assert.ok(shotX > byKind('character')[0].x)
})

test('seedChapter 保留用户摆过的位置', () => {
  const p = fakeProject()
  const id = cardIdOf('character', '沈月')
  const { nodes } = seedChapter(p, 'C01', { keepPositions: { [id]: { x: 777, y: 888 } } })
  const node = nodes.find((n) => n.id === id)
  assert.equal(node.x, 777)
  assert.equal(node.y, 888)
})

test('addGenCard 造空白卡：没 shotId 没 refs，编号不重复', () => {
  const p = fakeProject()
  const seed = seedChapter(p, 'C01')
  let ch = normalizeChapter({ ...seed, seeded: true })
  const a = bind.addGenCard(ch, 'image')
  assert.ok(a.ok)
  ch = a.chapter
  const b = bind.addGenCard(ch, 'image')
  ch = b.chapter
  assert.notEqual(a.cardId, b.cardId)
  const cards = ch.nodes.filter((n) => n.kind === 'image')
  assert.equal(cards.length, 2)
  for (const c of cards) {
    assert.equal(c.shotId, undefined)
    assert.deepEqual(c.refs, [])
    assert.match(c.title, /未绑定图片卡/)
  }
})

test('applyConnect：分镜卡 → 图片卡，自动绑定并改名「分镜名-序号」', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  const shotId = cardIdOf('shot', 'C01-S01')

  const r = bind.applyConnect(ch, shotId, imgId)
  assert.ok(r.ok, r.say)
  ch = r.chapter
  const card = bind.nodeOf(ch, imgId)
  assert.equal(card.shotId, 'C01-S01')
  assert.equal(card.title, '巷口-1')
  assert.equal(ch.edges.length, 1)
})

test('applyConnect：再连一张角色卡，refs 收到人，标题不变', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), imgId).chapter
  ch = bind.applyConnect(ch, cardIdOf('character', '沈月'), imgId).chapter
  ch = bind.applyConnect(ch, cardIdOf('character', '老张'), imgId).chapter
  const card = bind.nodeOf(ch, imgId)
  assert.deepEqual(card.refs, ['沈月', '老张'])
  assert.equal(card.title, '巷口-1')
  assert.equal(ch.edges.length, 3)
})

test('同一镜两张图片卡 → 序号 1、2', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  ch = bind.addGenCard(ch, 'image').chapter
  const [a, b] = ch.nodes.filter((n) => n.kind === 'image').map((n) => n.id)
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S02'), a).chapter
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S02'), b).chapter
  assert.equal(bind.nodeOf(ch, a).title, '回头-1')
  assert.equal(bind.nodeOf(ch, b).title, '回头-2')
})

test('applyConnect 拒绝非法方向', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  // 图片卡 → 分镜卡（反方向）
  assert.equal(bind.applyConnect(ch, imgId, cardIdOf('shot', 'C01-S01')).ok, false)
  // 图片卡 → 图片卡
  ch = bind.addGenCard(ch, 'image').chapter
  const img2 = ch.nodes.filter((n) => n.kind === 'image')[1].id
  assert.equal(bind.applyConnect(ch, imgId, img2).ok, false)
  // 分镜卡 → 分镜卡
  assert.equal(bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), cardIdOf('shot', 'C01-S02')).ok, false)
})

test('图片卡 → 视频卡 是允许的，视频卡跟着图片卡的镜号走', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  ch = bind.addGenCard(ch, 'video').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  const vidId = ch.nodes.find((n) => n.kind === 'video').id
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), imgId).chapter
  const r = bind.applyConnect(ch, imgId, vidId)
  assert.ok(r.ok, r.say)
  const v = bind.nodeOf(r.chapter, vidId)
  assert.equal(v.shotId, 'C01-S01')
  assert.equal(v.title, '巷口-1')
})

test('音频卡连台词卡：拿到镜号与句号', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'audio').chapter
  const audId = ch.nodes.find((n) => n.kind === 'audio').id
  const lineId = cardIdOf('line', lineRefOf('C01-S02', 1))
  const r = bind.applyConnect(ch, lineId, audId)
  assert.ok(r.ok, r.say)
  const a = bind.nodeOf(r.chapter, audId)
  assert.equal(a.shotId, 'C01-S02')
  assert.equal(a.lineIndex, 1)
  assert.equal(a.title, '回头-1')
})

test('readinessOf：图片卡只连分镜就够，视频卡还要图片卡，音频卡要台词卡', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  ch = bind.addGenCard(ch, 'video').chapter
  ch = bind.addGenCard(ch, 'audio').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  const vidId = ch.nodes.find((n) => n.kind === 'video').id
  const audId = ch.nodes.find((n) => n.kind === 'audio').id

  // 什么都没连
  assert.equal(bind.readinessOf(ch, imgId).ready, false)
  assert.equal(bind.readinessOf(ch, vidId).ready, false)
  assert.equal(bind.readinessOf(ch, audId).ready, false)

  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), imgId).chapter
  assert.equal(bind.readinessOf(ch, imgId).ready, true, '图片卡连了分镜就够')
  assert.equal(bind.readinessOf(ch, vidId).ready, false, '视频卡还缺图片卡')

  ch = bind.applyConnect(ch, imgId, vidId).chapter
  assert.equal(bind.readinessOf(ch, vidId).ready, true)

  const r = bind.readinessOf(ch, audId)
  assert.equal(r.ready, false)
  assert.ok(r.missing.includes('台词卡'))
})

test('删线后卡片不再满足生成条件', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), imgId).chapter
  assert.equal(bind.readinessOf(ch, imgId).ready, true)
  const edgeId = ch.edges[0].id
  const r = bind.applyDisconnect(ch, edgeId)
  assert.ok(r.ok)
  assert.equal(bind.readinessOf(r.chapter, imgId).ready, false)
  assert.equal(bind.nodeOf(r.chapter, imgId).shotId, undefined)
})

test('删卡会把身上的线一起带走，并重算受影响的生成卡', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  ch = bind.addGenCard(ch, 'image').chapter
  const imgId = ch.nodes.find((n) => n.kind === 'image').id
  ch = bind.applyConnect(ch, cardIdOf('shot', 'C01-S01'), imgId).chapter
  ch = bind.applyConnect(ch, cardIdOf('character', '沈月'), imgId).chapter
  assert.equal(ch.edges.length, 2)
  const r = bind.removeCard(ch, cardIdOf('character', '沈月'))
  assert.ok(r.ok)
  assert.equal(r.chapter.edges.length, 1)
  assert.deepEqual(bind.nodeOf(r.chapter, imgId).refs, [])
  // 分镜那条还在，所以还是 ready
  assert.equal(bind.readinessOf(r.chapter, imgId).ready, true)
})

test('addSourceCard 幂等：同一张卡不会变两张', () => {
  const p = fakeProject()
  let ch = normalizeChapter({ ...seedChapter(p, 'C01'), seeded: true })
  const first = bind.addSourceCard(ch, 'character', '路人甲', '路人甲')
  assert.ok(first.ok)
  ch = first.chapter
  const again = bind.addSourceCard(ch, 'character', '路人甲', '路人甲')
  assert.equal(again.ok, false)
  assert.equal(ch.nodes.filter((n) => n.id === cardIdOf('character', '路人甲')).length, 1)
})

test('normalizeChapter 丢掉端点不存在的线（不留下悬空线）', () => {
  const ch = normalizeChapter({
    nodes: [{ id: 'shot:C01-S01', kind: 'shot', ref: 'C01-S01', title: 'a', x: 0, y: 0 }],
    edges: [{ id: 'e1', from: 'shot:C01-S01', to: 'image:1' }, { id: 'e2', from: 'shot:C01-S01', to: 'shot:C01-S01' }],
  })
  assert.equal(ch.edges.length, 0)
})

test('normalizeBoard 保留多章、丢非法节点', () => {
  const b = normalizeBoard({
    chapters: {
      C01: { nodes: [{ id: 'x', kind: 'bogus', ref: 'r' }, { id: 'shot:C01-S01', kind: 'shot', ref: 'C01-S01', x: 10, y: 20 }], seeded: true },
      C02: { nodes: [], seeded: false },
      '': { nodes: [] },
    },
  })
  assert.deepEqual(Object.keys(b.chapters).sort(), ['C01', 'C02'])
  assert.equal(b.chapters.C01.nodes.length, 1)
  assert.equal(b.chapters.C01.seeded, true)
  assert.equal(b.chapters.C02.seeded, false)
})

test('chapterOf / setChapter 不共享引用', () => {
  const b = emptyBoard()
  const a = chapterOf(b, 'C01')
  a.nodes.push({ id: 'x' })
  assert.equal(chapterOf(b, 'C01').nodes.length, 0, '拿到的必须是副本')
  setChapter(b, 'C01', { nodes: [{ id: 'shot:C01-S01', kind: 'shot', ref: 'C01-S01' }] })
  assert.equal(chapterOf(b, 'C01').nodes.length, 1)
})

test('CARD_SIZE 六种卡都有，生成卡比素材卡大', () => {
  for (const k of ['character', 'line', 'shot', 'image', 'video', 'audio']) {
    assert.ok(CARD_SIZE[k], `${k} 缺尺寸`)
    assert.ok(CARD_SIZE[k].w >= 120 && CARD_SIZE[k].h >= 60)
  }
  assert.ok(CARD_SIZE.image.h > CARD_SIZE.shot.h)
})
