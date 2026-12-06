import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const pack = await import('../skills-pack.js')
const pool = await import('./candidate-pool.js')
const style = await import('./style-extract.js')
const voice = await import('./emotion-voice.js')

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-extra-'))
after(() => { try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {} })

test('skills-pack：safeRel / safeName 挡穿越、盘符、空字节', () => {
  assert.equal(pack.safeRel('a/b/SKILL.md'), 'a/b/SKILL.md')
  assert.equal(pack.safeRel('a\\b\\SKILL.md'), 'a/b/SKILL.md')
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:/x', 'a//b', '', 'a\0b']) {
    assert.throws(() => pack.safeRel(bad), undefined, `该挡住：${JSON.stringify(bad)}`)
  }
  assert.equal(pack.safeName('my-skill'), 'my-skill')
  assert.throws(() => pack.safeName('..'))
})

test('skills-pack：导出→检查→导入→覆盖→装进 SKILL_DIRS 可被发现', async () => {
  const root = path.join(sandbox, 'skills')
  fs.mkdirSync(path.join(root, 'demo-skill'), { recursive: true })
  fs.writeFileSync(path.join(root, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: 测试用\n---\n正文一。\n')
  fs.writeFileSync(path.join(root, 'demo-skill', 'notes.md'), '附注二。\n')
  const text = await pack.exportSkillPack(['demo-skill'], { root })
  const info = pack.inspectSkillPack(text)
  assert.equal(info.valid, true)
  assert.equal(info.count, 1)
  assert.ok(info.skills[0].files.includes('SKILL.md'))

  const dest = path.join(sandbox, 'dest-skills')
  const r = pack.importSkillPack(text, { root: dest })
  assert.deepEqual(r.installed, ['demo-skill'])
  assert.ok(fs.existsSync(path.join(dest, 'demo-skill', 'SKILL.md')))
  assert.equal(fs.readFileSync(path.join(dest, 'demo-skill', 'notes.md'), 'utf8'), '附注二。\n')
  const again = pack.importSkillPack(text, { root: dest }) // 默认不覆盖
  assert.deepEqual(again.skipped, ['demo-skill'])
  const forced = pack.importSkillPack(text, { root: dest, overwrite: true })
  assert.deepEqual(forced.installed, ['demo-skill'])
})

test('skills-pack：坏包 / 伪造格式 / 路径穿越都进 errors 或不写盘', () => {
  const broken = pack.inspectSkillPack(JSON.stringify({
    format: 'manju-skills-pack',
    skills: [
      { name: 'good', files: [{ path: 'SKILL.md', content: '---\nname: good\n---\nx' }] },
      { name: 'bad', files: [{ path: '../escape.md', content: 'x' }, { path: 'SKILL.md', content: 'y' }] },
    ],
  }))
  assert.equal(broken.count, 1)
  assert.equal(broken.valid, false)
  assert.ok(broken.errors.length === 1)
  const dest = path.join(sandbox, 'dest2')
  // 整个包只剩被挡掉的坏 skill 时，import 直接拒绝（无可用内容），但绝不写出根目录
  assert.throws(() => pack.importSkillPack(JSON.stringify({ format: 'manju-skills-pack', skills: [{ name: 'bad', files: [{ path: '../escape.md', content: 'x' }] }] }), { root: dest }), /无可用内容/)
  assert.equal(fs.existsSync(path.join(sandbox, 'escape.md')), false, '穿越包绝不能写出根目录')
  assert.throws(() => pack.inspectSkillPack('{bad'), /不是合法 JSON/)
})

test('candidate-pool：出图前给计划，多角色镜多给候选位，没画面描述的镜直接 0', () => {
  const plans = pool.makeCandidatePlan([
    { id: 'S01', visual: '雨夜古宅少女撑伞', characters: ['林'] },
    { id: 'S02', visual: '两人对峙', characters: ['林', '陌'] },
    { id: 'S03', visual: '', characters: [] },
  ])
  assert.equal(plans[0].maxCandidates, 4)
  assert.equal(plans[1].maxCandidates, 6)
  assert.equal(plans[2].maxCandidates, 0)
  assert.ok(plans[1].reasons.some((x) => x.includes('角色同镜')))
  const sum = pool.poolSummary(plans)
  assert.equal(sum.blockedShots, 1)
  assert.equal(sum.multiCharacterShots, 1)
})

test('candidate-pool：全低分 → winner=null，绝不自动再花一次钱', () => {
  const shot = { id: 'S01', visual: '雨夜古宅少女撑伞站在台阶上冷蓝侧逆光', characters: ['林'] }
  const cands = [
    { file: 'a.png', prompt: '无关内容', width: 100, height: 100, bytes: 10 },
    { file: 'b.png', prompt: '也无关', placeholder: true },
  ]
  const r = pool.pickBest(cands, shot)
  assert.equal(r.winner, null)
  assert.equal(r.rejected.length, 2)
  assert.ok(r.ranked[0].score < r.minScore)
})

test('candidate-pool：高分候选被选中，去重把同文件压低分', () => {
  const shot = { id: 'S01', visual: '雨夜古宅少女撑伞站在台阶上冷蓝侧逆光', characters: ['林'] }
  const good = { file: 'good.png', prompt: '雨夜古宅少女撑伞站在台阶上冷蓝侧逆光', width: 768, height: 1344, bytes: 90000, seed: 42, refs: ['lin.png'] }
  const dup = { ...good }
  const r = pool.pickBest([good, dup], shot)
  assert.ok(r.winner)
  assert.equal(r.winner.file, 'good.png')
  assert.equal(r.ranked[1].score <= 20, true)
})

test('style-extract：归一化别名/夹紧强度，hint 不写进原 project', () => {
  const p = style.normalizeStyleParams({ 画风: '日式赛璐璐', 色板: '#F7F3EA', strength: 5, unknownKey: 'x' })
  assert.equal(p.artStyle, '日式赛璐璐')
  assert.equal(p.palette, '#F7F3EA')
  assert.equal(p.strength, 1)
  assert.equal(p.extra.unknownKey, 'x')
  const hint = style.stylePromptHint(p)
  assert.ok(hint.includes('日式赛璐璐'))
  const proj = { id: 'p1', title: 'T', chapters: [{ id: 'C01' }] }
  const before = JSON.stringify(proj)
  const applied = style.applyStyleToProject(proj, { lighting: '侧逆光' })
  assert.equal(JSON.stringify(proj), before)
  assert.ok(applied.hint.includes('侧逆光'))
  assert.ok(applied.project.chapters[0].styleHint.includes('侧逆光'))
  assert.equal(applied.project.styleParams.artStyle, undefined)
})

test('style-extract：负向词合并去重，fromReferenceText 能从 reverse-prompt 粗抽', () => {
  const m = style.mergeStyleParams({ negative: '水印', artStyle: '水墨' }, { negative: '多余手指', lighting: '柔光' })
  assert.equal(m.artStyle, '水墨')
  assert.equal(m.lighting, '柔光')
  assert.ok(m.negative.includes('水印') && m.negative.includes('多余手指'))
  const x = style.fromReferenceText('日式赛璐璐，低饱和冷调，侧逆光，竖屏 9:16，纸张颗粒，避免水印和多余手指')
  assert.equal(x.artStyle.includes('赛璐璐'), true)
  assert.equal(x.aspectRatio, '9:16')
  assert.ok(x.lighting)
  assert.ok(x.texture)
  assert.equal(style.styleFieldList().length, 12)
})

test('emotion-voice：显式标签/舞台提示/关键词/默认四路解析', () => {
  assert.equal(voice.parseLineEmotion('[悲伤] 他走了').emotion, '悲伤')
  assert.equal(voice.parseLineEmotion('（低语）别告诉别人').emotion, '低语')
  assert.equal(voice.parseLineEmotion('太好了！万岁！').emotion, '开心')
  assert.equal(voice.parseLineEmotion('今天天气不错').emotion, '平静')
  const p = voice.voiceParamsFor('[愤怒] 滚出去', { voiceId: 'zh-CN-YunxiNeural' })
  assert.equal(p.emotion, '愤怒')
  assert.equal(p.voiceId, 'zh-CN-YunxiNeural')
  assert.equal(p.text, '滚出去')
  assert.equal(p.rate, '+16%')
  assert.equal(p.audioTag, '[angry]')
})

test('emotion-voice：buildEmotionTrack 按镜时长算时间轴，不合成任何音频', () => {
  const shots = [
    { id: 'S01', duration: 2.5, line: '你终于来了', speaker: '林' },
    { id: 'S02', duration: 3, line: '[悲伤] 我等了很久', speaker: '陌' },
    { id: 'S03', duration: 2, line: '' },
  ]
  const track = voice.buildEmotionTrack(shots, { voiceMap: { 林: 'v-lin', 陌: 'v-mo' } })
  assert.equal(track.totalSeconds, 7.5)
  assert.equal(track.cues.length, 2)
  assert.equal(track.cues[0].at, 0)
  assert.equal(track.cues[1].at, 2.5)
  assert.equal(track.cues[1].voiceId, 'v-mo')
  const sum = voice.trackSummary(track)
  assert.equal(sum.cues, 2)
  assert.deepEqual(sum.voices, ['v-lin', 'v-mo'])
  assert.equal(sum.needsVoiceMap, false)
  assert.equal(Object.keys(voice.EMOTION_PRESETS).length >= 15, true)
})
