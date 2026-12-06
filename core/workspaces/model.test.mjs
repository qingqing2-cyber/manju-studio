import test from 'node:test'
import assert from 'node:assert/strict'

import {
  WORKSPACE_KINDS,
  WORKSPACE_PAGES,
  normalizeWorkspaceRequest,
  workspaceDescriptor,
  workspacePage,
  workspaceQuery,
  workspaceTitle,
  workspaceOfflineFlags,
} from './model.js'

test('[1] 四种内置工作区：章节结构、剪辑决定书、项目画布、白模预演台', () => {
  // novel / drama 工作台已于 2026-12-05 删除（m04379 用户判定没什么用）
  assert.deepEqual([...WORKSPACE_KINDS], ['toonflow', 'concat', 'canvas', 'stage'])
})

test('[2] 正常请求带上项目与章节，并明确是软件内窗口', () => {
  const r = normalizeWorkspaceRequest('toonflow', 'proj-1', { chapterId: 'C01' })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'toonflow')
  assert.equal(r.projectId, 'proj-1')
  assert.equal(r.chapterId, 'C01')
  assert.equal(r.title, '章节结构工作区')
  assert.equal(r.windowMode, 'inside-app')
  assert.equal(r.requiresExternalToken, false)
  assert.equal(r.requiresDownload, false)
  assert.match(r.note, /软件内.*窗口.*不需要外部 Token.*不下载.*不联网/)
})

test('[3] 未知工作区不静默放行，列出可用的四种', () => {
  const r = normalizeWorkspaceRequest('photoshop', 'proj-1', {})
  assert.equal(r.ok, false)
  assert.match(r.error, /不认的工作区/)
  assert.deepEqual(r.available, ['toonflow', 'concat', 'canvas', 'stage'])
})

test('[3b] novel / drama 已删：请求直接拒绝，不再静默兜底', () => {
  for (const gone of ['novel', 'drama']) {
    const r = normalizeWorkspaceRequest(gone, 'proj-1', {})
    assert.equal(r.ok, false, `${gone} 工作台已删，应被拒绝`)
    assert.match(r.error, /不认的工作区/)
  }
})

test('[4] 工作区标题固定，不把未知 kind 拼进标题', () => {
  assert.equal(workspaceTitle('toonflow'), '章节结构工作区')
  assert.equal(workspaceTitle('concat'), '剪辑决定书工作区')
  assert.equal(workspaceTitle('canvas'), '项目画布')
  assert.equal(workspaceTitle('stage'), '白模预演台')
  assert.equal(workspaceTitle('nope'), '工作区')
})

test('[4b] 每种工作区加载自己的页面，未知 kind 兜底回 workspace.html', () => {
  assert.deepEqual({ ...WORKSPACE_PAGES }, {
    toonflow: 'workspace.html',
    concat: 'workspace.html',
    canvas: 'canvas.html',
    stage: 'stage.html',
  })
  assert.equal(workspacePage('canvas'), 'canvas.html')
  assert.equal(workspacePage('STAGE'), 'stage.html')
  assert.equal(workspacePage('nope'), 'workspace.html')
  assert.equal(workspacePage(''), 'workspace.html')
})

test('[5] 描述符五项离线标记齐全且正确', () => {
  const d = workspaceDescriptor('concat', { projectId: 'proj-1', chapterId: 'C02' })
  assert.equal(d.ok, true)
  assert.equal(d.kind, 'concat')
  assert.equal(d.projectId, 'proj-1')
  assert.equal(d.chapterId, 'C02')
  assert.equal(d.offline, true)
  assert.equal(d.external, false)
  assert.equal(d.modelCalled, false)
  assert.equal(d.networkCalled, false)
  assert.equal(d.balanceUsed, false)
  assert.equal(d.requiresExternalToken, false)
  assert.equal(d.requiresDownload, false)
  assert.match(d.note, /剪辑决定书工作区.*零余额|零余额.*剪辑决定书工作区/)
})

test('[6] query 只带 kind / project / chapter，顺序稳定', () => {
  assert.deepEqual(workspaceQuery('toonflow', 'proj-1', 'C01'), {
    kind: 'toonflow',
    project: 'proj-1',
    chapter: 'C01',
  })
})

test('[7] 没有章节也能开工作区，但 query 的 chapter 是空字符串', () => {
  const r = normalizeWorkspaceRequest('concat', 'proj-1')
  assert.equal(r.ok, true)
  assert.equal(r.chapterId, '')
  assert.deepEqual(r.query, { kind: 'concat', project: 'proj-1', chapter: '' })
})

test('[8] 离线标记是不可变的统一口径', () => {
  const a = workspaceOfflineFlags()
  const b = workspaceOfflineFlags()
  assert.deepEqual(a, {
    offline: true,
    external: false,
    modelCalled: false,
    networkCalled: false,
    balanceUsed: false,
  })
  assert.notEqual(a, b)
})
