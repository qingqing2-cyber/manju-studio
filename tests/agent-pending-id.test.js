/**
 * 待确认动作的版本号（2026-12-09）。
 *
 * 要防的是这一种：同一个项目开在两个窗口里，A 窗口先把这一步批了、循环走到下一步 B，
 * B 窗口那张还写着 A 的卡一点 —— 如果只按「有没有 pending」判断，就会把 B 执行掉，
 * 而 B 的卡他从没看过。
 *
 * 这里只测纯判定，不跑模型：直接摆一个 pending，用错/对的 id 各调一次。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-pid-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const agent = await import('../core/agent/index.js')
const { createProject, readProject, writeProject } = await import('../core/store.js')

test('确认动作带 pendingId：对不上就拒，一个动作都不执行', async () => {
  const home = freshHome()
  try {
    const p = await createProject({ title: '版本号用例', mode: 'novel' })
    // 手工摆一个待确认动作（真实路径里它由 runOneLoop 组装，形状一致）
    const proj = readProject(p.id)
    proj.agent = {
      ...(proj.agent || {}),
      history: [],
      mode: 'step',
      pending: {
        pendingId: 'p-current',
        tool: 'write_manuscript',
        args: { chapter: 'C01', text: '正文' },
        label: '写正文',
        kind: 'text',
      },
    }
    writeProject(proj)

    // ① 界面报的是另一个版本的 id → 拒绝，pending 原样留着
    const stale = await agent.agentApprove(p.id, { pendingId: 'p-old' })
    assert.equal(stale.action, 'stale', `应当拒绝，实际 ${stale.action}`)
    const after = readProject(p.id)
    assert.equal(after.agent.pending?.pendingId, 'p-current', '拒绝时不能把 pending 清掉')

    // ② 不带 id 的老调用方照旧放行（测试/主进程内部用它）
    //    这里只验证「不会因为缺 id 就报 stale」，随后把它恢复原状，避免真去写正文。
    const noId = await agent.agentApprove(p.id, { pendingId: '' })
    assert.notEqual(noId.action, 'stale', '不传 id 不该被判成 stale')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('跳过也认 pendingId：版本对不上不记录否决', async () => {
  const home = freshHome()
  try {
    const p = await createProject({ title: '版本号用例2', mode: 'novel' })
    const proj = readProject(p.id)
    proj.agent = {
      ...(proj.agent || {}),
      history: [],
      mode: 'step',
      pending: { pendingId: 'p2', tool: 'write_manuscript', args: {}, label: '写正文', kind: 'text' },
    }
    writeProject(proj)

    const r = await agent.agentSkip(p.id, { pendingId: 'other', note: '算了' })
    assert.equal(r.action, 'stale')
    assert.equal(readProject(p.id).agent.pending?.pendingId, 'p2', '拒绝时 pending 不能被清掉')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
