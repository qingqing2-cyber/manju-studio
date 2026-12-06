/**
 * 漫剧工坊 —— 文本模型 provider 目录
 *
 * 绝大多数国产/国际厂商都提供 OpenAI 兼容端点，所以 kind 只有两种：
 *   openai     OpenAI Chat Completions 协议（含所有兼容厂商）
 *   anthropic  Anthropic Messages 协议（Claude 官方，字段不一样）
 *
 * models 是「常见型号」下拉建议，用户可以自己填任意型号（界面上可编辑）。
 * 挑型原则：优先长上下文 / 中文写作强的——这个软件主要用来读小说、拆章、写剧本。
 *
 * 维护提示：厂商改名很勤（月之暗面把 moonshot-v1-* 整批换成了 kimi-k2.x）。
 * 带 key 的通道在设置里点「刷新模型清单」会实时调 /models，拿到的清单优先于这里。
 */

export const LLM_PROVIDERS = {
  deepseek: {
    label: 'DeepSeek 深度求索',
    baseUrl: 'https://api.deepseek.com/v1',
    kind: 'openai',
    model: 'deepseek-chat',
    // 四个都实测 200（/v1/models 只列后两个，但前两个仍在服务）
    models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro', 'deepseek-flash'],
    note: '中文写作强、便宜。写剧本/拆镜头首选。',
    needsKey: true,
    docs: 'https://platform.deepseek.com/api_keys',
  },

  qwen: {
    label: '通义千问 DashScope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    kind: 'openai',
    model: 'qwen-plus',
    models: [
      // 2026-12-04 GET /compatible-mode/v1/models 实拉 193 个（含第三方聚合前缀与
      // qwen1.5/2-7b 这类 2024 老模型），这里只挑当前主力；老模型在「模型管理」里
      // 点「获取模型」能拉到，需要时手动勾回来。
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.8-27b',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.7-flash',
      'qwen3.6-plus',
      'qwen3.6-flash',
      'qwen3.5-plus',
      'qwen3.5-flash',
      'qwen3-coder-flash',
      'qwen3-vl-plus',
      'qwen-flash',
      'qwen-deep-research',
      'qwen-max',
      'qwen-max-longcontext',
      'qwen-plus',
      'qwen-turbo',
      'qwen-long', // 千万字级上下文，整本小说喂进去最省事
      'qwen2.5-72b-instruct',
      // 视觉型号：百炼上的 Qwen-VL 系列，**实测**要单独开通，但模型名是真实存在的。
      // 没配 key 时会在剪辑通道里显示「未配置」，填上 key 就能用。
      'qwen-vl-max-latest',
      'qwen2.5-vl-72b-instruct',
      // 聚合进来的第三方主力（同一个 key 直接能调）
      'kimi-k3',
      'kimi-k2.6',
      'glm-5.3',
      'deepseek-v4-pro',
      'deepseek-v4.1-flash',
      'MiniMax-M3',
    ],
    note: '阿里云百炼。qwen-long 上下文极长，适合直接丢整本小说。',
    needsKey: true,
    docs: 'https://bailian.console.aliyun.com/?apiKey=1',
  },

  zhipu: {
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    kind: 'openai',
    model: 'glm-4.6',
    // GET /api/paas/v4/models 实拉（13 个，2026-12-04 核对）
    models: [
      'glm-5.4',
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.3-flashx',
      'glm-5.3-flashx-legal',
      'glm-5.2',
      'glm-5.1',
      'glm-5',
      'glm-5-turbo',
      'glm-4.7',
      'glm-4.6',
      'glm-4.5',
      'glm-4.5-air',
      // 视觉型号：GET /models 不列它们，但**实测全部可用**（2026-11-05 逐个发图验证）。
      // glm-4v 能准确读出画面里的「浦口乡」路牌文字。
      'glm-4v',
      'glm-4v-plus',
      'glm-4v-flash',
      'glm-4.1v-thinking-flash',
    ],
    note: 'glm-5.3-flash 免费额度大，适合先试跑；写长文用 glm-5.3。看图用 glm-4v 系列（剪辑审片）。',
    needsKey: true,
    docs: 'https://bigmodel.cn/usercenter/apikeys',
  },

  moonshot: {
    label: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    kind: 'openai',
    model: 'kimi-k2.6',
    // GET /v1/models 实拉（5 个，2026-12-04 核对）
    models: ['kimi-k3.1-pro', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6'],
    note: '长上下文，适合一次喂完整剧本。注意：这个账号每分钟只能发 3 次，批量出章节卡会很慢。',
    // kimi-k2.x 只接受 temperature=1，传别的直接 400
    fixedTemperature: 1,
    // 实测这个账号 org max RPM = 3（免费/低档配额），发快了直接 429。
    // 写在这里，core/http.js 会按它自己排队，不去撞墙。
    rpmLimit: 3,
    needsKey: true,
    docs: 'https://platform.moonshot.cn/console/api-keys',
  },

  ark: {
    label: '火山方舟 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    kind: 'openai',
    model: 'doubao-seed-evolving',
    models: [
      // seed-evolving 系列只认 /responses 端点（chat/completions 会 404），
      // 靠下面的 responsesPattern 自动分流，界面上不用区分。
      'doubao-seed-evolving',
      // seed-evolving 实测**能看图**（2026-11-05 发三帧拼图，它准确说出
      // 「白色轿车从无到驶入近景、再驶远」）。所以它同时是文本模型和视觉模型，
      // 剪辑通道可以直接选它，不需要另开接入点。
      // 下面这批是 2026-12-04 GET /api/v3/models 实拉到的 chat 型号（共 30 个，
      // 去掉 3D 生成类 doubao-seed3d / hitem3d / hyper3d 与 doubao-seed-translation）。
      'doubao-seed-2-1-pro-260915',
      'doubao-seed-2-1-lite-260915',
      'doubao-seed-2-1-turbo-260628',
      'doubao-seed-2-0-pro-260215',
      'doubao-seed-2-0-lite-260428',
      'doubao-seed-2-0-mini-260428',
      'doubao-seed-character-260628',
      'doubao-smart-router-250928',
      'deepseek-v4-pro-ga-260813',
      'deepseek-v4-flash-ga-260731',
      'deepseek-v4-1-flash-261017',
      'glm-5-4-261123',
      'glm-5-3-flash-260828',
      'glm-5-2-260617',
      'kimi-k3-1-pro-261024',
      'qwen3-32b-20250429',
    ],
    responsesPattern: '^doubao-seed-evolving',
    note: '字节。型号要填你在方舟上开通的接入点或模型名；seed-evolving 走 /responses 端点，已自动处理。',
    needsKey: true,
    docs: 'https://console.volcengine.com/ark',
  },

  siliconflow: {
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    kind: 'openai',
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    models: [
      // 2026-12-04 GET /v1/models 实拉 93 个（去掉 embedding/rerank/image/video 后
      // 63 个 chat），这里收录主力；LoRA/ 前缀的微调版与 Kolors（生图）不收。
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'deepseek-ai/DeepSeek-V4-Pro',
      'deepseek-ai/DeepSeek-V4-Flash',
      'deepseek-ai/DeepSeek-V3.2',
      'deepseek-ai/DeepSeek-V3.1-Terminus',
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Pro/deepseek-ai/DeepSeek-V3.2',
      'zai-org/GLM-5.3',
      'zai-org/GLM-5.3-Flash',
      'zai-org/GLM-5.2',
      'zai-org/GLM-4.5-Air',
      'moonshotai/Kimi-K2.7-Code',
      'Pro/moonshotai/Kimi-K2.6',
      'MiniMaxAI/MiniMax-H3',
      'tencent/Hy4-preview',
      'meituan-longcat/LongCat-2.0',
      'inclusionAI/Ling-flash-2.0',
      'ByteDance-Seed/Seed-OSS-36B-Instruct',
      'XingChenAGI/Xing4.1-Preview',
      'XingChenAGI/Xing4.0-29B',
      'Qwen/Qwen3.8-27B',
      'Qwen/Qwen3.6-35B-A3B',
      'Qwen/Qwen3.6-27B',
      'Qwen/Qwen3.5-35B-A3B',
      'Qwen/Qwen3.5-27B',
      'Qwen/Qwen3.5-9B',
      'Qwen/Qwen3-32B',
      'Qwen/Qwen3-30B-A3B-Instruct-2507',
      'Qwen/Qwen3-14B',
      'Qwen/Qwen3-Coder-30B-A3B-Instruct',
      'Qwen/Qwen3-VL-32B-Instruct',
      'Qwen/Qwen3-VL-32B-Thinking',
      'Qwen/Qwen3-VL-30B-A3B-Instruct',
      'Qwen/Qwen3-VL-8B-Instruct',
      'Qwen/Qwen3-Omni-30B-A3B-Instruct',
      'Qwen/Qwen3-Omni-30B-A3B-Thinking',
      'Qwen/Qwen2.5-72B-Instruct-128K',
      'Qwen/Qwen2.5-72B-Instruct',
      'Qwen/Qwen2.5-32B-Instruct',
      'Qwen/Qwen2.5-14B-Instruct',
    ],
    note: '一个 key 打通很多开源模型，性价比高。',
    needsKey: true,
    docs: 'https://cloud.siliconflow.cn/account/ak',
  },

  baichuan: {
    label: '百川智能',
    baseUrl: 'https://api.baichuan-ai.com/v1',
    kind: 'openai',
    model: 'Baichuan4',
    models: ['Baichuan4', 'Baichuan4-Air', 'Baichuan4-Turbo', 'Baichuan3-Turbo', 'Baichuan3-Turbo-128k'],
    note: '中文创作向。',
    needsKey: true,
    docs: 'https://platform.baichuan-ai.com/console/apikey',
  },

  minimax: {
    label: 'MiniMax',
    baseUrl: 'https://api.minimax.chat/v1',
    kind: 'openai',
    model: 'MiniMax-M2.7',
    // 2026-12-04 GET /v1/models 实拉 10 个，全部收录
    models: [
      'MiniMax-M4',
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2',
      'MiniMax-Text-01',
      'MiniMax-M1',
    ],
    note: '同一家也做视频/语音，将来可以一个 key 打通。',
    needsKey: true,
    docs: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  },

  stepfun: {
    label: '阶跃星辰 StepFun',
    baseUrl: 'https://api.stepfun.com/v1',
    kind: 'openai',
    model: 'step-3.5-flash',
    // 2026-12-04 GET /v1/models 实拉，chat 8 个全部收录
    models: [
      'step-5',
      'step-5-preview',
      'step-3.7-flash',
      'step-3.5-flash',
      'step-3.5-flash-2603',
      'step-1o-turbo-vision',
      'step-gui',
      'step-router-v1',
    ],
    note: '多模态方向，长上下文便宜。',
    needsKey: true,
    docs: 'https://platform.stepfun.com/interface-key',
  },

  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    kind: 'openai',
    model: 'gpt-4o-mini',
    // 2026-12 目录：gpt-5.4 / 5.3-codex / 5.2 / 5.1 / 5 五条主线 + 4.x 老线 + o 系推理 + 开源 gpt-oss
    models: [
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5.4-pro',
      'gpt-5.3-codex',
      'gpt-5.2',
      'gpt-5.2-pro',
      'gpt-5.2-codex',
      'gpt-5.1',
      'gpt-5.1-codex',
      'gpt-5.1-codex-mini',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-nano',
      'gpt-5-pro',
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
      'gpt-4o',
      'gpt-4o-mini',
      'o3',
      'o3-pro',
      'o4-mini',
      'gpt-oss-120b',
      'gpt-oss-20b',
    ],
    note: '需要能直连 api.openai.com。',
    needsKey: true,
    docs: 'https://platform.openai.com/api-keys',
  },

  anthropic: {
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    kind: 'anthropic',
    model: 'claude-sonnet-4-5',
    // 这家 /v1/models 常常直接 403（key 被上游限流或没开 list 权限），
    // 所以清单按官方目录写死，不指望「获取模型」能拉回来。
    // 2026-12 目录：fable / opus / sonnet / haiku 四条线
    models: [
      'claude-opus-5.5',
      'claude-opus-5',
      'claude-opus-4.8',
      'claude-opus-4.7',
      'claude-opus-4.6',
      'claude-opus-4.5',
      'claude-opus-4.1',
      'claude-sonnet-5.5',
      'claude-sonnet-5',
      'claude-sonnet-4.6',
      'claude-sonnet-4.5',
      'claude-sonnet-4-5',
      'claude-haiku-5.5',
      'claude-haiku-4.5',
      'claude-fable-5.2',
      'claude-fable-5.1',
      'claude-fable-5',
    ],
    note: '走 Messages 协议（不是 OpenAI 兼容），长文写作很强。清单是写死的官方目录，拉取接口常年 403 属正常。',
    needsKey: true,
    docs: 'https://console.anthropic.com/settings/keys',
  },

  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    kind: 'openai',
    model: 'gemini-2.5-flash',
    // 2026-12 目录：gemini-4 四款代号 + 3.x flash 全线 + 2.5 老线 + gemma 开源
    models: [
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-pro-preview',
      'gemini-3.1-flash-lite',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemma-4-31b-it',
      'gemma-4-26b-a4b-it',
      'gemma-3-27b-it',
    ],
    note: '走 Google 的 OpenAI 兼容端点。国内需要代理。',
    needsKey: true,
    docs: 'https://aistudio.google.com/apikey',
  },

  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    kind: 'openai',
    model: 'deepseek/deepseek-chat',
    models: [
      // 先放 :free —— 2026-12 实测这批是 pricing 为 0 的真免费模型
      'recursive/flint-v1.1:free',
      '~recursive/flint-latest:free',
      'scaledown/toolcall:free',
      'baidu/ernie-5.5-flash-preview:free',
      'liquid/lfm-3-1.7b:free',
      'particle-ai/particle-1:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      // 付费主力：各家的旗舰/性价比款各留一两个，别把 400 多个全塞进来
      'deepseek/deepseek-chat',
      'deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v3.2',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-haiku-4.5',
      'openai/gpt-6.2-sol',
      'openai/gpt-5.4',
      'openai/gpt-5.1-codex',
      'openai/gpt-4o',
      'google/gemini-4-neon',
      'google/gemini-3.8-flash',
      'google/gemini-2.5-pro',
      'z-ai/glm-5.4',
      'z-ai/glm-5.3-flashx',
      'z-ai/glm-4.6',
      'qwen/qwen3.8-max',
      'qwen/qwen3.8-flash',
      'x-ai/grok-4.7',
      'x-ai/grok-4.5',
      'moonshotai/kimi-k3.1-pro',
      'moonshotai/kimi-k2.6',
      'minimax/minimax-m4',
      'meta-llama/llama-4.3-70b-instruct',
      'mistralai/mistral-large-3',
    ],
    note: '一个 key 转发几百个模型。带 :free 后缀的 12 个是免费的。key 可以从 Our Free Model 自动读，不用手填。',
    needsKey: true,
    // 这家可以从 Our Free Model 的聚合配置里自动取 key
    keyFrom: 'Our Free Model',
    // /models 是公开接口，没 key 也能列清单看有哪些免费的
    publicModels: true,
    docs: 'https://openrouter.ai/keys',
  },

  // ===== 2026-11-12 新增四家（用户要求「全都接入」）=====
  // 四家都提供 OpenAI 兼容的 /chat/completions，所以 kind 一律 openai，不用新协议。
  // 型号清单按各家官方目录 2026-11 核对；带视觉的型号同时会出现在剪辑通道里
  // （core/vision.js 的 KNOWN_VISION 已补对应特征词）。

  xai: {
    label: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1',
    kind: 'openai',
    model: 'grok-4.6',
    // 官方目录里这 8 个语言模型的模态都是 text + image ——
    // 也就是说它们同时能当文本模型和剪辑通道的视觉模型，不用另开接入点。
    models: [
      'grok-4.20-0309-non-reasoning',
      'grok-4.20-0309-reasoning',
      'grok-4.20-multi-agent-0309',
      'grok-4.3',
      'grok-4.5',
      'grok-4.6',
      'grok-4.7',
      'grok-build-0.1',
    ],
    note: '全部型号都能看图（剪辑通道可直接选）。生图/视频是同系列的 Imagine 模型，在各自通道里填。',
    needsKey: true,
    docs: 'https://docs.x.ai/developers/models',
  },

  qnaigc: {
    label: '七牛云 AI 大模型广场',
    baseUrl: 'https://api.qnaigc.com/v1',
    kind: 'openai',
    model: 'deepseek-v3',
    // 聚合平台：一个 key 转发 Gemini / GPT / Claude / DeepSeek / 豆包 / 千问 / Kimi。
    // 同时兼容 Anthropic Messages 格式（要换协议就把 kind 改成 anthropic）。
    models: [
      'gemini-3.1-pro-preview',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'openai/gpt-5',
      'openai/gpt-5.2',
      'openai/gpt-5.2-codex',
      'claude-4.5-sonnet',
      'claude-4.6-opus',
      'deepseek-v3',
      'deepseek/deepseek-v3.2-251201',
      'doubao-seed-1.6',
      'qwen3-max-2026-01-23',
      'moonshotai/kimi-k2.5',
    ],
    note: '聚合转售（OpenAI + Anthropic 双格式）。点「刷新模型清单」会实时拉 /v1/models 拿全量。',
    needsKey: true,
    docs: 'https://apidocs.qnaigc.com/397274067e0',
  },

  qianfan: {
    label: '百度千帆 ERNIE',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    kind: 'openai',
    model: 'ernie-5.0',
    // 推理服务 API V2「完全兼容 OpenAI 标准（含身份认证、接口协议）」。
    // Key 形如 bce-v3/ALTAK-.../...，直接当 Bearer 用。
    models: [
      'ernie-5.0',
      'ernie-5.5-flash-preview',
      'ERNIE-X1-32K',
      'ERNIE-4.5-Turbo-128K',
      'ERNIE-4.5-8K-Preview',
      // 视觉型号：能看图的 ERNIE-VL 系列（剪辑通道用）
      'ernie-4.5-vl-28b-a3b',
      'ernie-4.5-turbo-vl',
    ],
    note: 'ernie-5.0 是原生全模态（119k 上下文），可直接当视觉模型用。Key 在千帆控制台「安全认证 → API Key」创建。',
    needsKey: true,
    docs: 'https://cloud.baidu.com/doc/qianfan/s/qmh4sv5vi',
  },

  hunyuan: {
    label: '腾讯混元 Hy（TokenHub）',
    baseUrl: 'https://tokenhub.tencentcloudmaas.com/v1',
    kind: 'openai',
    model: 'hy4',
    // TokenHub 是腾讯云的新模型托管平台，混元原平台已不再新增模型、逐步迁移过来。
    // 这里放混元自研 + 能在它上面直接调到的识图型号。
    models: [
      'hy4',
      'hy4-preview',
      'hy3',
      'hy-mt2-pro',
      'hy-mt2-plus',
      'hy-mt2-lite',
      'hunyuan-role-latest',
      'hy-role',
      'hunyuan-a13b',
      'hunyuan-translation',
      // 视觉型号：图片 / 视频理解（剪辑通道用）
      'hunyuan-vision-1.5-instruct',
      'hunyuan-t1-vision-20250916',
      'hunyuan-turbos-vision-video',
    ],
    note: 'hy4 上下文 1M、自带图片理解。生图/生视频是同平台的 Hy-Image / Hy-Video，请在各自通道填 Key。',
    needsKey: true,
    docs: 'https://cloud.tencent.com/document/product/1823/130051',
  },

  // ===== 账号登录型免费渠道（不填 key，凭据来自 Our Free Model，支持多账号轮换）=====
  // kind='account'：走 core/account-channels.js，不是普通 OpenAI 兼容通道
  'loomy-acct': {
    label: 'Loomy（讯飞 · 账号）',
    kind: 'account',
    accountChannel: 'loomy',
    baseUrl: '',
    apiKey: '',
    model: 'spark-x2.6',
    models: [
      'spark-x2.6',
      'DeepSeek-V4.1-Flash',
      'deepseek-v4-flash-0731',
      'GLM-5.3-Flash',
      'qwen3.8-flash',
      'MiniMax-M3',
      'Kimi-k2.6',
      'qwen-3.8-max',
      'mimo-v2.5',
      'auto',
    ],
    note: '走 Loomy 账号登录态，不用填 key。多个账号会自动轮换，额度用完自动换下一个。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://loomy.xunfei.cn',
  },

  'trae-acct': {
    label: 'TRAE（字节 · 账号）',
    kind: 'account',
    accountChannel: 'trae',
    baseUrl: '',
    apiKey: '',
    model: 'deepseek-v4.1-flash',
    // 上游批量接口（batch_get_detail_param）实际给的 35 个；这里只是拉不到时的兜底，
    // 正常走 core/account-channels.js 的 traeModels() 现拉现用。
    models: [
      'Doubao-Seed-Code',
      'Doubao-Seed-2.0-Code',
      'glm-5.1',
      'glm-5v-turbo',
      'glm-5',
      'DeepSeek-V4-Flash',
      'DeepSeek-V4-Pro',
      'kimi-k2.6',
      'kimi-k2.5',
      'minimax-m2.7',
      'qwen-3.6-plus',
      'qwen-3.5',
      'Doubao-Seed-2.1-Turbo',
      'Doubao-Seed-2.1-Pro',
      'Doubao-Seed-Evolving',
      'glm-5.3-flash',
      'glm-5.3-flashx',
      'glm-5.3',
      'deepseek-v4.1-flash',
      'DeepSeek-V4-Pro-Official',
      'kimi-k3.1-pro',
      'kimi-k3',
      'mimo-v2.6-flash',
      'mimo-v2.6-pro',
      'minimax-m3.1-flash',
      'minimax-m3',
      'step-5-preview',
      'qwen3.8-flash',
      'qwen3.8-max',
      'deepseek-V3',
      'doubao-2.0-mini',
      'deepseek-V3.1',
      'code-review-judge',
      'glm-4.7',
      'multimodal_image_kimi-k2.5',
    ],
    note: '走 TRAE 账号登录态（SSE 流），不用填 key。多账号自动轮换。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://www.trae.cn',
  },

  'minimax-acct': {
    label: 'MiniMax Code（账号）',
    kind: 'account',
    accountChannel: 'minimax',
    baseUrl: '',
    apiKey: '',
    model: 'MiniMax-M2.7',
    models: ['MiniMax-M2.7', 'MiniMax-M3.1-Flash-Preview'],
    note: '走 MiniMax Code 账号登录态（Anthropic 形状），不用填 key。多账号自动轮换。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://agent.minimax.cn',
  },

  'cline-acct': {
    label: 'Cline（cline.bot · 账号）',
    kind: 'account',
    accountChannel: 'cline',
    baseUrl: '',
    apiKey: '',
    model: 'nvidia/nemotron-3.5-lightning:free',
    // 免费模型（:free 后缀 + cline-free/ 前缀，2026-11-07 实测 16 个）；正常走实时拉取，这里只是兜底
    models: [
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'cohere/north-mini-code:free',
      'dots-studio/dots-3-note-preview:free',
      'liquid/lfm-2.5-2.6b:free',
      'liquid/lfm-3-1.7b:free',
      'recursive/flint-v1.0:free',
      'xingchen-agi/xing4.0-29b-a4b:free',
      'cline-free/nemotron-3.5-super-vl',
      'cline-free/solar-mini4',
      'reflection/beam-free',
      'nvidia/nemotron-3.5-lightning-free',
    ],
    note: '免费模型多；实测 reasoning_effort:none 能真关思考。没有生图/生视频/配音端点。',
  },

  'raccoon-acct': {
    label: 'Raccoon（商汤 · 账号）',
    kind: 'account',
    accountChannel: 'raccoon',
    baseUrl: '',
    apiKey: '',
    model: 'sn-sensenova-6-8-flash',
    // 上游目录（Raccoon Work 客户端同款）：前两个是免费额度模型，其余按倍率计费
    models: [
      'sn-sensenova-6-8-flash',
      'sn-sensenova-6-8-flash-lite',
      'sn-glm-5-3',
      'sn-kimi-k3',
      'sn-glm-5-3-flash',
      'sn-deepseek-v4-1-flash',
    ],
    note: '走 Raccoon 账号登录态，不用填 key。多账号自动轮换。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://www.sensetime.com',
  },

  'workbuddy-acct': {
    label: 'WorkBuddy（国内版 · 账号）',
    kind: 'account',
    accountChannel: 'workbuddy',
    baseUrl: '',
    apiKey: '',
    model: 'hy4free',
    models: [
      'hy4free',
      'hy4std',
      'hy3',
      'hy3-x',
      'deepseek-v4.1-flash',
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.2',
      'space-bunny',
      'minimax-m3.1-flash',
      'minimax-m2.7',
      'kimi-k3.1-pro',
      'kimi-k3-1',
      'kimi-k2.8-preview',
      'deepseek-v4-pro',
      'step-5-preview',
      'mimo-v2.6-pro',
    ],
    note: '走 WorkBuddy 国内版账号登录态，不用填 key。只有聊天模型；额度是赠送包，有到期日，用完不会自动补。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://www.codebuddy.cn',
  },

  'workbuddy-global-acct': {
    label: 'WorkBuddy（国际版 · 账号）',
    kind: 'account',
    accountChannel: 'workbuddy-global',
    baseUrl: '',
    apiKey: '',
    model: 'deepseek-v4.1-flash-sg',
    models: [
      'default-model',
      'max-model',
      'hy4free',
      'hy4std',
      'hy3',
      'deepseek-v4.1-flash-sg',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'grok-4.7',
      'gemini-3.8-flash',
      'glm-5.3',
      'glm-5.3-flash',
      'kimi-k3.1-pro',
      'kimi-k3.1-pro-highspeed',
      'kimi-k3',
      'minimax-m3.1-flash',
    ],
    note: '走 WorkBuddy 国际版账号登录态，不用填 key。模型最多（含 GPT / Gemini / Grok 系列）。',
    needsKey: false,
    keyMode: 'account',
    docs: 'https://www.workbuddy.ai',
  },



  'opencode-go': {
    label: 'OpenCode Go（免费额度）',
    baseUrl: 'https://opencode.ai/inference/v1',
    kind: 'openai',
    model: 'deepseek-v4.1-flash-free',
    // 2026-12-04 GET /inference/v1/models 实拉 42 个，去掉 voyage-*（向量）、
    // gpt-transcribe（语音）、gemini-nano-banana-*（生图）后剩 27 个 chat，全部收录。
    models: [
      'deepseek-v4.1-flash-free',
      'glm-5.3-flash-free',
      'mimo-v2.6-flash-free',
      'flint-40b-free',
      'nemotron-3.5-lightning-free',
      'nemotron-3.5-super-vl-free',
      'pulse-alpha-free',
      'hy4-flash-free',
      'iceman-free',
      'jev-1.13-free',
      'jev-1.14',
      'seaglass-alpha-free',
      'big-pickle',
      'claude-fable-5-2',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gemini-decision-1',
      'gemini-omni-1.2-flash',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-luna-decision',
      'gpt-live-1.1',
      'kimi-k3.1-pro',
      'muse-ember-1.0',
    ],
    note: '免费模型多（注意模型名带 -free 后缀）。实测当前账号免费额度已用完，会回 FreeUsageLimitError。key 从 Our Free Model 自动读。',
    needsKey: true,
    keyFrom: 'Our Free Model',
    docs: 'https://opencode.ai/go',
  },
  

  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    kind: 'openai',
    model: 'llama-3.3-70b-versatile',
    models: [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'qwen/qwen3-32b',
      'openai/gpt-oss-120b',
      'moonshotai/kimi-k2-instruct',
    ],
    note: '推理极快，适合反复重写镜头。',
    needsKey: true,
    docs: 'https://console.groq.com/keys',
  },

  edge0: {
    label: 'Edge0-35B（本地 CPU）',
    baseUrl: 'http://127.0.0.1:18001/v1',
    kind: 'openai',
    model: 'edge0_35b',
    models: ['edge0_35b'],
    note: '本地 Edge0-35B，CPU 推理，约 5–7 tok/s。先到「设置 → 开发者 → 本地服务」填好安装目录并启动 Edge0，不需要 key。纯文本模型，不能识图。',
    needsKey: false,
    docs: '',
  },

  ollama: {
    label: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    kind: 'openai',
    model: 'qwen2.5:7b',
    // 本机实际 pull 过的三个排前面；后面是常见可选款，pull 了才选得动
    models: [
      'qwen2.5:7b',
      'qwen2.5:3b',
      'qwen2.5vl:3b',
      'qwen2.5:14b',
      'qwen3:14b',
      'llama3.1:8b',
      'deepseek-r1:14b',
      'deepseek-r1:32b',
    ],
    note: '完全本地、不要 key。清单是本机已 pull 的 + 常见款，别的要先 ollama pull。没跑就点下面的「启动 Ollama」，约 3-10 秒。',
    needsKey: false,
    docs: 'https://ollama.com',
  },

  lmstudio: {
    label: 'LM Studio（本地）',
    baseUrl: 'http://127.0.0.1:1234/v1',
    kind: 'openai',
    model: 'local-model',
    models: ['local-model'],
    note: '本地跑 GGUF。打开 LM Studio 的本地服务后即可用。',
    needsKey: false,
    docs: 'https://lmstudio.ai',
  },

  /**
   * 2026-11-21 新增：本机 magpie 网关（E:\XIQUE\magpie\magpie.exe，127.0.0.1:3425）。
   * 它不是一家厂商，是一个聚合器：一条门里几十家免费额度（NVIDIA NIM / 腾讯云 /
   * OpenRouter / 讯飞 Loomy / TRAE / MiniMax 等），模型名必须写成「<provider>/<模型>」。
   * 路由组（group/*）是它自己挑最优的一条，排在最前面。
   * 不需要 API Key（实测免鉴权），needsKey:false —— 没填 key 也要能把清单拉出来。
   * 生图/视频模型不在 /v1/models 里，见 core/magpie.js 与生图/视频通道的 magpie 项。
   */
  magpie: {
    label: 'magpie 网关（本机 · 聚合免费额度）',
    baseUrl: 'http://127.0.0.1:3425/v1',
    kind: 'openai',
    model: 'group/ds4.1f',
    // 拉不到清单时的兜底（正常走 core/magpie.js 的实时 /v1/models）。
    // **路由组（group/*）故意不写在这里**：那是用户自己在网关里建/改/排序的，
    // 写死一份就等于三次元里他新建的那条永远不出现（2026-11-21 用户报过）。
    // 这里的 id 只放「各家固定的模型名」，顺序也不重要 —— 实时清单才是准的。
    models: [
      'nvidia/google/gemma-4-31b-it', 'nvidia/meta/muse-glimmer-30b',
      'nvidia/minimaxai/minimax-m3.1-flash', 'nvidia/moonshotai/kimi-k3.1-pro',
      'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia/stepfun-ai/step-5-preview',
      'nvidia/z-ai/glm-5.3-flash', 'nvidia/google/gemma-3-12b-it', 'nvidia/google/gemma-3-4b-it',
      'nvidia/nvidia/cosmos-reason2-8b',
      'nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'google/gemma-4-31b-it', 'google/gemma-4-26b-a4b-it',
      'tencent-cloud/hy4-flash', 'tencent-cloud/hy4', 'tencent-cloud/kimi-k3.1-pro',
      'tencent-cloud/deepseek/deepseek-flash', 'tencent-cloud/deepseek/deepseek-v4-flash-vision-exp',
      'tencent-cloud/minimax-m3.1-flash', 'tencent-cloud/kimi-k3',
      'tencent-cloud/glm-5.3-flash', 'tencent-cloud/glm-5.3-flashx',
      'openrouter/inclusionai/ling-3.2-flash:free', 'openrouter/particle-ai/particle-1:free',
      'openrouter/nvidia/nemotron-3.5-super-vl:free',
      'openrouter/google/gemma-4-31b-it:free', 'openrouter/google/gemma-4-26b-a4b-it:free',
      'loomy/deepseek-v4-flash-1017', 'alysis/deepseek-flash', 'alysis/claude-haiku-5-5',
      'minimax-code/MiniMax-M3.1-Flash', 'trae-cn/deepseek-v4.1-flash-max',
      'trae-global/gpt-6.2-astra-max',
      'opencode-zen-free/step-5-preview-free', 'opencode-zen-free/hy4-flash-free',
      'opencode-zen-free/nemotron-3.5-super-vl-free', 'opencode-zen-free/longcat-2.5-free',
      'raccoon/sn-sensenova-6-8-flash', 'raccoon/sn-deepseek-v4-1-flash-1017',
      'workbuddy/hy4flash-free', 'workbuddy/deepseek-v4.1-flash',
      'monkeycode/monkeycode-basic-deepseek-flash',
      'capy/particle/particle-1', 'capy/deepseek/deepseek-v4.1-flash-ads',
    ],
    note: '本机 magpie 聚合网关：一条通道里是 NVIDIA / 腾讯云 / OpenRouter / 讯飞 / TRAE 等几十家的免费额度，路由组（group/*）排在最上面。先启动 magpie，不用填 key。',
    needsKey: false,
    docs: 'http://127.0.0.1:3425',
  },

  custom: {
    label: '自定义（OpenAI 兼容）',
    baseUrl: '',
    kind: 'openai',
    model: '',
    models: [],
    note: '任何兼容 /chat/completions 的地址都能填。',
    needsKey: true,
    docs: '',
  },
}

export function listLlmProviders() {
  return Object.entries(LLM_PROVIDERS).map(([id, p]) => ({ id, ...p }))
}

export function getLlmProvider(id) {
  return LLM_PROVIDERS[id] ?? LLM_PROVIDERS.custom
}
