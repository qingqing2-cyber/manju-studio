import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-core-'))
process.env.MANJU_STUDIO_HOME = sandbox
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {} })

const trace = await import('./trace.js')
const genlog = await import('./gen-log.js')
const rr = await import('./review-repair.js')
const idn = await import('../assets/identity.js')

test('trace：落盘前抹密钥，轨迹按天 jsonl，readTraces/summary 可用', () => {
  const row = trace.appendTrace({
    kind: 'agent-turn', projectId: 'p1',
    token: 'sk-should-not-leak', apiKey: 'abc123',
    note: 'Bearer SECRET-XYZ and sk-ABCDEFGH12345678',
  })
  assert.equal(row.token, '[REDACTED]')
  assert.equal(row.apiKey, '[REDACTED]')
  assert.ok(row.note.includes('[REDACTED]'))
  assert.ok(!row.note.includes('SECRET-XYZ'))
  // 文件名按模块自己的本地时区算，别拿 toISOString() 的 UTC 日期去拼——
  // 过零点后两者错开一天，会让这条测出假失败。
  const f = trace.traceFile()
  assert.ok(fs.existsSync(f))
  const disk = fs.readFileSync(f, 'utf8')
  assert.ok(!disk.includes('sk-ABCDEFGH12345678'))
  const rows = trace.readTraces({ limit: 10 })
  assert.ok(rows.length >= 1)
  const sum = trace.traceSummary({})
  assert.ok(sum.total >= 1)
  assert.equal(sum.byKind['agent-turn'] >= 1, true)
})

test('trace：recordAgentTurn 只存摘要与长度，不把整段 prompt 灌进去', () => {
  const debug = {
    system: 'S'.repeat(900), user: 'U'.repeat(700),
    historyText: 'H'.repeat(500), messages: [{ role: 'user' }, { role: 'assistant' }],
    toolCatalog: [{ name: 'project_info' }, { name: 'list_skills' }],
    decision: { tool: 'project_info' },
  }
  const r = trace.recordAgentTurn('p2', debug)
  assert.equal(r.kind, 'agent-turn')
  assert.equal(r.systemChars, 900)
  assert.equal(r.messageCount, 2)
  assert.deepEqual(r.toolNames, ['project_info', 'list_skills'])
  assert.equal(r.lastMessageRole, 'assistant')
  assert.equal('system' in r, false)
})

test('gen-log：从项目散落记录里收账，rerunParams 只认 prompt+seed+providerId', () => {
  const project = {
    id: 'p1', title: '月的回线',
    chapters: [{ id: 'C01', shots: [{ id: 'S01', fileVersions: [
      { file: 'images/S01.png', prompt: '雨夜古宅，少女撑伞', meta: { seed: 42, providerId: 'comfy', model: 'moss' } },
    ] }] }],
    made: [{ file: 'images/S02.png', prompt: '室内，电话响起', seed: 43, providerId: 'comfy' }],
  }
  const log = genlog.collectGenLog(project)
  assert.equal(log.projectId, 'p1')
  assert.ok(log.entries.length >= 2)
  const a = log.entries.find((e) => e.file === 'images/S01.png')
  assert.equal(a.seed, 42)
  assert.equal(a.providerId, 'comfy')
  const rp = genlog.rerunParams(a)
  assert.equal(rp.reusable, true)
  assert.equal(rp.params.seed, 42)
  assert.equal(rp.params.prompt, '雨夜古宅，少女撑伞')
  const sum = genlog.genLogSummary(log)
  assert.equal(sum.total, log.entries.length)
  assert.ok(sum.withSeed >= 2)
  const round = genlog.importGenLog(genlog.exportGenLog(log))
  assert.equal(round.entries.length, log.entries.length)
  assert.throws(() => genlog.importGenLog('{bad'), /不是合法 JSON/)
})

test('gen-log：project 只读，collect 不写入参', () => {
  const p = { id: 'x', made: [{ file: 'a.png', prompt: 'x', seed: 1, providerId: 'p' }] }
  const before = JSON.stringify(p)
  genlog.collectGenLog(p)
  assert.equal(JSON.stringify(p), before)
})

test('review-repair：空表/缺画面/时长过短/台词超时都能挡；安全修补不调模型', () => {
  assert.equal(rr.lintShotTable([]).ok, false)
  const shots = [
    { id: 'S01', visual: '雨夜古宅外景，少女撑伞站在台阶上，冷蓝侧逆光', duration: 0.4, line: '你终于来了', shot: '全景' },
    { id: 'S02', duration: 2, line: '这句台词其实挺长的需要更多时间才念得完啊真的', visual: '' },
  ]
  const lint = rr.lintShotTable(shots)
  assert.equal(lint.ok, false)
  assert.ok(lint.issues.some((x) => x.field === 'visual'))
  assert.ok(lint.issues.some((x) => x.message.includes('短于')))
  const rep = rr.repairShotTable(shots, { issues: lint.issues })
  const s1 = rep.shots[0]
  assert.equal(s1.duration >= 0.8, true)
  assert.equal(rep.shots[1].visual === '', true, '画面文案机器补不了，留给模型/人')
  assert.ok(rep.unfixed.some((x) => x.field === 'visual'))
  const loop = rr.reviewAndRepair(shots)
  assert.equal(loop.shots.length, 2)
  assert.ok(loop.rounds.length >= 1)
})

test('review-repair：frameEn 偏薄会给 warn 但不拦死出图（交给上游补厚）', () => {
  const lint = rr.lintShotTable([{ id: 'S01', visual: '一个女孩', duration: 3 }])
  assert.equal(lint.ok, true)
  assert.ok(lint.issues.some((x) => x.field === 'visual' && x.level === 'warn'))
})

test('review-repair：台词需要比镜长时建议延长，不硬改台词', () => {
  const long = '今'.repeat(40) // 40/4.8 ≈ 8.3s
  const lint = rr.lintShotTable([{ id: 'S01', visual: '足够长的一段画面描述撑起这个镜头', duration: 2, line: long }])
  const fix = lint.issues.find((x) => x.fix?.op === 'set' && x.fix.field === 'duration' && x.fix.value > 2)
  assert.ok(fix)
  const rep = rr.repairShotTable([{ id: 'S01', duration: 2, line: long, visual: '足够长的一段画面描述撑起这个镜头' }], { issues: lint.issues })
  assert.ok(rep.shots[0].duration > 2)
  assert.equal(rep.shots[0].line, long)
})

test('identity：跨集同角色收成一个 asset + 多 variant，冲突能报', () => {
  const project = {
    id: 'p1',
    characters: [{ id: 'c-lin', name: '林', identityEn: 'short black hair, grey coat', seed: 100, refs: ['refs/lin.png'] }],
    chapters: [
      { id: 'C01', episode: 'E01', characters: [{ id: 'c-lin', name: '林', formDeltaEn: 'grey coat', file: 'images/lin-e1.png', seed: 100 }], shots: [{ id: 'S01', characters: ['林'] }] },
      { id: 'C02', episode: 'E02', characters: [{ id: 'c-lin', name: '林', formDeltaEn: 'white coat', file: 'images/lin-e2.png', seed: 100 }] },
      { id: 'C03', episode: 'E03', characters: [{ id: 'c-lin', name: '林', formDeltaEn: 'grey coat', seed: 999 }] },
    ],
  }
  const lib = idn.buildIdentityLibrary(project)
  assert.equal(lib.totals.character, 1, '同 id 跨 3 集仍是一张身份')
  const a = lib.assets.character[0]
  assert.equal(a.variants.length, 3)
  assert.equal(a.identityEn, 'short black hair, grey coat')
  const vs = idn.findVariants(lib, '林')
  assert.equal(vs.length, 1)
  assert.equal(vs[0].variants.length, 3)
  const conflicts = idn.identityConflicts(lib)
  assert.ok(conflicts.conflicts.some((x) => x.message.includes('不同 seed')))
  const round = idn.importLibrary(idn.exportLibrary(lib))
  assert.equal(round.totals.character, 1)
})

test('identity：分镜里出现但没建卡的角色报 error（先补卡再出图）', () => {
  const lib = idn.buildIdentityLibrary({ id: 'p2', chapters: [{ id: 'C01', shots: [{ id: 'S01', characters: ['陌生角色'] }] }] })
  const c = idn.identityConflicts(lib)
  assert.equal(c.ok, false)
  assert.ok(c.conflicts.some((x) => x.level === 'error' && x.message.includes('没建身份卡')))
})

test('identity：project 只读，build 不改入参', () => {
  const p = { id: 'x', characters: [{ id: 'a', name: 'A', identityEn: 'x' }] }
  const before = JSON.stringify(p)
  idn.buildIdentityLibrary(p)
  assert.equal(JSON.stringify(p), before)
})
