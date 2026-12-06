/**
 * 模型参考图/参考音频上限推断的自检。
 * 跑：node core/model-refcap.test.mjs
 *
 * 重点验的是**新模型不用改代码**这一条 —— 所以用例里放了大量
 * 表里根本没有、但名字属于已知家族的型号。它们必须能被正确推断出来。
 */
import {
  refCapOf,
  refCapMap,
  refCapLabel,
  normalizeModelId,
  familyOfModel,
  canTakeRefs,
} from './model-refcap.js'

let pass = 0
let fail = 0
const fails = []

function is(name, got, want) {
  const ok = got === want
  if (ok) pass += 1
  else {
    fail += 1
    fails.push(`${name}: 期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`)
  }
}
function ok(name, cond, detail = '') {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(`${name}${detail ? '：' + detail : ''}`)
  }
}

// ------------------------------------------------------------ 规范化
is('规范化：大写转小写', normalizeModelId('Qwen/Qwen-Image-Edit'), 'qwen-image-edit')
is('规范化：下划线转横线', normalizeModelId('qwen_image_edit_v2'), 'qwen-image-edit-v2')
is('规范化：去扩展名', normalizeModelId('flux-2-klein-4b.safetensors'), 'flux-2-klein-4b')
is('规范化：去路径', normalizeModelId('diffusion_models/qwen-image-Q4.gguf'), 'qwen-image-q4')
is('规范化：空值', normalizeModelId(null), '')
is('规范化：连续横线', normalizeModelId('a__b  c'), 'a-b-c')

// ------------------------------------------------------------ 未来模型（表里没有，靠名字规则）
// 这一组是这次改动的**核心验收**：谁也没登记过的型号，必须能自动算出来。
const FUTURE = [
  ['image', 'ark', 'doubao-seedream-6-0-270101', 10, 'Seedream 6 还没出，但家族规则应该覆盖'],
  ['image', 'siliconflow', 'Qwen/Qwen-Image-Edit-2603', 3, 'Qwen-Edit 下一版'],
  ['image', 'siliconflow', 'Qwen/Qwen-Image-2701', 0, 'Qwen-Image 基础版新版本'],
  ['image', 'comfyui', 'qwen-image-edit-2511-Q8_0.gguf', 3, '本地量化版'],
  ['image', 'comfyui', 'minimax-h3-image-turbo.safetensors', 16, 'H3 新变体'],
  ['image', 'kling', 'kling-image-v5_0', 10, '可灵下一代'],
  ['image', 'comfyui', 'FLUX.2-dev-2027.safetensors', 10, 'FLUX.2 新版本'],
  ['video', 'ark', 'doubao-seedance-2-0-pro-270101', 4, 'Seedance 2.0'],
  ['video', 'ark', 'seedance-2-0-r2v', 4, 'Seedance 参考生视频新代'],
  ['image', 'comfyui', 'noobai-xl-v2.safetensors', 0, 'SDXL 衍生新版'],
  ['image', 'openrouter-image', 'black-forest-labs/flux-kontext-pro', 1, 'Kontext'],
]
for (const [kind, providerId, model, want, why] of FUTURE) {
  const c = refCapOf({ kind, providerId, model })
  is(`未来模型 ${model}（${why}）`, c.max, want)
  ok(`未来模型 ${model} 标了 source`, c.source === 'rule' || c.source === 'known', `source=${c.source}`)
}

// ------------------------------------------------------------ 内置精确表优先于规则
// Qwen-Image-Edit 精确表写 3，名字规则也写 3 —— 得确认精确表确实先命中
// （source 应为 known，这样界面才敢不说「约」）。
{
  const c = refCapOf({ kind: 'image', providerId: 'siliconflow', model: 'Qwen/Qwen-Image-Edit' })
  is('精确表：Qwen-Image-Edit 张数', c.max, 3)
  is('精确表：来源', c.source, 'known')
  is('精确表：verified', c.verified, true)
}
{
  const c = refCapOf({ kind: 'image', providerId: 'ark', model: 'doubao-seedream-4-0-250828' })
  is('精确表：Seedream 4.0 张数', c.max, 10)
  is('精确表：Seedream verified', c.verified, true)
}
{
  const c = refCapOf({ kind: 'image', providerId: 'x', model: 'MiniMax-H3-Image' })
  is('精确表：H3 Image 张数', c.max, 16)
}
{
  const c = refCapOf({ kind: 'image', providerId: 'zhipu', model: 'cogview-4-250304' })
  is('精确表：CogView 不吃图', c.max, 0)
}

// ------------------------------------------------------------ 用户覆盖最高优先
{
  const c = refCapOf({
    kind: 'image',
    providerId: 'ark',
    model: 'doubao-seedream-4-0-250828',
    overrides: { 'image|ark|doubao-seedream-4-0-250828': { max: 2, note: '我试过只吃 2 张' } },
  })
  is('用户覆盖：张数', c.max, 2)
  is('用户覆盖：来源', c.source, 'user')
  is('用户覆盖：说明', c.note, '我试过只吃 2 张')
}

// ------------------------------------------------------------ 家族默认兜底
{
  const c = refCapOf({ kind: 'image', providerId: 'some-new-provider', model: 'mystery-model-x' })
  is('兜底：未知模型按 1 张', c.max, 1)
  is('兜底：来源', c.source, 'default')
  ok('兜底：标了不精确', c.verified === false)
}
{
  const c = refCapOf({ kind: 'tts', providerId: 'gpt-sovits', model: '随便什么' })
  is('TTS 兜底：本地克隆 1 段', c.max, 1)
}
{
  const c = refCapOf({ kind: 'tts', providerId: 'edge', model: 'zh-CN-XiaoxiaoNeural' })
  is('TTS 兜底：Edge 不吃参考音频', c.max, 0)
}

// ------------------------------------------------------------ 参考音频规则
{
  const c = refCapOf({ kind: 'tts', providerId: 'gpt-sovits', model: 'GPT-SoVITS-v3' })
  is('音频：GPT-SoVITS 1 段', c.max, 1)
  ok('音频：走名字规则', c.source === 'rule')
}
{
  const c = refCapOf({ kind: 'tts', providerId: 'local', model: 'cosyvoice2-zero-shot' })
  is('音频：CosyVoice 1 段', c.max, 1)
}
{
  const c = refCapOf({ kind: 'tts', providerId: 'minimax', model: 'moss-voicegen' })
  is('音频：MOSS 不吃参考音频', c.max, 0)
}

// ------------------------------------------------------------ 文案
is('文案：0 张', refCapLabel({ max: 0 }), '不吃参考图')
is('文案：3 张', refCapLabel({ max: 3, source: 'known' }), '最多 3 张参考图')
is('文案：规则推断加「约」', refCapLabel({ max: 3, source: 'rule' }), '约 最多 3 张参考图')
is('文案：音频单位', refCapLabel({ max: 1, source: 'known', unit: '段参考音频' }), '最多 1 段参考音频')
is('文案：未知', refCapLabel({ max: -1 }), '张参考图：未知')

// ------------------------------------------------------------ canTakeRefs
ok('canTakeRefs：3 张能', canTakeRefs({ max: 3 }) === true)
ok('canTakeRefs：0 张不能', canTakeRefs({ max: 0 }) === false)
ok('canTakeRefs：空对象不能', canTakeRefs(null) === false)

// ------------------------------------------------------------ 批量
{
  const models = ['Qwen/Qwen-Image-Edit', 'Tongyi-MAI/Z-Image', 'doubao-seedream-4-5-251128', 'brand-new-thing']
  const map = refCapMap({ kind: 'image', providerId: 'siliconflow', models })
  is('批量：条数', Object.keys(map).length, 4)
  is('批量：Edit', map['Qwen/Qwen-Image-Edit'].max, 3)
  is('批量：Z-Image', map['Tongyi-MAI/Z-Image'].max, 0)
  is('批量：Seedream', map['doubao-seedream-4-5-251128'].max, 10)
  is('批量：未知', map['brand-new-thing'].max, 1)
}
{
  const map = refCapMap({ kind: 'image', providerId: 'x', models: ['a', '', null, 'b'] })
  // 空字符串保留（语音通道没有「模型」概念时要问它），null / undefined 才丢
  is('批量：保留空串、丢掉 null', Object.keys(map).length, 3)
  ok('批量：空串有值', map[''] && map[''].max >= 0, JSON.stringify(map['']))
}

// ------------------------------------------------------------ 家族名
is('家族：Qwen-Edit', familyOfModel('Qwen/Qwen-Image-Edit'), 'Qwen-Edit 系')
is('家族：Seedream', familyOfModel('doubao-seedream-4-0-250828'), 'Seedream 系')
is('家族：未知', familyOfModel('totally-unknown'), '')

// ------------------------------------------------------------ 不可变
{
  const a = refCapOf({ kind: 'image', providerId: 'x', model: 'Qwen/Qwen-Image-Edit' })
  a.max = 99
  const b = refCapOf({ kind: 'image', providerId: 'x', model: 'Qwen/Qwen-Image-Edit' })
  is('每次返回新对象，改一个不影响下一个', b.max, 3)
}

// ------------------------------------------------------------ 本机真实通道（回归锁）
// 这八条是本机配置里实际在用的通道 + 模型。它们全落兜底过一次（sd_turbo 报 1、
// voxcpm 报 0），说明规则表有洞。钉在这里，以后改规则不许把它们改坏。
const REAL = [
  ['image', 'cloud-t4-amd', 'sd_turbo.safetensors', 0, 'SD 系不吃参考图'],
  ['video', 'comyflash-video', 'Wan2.2-TI2V-5B-Q4_K_M.gguf', 1, 'Wan 首帧 1 张'],
  ['tts', 'voxcpm', '', 1, '云端零样本克隆吃 1 段'],
  ['tts', 'cloud-tts-voxcpm', '', 1, '同上，带前缀的通道名'],
  ['tts', 'cloud-tts-indextts2', '', 1, 'IndexTTS 吃 1 段'],
  ['tts', 'edge', 'zh-CN-XiaoxiaoNeural', 0, 'Edge 枚举音色'],
  ['tts', 'moss-voicegen', '', 0, 'MOSS 按描述造音色'],
  ['tts', 'doubao-speech', '', 0, '豆包枚举音色'],
]
for (const [kind, pid, model, want, why] of REAL) {
  is(`真实通道 ${pid}（${why}）`, refCapOf({ kind, providerId: pid, model }).max, want)
}

console.log(`\n通过 ${pass} / ${pass + fail}`)
if (fail) {
  console.log('\n失败项：')
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
} else {
  console.log('全部通过 ✓')
}
