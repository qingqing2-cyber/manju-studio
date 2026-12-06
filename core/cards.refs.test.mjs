/**
 * identity.refs → 真出图链的回归测试。
 *
 * 底层 generateShotImage（core/project-flow.js，原文件有非法 UTF-8 不动它）
 * 取参考图只走 pickRefView(ch, refViewMap[name])。角色卡上手动锁的
 * refs / referenceImages / reference 以前只被 preflight 体检读到，真出图
 * 时会被静默忽略 —— 这里钉死「手锁身份图优先」这条契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { pickRefView, characterRefFiles, identityRefFiles } from './cards.js'

const card = (file) => ({ versions: [{ n: 1, file }], current: 1 })
const mk = (over = {}) => ({
  name: '林',
  views: {
    full: card('characters/lin-full.png'),
    showcase: card('characters/lin-show.png'),
  },
  ...over,
})

test('[1] 手锁 identity.refs 优先进真出图链，view 仍是合法视图', () => {
  const ch = mk({ refs: ['characters/lin-ref.png'] })
  const r = pickRefView(ch, 'showcase')
  assert.equal(r.file, 'characters/lin-ref.png')
  assert.equal(r.locked, true)
  assert.equal(r.view, 'showcase')
  assert.equal(r.wanted, 'showcase')
  assert.equal(r.fellBack, false)
})

test('[2] 没 refs 时行为不变：要展示图给展示图', () => {
  const r = pickRefView(mk(), 'showcase')
  assert.equal(r.file, 'characters/lin-show.png')
  assert.equal(r.view, 'showcase')
  assert.equal(r.fellBack, false)
  assert.equal(r.locked, undefined)
})

test('[3] 没 refs 时缺展示图回落全身图并标 fellBack', () => {
  const ch = mk({ views: { full: card('characters/lin-full.png') } })
  const r = pickRefView(ch, 'showcase')
  assert.equal(r.file, 'characters/lin-full.png')
  assert.equal(r.view, 'full')
  assert.equal(r.fellBack, true)
})

test('[4] identityRefFiles 兼容三种字段名并去重', () => {
  assert.deepEqual(identityRefFiles({ referenceImages: ['a.png', 'a.png', 'b.png'] }), ['a.png', 'b.png'])
  assert.deepEqual(identityRefFiles({ reference: 'c.png' }), ['c.png'])
  assert.deepEqual(identityRefFiles({}), [])
})

test('[5] characterRefFiles 把 refs 放最前，最多 3 张', () => {
  const ch = mk({ refs: ['r1.png', 'r2.png', 'r3.png', 'r4.png'] })
  assert.deepEqual(characterRefFiles(ch), ['r1.png', 'r2.png', 'r3.png'])
})
