// 快捷键引擎的测试。纯函数，不碰 DOM，`node --test renderer/hotkeys.test.mjs` 直接跑。
//
// 这个文件存在的理由：`HOTKEY_DEFAULTS` 以前只是「设置页里的一张表」，
// 录进去的键位没有任何人读 —— 改键位等于改注释。现在画布靠 `resolveBindings`
// + `matchAction` 真派发，所以这几件事必须钉死：
//   ① 键帽（`⌫`、`−`）和 `ev.key`（`Backspace`、`-`）之间的翻译；
//   ② `Ctrl++` 和 `Ctrl+=` 不能混成一条（`split` 里那个 `\u0001` 占位）；
//   ③ 用户解绑（`''`）要真的从表里消失，不是「看起来没绑」；
//   ④ 两条抢同一个键时，只有一条生效，另一条被记进 conflict。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HOTKEY_DEFAULTS,
  combosOf,
  comboOf,
  describe,
  hasMod,
  matchAction,
  normKey,
  resolveBindings,
  sig,
  split,
  wheelAction,
} from './hotkeys.js'

/** 造一个假 KeyboardEvent：`combo('Ctrl+Shift+Z')` → {ctrlKey, shiftKey, key}。 */
function ev(combo) {
  const parts = String(combo).split('+')
  const key = parts.pop()
  return {
    key,
    code: key === 'Space' ? 'Space' : `Key${key.toUpperCase()}`,
    ctrlKey: parts.includes('Ctrl'),
    altKey: parts.includes('Alt'),
    shiftKey: parts.includes('Shift'),
    metaKey: false,
  }
}

test('键帽翻成 ev.key 的真名', () => {
  assert.equal(normKey('⌫'), 'Backspace')
  assert.equal(normKey('⌦'), 'Delete')
  assert.equal(normKey('−'), '-')
  assert.equal(normKey('–'), '-')
  assert.equal(normKey('—'), '-')
  assert.equal(normKey('↵'), 'Enter')
  assert.equal(normKey('⎋'), 'Escape')
  assert.equal(normKey('␣'), 'Space')
  assert.equal(normKey('＋'), '+')
  assert.equal(normKey(' '), 'Space')
  // 小写字母要抬成大写，否则默认表里的 `Z` 和 ev.key 的 `z` 对不上
  assert.equal(normKey('z'), 'Z')
  // 已经是对的别乱动
  assert.equal(normKey('Backspace'), 'Backspace')
  assert.equal(normKey('ArrowLeft'), 'ArrowLeft')
})

test('Ctrl++ 不会被切成 Ctrl 加空键', () => {
  assert.deepEqual([...split(['Ctrl', '+']).mods], ['Ctrl'])
  assert.equal(split(['Ctrl', '+']).key, '+')
  assert.equal(sig(['Ctrl', '+']), 'Ctrl|+')
  // 字符串写法也一样（`endsWith('++')` 那条分支）
  assert.equal(split('Ctrl++').key, '+')
  // 而 Ctrl+= 是另一个键，不能被当成同一个
  assert.equal(sig(['Ctrl', '=']), 'Ctrl|=')
  assert.notEqual(sig(['Ctrl', '+']), sig(['Ctrl', '=']))
})

test('修饰键顺序不影响签名', () => {
  assert.equal(sig(['Shift', 'Ctrl', 'Z']), sig(['Ctrl', 'Shift', 'Z']))
  assert.equal(sig(['Ctrl', 'Shift', 'Z']), 'Ctrl+Shift|Z')
})

test('纯修饰键按下不算一个组合', () => {
  // 按 Ctrl 本身不该触发任何动作，否则按 Ctrl+C 的前半秒就会误触
  assert.equal(comboOf({ key: 'Control', ctrlKey: true }), null)
  assert.equal(comboOf({ key: 'Shift', shiftKey: true }), null)
})

test('hasMod 只认 Ctrl/Alt（Shift 不算「带修饰」，Shift+点 是加选）', () => {
  assert.equal(hasMod({ ctrlKey: true }), true)
  assert.equal(hasMod({ altKey: true }), true)
  assert.equal(hasMod({ shiftKey: true }), false)
  assert.equal(hasMod({}), false)
})

test('默认表里每条键位都落到了该落的地方', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, {})
  assert.equal(table.conflict.length, 0, '默认表自己不该有冲突')
  for (const h of HOTKEY_DEFAULTS) {
    if (!h.keys?.length) continue
    for (const combo of h.keys) {
      const parts = split(combo)
      if (!parts.key) {
        // 只写修饰键的（`wheelZoom` 的 Ctrl）→ 进 modWheel，不是敲一下的键
        const only = [...parts.mods]
        assert.equal(only.length, 1, `${h.key} 的 ${JSON.stringify(combo)} 写了多个修饰键却没有主键`)
        assert.equal(table.modWheel.get(only[0]), h.key, `${only[0]} 没有落到 ${h.key}`)
        continue
      }
      if (parts.key === 'Space' && !parts.mods.size) {
        // 空格无修饰 → 进 hold（按住生效）
        assert.equal(table.hold.get('Space'), h.key, `Space 没有落到 ${h.key}`)
        continue
      }
      const s = sig(combo)
      assert.ok(s, `${h.key} 的 ${JSON.stringify(combo)} 解析出空签名`)
      assert.equal(table.byCombo.get(s), h.key, `${s} 没有落到 ${h.key}`)
    }
  }
})

test('解绑：空字符串让它从表里彻底消失', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, { undo: '' })
  assert.equal(table.byCombo.has('Ctrl|Z'), false)
  assert.equal(table.unbound.has('undo'), true)
  assert.equal(matchAction(ev('Ctrl+Z'), table), '')
})

test('自定义键位覆盖默认，且老键位不再生效', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, { undo: ['Ctrl', 'U'] })
  assert.equal(matchAction(ev('Ctrl+U'), table), 'undo')
  assert.equal(matchAction(ev('Ctrl+Z'), table), '')
  assert.equal(table.unbound.has('undo'), false)
})

test('两条抢同一个键：先到先得，后来的进 conflict', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, { redo: ['Ctrl', 'Z'] })
  assert.equal(table.conflict.length, 1)
  const c = table.conflict[0]
  assert.equal(c.sig, 'Ctrl|Z')
  assert.equal(c.keep, 'undo')
  assert.equal(c.drop, 'redo')
  // 按 Ctrl+Z 执行的是 undo（先注册的那条），不是后写的 redo
  assert.equal(matchAction(ev('Ctrl+Z'), table), 'undo')
})

test('matchAction 按真实事件派发', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, {})
  assert.equal(matchAction(ev('Ctrl+G'), table), 'group')
  assert.equal(matchAction(ev('Ctrl+Alt+G'), table), 'groupMerge')
  assert.equal(matchAction(ev('Ctrl+Shift+G'), table), 'ungroup')
  assert.equal(matchAction(ev('Ctrl+D'), table), 'duplicate')
  assert.equal(matchAction(ev('Ctrl+C'), table), 'copy')
  assert.equal(matchAction(ev('Ctrl+V'), table), 'paste')
  assert.equal(matchAction(ev('Ctrl+F'), table), 'search')
  assert.equal(matchAction(ev('Ctrl+0'), table), 'fitView')
  assert.equal(matchAction(ev('Ctrl+Z'), table), 'undo')
  assert.equal(matchAction(ev('Ctrl+Shift+Z'), table), 'redo')
  assert.equal(matchAction(ev('V'), table), 'move')
  assert.equal(matchAction(ev('H'), table), 'hand')
  assert.equal(matchAction(ev('Tab'), table), 'newNode')
  // 删卡两个键位都认
  assert.equal(matchAction({ key: 'Backspace' }, table), 'delete')
  assert.equal(matchAction({ key: 'Delete' }, table), 'delete')
  // 表里没有的键不派发（以前 f 是硬编码的，现在不在默认表里了）
  assert.equal(matchAction(ev('F'), table), '')
})

test('combosOf 能反查一条动作用了哪些键位', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, {})
  const del = combosOf(table, 'delete')
  assert.equal(del.length, 2)
  assert.ok(del.includes('Backspace'))
  assert.ok(del.includes('Delete'))
  // 多组合的（zoomIn 有两条）都要出来
  const zin = combosOf(table, 'zoomIn')
  assert.equal(zin.length, 2)
})

test('滚轮：按住 Ctrl 是缩放，不按是平移', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, {})
  assert.equal(wheelAction({ ctrlKey: true, deltaY: -1 }, table), 'zoom')
  assert.equal(wheelAction({ ctrlKey: false, deltaY: -1 }, table), 'scroll')
  // metaKey 在 mac 上等同 Ctrl
  assert.equal(wheelAction({ metaKey: true, deltaY: 1 }, table), 'zoom')
  // 解绑 wheelZoom 之后，按住 Ctrl 滚轮不再缩放 —— 这就是「解绑真的有效」
  const off = resolveBindings(HOTKEY_DEFAULTS, { wheelZoom: '' })
  assert.equal(wheelAction({ ctrlKey: true, deltaY: -1 }, off), 'scroll')
})

test('空格按住是 hold，不是敲一下的键', () => {
  const table = resolveBindings(HOTKEY_DEFAULTS, {})
  assert.equal(table.hold.get('Space'), 'pan')
  // 它不该出现在 byCombo 里，否则「敲一下空格」会被当成一次动作
  assert.equal(table.byCombo.has('|Space'), false)
})

test('describe 把签名还原成键帽数组', () => {
  assert.deepEqual(describe('Ctrl+Shift|Z'), ['Ctrl', 'Shift', 'Z'])
  assert.deepEqual(describe('Ctrl|+'), ['Ctrl', '+'])
  assert.deepEqual(describe(''), [])
})

test('默认表每条都有 key / label，没有重复的 key', () => {
  const seen = new Set()
  for (const h of HOTKEY_DEFAULTS) {
    assert.ok(h.key, '有一条没有 key')
    assert.ok(h.label, `${h.key} 没有 label`)
    assert.equal(seen.has(h.key), false, `${h.key} 重复了`)
    seen.add(h.key)
  }
  // 25 条：24 条原样 + duplicate 从「按住拖」改成真键位 Ctrl+D
  assert.equal(HOTKEY_DEFAULTS.length, 25)
})
