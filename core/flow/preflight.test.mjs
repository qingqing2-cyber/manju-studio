/**
 * 出图前闸门（preflight）单测 —— 先红后绿的那一半。
 *
 * 验四件事：
 *   ① identity.refs 真的被算进这一镜的 refImages / promptHint（不是摆设）
 *   ② 未建身份卡 / 空画面 / 批量里有一镜不合格 → 拦住出图
 *   ③ 多参考图 provider 槽位：智谱被排除、只吃 1 张的会告警、给出能吃多张的候选
 *   ④ buildImageRequest 产出可直接喂 generateImage 的参数包，但不发送、不改入参
 *
 * 全程零模型、零网络、零余额；IO 测试只用 os.tmpdir() 沙盒。
 */
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-preflight-'))
process.env.MANJU_STUDIO_HOME = sandbox

let pre, store
before(async () => {
  pre = await import('./preflight.js')
  store = await import('../store.js')
})
after(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch { /* 沙盒清理失败不影响结论 */ }
})

const mkCard = (file) => (file ? { versions: [{ n: 1, file }], current: 1 } : { versions: [], current: 0 })

function fixture() {
  return {
    id: 'pf-proj',
    title: '测试项目',
    chapters: [{ id: 'C01', name: '第一章' }],
    characters: [
      {
        id: 'ch-lin', name: '林',
        faceEn: 'sharp jaw, grey eyes', frameEn: 'tall lean build',
        identityEn: 'sharp jaw, grey eyes, tall lean build',
        formDeltaEn: 'navy coat', seed: 11,
        refs: ['characters/lin-ref.png'],
        views: { full: mkCard('characters/lin-full.png'), showcase: mkCard('') },
      },
      {
        id: 'ch-yue', name: '月',
        faceEn: 'soft round face, long black hair', frameEn: 'petite',
        identityEn: 'soft round face, long black hair, petite',
        formDeltaEn: 'white dress', seed: 22,
        refs: [],
        views: { full: mkCard('characters/yue-full.png'), showcase: mkCard('') },
      },
    ],
    shotRefView: {},
    shots: [
      {
        id: 'S01', chapterId: 'C01', duration: 4,
        visualEn: 'Lin and Yue stand under a neon sign, rain on the street, medium two shot',
        refCharacters: ['林', '月'], people: ['林', '月'],
      },
      {
        id: 'S02', chapterId: 'C01', duration: 3,
        visualEn: 'Lin opens the door alone in a dim hallway, close shot',
        refCharacters: ['林'],
      },
      {
        id: 'S03', chapterId: 'C01', duration: 2,
        visualEn: '',
        refCharacters: ['陌生客'],
      },
    ],
  }
}

const cfg = {
  image: {
    active: 'zhipu',
    shotNoRef: false,
    providers: {
      zhipu: { kind: 'openai-images', label: '智谱' },
      comfyui: { kind: 'comfyui', label: '本地', model: 'qwen-edit' },
      doubao: { kind: 'doubao-desktop-image', label: '豆包桌面' },
      loomy: { kind: 'loomy-image', label: 'Loomy' },
    },
  },
}

test('[1] collectShotRefs：多角色把 identity.refs 与全身图都算进来，promptHint 带身份锚', () => {
  const p = fixture()
  const r = pre.collectShotRefs(p, p.shots[0])
  assert.equal(r.names.length, 2)
  assert.equal(r.missing.length, 0)
  assert.equal(r.refImages.length, 2)
  // 「林」有 identity.refs，优先用它；「月」没有，回落全身图
  assert.ok(r.refImages.includes('characters/lin-ref.png'), 'identity.refs 必须真的进链')
  assert.ok(r.refImages.includes('characters/yue-full.png'), '没 refs 的角色回落全身图')
  assert.match(r.promptHint, /sharp jaw/)
  assert.match(r.promptHint, /soft round face/)
  assert.equal(r.cards.length, 2)
})

test('[2] collectShotRefs：分镜里没建卡的角色进 missing', () => {
  const p = fixture()
  const r = pre.collectShotRefs(p, p.shots[2])
  assert.deepEqual(r.missing, ['陌生客'])
  assert.equal(r.refImages.length, 0)
})

test('[3] inspectProject：合格的一镜 allowGenerate=true，且不带硬错误', () => {
  const p = fixture()
  const r = pre.inspectProject(p, { cfg, shotIds: ['S01'] })
  assert.equal(r.ok, true)
  assert.equal(r.allowGenerate, true)
  assert.equal(r.blocking.length, 0)
  assert.equal(r.shots.length, 1)
  assert.equal(r.shots[0].refs.refImages.length, 2)
})

test('[4] inspectProject：批量里有一镜未建卡 + 空画面 → 整批拦下', () => {
  const p = fixture()
  const r = pre.inspectProject(p, { cfg, shotIds: ['S01', 'S03'] })
  assert.equal(r.ok, false)
  assert.equal(r.allowGenerate, false)
  assert.ok(r.blocking.length >= 2, '未建卡与空画面都该是硬错误')
  assert.ok(r.blocking.some((x) => /陌生客/.test(x.message)), '要指名没建卡的角色')
  assert.ok(r.blocking.some((x) => /画面/.test(x.message)), '要指出空画面')
})

test('[5] inspectProject：policy=warn 只报告不拦，但错误仍列出来', () => {
  const p = fixture()
  const r = pre.inspectProject(p, { cfg, policy: 'warn', shotIds: ['S03'] })
  assert.equal(r.ok, false)
  assert.equal(r.allowGenerate, true)
  assert.ok(r.blocking.length >= 1)
})

test('[6] providerSlots：智谱被排除，给出能吃多张的候选', () => {
  const r = pre.providerSlots(cfg, { roles: 2, given: 2, providerId: 'zhipu' })
  assert.equal(r.active.max, 0)
  assert.ok(r.warnings.some((w) => /纯文生图|一致性/.test(w)))
  assert.ok(!r.candidates.some((c) => c.providerId === 'zhipu'), '智谱不能进候选（它是纯文生图）')
  assert.ok(r.candidates.some((c) => c.max >= 2), '要有能吃 >=2 张的候选')
  assert.ok(r.recommended && r.recommended.max >= 2)
  assert.ok(r.zhipuExcluded.includes('zhipu'))
})

test('[7] providerSlots：只吃 1 张的通道遇到 3 个角色会告警「第 2 个起没参考」', () => {
  const r = pre.providerSlots(cfg, { roles: 3, given: 3, providerId: 'loomy' })
  assert.equal(r.active.max, 1)
  assert.ok(r.warnings.some((w) => /第 2 个起|只吃 1 张/.test(w)))
})

test('[8] buildImageRequest：产出参数包、绝对路径 ready、不发送、不改入参', () => {
  const p = fixture()
  const before = JSON.stringify(p)
  const root = path.join(sandbox, 'projects', 'pf-proj')
  const r = pre.buildImageRequest(p, p.shots[0], { cfg, providerId: 'comfyui', projectRoot: root })
  assert.equal(r.offline, true, '参数包默认不发送（零余额）')
  assert.equal(r.providerId, 'comfyui')
  assert.match(r.prompt, /neon sign/)
  assert.match(r.prompt, /sharp jaw/, 'prompt 里要有身份锚')
  assert.ok(r.identityPrompt.length > 0, 'identityPrompt 是单独 conditioning')
  assert.ok(r.refImages.includes('characters/lin-ref.png'))
  assert.ok(r.refImagesAbs.some((f) => f.includes(path.join('projects', 'pf-proj', 'characters', 'lin-ref.png'))))
  assert.ok(Array.isArray(r.warnings))
  assert.equal(JSON.stringify(p), before, '入参 project 只读')
})

test('[9] runPreflight / preflightGate：真读项目跑检查，合格放过、S03 拦下', async () => {
  const p = fixture()
  store.writeProject('pf-proj', p)
  const okRep = await pre.runPreflight('pf-proj', { shotIds: ['S01'] })
  assert.equal(okRep.ok, true)
  await assert.doesNotReject(() => pre.preflightGate('pf-proj', ['S01'], {}))
  await assert.rejects(
    () => pre.preflightGate('pf-proj', ['S03'], {}),
    /没建身份卡|空画面|不合格|拦|角色一致性/,
  )
  // skipPreflight 应急通道确实能跳过
  await assert.doesNotReject(() => pre.preflightGate('pf-proj', ['S03'], { skipPreflight: true }))
})

test('[10] gateMode=gate：只拦本批镜的缺卡/空画面，别章缺卡与次要 lint 错误不挡出图', () => {
  const p = fixture()
  // 本批 S01 时长过短（lint 的 duration error），但画面、角色卡都齐
  p.shots[0].duration = 0.4
  // 别的章分镜里有个没建卡的角色（identity 全域冲突，但跟本批无关）
  p.chapters[0].shots = [{ id: 'C01-X', characters: ['别的角色'] }]

  const full = pre.inspectProject(p, { cfg, shotIds: ['S01'] })
  assert.equal(full.ok, false, '完整报告仍要如实列出所有硬错误')
  assert.ok(full.blocking.some((x) => /时长/.test(x.message)))
  assert.ok(full.blocking.some((x) => /别的角色/.test(x.message)))

  const gate = pre.inspectProject(p, { cfg, shotIds: ['S01'], gateMode: 'gate' })
  assert.equal(gate.ok, true, '闸门只管本批镜的缺卡/空画面')
  assert.equal(gate.allowGenerate, true)
  assert.equal(gate.blocking.length, 0)
  assert.ok(gate.warnings.some((x) => /时长/.test(x.message)), '次要硬错误降级成提醒，不丢信息')
  assert.ok(gate.warnings.some((x) => /别的角色/.test(x.message)), '别章缺卡降级成提醒')
})

test('[11] gateMode=gate：本批镜真缺卡/真空画面照样拦下', () => {
  const p = fixture()
  const gate = pre.inspectProject(p, { cfg, shotIds: ['S03'], gateMode: 'gate' })
  assert.equal(gate.ok, false)
  assert.equal(gate.allowGenerate, false)
  assert.ok(gate.blocking.some((x) => /陌生客/.test(x.message)))
  assert.ok(gate.blocking.some((x) => /画面/.test(x.message)))
})
