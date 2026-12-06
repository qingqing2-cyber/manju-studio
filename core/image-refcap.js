/**
 * 生图通道的「参考图能力」表（2026-11-09）。
 *
 * 为什么单独一张表：以前这个信息散在 core/image.js 各个 provider 函数里，
 * 每个函数自己判断「我能不能吃图、能吃几张」，谁也没法回答
 * 「这一镜要喂 3 张，当前通道实际用上了几张」—— 于是就出现了
 * 「只吃 1 张的通道被塞了 3 张，2 张静默消失，界面一声不响」。
 *
 * 这张表只描述**通道真实能力**，不负责拼请求（那还是各 provider 自己干）。
 * 请求出错时两者可能不一致 —— 所以 image.js 里各分支的真实行为才是最终裁决，
 * 这里的值只用于「提前提示用户」。
 *
 * 字段：
 *   max          能吃几张参考图。0 = 完全不吃（纯文生图）
 *   from         参考图从哪个字段进（只用于写注释，不参与逻辑）
 *   note         给用户看的一句话，说明限制
 *   verified     是否实测过（false = 按文档推断，界面措辞要更保守）
 */

/** kind → 能力。kind 是 config 里 provider 的 kind 字段。 */
export const REF_IMAGE_CAPABILITY = {
  // ---- 云端 API ----
  // 硅基：`image` 字段，实测 data URI 可用。要 *-Edit 系列模型才真吃图。
  'openai-images': {
    max: 1,
    from: 'body.image',
    note: '这条通路只吃 1 张参考图（第一条会作为画面依据，其余的用不上）',
    verified: true,
  },
  // 方舟 Seedream：`image` 字段，同上。
  // 但注意 openai-images 是个大类，智谱 cogview 也走这里 ——
  // 所以实际能不能用要看**模型**，这里按最宽松写 1，具体的在 provider 上标 refModel。
  // 通义万相文生图（wanx）：/text2image 端点根本没有图片入参。
  dashscope: {
    max: 0,
    from: '',
    note: '通义万相这条是文生图端点，没有图片入参（要参考图得换图像编辑模型）',
    verified: true,
  },
  // 通义万相图像编辑（2026-11-09 换进来的）：/image2image/image-synthesis，
  // input.base_image_url 只收 1 张；不给参考图时 core/image.js 会退回 text2image。
  'dashscope-imageedit': {
    max: 1,
    from: 'input.base_image_url',
    note: '通义万相图像编辑只吃 1 张参考图',
    verified: true,
  },
  // 千问多模态（dashscope-mm）：content 里可以放 image 块。
  'dashscope-mm': {
    max: 1,
    from: 'content[].image',
    note: '这条通路只吃 1 张参考图',
    verified: true,
  },
  // Loomy / 混元图像 3.5：`image` 字段，2026-11-09 三实验实测确认。
  'loomy-image': {
    max: 1,
    from: 'body.image',
    note: '这条通路只吃 1 张参考图',
    verified: true,
  },
  // 豆包桌面版：CLI 的 --ref 可重复，底层一次塞多个文件进上传框。
  // 实测依据是 dsh-doubao-painter 的 paint.mjs / bridge.mjs 源码，不是猜的。
  'doubao-desktop-image': {
    max: 3,
    from: 'refImages[]',
    note: '豆包输入框塞不下太多，最多 3 张',
    verified: true,
  },
  // 2026-11-27 新增：豆包「工作区画布」通道（纯 HTTP，不开桌面 CLI）。
  // 实测依据：_wk/diag-doubao-canvas2.mjs 用一张 .faceref-shot-CH65.png 当素材拖进画布，
  // 出图 1536×2730，人物就是参考图里那个人 —— 参考图确实生效。
  //
  // 2026-11-28 修正：原来按 1 报（理由写的是「多张没逐个验证」），结果是双人镜头里
  // 第二个角色起完全没有参考图 —— C01-S22（老张 + 沈月）实测把沈月画成了男孩。
  // 依据：submitCanvasImage 的 ref_images 本身就是数组（core/doubao-canvas.js 里
  // `ref_images: (refs||[]).map(...)`），画布一次能拖多张素材；按 3 报，
  // 与豆包桌面版一致（也是「每个角色 1 张」的上限）。
  // 注意：同一会话里连续调用时画布传图有竞态，第二次以后 meta.refs 可能返回 0 ——
  // 那是 ensureCanvas 复用会话导致的，与张数上限无关，单次调用不受影响。
  'doubao-canvas-image': {
    max: 3,
    from: 'operation.ref_images',
    note: '画布通道能吃多张参考图（ref_images 是数组）',
    verified: true,
  },
  // 2026-11-24 新增：可灵（官方 CLI）。image_to_image 声明 image_1..image_10，
  // 所以按 10 张报；实际吃几张还要看选的模型（who_am_i 的 slots 声明）。
  'kling-image': {
    max: 10,
    from: 'image_1..image_10',
    note: '可灵 image_to_image 声明最多 10 张参考图（具体看所选模型）',
    verified: true,
  },
  // 即梦 Dreamina：当前这条通道只做文生图（dv.mjs 的 gen 走首页输入框），不吃参考图。
  'dreamina-image': {
    max: 0,
    from: '',
    note: '即梦通道当前只支持文生图，参考图会被忽略',
    verified: true,
  },
  // ---- 本地 ComfyUI ----
  // 具体能几张取决于**模型架构**（Qwen-Edit 三槽 / SDXL 零槽），
  // 所以这里写 3（上限），真正的裁决在 image.js 的 archCapabilities。
  comfyui: {
    max: 3,
    from: 'image1/2/3',
    note: '能吃几张看模型：参考改图类最多 3 张，SDXL 那批一张都不吃',
    verified: true,
  },
  // 2026-11-12 新增：异步任务型生图（腾讯 TokenHub）。
  // 请求体里的 image 字段收 1 张；混元自研的图生图能吃，别的转售模型不一定认。
  'async-image': {
    max: 1,
    from: 'body.image',
    note: '这条通路只吃 1 张参考图（而且只有图生图模型会真读它）',
    verified: false,
  },
}

/**
 * provider 级覆盖：同一个 kind 下不同厂商能力不一样时用它。
 * 典型是 'openai-images' —— 硅基/方舟能带 1 张，智谱 CogView/GLM-Image 却连
 * image 字段都不解析（2026-11-09 三实验确认：塞垃圾仍 200、喂真图出无关画面）。
 */
export const REF_PROVIDER_OVERRIDE = {
  zhipu: {
    max: 0,
    from: '',
    note: '智谱这条是纯文生图，请求里的参考图会被直接忽略',
    verified: true,
  },
}

/** 拿某个通道的能力；没登记的按「不吃参考图」处理（保守，宁可提示也不静默）。
 *  providerId 优先于 kind —— 同一 kind 下厂商能力不同时以厂商为准。 */
export function refCapabilityOf(kind, providerId = null) {
  if (providerId && REF_PROVIDER_OVERRIDE[providerId]) return REF_PROVIDER_OVERRIDE[providerId]
  return REF_IMAGE_CAPABILITY[kind] || { max: 0, from: '', note: '这条通路的参考图能力没登记', verified: false }
}

/**
 * 这一镜喂了 N 张参考图，当前通道实际能用上几张？返回给用户看的提示（没问题就返回空数组）。
 *
 * @param {object} o
 * @param {string} o.kind       通道 kind
 * @param {number} o.given      实际装了几张
 * @param {number} [o.roles]    这一镜一共几个角色（用于「第二个角色没有参考图」这种提示）
 * @param {boolean} [o.archEdit] 本地 ComfyUI 专用：当前模型有没有 edit 能力
 * @param {string}  [o.providerId] 通道 id；用于同 kind 下按厂商覆盖（如智谱）
 */
export function refImageWarnings({ kind, given, roles = 0, archEdit = null, providerId = null }) {
  const cap = refCapabilityOf(kind, providerId)
  const out = []

  // 本地 ComfyUI 的真实上限要看模型架构，不能只看 kind
  if (kind === 'comfyui' && archEdit === false) {
    if (given > 0) out.push('当前本地模型不吃参考图（SDXL / SD3.5 / Anima 这类没有图片输入口），这张按纯文字描述出图')
    return out
  }
  const max = kind === 'comfyui' && archEdit === true ? 3 : cap.max

  if (given === 0) return out
  if (max === 0) {
    out.push(`${cap.note}。这张按纯文字描述出图，人物一致性会弱一些`)
    return out
  }
  if (given > max) {
    // 多角色镜头的提示更有信息量（它说的是「谁是那个对不上的」），
    // 所以两者都成立时只报多角色那条，别让用户读两句意思相近的话。
    if (!(roles > max && max > 0)) {
      out.push(`这条通路只吃 ${max} 张参考图，给了 ${given} 张 —— 多出来的 ${given - max} 张没用上`)
    }
  }
  // 多角色镜头最坑：单图通道下只有第一个角色有参考图，后面的完全没有
  if (roles > max && max > 0) {
    out.push(`这一镜有 ${roles} 个角色，但这条通路只吃 ${max} 张参考图 —— 第 ${max + 1} 个起没有参考，长相可能对不上`)
  }
  return out
}
