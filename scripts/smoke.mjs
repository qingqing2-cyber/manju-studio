// 冒烟测试：不启动 Electron，直接跑 core 里的纯逻辑
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = path.join(os.tmpdir(), 'manju-smoke-' + Date.now())
process.env.MANJU_STUDIO_HOME = tmp

const store = await import('../core/store.js')
const styles = await import('../core/styles.js')
const prompt = await import('../core/prompt.js')
const image = await import('../core/image.js')
const flow = await import('../core/project-flow.js')
const assemble = await import('../core/assemble.js')
const video = await import('../core/video.js')
const tts = await import('../core/tts.js')

let pass = 0
const ok = (name) => { pass++; console.log('  ✓', name) }

console.log('\n[1] store')
const cfg = store.loadConfig()
assert.equal(cfg.llm.active, 'deepseek')
assert.equal(cfg.llm.providers['deepseek'].model, 'deepseek-chat')
// 数量断言别写死：加通道就会过期（23 → 31 时踩过一次，整个冒烟脚本第一行就炸）。
assert.ok(Object.keys(cfg.llm.providers).length >= 23,
  `LLM 通道数应 >= 23，实际 ${Object.keys(cfg.llm.providers).length}`)
// 账号型通道要能被认出来（不填 key、有 accountChannel）。
// 别列死名单：qoder-acct 下线、cline/workbuddy 上线都踩过一次「测试自己先挂」。
const acctIds = Object.keys(cfg.llm.providers).filter((id) => id.endsWith('-acct'))
assert.ok(acctIds.length >= 4, `账号型通道应 >= 4，实际 ${acctIds.length}`)
for (const id of acctIds) {
  const p = cfg.llm.providers[id]
  assert.equal(p.kind, 'account', id + ' 的 kind 要是 account')
  assert.ok(p.accountChannel, id + ' 要有 accountChannel')
}
assert.ok(cfg.llm.providers['opencode-go'], 'opencode-go 通道要存在')
assert.ok(cfg.llm.providers['loomy-acct'], 'loomy-acct 通道要存在（旧 loomy 已被它取代）')
assert.equal(store.resolveLlm().model, 'deepseek-chat')
assert.equal(cfg.image.active, 'comfyui')
ok(`loadConfig 默认值 + ${Object.keys(cfg.llm.providers).length} 家 provider（含 ${acctIds.length} 个账号型）`)

const p = store.createProject({ title: '测试片', duration: 60, aspectRatio: '16:9', style: 'cel', idea: '一个测试' })
assert.ok(p.id)
assert.equal(p.idea, '一个测试')
assert.ok(fs.existsSync(store.projectFile(p.id)))
ok('createProject 带 idea')

p.shots = [{ id: 'S01', duration: 5 }]
store.writeProject(p)
assert.equal(store.readProject(p.id).shots.length, 1)
store.writeProject(p.id, { ...p, title: '改名' })
assert.equal(store.readProject(p.id).title, '改名')
ok('writeProject 两种签名')

store.patchProject(p.id, { stage: 'script' })
assert.equal(store.readProject(p.id).stage, 'script')
ok('patchProject')

const list = store.listProjects()
assert.equal(list.length, 1)
ok('listProjects')

console.log('\n[2] styles')
const all = styles.listStyles()
// 数量断言别写死：加风格就会过期（13 → 20 时踩过）。
assert.ok(all.length >= 20, `风格数量应 >= 20，实际 ${all.length}`)
assert.ok(all.find((s) => s.id === 'cel'))
assert.ok(all.find((s) => s.id === 'anime_soft'), '二次元薄涂要在')
assert.ok(all.find((s) => s.id === 'korean_webtoon'), '韩系条漫要在')
const cel = styles.getStyle('cel')
assert.ok(cel.positive.includes('cel shading'))
ok(`${all.length} 个风格（含二次元薄涂、韩系条漫）`)

const pr = styles.composePrompt({ styleId: 'cel', subject: 'a girl in rain', characters: 'long hair', shotSize: 'wide shot' })
assert.ok(pr.includes('cel shading'))
assert.ok(pr.includes('a girl in rain'))
ok('composePrompt 拼接')

const neg = styles.composeNegative('cel')
assert.ok(neg.includes('lowres'))
assert.ok(neg.includes('painterly'))
ok('composeNegative 合并')

assert.equal(styles.getStyle('不存在').id, 'cel')
ok('未知风格回退 cel')

console.log('\n[3] prompt 解析')
const j = prompt.extractJson('```json\n{"a":1}\n```')
assert.equal(j.a, 1)
ok('剥 markdown 围栏')

const j2 = prompt.extractJson('好的，这是结果：{"b":2} 希望有帮助')
assert.equal(j2.b, 2)
ok('从废话里抠 JSON')

assert.throws(() => prompt.extractJson('完全不是 JSON'), /找不到 JSON/)
ok('无 JSON 时报错')

const shots = prompt.normalizeShots({ shots: [
  { id: 'S01', duration: '4.5', visualEn: 'rain', visualZh: '雨' },
  { duration: 0 },
] }, { aspectRatio: '16:9', styleId: 'cel' })
assert.equal(shots.length, 2)
assert.equal(shots[0].duration, 4.5)
assert.equal(shots[1].id, 'S02')
assert.equal(shots[1].duration, 5)
assert.equal(shots[0].transition, '硬切')
assert.equal(shots[0].status, 'pending')
ok('normalizeShots 补字段')

console.log('\n[4] image providers')
const provs = image.listImageProviders()
// 别写死数量：加通道就会过期（8 → 21 时踩过）。只断言「够多」+ 关键成员在。
assert.ok(provs.length >= 8, `生图通道应 >= 8，实际 ${provs.length}`)
const comfy = provs.find((x) => x.id === 'comfyui')
assert.ok(comfy, 'comfyui 通道要存在')
// comfyui 的就绪不再是「不用填 key 就算好」，而是真探到服务在跑。
// 这里不假设服务开没开 —— 只断言 ready 和 offline 是反的，两个都必须来自探测。
assert.equal(comfy.ready, !comfy.offline)
const sf = provs.find((x) => x.id === 'siliconflow')
assert.ok(sf, 'siliconflow 通道要存在')
assert.equal(sf.ready, false)
ok(`${provs.length} 个 provider，comfyui 就绪取决于服务是否真在跑`)

console.log('\n[4b] 本地视频通道（Wan2.2 5B）')
const cv = await import('../core/comfyui-video.js')
// 帧数必须是 4n+1 —— Wan22ImageToVideoLatent 的 latent 长度是 (length-1)/4+1，写错帧数对不上
for (const [sec, want] of [[3, 49], [5, 81], [8, 129]]) {
  assert.equal(cv.framesFor(sec, 16), want)
}
ok('framesFor 3s/5s/8s → 49/81/129 帧（都是 4n+1）')

// 分辨率要 32 倍数，且不能超过 8G 卡的像素上限
const big = cv.fitVideoSize(768, 1344)
assert.equal(big.width % 32, 0)
assert.equal(big.height % 32, 0)
assert.ok(big.width * big.height <= 590000)
const small = cv.fitVideoSize(576, 1024)
// 576×1024 = 589824，刚好卡在 59 万上限以内，不缩
assert.deepEqual(small, { width: 576, height: 1024 })
ok('fitVideoSize 超限会等比缩、并对齐 32')

const vprovs = video.listVideoProviders()
const cvp = vprovs.find((x) => x.id === 'comfyui-video')
assert.ok(cvp, 'comfyui-video 通道要存在')
assert.equal(cvp.ready, true, '本地视频通道不需要 key')
ok('comfyui-video 已注册且不需要 key')

console.log('')
console.log('[4c] 本地长镜头 / 音色克隆通道')
const vp2 = video.listVideoProviders()
const fp2 = vp2.find((x) => x.id === 'framepack')
assert.ok(fp2, 'framepack 视频通道要存在')
assert.equal(fp2.ready, true, '本地长镜头通道不需要 key')
const tp2 = tts.listTtsProviders()
const gs2 = tp2.find((x) => x.id === 'gpt-sovits')
assert.ok(gs2, 'gpt-sovits 配音通道要存在')
assert.equal(gs2.ready, true, '本地音色克隆不需要 key')
ok('framepack + gpt-sovits 已注册且不需要 key')

console.log('\n[5] flow helpers')
assert.deepEqual(flow.sizeFor('16:9'), { width: 1344, height: 768 })
assert.deepEqual(flow.sizeFor('9:16'), { width: 768, height: 1344 })
assert.deepEqual(flow.sizeFor('1:1'), { width: 1024, height: 1024 })
ok('sizeFor')

console.log('\n[6] 时间线起始时间')
const starts = assemble.computeStarts([
  { id: 'S01', duration: 3 },
  { id: 'S02', duration: 4 },
  { id: 'S03', duration: 2 },
])
assert.deepEqual(starts, [
  { shotId: 'S01', start: 0, duration: 3 },
  { shotId: 'S02', start: 3, duration: 4 },
  { shotId: 'S03', start: 7, duration: 2 },
])
ok('computeStarts')

console.log(`\n全部通过：${pass} 项\n`)
fs.rmSync(tmp, { recursive: true, force: true })
