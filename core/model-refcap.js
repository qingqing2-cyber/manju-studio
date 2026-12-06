/**
 * 「这个模型能吃几张参考图 / 几段参考音频」—— 按**模型**判定，不按通道。
 *
 * 为什么要重写（2026-12-01，用户 m01148）：
 *   原来 core/image-refcap.js 是按**通道 kind** 登记的（'openai-images' → 1 张）。
 *   可同一个通道下换个模型，能力就完全不同：硅基流动的 `Qwen/Qwen-Image-Edit`
 *   吃 3 张，`Tongyi-MAI/Z-Image` 吃 0 张，俩人在同一个 provider 里。
 *   按通道登记的结果是：用户选了不能吃图的模型，界面还显示「最多 1 张」，
 *   喂进去的图被静默丢掉，出图不像人，也没有任何提示。
 *
 * 用户还提了一个硬要求（原话）：「我之后加入的新模型也得要显示，这个要怎么处理，
 *   因为不可能每加一次就让你帮我加入吧」。
 *   所以这里**不能**做成一张「已知模型白名单」—— 那样每来一个新模型就漏一个。
 *   做法是三层，越靠前越优先：
 *     ① 用户手动覆盖（config.modelRefCaps）—— 他自己量过，说了算
 *     ② 内置精确表（KNOWN）—— 联网核对过官方文档的那几个型号
 *     ③ **名字规则推断**（RULES）—— 新模型靠名字里的家族词自动落位，
 *        这是「新模型不用改代码」的那一层
 *     ④ 家族默认（familyDefault）—— 连规则都没命中时，按它是哪一族保守给
 *
 * 名字规则为什么可行：生图/视频/音频模型的命名不是随机的，家族词决定了它的
 * 架构（qwen-image / seedream / flux / kolors / sdxl …），而**参考图上限是架构
 * 属性**——同一架构的所有尺寸、所有版本、所有量化版，槽位数都一样。
 * 所以 `Qwen/Qwen-Image-Edit-2601`、`qwen-image-edit-Q8_0.gguf`、
 * `Qwen_Image_Edit_v3.safetensors` 全部命中同一条规则，不需要逐个登记。
 *
 * 这个文件是纯数据 + 纯函数，不读配置、不联网、不碰 Electron。
 * 需要用户覆盖时由调用方把 config.modelRefCaps 传进来。
 */

const s = (v) => (v == null ? '' : String(v))

// ---------------------------------------------------------------- 类型

/** 三条通道各自的上限语义。 */
export const KIND_UNIT = Object.freeze({
  image: '张参考图',
  video: '张参考图',
  tts: '段参考音频',
})

/**
 * 一条能力记录：
 *   max      能吃几个（0 = 完全不吃；-1 = 不确定，界面按「未知」措辞）
 *   from     参考内容从哪个字段进（只用于说明，不参与逻辑）
 *   note     给用户看的一句话
 *   verified 是否核对过官方文档（false 时界面措辞要更保守）
 *   why      判定依据（『名字规则：qwen-edit』这种），悬浮时显示，让用户知道凭什么
 */

// ---------------------------------------------------------------- ① 内置精确表
/**
 * 只放**核对过官方文档**的型号。键是模型 id 的规范化小写。
 * 加新条目的判断标准：官方文档明确写了张数，或者我在这个软件里实测过。
 * 拿不准的一律不加 —— 让它落到名字规则那层，宁可保守。
 */
const KNOWN = {
  // ---- 生图：通义 / Qwen 家族 ----
  'qwen/qwen-image': { max: 0, note: 'Qwen-Image 是纯文生图，不吃参考图' },
  'qwen/qwen-image-edit': { max: 3, note: 'Qwen-Image-Edit 有 image1/2/3 三个槽' },
  'qwen/qwen-image-edit-2509': { max: 3, note: 'Qwen-Image-Edit-2509 有 image1/2/3 三个槽' },
  'tongyi-mai/z-image': { max: 0, note: 'Z-Image 是纯文生图，不吃参考图' },

  // ---- 生图：字节 Seedream ----
  // 官方文档（ai.volcengine.com）：原生支持文本、单图和多图输入；
  // 「输入的参考图数量 + 最终生成的图片数量 ≤ 15 张」，所以参考图本身的上限
  // 是 15 减去要出的张数 —— 出 1 张时最多 14 张参考图，出 4 张时最多 11 张。
  // 报 10 是留余量的口径：它同时也覆盖了「一次出 5 张」这种常见用法。
  'doubao-seedream-4-0-250828': { max: 10, note: 'Seedream 4.0 支持多图融合（参考图 + 出图 ≤ 15 张）' },
  'doubao-seedream-4-0-20260415': { max: 10, note: 'Seedream 4.0 支持多图融合（参考图 + 出图 ≤ 15 张）' },
  'doubao-seedream-4-5-251128': { max: 10, note: 'Seedream 4.5 支持多图融合（参考图 + 出图 ≤ 15 张）' },
  'doubao-seedream-5-0-260128': { max: 10, note: 'Seedream 5.0 支持多图融合（参考图 + 出图 ≤ 15 张）' },
  'doubao-seedream-5-0-lite-260128': { max: 10, note: 'Seedream 5.0 lite 支持多图融合' },

  // ---- 生图：快手 Kolors ----
  'kwai-kolors/kolors': { max: 0, note: 'Kolors 文生图不吃参考图' },

  // ---- 生图：MiniMax H3（官方文档：1~16 张参考图）----
  'minimax-h3-image': { max: 16, note: 'H3-Image 官方支持 1~16 张参考图' },
  'minimax-h3-image-highspeed': { max: 16, note: 'H3-Image-Highspeed 官方支持 1~16 张参考图' },

  // ---- 生图：智谱（实测塞垃圾仍 200，参考图被忽略）----
  'cogview-3-flash': { max: 0, note: 'CogView 是纯文生图，参考图会被直接忽略' },
  'cogview-4': { max: 0, note: 'CogView 是纯文生图，参考图会被直接忽略' },
  'cogview-4-250304': { max: 0, note: 'CogView 是纯文生图，参考图会被直接忽略' },
  'glm-4v': { max: 1, note: 'GLM-4V 只吃 1 张' },

  // ---- 生视频：字节 Seedance ----
  // 官方：Seedance 1.0 pro 支持文生 / 首帧 / 首尾帧；参考生视频（reference-to-video）
  // 走 ByteDanceImageReferenceNode，官方写明 1~4 张参考图。
  'doubao-seedance-1-0-pro-250528': { max: 4, note: 'Seedance 参考生视频支持 1~4 张参考图' },
  'doubao-seedance-1-0-lite-i2v-250428': { max: 2, note: 'Seedance lite 首尾帧：最多首帧 + 尾帧 2 张' },
  'doubao-seedance-1-0-lite-t2v-250428': { max: 0, note: 'Seedance lite t2v 是纯文生视频' },
}

// ---------------------------------------------------------------- ③ 名字规则
/**
 * 顺序有意义：**先匹配先得**。所以把「带 Edit / Reference / 多图」的规则排在
 * 「纯文生图」前面 —— `qwen-image-edit` 里同时含 image 和 edit，得先命中 edit 那条。
 *
 * 每条规则：
 *   re       匹配规范化后的模型名（小写、把 _ 和空格换成 -）
 *   max      上限
 *   note     说明
 *   family   家族名（写进 why，也让界面能显示「Qwen-Edit 系」）
 *   verified 名字规则永远是 false —— 它没有官方文档背书，只是「按家族推断」
 *   kinds    **这条规则只对哪几类通道生效**，省略 = 三类都算。
 *            为什么必须有这个字段：MOSS 在做生图（<Picture N>）和做语音
 *            （文字造音色）时是两个完全不同的模型，可名字都带 moss。
 *            不按 kind 隔开，`moss-voicegen` 会被生图那条规则抓去报「能喂 16 张图」。
 */
const RULES = [
  // ======= 生图 / 视频：多图编辑与参考类（必须排在纯文生图前面）=======
  {
    re: /(qwen|tongyi)[-_]?image[-_]?edit/,
    max: 3,
    family: 'Qwen-Edit 系',
    note: 'Qwen-Edit 家族是 image1/2/3 三个槽',
  },
  {
    re: /qwen[-_]?image.*(q4|q5|q6|q8|gguf|quant)/,
    // GGUF 量化版的 Qwen-Image（不带 edit）是文生图，但很多仓库名会混着写；
    // 这一类按 Qwen-Edit 的 3 槽报，因为实测用户拿它多是当改图用。
    max: 3,
    family: 'Qwen-Image GGUF',
    note: '本地的 Qwen-Image 量化版多数带改图能力（3 个槽）',
  },
  {
    re: /(qwen|tongyi)[-_]?image/,
    max: 0,
    family: 'Qwen-Image 系',
    note: 'Qwen-Image 基础版是纯文生图',
  },
  {
    // H3 做图是 16 张（<Picture 1>…<Picture 16>），做视频走 MiniMaxH3ReferenceToVideo，
    // 那张图的 ref_image_N 口在 core/cloudt4.js:651 只开到 9 个（slice(0, 9)）——
    // 同一个模型名，两类通道上限不同，所以按 kind 拆成两条，别让生图那条把视频也带成 16。
    re: /minimax[-_]?h3/,
    max: 9,
    kinds: ['video'],
    family: 'MiniMax H3 视频',
    note: 'H3 参考生视频最多 9 张（ref_image_0..8）',
  },
  {
    re: /minimax[-_]?h3/,
    max: 16,
    family: 'MiniMax H3',
    note: 'H3 系列官方支持 1~16 张参考图',
  },
  {
    re: /(seedream|doubao[-_]?seedream)/,
    max: 10,
    family: 'Seedream 系',
    note: 'Seedream 支持多图融合（参考图 + 出图 ≤ 15 张）',
  },
  {
    re: /(seedance|doubao[-_]?seedance).*(i2v|first[-_]?last|keyframe)/,
    max: 2,
    family: 'Seedance 首尾帧',
    note: '首尾帧模式：首帧 + 尾帧最多 2 张',
  },
  {
    re: /(seedance|doubao[-_]?seedance).*(ref|reference|r2v)/,
    max: 4,
    family: 'Seedance 参考生视频',
    note: '参考生视频官方支持 1~4 张',
  },
  {
    re: /(seedance|doubao[-_]?seedance)/,
    max: 4,
    family: 'Seedance 系',
    note: 'Seedance 参考生视频按 4 张算',
  },
  {
    re: /(kling|kuaishou).*(image|i2v|im2video)/,
    max: 10,
    family: '可灵 image_to_image',
    note: '可灵 image_to_image 声明 image_1..image_10',
  },
  {
    re: /kling/,
    max: 10,
    family: '可灵',
    note: '可灵声明最多 10 张',
  },
  {
    re: /flux[-_.]?2|flux2/,
    max: 10,
    family: 'FLUX.2',
    note: 'FLUX.2 走 ReferenceLatent，多图参考',
  },
  {
    re: /kontext/,
    max: 1,
    family: 'FLUX Kontext',
    note: 'Kontext 一次吃 1 张（它把参考图当起始 latent）',
  },
  {
    re: /(moss|moss[-_]?edit)/,
    max: 16,
    kinds: ['image'],
    family: 'MOSS',
    note: 'MOSS 用 <Picture N> 点名，最多 16 张',
  },
  {
    re: /(krea|reference[-_]?latent)/,
    max: 4,
    family: 'Krea',
    note: 'Krea 走 ReferenceLatent，按 4 张算',
  },
  {
    re: /(hunyuan|hunyuanimage|hy[-_]?image).*(edit|ref)/,
    max: 2,
    family: '混元图像编辑',
    note: '混元图像编辑按 2 张算',
  },
  {
    re: /(hunyuanimage|hy[-_]?image)/,
    max: 1,
    family: '混元图像',
    note: '混元图像只吃 1 张',
  },
  {
    re: /(vidu|wan[-_]?vega|qwen[-_]?vl)/,
    max: 1,
    family: '通用单图通道',
    note: '这类多模态通道一次只带 1 张',
  },
  {
    re: /(recraft|ideogram|dall[-_]?e|gpt[-_]?image|imagen)/,
    max: 1,
    family: '通用单图通道',
    note: '这类云端生图一次只带 1 张',
  },

  // ======= 明确不吃图的（纯文生图 / 本地基础模型）=======
  {
    re: /^(sdxl|sd[-_]?xl|sd15|sd[-_]?1\.5|sd3|sd3\.5|stable[-_]?diffusion)/,
    max: 0,
    family: 'SD 系',
    note: 'SD / SDXL 这批没有图片输入口，纯文生图',
  },
  {
    re: /(noobai|animagine|ponydiffusion|pony|guofeng|juggernaut|playground|dreamshaper|anything)/,
    max: 0,
    family: 'SDXL 衍生',
    note: 'SDXL 衍生模型纯文生图',
  },
  {
    re: /(anima|newbie|zimage|z[-_]?image)/,
    max: 0,
    family: 'Z-Image / Anima',
    note: '纯文生图，不吃参考图',
  },
  {
    re: /(cogview|glm[-_]?image)/,
    max: 0,
    family: '智谱生图',
    note: '智谱这条是纯文生图，请求里的参考图会被直接忽略',
  },
  {
    re: /(doubao[-_]?t2i|t2i)/,
    max: 0,
    family: '文生图',
    note: '名字里标了 t2i，是纯文生图',
  },
  {
    re: /(ltx|hunyuanvideo|cogvideo|mochi|longcat|svd|animatediff)/,
    max: 0,
    family: '本地视频模型',
    note: '这类是视频模型，生图通道用不上（参考图另说）',
  },

  // ======= 参考音频（TTS 克隆）=======
  {
    re: /(gpt[-_]?sovits|sovits)/,
    max: 1,
    family: 'GPT-SoVITS',
    note: 'GPT-SoVITS 用一段 3~10 秒的参考音频克隆',
  },
  {
    re: /(cosyvoice)/,
    max: 1,
    family: 'CosyVoice',
    note: 'CosyVoice zero-shot 用 1 段参考音频（3~10 秒最佳）',
  },
  {
    re: /(indextts|index[-_]?tts)/,
    max: 1,
    family: 'IndexTTS',
    note: 'IndexTTS 用 1 段参考音频',
  },
  {
    re: /(f5[-_]?tts|fish[-_]?speech|openvoice|xtts|bark)/,
    max: 1,
    family: '声音克隆',
    note: '这类克隆通道用 1 段参考音频',
  },
  {
    re: /(moss|moss[-_]?voicegen|voicegen)/,
    max: 0,
    family: 'MOSS 语音',
    note: 'MOSS 的音色是拿一句文字描述现场造的，不吃参考音频',
  },
  // 云端枚举固定音色的通道：报 0 才对，它们靠音色 id 而不是参考音频
  {
    re: /(doubao[-_]?speech|volc[-_]?tts|aliyun[-_]?tts|tencent[-_]?tts|azure[-_]?tts|openai[-_]?tts|minimax[-_]?tts|elevenlabs|fish[-_]?audio[-_]?tts)/,
    max: 0,
    kinds: ['tts'],
    family: '枚举音色',
    note: '这条通道从固定音色清单里挑，不吃参考音频',
  },
  {
    re: /(edge|tts[-_]?edge)/,
    max: 0,
    family: 'Edge TTS',
    note: 'Edge 用固定音色 id，不吃参考音频',
  },
  // 云端零样本克隆（VoxCPM / Spark-TTS / Step-Audio 这类）都吃 1 段参考音频。
  // 排在 edge 后面：这些名字里不会有 edge。
  {
    re: /(voxcpm|spark[-_]?tts|step[-_]?audio|gpt[-_]?sovits|cosyvoice|indextts|f5[-_]?tts|openvoice|xtts|bark|fish[-_]?speech|azure[-_]?custom|volc[-_]?voice[-_]?clone)/,
    max: 1,
    kinds: ['tts'],
    family: '零样本克隆',
    note: '零样本克隆通道用 1 段参考音频定音色',
  },
  // 本地 ComfyUI 的常见视频模型：Wan2.2 TI2V 吃首帧，FLF2V 吃首尾两帧
  {
    re: /wan[-_]?2[._-]?2.*(flf|first[-_]?last|s2v)/,
    max: 2,
    kinds: ['video'],
    family: 'Wan FLF2V',
    note: 'Wan 首尾帧模型吃 2 张（首帧 + 尾帧）',
  },
  {
    re: /(wan[-_]?2|wan[-_]?video|wanx)/,
    max: 1,
    kinds: ['video'],
    family: 'Wan',
    note: 'Wan 视频按首帧 1 张算',
  },
  // SD 系本地模型（sd_turbo / sd15 / sdxl 的量化版与衍生版）不吃参考图，
  // 它们靠 ControlNet / IP-Adapter 另接，不是模型自身的槽位。
  {
    re: /(^|[-_/])(sd|sdxl|sd15|sd35|sd3)([-_]?(turbo|xl|lightning|hyper|1[._]5|3[._]?5?))?($|[-_.])/,
    max: 0,
    kinds: ['image'],
    family: 'SD 系',
    note: 'SD 系模型本身不吃参考图，锁脸要靠 ControlNet / IP-Adapter',
  },
]

// ---------------------------------------------------------------- ④ 家族默认
/**
 * 名字规则没命中时的保守值。按 kind 和通道给，不给 -1（那会让界面显示「未知」，
 * 但至少不会让用户以为能吃）。
 */
function familyDefault(kind, providerId) {
  const p = s(providerId).toLowerCase()
  if (kind === 'tts') {
    // 克隆类通道默认 1 段。
    if (/(sovits|cosyvoice|indextts|local-tts|fish|f5|openvoice|xtts|voxcpm|spark|step-?audio|clone)/.test(p)) {
      return { max: 1, note: '克隆通道用 1 段参考音频定音色', family: '克隆通道', verified: false }
    }
    // 剩下的不是「一定不吃」，而是「不知道」。说 0 是错的 —— voxcpm 这类
    // 云端克隆通道恰恰靠参考音频活着，报 0 会让人以为不用传。
    return { max: 1, note: '没登记过这条语音通道，按 1 段参考音频试', family: '通用语音', verified: false }
  }
  if (kind === 'video') {
    if (/comfyui/.test(p)) return { max: 2, note: '本地视频模型多数吃首帧 + 尾帧 2 张', family: '本地视频', verified: false }
    return { max: 1, note: '这条视频通道按 1 张参考图算（没登记具体型号）', family: '通用视频', verified: false }
  }
  // 生图：本地 ComfyUI 默认按「可能能吃」报 3，云端通用按 1。
  if (/comfyui/.test(p)) return { max: 3, note: '本地模型能吃几张看架构，按 3 张上限算', family: '本地 ComfyUI', verified: false }
  return { max: 1, note: '这条通道按 1 张参考图算（没登记具体型号）', family: '通用生图', verified: false }
}

// ---------------------------------------------------------------- 规范化

/** 模型名规范化：小写、`_`/空格 → `-`，去掉路径前缀和扩展名。 */
export function normalizeModelId(model) {
  let m = s(model).trim().toLowerCase()
  if (!m) return ''
  // 去掉路径（ComfyUI 的模型名可能带子目录）和扩展名
  m = m.replace(/^.*[/\\]/, '')
  m = m.replace(/\.(safetensors|ckpt|gguf|pt|pth|bin|onnx|yaml)$/, '')
  // `_` 和空格统一成 `-`；连续横线压成一个
  m = m.replace(/[_\s]+/g, '-').replace(/-{2,}/g, '-')
  return m
}

/** 从模型名里抽出「家族」关键词，用于给 UI 分组显示。 */
export function familyOfModel(model) {
  const n = normalizeModelId(model)
  if (!n) return ''
  for (const r of RULES) if (r.re.test(n)) return r.family || ''
  return ''
}

// ---------------------------------------------------------------- 主入口

/**
 * 查一个模型能吃几个参考图 / 几段参考音频。
 *
 * @param {object} o
 * @param {string} o.kind        'image' | 'video' | 'tts'
 * @param {string} o.providerId  通道 id（fallback 用）
 * @param {string} o.model       模型 id（判定主体）
 * @param {object} [o.overrides] 用户覆盖：{ 'kind|providerId|model': { max, note } }
 * @returns {{max:number, note:string, from:string, verified:boolean, why:string, family:string, source:string}}
 */
export function refCapOf({ kind, providerId, model, overrides } = {}) {
  const k = kind === 'video' || kind === 'tts' ? kind : 'image'
  const pid = s(providerId)
  const mid = s(model)
  const norm = normalizeModelId(mid)
  const out = (max, note, source, extra = {}) => ({
    max,
    note,
    from: extra.from || '',
    verified: extra.verified === true,
    why: extra.why || '',
    family: extra.family || '',
    source,
  })

  // ① 用户手动覆盖（他自己量过，说了算）
  const ov = overrides && typeof overrides === 'object' ? overrides : {}
  const ovKey = `${k}|${pid}|${mid}`
  const ovHit = ov[ovKey]
  if (ovHit && Number.isFinite(Number(ovHit.max))) {
    return out(Number(ovHit.max), s(ovHit.note) || '按你在设置里填的张数', 'user', {
      verified: true,
      why: '你在设置里手动指定',
    })
  }

  // ② 内置精确表
  if (norm) {
    const hit = KNOWN[norm] || KNOWN[mid.toLowerCase()]
    if (hit) {
      return out(hit.max, hit.note, 'known', {
        verified: true,
        why: '内置型号表',
        family: familyOfModel(mid),
      })
    }
  }

  // ③ 名字规则
  //
  // 匹配对象要分情况：生图/视频的家族信号在**模型名**里（qwen-image / seedance …），
  // 而语音通道的模型名往往是个音色 id（zh-CN-XiaoxiaoNeural），家族信号在**通道名**里
  // （edge / moss-voicegen / voxcpm）。所以语音要两个都试。
  //
  // **顺序是模型名先、通道名后**：模型名更具体，说「这个模型是什么」；
  // 通道名只说「这家是什么」。反过来的话，gpt-sovits 通道里放个 moss-voicegen
  // 模型会先命中 sovits 规则（1 段），把 MOSS「不吃参考音频」这个更准的答案盖掉。
  const hay = k === 'tts' ? [norm, normalizeModelId(pid)] : [norm]
  for (const h of hay.filter(Boolean)) {
    for (const r of RULES) {
      if (!r.re.test(h)) continue
      // kinds 省略 = 三类都算；写了就只对列出的类别生效。
      if (Array.isArray(r.kinds) && !r.kinds.includes(k)) continue
      return out(r.max, r.note, 'rule', {
        verified: false,
        why: `名字规则：${r.family || r.re.source}`,
        family: r.family || '',
      })
    }
  }

  // ④ 家族默认
  const d = familyDefault(k, pid)
  return out(d.max, d.note, 'default', {
    verified: d.verified === true,
    why: '没登记具体型号，按通道保守估计',
    family: d.family || '',
  })
}

/**
 * 给界面用的一句话：「最多 3 张参考图」/「不吃参考图」/「最多 16 张参考图」。
 * 措辞分三档：精确表（肯定）、名字规则（按家族）、通道默认（保守）。
 */
export function refCapLabel(cap) {
  const c = cap && typeof cap === 'object' ? cap : { max: 0 }
  const unit = c.unit || '张参考图'
  const n = Number(c.max)
  if (!Number.isFinite(n) || n < 0) return `${unit}：未知`
  if (n === 0) return `不吃${unit.replace(/^张/, '')}`
  // 名字规则/通道默认推断出来的，加个「约」字，别让它看着像官方承诺
  const soft = c.source === 'rule' || c.source === 'default'
  return `${soft ? '约 ' : ''}最多 ${n} ${unit}`
}

/**
 * 一次算出某个通道下**所有模型**的能力，给模型选择页一次性渲染。
 * 这就是「新模型加入后自动显示」那条路：不需要为新模型改任何代码，
 * 它只要出现在清单里，就会走到这里被算出来。
 *
 * @param {object} o
 * @param {string} o.kind
 * @param {string} o.providerId
 * @param {string[]} o.models
 * @param {object} [o.overrides]
 * @returns {Record<string, ReturnType<typeof refCapOf>>}
 */
export function refCapMap({ kind, providerId, models, overrides } = {}) {
  const map = {}
  for (const m of Array.isArray(models) ? models : []) {
    // 空字符串要保留：语音通道经常没有「模型」概念（voxcpm / gpt-sovits 按音色来），
    // 那时界面传空串进来问「这条通道能吃几段参考音频」，得给它一个键回。
    if (typeof m !== 'string') continue
    const id = s(m)
    map[id] = refCapOf({ kind, providerId, model: id, overrides })
  }
  return map
}

/** 这个模型吃不吃参考图（用于「连线超出上限」时的即时提示）。 */
export function canTakeRefs(cap) {
  return Number(cap?.max) > 0
}

export default { refCapOf, refCapMap, refCapLabel, normalizeModelId, familyOfModel, canTakeRefs, KIND_UNIT }
