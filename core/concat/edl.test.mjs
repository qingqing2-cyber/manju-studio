/**
 * EDL 自测 —— 纯逻辑，不碰磁盘、不碰 Electron。
 *
 * 为什么单独跑：这个文件是整条剪辑链的地基（模型只产 EDL，执行权全在本地）。
 * 地基错了，上面无论怎么调都白搭。而它又是纯函数，最容易离线验。
 *
 * 跑法：node core/concat/edl.test.mjs
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * 原 [3]「编译成 Concat 命令」与 [4]「降级路径（ffmpeg）」两段测的是 core/concat/compiler.js，
 * 那条路连同 compiler.js 一起删掉了，这两段和顶部的 import 也跟着删 —— 别再加回来。
 */

import assert from 'node:assert'
import {
  validateEdl,
  layoutTimeline,
  keptSeconds,
  coerceEdl,
  EDL_VERSION,
  emptyEdl,
} from './edl.js'

let pass = 0
let fail = 0
const t = (name, fn) => {
  try {
    fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${name}\n      ${e.message}`)
  }
}

// 造一份典型素材：3 镜，镜长 3s / 1s / 5s，中间那镜是过场
const shots = [
  { id: 'C01-S01', duration: 3, lines: [{ who: '月', text: '你回来了' }] }, // 4 字
  { id: 'C01-S02', duration: 1, lines: [] }, // 过场，无台词
  { id: 'C01-S03', duration: 5, lines: [{ who: '张', text: '嗯我回来了这边一切都好' }] }, // 11 字
]

console.log('\n[1] 校验器')

t('全留、原样 —— 通过', () => {
  const edl = { v: EDL_VERSION, shots: shots.map((s) => ({ id: s.id, keep: 'keep' })) }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, true, r.errs.join('；'))
  assert.equal(r.kept.length, 3)
  assert.ok(Math.abs(r.totalSeconds - 9) < 0.01)
})

t('镜号不存在 —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S99', keep: 'keep' }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('C01-S99')))
})

t('out 超出源长 —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S01', keep: 'keep', out: 9 }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('超出')))
})

t('out 不大于 in —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S01', keep: 'keep', in: 2, out: 2 }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('没有大于')))
})

t('倍速越界 —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S03', keep: 'keep', speed: 3 }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('倍速')))
})

t('编造的转场名 —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S01', keep: 'keep', transition: '闪白' }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('转场')))
})

t('压到 0.5s —— 挡住（闪帧）', () => {
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S03', keep: 'keep', out: 0.5 }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('太短')))
})

t('同一镜出现两次 —— 挡住', () => {
  const edl = {
    v: EDL_VERSION,
    shots: [
      { id: 'C01-S01', keep: 'keep' },
      { id: 'C01-S01', keep: 'keep' },
    ],
  }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('两次')))
})

t('一镜都不留 —— 挡住', () => {
  const edl = { v: EDL_VERSION, shots: shots.map((s) => ({ id: s.id, keep: 'cut', reason: 'x' })) }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, false)
  assert.ok(r.errs.some((e) => e.includes('一镜都没留')))
})

t('台词念不完 —— 只警告不拦', () => {
  // S03 有 11 字，至少需要 11/4.8 ≈ 2.3s；压到 1s 应该报警告但仍通过
  const edl = { v: EDL_VERSION, shots: [{ id: 'C01-S03', keep: 'keep', out: 1 }] }
  const r = validateEdl(edl, shots)
  assert.equal(r.ok, true, r.errs.join('；'))
  assert.ok(r.warns.some((w) => w.includes('念')), '应该警告台词念不完')
})

console.log('\n[2] 时间线排版')

t('硬切时首尾相接', () => {
  const edl = { v: EDL_VERSION, shots: shots.map((s) => ({ id: s.id, keep: 'keep', transition: 'cut' })) }
  const { kept } = validateEdl(edl, shots)
  const tl = layoutTimeline(kept, 0.4)
  assert.equal(tl[0].start, 0)
  assert.ok(Math.abs(tl[0].end - 3) < 0.01)
  assert.ok(Math.abs(tl[1].start - 3) < 0.01, '硬切时第 2 镜应从 3s 开始')
})

t('叠化时后一镜提前起 0.4s', () => {
  const edl = { v: EDL_VERSION, shots: shots.map((s) => ({ id: s.id, keep: 'keep', transition: 'fade' })) }
  const { kept } = validateEdl(edl, shots)
  const tl = layoutTimeline(kept, 0.4)
  assert.ok(Math.abs(tl[1].start - 2.6) < 0.01, `叠化时第 2 镜应从 2.6s 开始，实际 ${tl[1].start}`)
})

t('最后一镜的转场不生效（没有下一镜）', () => {
  const edl = {
    v: EDL_VERSION,
    shots: [{ id: 'C01-S01', keep: 'keep', transition: 'fade' }, { id: 'C01-S03', keep: 'keep', transition: 'fade' }],
  }
  const { kept } = validateEdl(edl, shots)
  const tl = layoutTimeline(kept, 0.4)
  assert.equal(tl[1].fadeSeconds, 0)
})

t('倍速算对时长', () => {
  assert.ok(Math.abs(keptSeconds({ in: 0, out: 4, speed: 2 }) - 2) < 0.001)
  assert.ok(Math.abs(keptSeconds({ in: 1, out: 5, speed: 0.5 }) - 8) < 0.001)
})

console.log('\n[3] 模型的脏输出')

t('能容忍包一层 {edl:{...}}', () => {
  const e = coerceEdl({ edl: { shots: [{ id: 'C01-S01', keep: 'cut' }] } }, 'C01')
  assert.ok(e)
  assert.equal(e.shots[0].id, 'C01-S01')
  assert.equal(e.shots[0].keep, 'cut')
})

t('没有 shots 就返回 null（不瞎猜）', () => {
  assert.equal(coerceEdl({ foo: 1 }), null)
  assert.equal(coerceEdl(null), null)
})

t('空 EDL 有版本号', () => {
  assert.equal(emptyEdl('C01').v, EDL_VERSION)
})

console.log(`\n${fail ? '❌' : '✅'}  ${pass} 通过 / ${fail} 失败\n`)
process.exit(fail ? 1 : 0)
