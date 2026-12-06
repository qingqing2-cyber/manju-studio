 /**
 * 模型定位分类 —— 把每家供应商的模型按「它能干什么」打标签。
 *
 * 为什么需要：用户是按用途找模型的（「我要出一张图」），不是按供应商找的。
 * 现在界面上 30 多个通道平铺，谁出图、谁出视频、谁配音，全靠记。
 *
 * 定位只有五种，别再加：
 *   text   能聊天 / 写剧本 / 出大纲
 *   image  能出图
 *   video  能出视频
 *   tts    能配音
 *   edit   能剪片（给剪辑决策）
 *
 * 一家供应商可能同时有多种（火山方舟就同时有文本/生图/视频/语音），
 * 所以返回的是「某个 providerId 支持哪些定位」的集合。
 */

/** 每个 kind 天然对应哪些定位。kind 是各通道配置里的字段，最可靠。 */
const KIND_CAPS = {
  // 文本
  openai: ['text'],
  anthropic: ['text'],
  'openai-compat': ['text'],
  // 账号登录型文本通道（讯飞 Loomy / 字节 TRAE / MiniMax Code / Cline /
  // 商汤 Raccoon / WorkBuddy 两家）。它们不走 API key，但干的是聊天写剧本的活。
  // 不登记的话会被下面那条兜底警告点名 —— 那不叫发现问题，叫误报。
  account: ['text'],
  // 生图
  'openai-images': ['image'],
  dashscope: ['image'],
  'dashscope-mm': ['image'],
  comfyui: ['image'],
  'doubao-desktop-image': ['image'],
  'kling-image': ['image'],
  'dreamina-image': ['image'],
  'loomy-image': ['image'],
  // 2026-11-12 新增：异步任务型生图（腾讯 TokenHub 的 Hy-Image 那套）。
  // 不登记会被下面的兜底当成文本通道 —— 那就不只是误报，界面上会把它归错类。
  'async-image': ['image'],
  // 2026-12-03 补登记：这些 kind 一直在 config.json 里，只是没写进这张表，
  // 于是被兜底成文本 —— 总览里「文本 45 家」有 10 家是出图/出视频/配音的。
  // 表是权威事实，兜底只负责不再张冠李戴（见 capsOf 的 fallback）。
  'magpie-image': ['image'],
  'comyflash-image': ['image'],
  'nvidia-image': ['image'],
  'comfyui-cloud': ['image'],
  'qwen-desktop-image': ['image'],
  'doubao-canvas-image': ['image'],
  'dashscope-imageedit': ['image'],
  // 视频
  'siliconflow-video': ['video'],
  'zhipu-video': ['video'],
  'ark-video': ['video'],
  'doubao-desktop': ['video'],
  'kling-video': ['video'],
  'comfyui-video': ['video'],
  'comfyui-video-cloud': ['video'],
  framepack: ['video'],
  // 2026-11-12 新增：OpenAI 兼容的异步视频任务（xAI / 七牛 / 千帆 / 腾讯共用）
  'async-video': ['video'],
  'magpie-video': ['video'],
  'comyflash-video': ['video'],
  // 语音（kind 是 tts.js 里的真实值，别再按猜的写）
  'zhipu-tts': ['tts'],
  'openai-tts': ['tts'],
  'openai-speech': ['tts'],
  'minimax-tts': ['tts'],
  'dashscope-tts': ['tts'],
  edge: ['tts'],
  'doubao-speech': ['tts'],
  'gpt-sovits': ['tts'],
  'local-tts': ['tts'],
  // 2026-11-09 补：MOSS 只写进了 store.js 的 tts 块，这张表漏了它，
  // 结果它的 kind 推不出能力 → 被下面的兜底当成文本通道，
  // 界面上就出现「文本 26 家」里混着一个本地造音色的通道。
  'moss-voicegen': ['tts'],
  'cloud-tts': ['tts'],
  // 剪辑通道统一为「视觉模型」形态（看画面 + 排剪同一个模型），kind = vision
  vision: ['edit'],
}

/**
 * 不需要「一家多能」的手工补表。
 *
 * 一度想写 PROVIDER_EXTRA（比如 ark 同时能出图/出视频），但那是错的：
 * 每个类别（文本/生图/视频/语音）底下各有一份自己的 provider 条目，
 * 每份的 kind 本身就准确描述了它在这个类别里干什么
 * （ark 的文本条目 kind=openai，生图条目 kind=openai-images，视频条目 kind=ark-video）。
 * 按 providerId 全局加能力只会污染 —— 会让 llm 里的 zhipu 也被标成「能出图」。
 */

const CAP_LABEL = { text: '文本', image: '生图', video: '视频', tts: '语音', edit: '剪辑' }

export function capLabel(cap) {
  return CAP_LABEL[cap] || cap
}

/**
 * 某家供应商在某个类别里的 kind 能干什么。
 * @param {string} kind  这一份 provider 配置里的 kind
 */
export function capsOf(kind, fallback = '') {
  const caps = KIND_CAPS[kind]
  if (caps && caps.length) return [...caps]
  // 认不出来的 kind：按**它所在的那个区块**归类（image 区块的通道就是出图的），
  // 实在没有区块才退回文本。历史上这里写死 'text'，于是 magpie-image /
  // comyflash-video / cloud-tts 这些没登记的 kind 全被算进「文本 45 家」——
  // 总览里一半是生图视频语音，用户按这个数去找模型必然找错。
  // 调用方一直传着 fallback（见下面 groupByCapability），只是以前这个参数
  // 根本没接住。仍然打一条警告：新增 kind 忘了登记时日志里能看见。
  console.warn(`[capabilities] 未知 kind「${kind}」，已按「${fallback || 'text'}」处理；请在 KIND_CAPS 里补一行`)
  return [fallback || 'text']
}

/**
 * 把「四类通道 + 各自的 providers」扫一遍，产出
 *   { text: [{providerId, label, ...}], image: [...], ... }
 * 同一家在多类里出现是正常的（硅基流动既是文本也是生图）。
 */
export function groupByCapability(blocks) {
  const out = { text: [], image: [], video: [], tts: [], edit: [] }
  // 区块名 → 定位。它才是「这家属于哪一类」的权威事实，
  // kind 只是锦上添花（kind 认不出来时按区块走，别乱猜）。
  const BLOCK_CAP = { llm: 'text', image: 'image', video: 'video', tts: 'tts', edit: 'edit' }
  for (const [kind, block] of Object.entries(blocks)) {
    const providers = block?.providers ?? {}
    const fallback = BLOCK_CAP[kind] || 'text'
    for (const [id, p] of Object.entries(providers)) {
      const caps = capsOf(p.kind, fallback)
      for (const cap of caps) {
        if (!out[cap]) continue
        out[cap].push({
          kind,
          providerId: id,
          label: p.label,
          ready: Boolean(p.ready),
          offline: Boolean(p.offline),
          model: p.model ?? '',
          active: block?.active === id,
        })
      }
    }
  }
  return out
}
