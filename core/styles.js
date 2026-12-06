/**
 * 漫剧工坊 —— 风格库
 *
 * 每个风格 = 一份「风格锁」：正向 tag、负向 tag、推荐模型、给 AI 看的中文说明。
 * 出图时把 风格锁 + 镜头英文描述 + 角色描述 拼成最终 prompt。
 *
 * 注意：正向 tag 一律英文（SDXL/FLUX 都只认英文），中文只用于界面展示和给 LLM 参考。
 */

import { hasCjk, enOf } from './style-i18n.js'

// 2026-12-04 瘦身：CLIPTextEncode 是 77 token 硬窗口（约 351 字符，含 BOS/EOS 只剩 75），
// 负向拼串顺序是「priority → BASE_NEGATIVE → 风格负向 → extra」，先到先得，后面整段被砍。
// 原来这串 21 条 / 240 字 / 52 token，加上风格负向（长的那几套 60~66 token）就溢出，
// 风格自己最招牌的负向（塑料皮肤 / 硬阴影 / 涂鸦线条）一条都进不去。
// 砍到 8 条 / 约 105 字 / 22 token：
// - 手指类（extra fingers / fused fingers）交给 SHOT_HAND_GUARD 与立绘 extra 管；
// - cropped / out of frame / border / collage / multiple views / duplicate 与「近景裁切」
//   「分镜构图」天然对冲，留着会误杀边缘构图与特写；
// - signature / username / logo / low quality 与 text / watermark / worst quality 语义重叠。
export const BASE_NEGATIVE =
  'lowres, bad anatomy, bad hands, text, watermark, ' +
  'worst quality, jpeg artifacts, blurry'

export const STYLES = {
  // ================================================================ 百妖谱 · 写意国风
  // 2026-11-09 用户要求：把原来的「城市动画电影感」整条改成《百妖谱》那类写意国风。
  // 旧版把长相写进风格锁（mature adult / sharp jawline / slender narrow eyes，负向又禁
  // moe / cute / big round eyes），和角色卡描述在同一条 prompt 里打架，脸被压平发灰。
  // 现在的规矩：风格锁**只锁画法**（线条 / 上色 / 色调 / 留白 / 光影），
  // 长相 100% 交回角色卡；也不锁古装 / 古建筑 / 古风景 —— 角色穿的是现代卫衣牛仔裤，
  // 锁了朝代又会跟描述打架，正是用户嫌弃 city_cinematic 的那点。
  // 画风依据（外部资料，只取画法不取题材）：写意国风、水墨元素、唯美治愈、精致纯粹。
  // 注：正/负向 tag 里一律不写五官/年龄/气质词；serene 之类只形容画面氛围，不是人物气质。
  city_cinematic: {
    id: 'city_cinematic',
    label: '百妖谱 · 写意国风',
    emoji: '🖌️',
    desc: '《百妖谱》那类写意国风：细线淡彩、水墨晕染、大片留白、柔和低对比，唯美治愈。只定画法，不定长相与朝代。',
    positive:
      'chinese ink wash painting, xieyi freehand brushwork, ' +
      'delicate fine linework, thin clean outlines, ' +
      'soft watercolor washes, gentle ink bleeding, light layered mineral pigments, ' +
      'subdued gentle palette, muted gentle tones, low saturation, ' +
      'negative space, ' +
      'soft diffused lighting, gentle ambient light, low contrast, soft tonal transitions, ' +
      '2d illustration',
    // 2026-12-04 改：
    // ① 正向删掉 `generous negative space, ample white space, airy composition` 三条构图指令，
    //    只留 `negative space` 一个词。留白是这套的识别点，但「大片留白 / 大量空白 / 空气感构图」
    //    写三条等于逼模型把画面掏空 —— 分镜里背景会被压没，人物浮在白底上。
    // ② 正向删 `gentle serene atmosphere`（与 soft diffused lighting 重复，且 serene 有气质歧义）。
    // ③ 负向删 `thick black outlines, heavy ink` —— 正向要 `thin clean outlines`，这是同一维度
    //    正反对打，模型只会两边都不听；要防粗黑线，靠正向的 thin clean outlines 就够了。
    //    保留 sketch / rough lines（「潦草 vs 精细」是另一个维度，不冲突）。
    negative:
      'photorealistic, real photo, 3d render, cgi, octane render, ' +
      'vivid saturated colors, neon rainbow, oversaturated, ' +
      'sketch, rough lines, ' +
      'harsh hard shadow, high contrast posterization',
    recommend: '任意风格化底模（画法由这段锁住，长相听角色卡）',
    tip: '关键：只锁画法（细线 / 淡彩 / 留白 / 柔和光影），不写五官、年龄、气质，也不写古装古景；长相全听角色卡。想让谁更可爱，改那张角色卡的描述，别动风格。',
  },

  // ================================================================ 时光代理人 · 写实动画
  // 2026-11-09 用户要求：《时光代理人》那类风格，规矩同百妖谱 —— 只锁画法，
  // 长相 / 年龄 / 气质 / 服装全交回角色卡，也不锁现代或古装（同一套风格要能配任何题材）。
  // 画风依据（只取画法不取题材）：写实向动画渲染、电影感光影、细腻材质、柔和过渡。
  // 注：正 / 负向 tag 里一律不写五官 / 年龄 / 气质词。
  time_agents: {
    id: 'time_agents',
    label: '时光代理人 · 写实动画',
    emoji: '📷',
    desc: '《时光代理人》那类写实向动画：电影感光影、细腻材质、柔和的明暗过渡、干净线条。只定画法，不定长相与年代。',
    positive:
      'semi realistic anime rendering, cinematic composition, film color grading, ' +
      'soft directional lighting, subtle rim light, gentle shading transitions, ' +
      'detailed material rendering, refined lineart, clean shapes, ' +
      'atmospheric depth, 2d illustration, animation still',
    negative:
      'photorealistic, real photo, 3d render, cgi, octane render, ' +
      'flat color, simple lineart, sketch, rough lines, ' +
      'oversaturated, harsh hard shadow, high contrast posterization',
    recommend: '任意风格化底模（画法由这段锁住，长相听角色卡）',
    tip: '关键：只锁画法（写实向动画渲染 / 电影感光影 / 细腻材质 / 柔和过渡），不写五官、年龄、气质，也不锁现代或古装；长相和服装全听角色卡。',
  },

  // ================================================================ 柔光淡彩 · 治愈插画
  // 2026-11-09 用户发参考图（CH278-full-v2.png）：「还是有点不太喜欢，我想做这种风格的，
  // 你帮我看着改改提示词什么的，就新建一个风格吧」。规矩同百妖谱 / 时光代理人 ——
  // 只锁画法，长相 / 年龄 / 气质 / 服装 / 朝代全交回角色卡。
  // 画风依据（只取画法不取题材）：极细淡色线稿、水彩 / 喷枪般柔和渐层（**非赛璐璐平涂**）、
  // 低饱和淡彩（灰蓝＋暖米白）、右后方暖逆光与边缘光、朦胧空气感＋漂浮光尘、
  // 柔焦虚化、低对比柔和过渡、2D 插画。参考图里的棕发大眼 / 小黄鸭发夹 / 淡蓝交领长袍
  // 是角色卡内容，一个字都不进风格 tag。
  // 注：不写 explicit background 名词 —— 角色立绘 prompt 结尾硬加
  // simple background / clean background / solid background，写死背景会和它打架；
  // 分镜图的背景来自镜头描述，这里的光影氛围词照样生效。
  soft_pastel: {
    id: 'soft_pastel',
    label: '柔光淡彩 · 治愈插画',
    emoji: '🌤️',
    desc: '日系柔光淡彩插画：极细淡色线、水彩般柔和渐层、低饱和淡彩、暖逆光与清楚的暗部，温柔治愈。只定画法，不定长相与服装。',
    positive:
      'soft pastel illustration, delicate thin linework, pale soft outlines, ' +
      'watercolor-like soft gradient shading, airbrush soft shading, ' +
      'gentle tonal transitions, low saturation muted palette, ' +
      'dusty blue and warm cream tones, soft diffused lighting, warm backlight, ' +
      'soft rim light, subtle glow, hazy dreamy atmosphere, atmospheric haze, ' +
      'floating light particles, gentle bloom, soft focus rendering, ' +
      'low contrast, 2d illustration',
    // 2026-12-04 改：删 `airy composition`（构图指令，分镜里会压掉场景）与
    // `painterly anime rendering`（厚涂源 —— 用户反复说立绘不要厚涂，而这一条正是
    // 让立绘偏厚的元凶；水彩渐层那两条保留，它是这套风格的身份，verify-soft-pastel-style
    // 的 ART_MARKERS 也钉着 `watercolor-like soft gradient shading|airbrush soft shading`）。
    negative:
      'photorealistic, real photo, 3d render, cgi, octane render, ' +
      'hard cel shading, flat color blocks, thick black outlines, bold ink lines, ' +
      'harsh hard shadow, high contrast posterization, oversaturated, neon colors, ' +
      'sketch, rough lines, heavy texture, grunge, noisy texture',
    recommend: '任意风格化底模（画法由这段锁住，长相听角色卡）',
    tip: '关键：只锁画法（细淡线 / 水彩渐层 / 低饱和淡彩 / 暖逆光 / 空气感 / 柔焦过渡），不写五官、年龄、气质，也不锁服装与朝代；长相全听角色卡。想要虚化背景去分镜图里写，角色立绘仍是干净底。',
  },

  // ================================================================ 暖金柔光 · 通透插画
  // 2026-11-09 用户发参考图（scaled_1000016414.jpg，本身就是 MOSS-Image 出的）：
  // 「整体风格我是想要这种的」→ 又说「**主要是人物的画风按这个来，环境只是参考**」。
  // 所以这套的重心放在**人怎么画**（线 / 上色 / 皮肤 / 头发 / 眼睛 / 光），
  // 环境词只留一点空气感垫底，不写太阳花田那种题材。
  // 规矩同百妖谱 / 时光代理人 / 柔光淡彩：只锁画法，长相 / 年龄 / 气质 / 服装 / 题材
  // 全交回角色卡；写的是「怎么渲染五官」，不是「长什么样」，所以不写大眼 / 小脸这类特征。
  // 画风依据（只取画法不取题材）：极细淡色线稿、水彩与喷枪式柔和渐层（**非赛璐璐平涂**）、
  // 皮肤通透有柔光与微透腮红、头发一丝丝画并带柔和高光、眼睛虹膜有渐层高光、睫毛细腻、
  // 高亮调、暖金逆光与边缘光、低对比柔和过渡、柔焦空气感、2D 动画插画。
  sunlit_soft: {
    id: 'sunlit_soft',
    label: '暖金柔光 · 通透插画',
    emoji: '🌻',
    desc: '日系通透柔光插画：极细淡线、柔和渐层、发丝逐根吃光、暖金逆光与明确的明暗层次（有光也有影）。只定画法，不定长相与服装。',
    positive:
      'anime illustration, delicate fine lineart, pale soft outlines, ' +
      'soft gradient shading, ' +
      'soft rim light from behind, warm backlight, soft diffused light, ' +
      'gentle bloom and glow, luminous atmosphere, ' +
      'clear light and shadow separation, gentle natural shadows, ' +
      '2d anime illustration, animation still',
    // 2026-12-04 大改（用户 m05754「按建议修改」）：
    // 删掉 `soft painterly shading` / `watercolor-like soft gradient shading` /
    // `translucent luminous skin` / `rosy blush on cheeks` /
    // `large detailed eyes with sharp white highlights` / `delicate eyelash rendering` /
    // `fine hair strands catching light` / `soft hair highlights` / `high detail rendering`。
    // 理由：这 9 条全是「厚涂 + 渐变 + 高细节 + 五官特写」，2026-11-29 用户已经三次判定
    // 它们是立绘的纯负担（脸被画成厚涂、发丝糊成一片、眼睛被强行拉大）。以前只在
    // SHOWCASE_STRIP_TAGS / FLAT_STRIP_RE 里事后剔，源头一直没改，等于每次出图都要靠
    // 后处理抢救。现在从源头删掉，正向只留「细线 + 暖金逆光 + 光也影也」。
    // 同时补 `clear light and shadow separation, gentle natural shadows` —— 这套的 tip 里
    // 一直写着「要有光也要有影」，但正向只写了光，模型自然糊成奶油色。
    // 负向删 `blurry`（BASE_NEGATIVE 已有）、`plain solid flat background`（立绘 extra
    // 已经写了 plain white background，风格锁不该管背景）、`washed out, faded`
    // （与正向的 luminous atmosphere 对冲，且 SHOWCASE_GLOW_NEGATIVE 已在 priority 段管泛白）。
    negative:
      'photorealistic, real photo, 3d render, cgi, octane render, ' +
      'hard cel shading, flat color blocks, thick black outlines, bold ink lines, ' +
      'plastic skin, waxy skin, over-smoothed airbrushed face, ' +
      'harsh hard shadow, dark gloomy lighting, high contrast posterization, ' +
      'oversaturated, neon colors, sketch, rough lines, heavy texture, grunge, noisy texture',
    recommend: '任意风格化底模（画法由这段锁住，长相听角色卡）',
    tip: '关键：重心在「人怎么画」—— 极细淡线 / 柔和渐层 / 发丝逐根吃光 / 暖金逆光打在轮廓上 / 明确的明暗层次（亮处有光、暗处有影）。要有光也要有影才出得来这套（只写光不写影会糊成一片奶油色），所以立绘底用了柔光渐变而不是死白。不写五官长相、年龄、气质，也不锁服装与朝代，那些全听角色卡。',
  },

  // ================================================================ 2026-11-05 补的 6 个
  // 用户问「市面上还流行什么」，这几个是他现有的 14 个里没有、但漫剧/短剧里常见的。
  // 每个都刻意和已有风格拉开距离，不要做「差不多的又一个」。

  // 韩系条漫：韩国网漫（Naver/Kakao 那种）——柔光、干净线稿、光滑渐层、竖构图。
// 2026-11-09 起不写长相：原来那串「高鼻梁 / 薄唇 / 成人向 / 五官立体」已删，脸交给角色卡。
  korean_webtoon: {
    id: 'korean_webtoon',
    label: '韩系条漫',
    emoji: '🇰🇷',
    desc: '韩国网漫质感：柔光、干净的线、光滑的渐层上色、大片留白。只定画法，长相听角色卡。',
    positive:
      'korean webtoon style, manhwa art style, soft lighting, smooth gradient shading, ' +
      'glossy highlight rendering, ' +
      'clean lineart, muted color palette, elegant composition, 2d illustration',
    negative:
      'photorealistic, photo, 3d render, cgi, ' +
      'thick brush strokes, painterly, harsh shadow, noisy texture, sketch',
    recommend: 'SDXL 二次元底模 / 偏韩系 LoRA',
    tip: '韩漫的质感来自柔光、干净的线和光滑的渐层上色，不是靠写实；出现照片质感就跑偏了。长相听角色卡。',
  },

  // 日式厚涂（anime painterly）：和 painterly（欧美厚涂）不同 ——
  // 它保留二次元的扁平上色逻辑，只是用笔触画，不追求写实结构；
  // 2026-11-09 起不写五官比例，脸交给角色卡。
  anime_painterly: {
    id: 'anime_painterly',
    label: '日式厚涂',
    emoji: '🎨',
    desc: '厚笔触上色、剧场版动画那种手绘质感。只定画法，脸由角色卡决定。',
    positive:
      'anime style, painterly anime, thick brush strokes, rich color, ' +
      'expressive lighting, fine detail rendering, ' +
      'cinematic anime illustration',
    negative:
      'photorealistic, realistic face, real person, 3d render, cgi, ' +
      'flat color without shading, simple lineart, sketch',
    recommend: 'SDXL 二次元底模',
    tip: '关键在「厚笔触 + 二次元底子」——脸的长相由角色卡决定，这里只管怎么画。',
  },

  // 国风工笔：比 ink（水墨写意）更精细，是工笔画那种——线条极细、设色浓丽。
  gongbi: {
    id: 'gongbi',
    label: '国风工笔',
    emoji: '🪭',
    desc: '工笔重彩：极细线条、层层设色、繁复纹样。只定画法，长相与服装听角色卡。',
    positive:
      'chinese gongbi painting, fine brushwork, meticulous detail, ' +
      'rich mineral pigments, elaborate patterns, ' +
      'silk texture, traditional chinese painting, elegant composition',
    negative:
      'photorealistic, photo, 3d render, cgi, western oil painting, ' +
      'rough brush strokes, sketch, messy lines',
    recommend: 'SDXL 国风底模',
    tip: '和「水墨东方」是两回事：水墨是写意留白，工笔是精细设色、线条一丝不苟。',
  },

  // 美式漫画：粗黑描边 + 半调网点 + 强透视。和 manga_bw 的黑白漫画不同，这个是彩色的。
  american_comic: {
    id: 'american_comic',
    label: '美式漫画',
    emoji: '💥',
    desc: '粗黑描边、半调网点、强透视与硬阴影，美漫超级英雄那种张力。',
    positive:
      'american comic book style, bold black outlines, halftone dots, ' +
      'dynamic perspective, strong dramatic shading, vibrant primary colors, ' +
      'comic book illustration, inked lineart',
    negative:
      'photorealistic, photo, 3d render, cgi, soft shading, pastel, ' +
      'anime, thin lineart, watercolor',
    recommend: 'SDXL / 美漫 LoRA',
    tip: '张力来自粗线和硬阴影；线条一细就变成日漫了。',
  },

  // 低多边形 / 像素风 3D：现在很多短剧和游戏宣传在用（像素或 low-poly）。
  pixel: {
    id: 'pixel',
    label: '像素风',
    emoji: '👾',
    desc: '像素颗粒、有限色板、块状造型，复古游戏那种质感。',
    positive:
      'pixel art, 16-bit pixel art, limited color palette, ' +
      'blocky shapes, dithered shading, retro video game style, ' +
      'crisp pixel edges, sprite art',
    negative:
      'photorealistic, photo, 3d render, cgi, smooth gradient, ' +
      'anti-aliasing, blurry, high detail realistic textures, anime',
    recommend: 'SDXL + 像素 LoRA（原生模型容易糊）',
    tip: '要「块」不要「糊」：出现平滑渐变或抗锯齿边缘就不是像素风了。',
  },

  // 废土 / 沙漠末日：近年很火的一类题材色（黄沙、锈迹、破败）。
  postapoc: {
    id: 'postapoc',
    label: '废土末日',
    emoji: '🏜️',
    desc: '黄沙锈迹、破败建筑、灰尘弥漫，末日题材那种脏兮兮的史诗感。',
    positive:
      'post-apocalyptic, wasteland, dusty atmosphere, rusted metal, ' +
      'abandoned ruins, sandstorm haze, desaturated earthy palette, ' +
      'gritty texture, weathered surface detail, ' +
      'debris',
    // 2026-12-04 改：删 `cinematic wide shot`（景别词，会和 shotSize 打架：选近景也硬被拉成
    // 大远景），修掉 `palette,  cinematic` 的双空格；补 `gritty texture, weathered surface detail`
    // 让 styleEmphasis 能挑到画法词（原来 EMPHASIS_RE 一个都不命中，尾部风格锁是空的）。
    negative:
      'clean bright cheerful, lively crowd, neon city, pristine modern building, ' +
      'cartoon, flat color, simple lineart',
    recommend: 'SDXL / 半写实底模',
    tip: '颜色要「脏」：黄沙、铁锈、灰绿。出现鲜艳干净的画面就不是废土了。',
  },

  // 二次元薄涂：和 cel（赛璐璐）的区别是**阴影软、色阶淡、线细**。
  // cel 是硬边两色分色（TV 动画那种块面感），薄涂更像轻小说插图/日系手游立绘：
  // 一层淡淡的软阴影，颜色过渡柔和，线条细而不抢眼。
  anime_soft: {
    id: 'anime_soft',
    label: '二次元薄涂',
    emoji: '🌸',
    desc: '细线 + 淡色平涂 + 柔和阴影，日系轻小说插图那种干净的二次元感。',
    positive:
      'anime illustration, soft cel shading, gentle gradients, ' +
      'thin clean lineart, subtle outlines, pastel color palette, ' +
      'flat colors with soft shadow, delicate rendering, ' +
      'japanese anime style, 2d illustration, clean composition',
    negative:
      'photorealistic, photo, realistic face, real person, 3d render, octane render, ' +
      'cgi, heavy texture, thick brush strokes, painterly, oil painting, ' +
      'harsh shadow, hard edge shadow, high contrast, grunge, noisy texture',
    recommend: 'SDXL 二次元底模（NoobAI / animagine）',
    tip: '要「薄」不要「厚」：画面上出现厚笔触或写实皮肤纹理就说明跑偏了。阴影是淡的、线是细的。',
  },

  cel: {
    id: 'cel',
    label: '日式赛璐璐',
    emoji: '🎬',
    desc: '干净线稿 + 平涂 + 硬边阴影，日式 TV 动画质感。',
    positive:
      'anime screencap, cel shading, flat colors, clean lineart, sharp outlines, ' +
      'two-tone shading, hard edge shadow, vivid color palette, japanese animation style',
    negative: 'painterly, soft gradient, 3d render, realistic photo, heavy texture, airbrush',
    recommend: '任意 anime 底模（NoobAI / Illustrious / FLUX）',
    tip: '要「平」不要「厚」——出现油画笔触或柔光渐变就说明跑偏了。',
  },

  painterly: {
    id: 'painterly',
    label: '厚涂半写实',
    emoji: '🖌️',
    desc: '笔触明显、体积感强，接近游戏概念图。',
    positive:
      'digital painting, thick brush strokes, painterly, semi realistic, volumetric lighting, ' +
      'concept art, detailed rendering, dramatic rim light',
    negative: 'flat color, cel shading, lineart, cartoon, sketch',
    recommend: 'FLUX / SDXL 半写实底模',
    tip: '你之前不喜欢的就是这个方向的观感——注意和赛璐璐区分。',
  },

  watercolor: {
    id: 'watercolor',
    label: '水彩绘本',
    emoji: '💧',
    desc: '留白、纸感、清淡晕染。',
    positive:
      'watercolor painting, soft washes, paper texture, wet on wet, bleeding edges, ' +
      'delicate linework, pastel palette, storybook illustration',
    negative: 'digital painting, 3d render, harsh contrast, neon, heavy shadow',
    recommend: 'FLUX / SDXL',
    tip: '大面积留白是对的，不要把画面填满。',
  },

  cinematic: {
    id: 'cinematic',
    label: '电影感暗调',
    emoji: '🎞️',
    desc: '写实光影、胶片质感、压暗的高对比。',
    positive:
      'cinematic still, anamorphic lens, dramatic lighting, deep shadows, ' +
      'moody atmosphere, teal and orange, ' +
      'filmic grain texture, natural skin rendering',
    // 2026-12-04 改：删 `shallow depth of field`（景深/景别词，与 shotSize 打架，立绘更不该有虚化）；
    // 补 `filmic grain texture, natural skin rendering` 让 styleEmphasis 命中画法词
    // （原来 EMPHASIS_RE 一条都不匹配，尾部风格锁为空）。
    negative: 'anime, cartoon, flat color, cel shading, illustration',
    recommend: 'FLUX（写实最强）',
    tip: '本地 SDXL 出写实会明显吃力，建议切 FLUX 类 provider。',
  },

  bright: {
    id: 'bright',
    label: '明亮清新',
    emoji: '☀️',
    desc: '高亮、低饱和阴影、通透。',
    positive:
      'bright lighting, soft natural light, airy atmosphere, pastel tones, clean composition, ' +
      'high key lighting, cheerful mood, clean soft shading, smooth gradient transitions',
    // 2026-12-04 补 `clean soft shading, smooth gradient transitions`：原来 EMPHASIS_RE
    // 一条都不命中，立绘/展示图的尾部风格锁是空的（6 套里最容易掉风格的一套）。
    negative: 'dark, gloomy, horror, heavy shadow, grunge',
    recommend: '任意',
    tip: '适合日常、治愈、校园题材。',
  },

  retro90s: {
    id: 'retro90s',
    label: '90 年代复古',
    emoji: '📼',
    desc: '老动画的颗粒感与偏色。',
    positive:
      '1990s anime style, retro anime, film grain, slightly desaturated, vintage color grading, ' +
      'old tv animation, cel lineart, hand painted texture',
    // 2026-12-04 补 `cel lineart, hand painted texture`：原来 EMPHASIS_RE 只命中 film grain
    // 之类影调词，styleEmphasis 拿不到画法，尾部风格锁是空的。
    negative: 'modern, digital, crisp, 3d, photorealistic',
    recommend: '任意 anime 底模',
    tip: '颗粒和偏色是重点，别修得太干净。',
  },

  donghua: {
    id: 'donghua',
    label: '国漫风',
    emoji: '🐉',
    desc: '中式题材 + 半写实动画渲染。',
    // 2026-11-05 修：原来没有反写实词，SDXL 系模型把
    // "semi realistic rendering + game promo art" 直接理解成 3D 写实渲染，
    // 出的是照片级人像（毛孔、胡渣、汗珠清清楚楚）。
    // 国漫的「半写实」是**画出来的半写实**，不是真人摄影，所以负面必须
    // 明确压住 photo / 3d render / octane 这一路。
    positive:
      'chinese animation style, donghua art style, semi realistic anime rendering, ' +
      'anime painting, glowing particles, ' +
      'dramatic composition, illustration',
    negative:
      'photorealistic, photo, realistic face, real person, 3d render, octane render, ' +
      'unreal engine, cgi, film photography, skin pores, bokeh, ' +
      'flat color, simple lineart, sketch',
    recommend: 'SDXL / FLUX',
    tip: '中式题材的半写实动画。要更「扁平动画」就切 cel —— 这里的半写实是画出来的，不是真人照片。',
  },

  lightnovel: {
    id: 'lightnovel',
    label: '轻小说插画',
    emoji: '📖',
    desc: '柔和光、细腻渲染、氛围感强。只定画法，长相听角色卡。',
    positive:
      'light novel illustration, soft lighting, delicate rendering, ' +
      'pastel color scheme, gentle atmosphere',
    negative: 'harsh shadow, grunge, realistic photo, 3d',
    recommend: 'SDXL anime 底模',
    tip: '人物特写效果好，远景容易糊。',
  },

  ink: {
    id: 'ink',
    label: '水墨东方',
    emoji: '🖌',
    desc: '墨分五色、留白、宣纸质感。',
    positive:
      'chinese ink wash painting, sumi-e, ink splatter, rice paper texture, ' +
      'monochrome with subtle color, negative space, brush stroke texture',
    negative: 'vivid color, 3d render, photorealistic, neon, detailed lineart',
    recommend: 'SDXL + 水墨 LoRA，或 FLUX',
    tip: '《墨鬼》就是这套；注意模型容易画出乱码书法字。',
  },

  pixar3d: {
    id: 'pixar3d',
    label: '3D 动画电影',
    emoji: '🧸',
    desc: '皮克斯/追光那种三维渲染。',
    positive:
      '3d animation, pixar style, subsurface scattering, soft global illumination, ' +
      'stylized 3d forms, smooth surfaces, soft surface shading',
    // 2026-12-04 改：删 `octane render`（与 3d animation 重复，且 octane 在别的风格里是
    // 负向要压的写实渲染词，放正向自相矛盾）与 `cinematic depth of field`
    // （景深词，立绘不该有虚化、分镜里会和 shotSize 打架）。
    // 补 `soft surface shading` 让 styleEmphasis 仍能挑到画法词（否则这套也会变成空）。
    negative: '2d, flat color, anime, sketch, lineart',
    recommend: 'FLUX（本地 SDXL 很难出）',
    tip: '必须走 FLUX 类 provider，SDXL 会出成塑料感。',
  },

  manga_bw: {
    id: 'manga_bw',
    label: '黑白漫画',
    emoji: '✒️',
    desc: '网点、速度线、纯黑白。',
    positive:
      'manga, monochrome, screentone, halftone dots, speed lines, high contrast black and white, ' +
      'inked lineart',
    negative: 'color, painting, 3d, soft gradient',
    recommend: '任意 anime 底模',
    tip: '网点密度是关键，太稀会显得脏。',
  },

  ghibli: {
    id: 'ghibli',
    label: '吉卜力',
    emoji: '🌿',
    desc: '手绘背景、柔和色调、自然光。',
    positive:
      'studio ghibli style, gentle natural lighting, warm nostalgic atmosphere, detailed foliage, ' +
      'hand painted lineart, watercolor gradient wash',
    // 2026-12-04 补 `hand painted lineart, watercolor gradient wash`：原来 EMPHASIS_RE
    // 只命中 `hand painted background`（background 不是画法），styleEmphasis 几乎拿不到东西。
    negative: '3d, photorealistic, harsh contrast, neon, dark',
    recommend: 'FLUX / SDXL',
    tip: '背景要比人物更精致，这是吉卜力的特征。',
  },

  cyberpunk: {
    id: 'cyberpunk',
    label: '赛博朋克',
    emoji: '🌃',
    desc: '霓虹、雨夜、高对比冷暖对撞。',
    positive:
      'cyberpunk, neon lights, rainy night, reflections on wet ground, ' +
      'cyan and magenta lighting, futuristic city, volumetric fog, ' +
      'neon rim outline, wet surface texture',
    // 2026-12-04 补 `neon rim outline, wet surface texture`：原来 EMPHASIS_RE 一条都不命中，
    // 立绘/展示图的尾部风格锁是空的，赛博朋克只剩光色没有画法。
    negative: 'daylight, rural, pastel, soft, vintage',
    recommend: 'FLUX',
    tip: '霓虹要打在水面和玻璃上才好看。',
  },
}

/**
 * 用户自定义风格（从 config.json 的 styles 段注入，全局共用）。
 * 结构：{ removed: string[], overrides: { [id]: partial }, added: { [id]: full }, purged: string[] }
 * 没注入时为 null —— 纯内置行为，和原来完全一样。
 */
let customStyles = null

/** 主进程启动时把 config.styles 灌进来（默认存进 config.json 顶部）。 */
export function setCustomStyles(map) {
  customStyles = (map && typeof map === 'object') ? map : null
}

/** 返回当前生效的用户自定义配置（只读副本，便于 IPC 回显给前端编辑）。 */
export function getCustomStyles() {
  return customStyles ? { ...structuredClone(customStyles), purged: customStyles.purged || [] } : { removed: [], overrides: {}, added: {}, purged: [] }
}

/** 内置风格的原始全字段（管理页用来对比出「改了哪些字段」）。 */
export function builtinStyles() {
  return Object.values(STYLES).map((s) => ({
    id: s.id,
    label: s.label,
    emoji: s.emoji,
    desc: s.desc,
    recommend: s.recommend,
    tip: s.tip,
    positive: s.positive,
    negative: s.negative,
  }))
}

/**
 * 合并出「真正生效」的风格表：
 *   内置 STYLES（深拷贝）→ 去掉 removed 的 id → 用 overrides 覆盖字段 → 追加 added。
 *
 * 只读快照，不缓存 —— 风格改了立刻反映到出图 prompt / LLM 菜单。
 */
export function resolved() {
  const out = {}
  for (const [id, s] of Object.entries(STYLES)) {
    if (!customStyles?.removed?.includes(id) && !customStyles?.purged?.includes(id)) out[id] = { ...s }
  }
  if (customStyles?.overrides) {
    for (const [id, patch] of Object.entries(customStyles.overrides)) {
      if (out[id]) out[id] = { ...out[id], ...patch }
    }
  }
  if (customStyles?.added) {
    for (const [id, s] of Object.entries(customStyles.added)) {
      out[id] = { id, emoji: '🎨', desc: '', recommend: '', tip: '', ...s }
    }
  }
  return out
}

export function listStyles() {
  return Object.values(resolved()).map((s) => ({
    id: s.id,
    label: s.label,
    emoji: s.emoji,
    desc: s.desc,
    recommend: s.recommend,
    tip: s.tip,
    positive: s.positive,
    negative: s.negative,
  }))
}

export function getStyle(id) {
  const all = resolved()
  // 项目里存的 styleId 被删了 / 打错了，回退到内置 cel，绝不崩。
  return all[id] || STYLES.cel
}

/**
 * 拼最终出图 prompt。
 * @param {object} o
 * @param {string} o.styleId
 * @param {string} o.subject   英文画面描述（人/景/动作/构图）
 * @param {string} [o.characters] 角色一致性描述（英文）
 * @param {string} [o.shotSize]  景别英文 tag，如 'wide shot'
 */
// 角色立绘不能带「逆光 / 泛光 / 光晕」：立绘没有场景，只有一圈柔光底，
// 这些词一加上整个人就被洗白发光（2026-11-10 村支书·老年期踩过）。
// 只在立绘路径剔掉，分镜图有真实光源，照旧保留。
const PORTRAIT_STRIP_TAGS = [
  'soft rim light from behind',
  'warm backlight',
  'warm backlight glow',
  'soft diffused light',
  'gentle bloom and glow',
  'luminous atmosphere',
  'glowing light',
  'bloom',
  'glow',
  'lens flare',
  'backlit',
  'backlight',
  'rim light',
  'light rays',
  'god rays',
  'light leaks',
  'bokeh',
  'haze',
  'hazy',
]

/**
 * 展示图要剔掉的「发光 / 洗白」tag。
 *
 * 和立绘（portrait）不一样：
 *   · 立绘要的是干净平光，所以连 bokeh / haze 都剔（立绘不该有景深）
 *   · 展示图**要景深**（shallow depth of field + bokeh 是它好看的一半），
 *     只是不能整个人发光。
 *
 * 2026-11-12 用户报「参照参考图生成的角色还是不一样，而且画出来这么亮（moss）」：
 * 项目风格 sunlit_soft 自带 soft rim light / warm backlight / bloom and glow / luminous atmosphere，
 * 这些是给**场景卡**设计的"阳光柔光"。展示图的正向里写着 night outside（夜晚室内），
 * 风格却硬塞 warm backlight —— 两边打架，模型偏向更强的那个，于是整个画面被洗亮。
 *
 * 所以展示图保留画法与笔触，剔掉「光源 / 泛光 / 光晕」这一小类。
 * 注意：light on ... 这种**具体打光位置**要留着（它描述的是布光，不是泛光）。
 */
// 2026-11-12 第三次修正（用户 m06100）：把「发光」从『全剔』改成『分级』。
//
// 起因：为了压掉泛白，上一版把 rim light / backlight / bloom / diffused light
// 连同 haze/mist 一起全剔了。结果用户拿沈月那张旧图来问
// 「我想要的是这种风格，为什么风格都变了」——那张图恰恰就是靠这套光
// （soft rim light from behind / warm backlight / gentle bloom and glow /
//   luminous atmosphere）画出来的：明亮、有光斑、有明暗层次。
//
// 差别不在「有没有光」，而在「有没有暗」：
//   沈月那张 = 强光 + 强对比 + 明确的暗部（深色头发、灰蓝阴影、暗砖墙）
//   老爷子那张 = 光在、但没有暗部，整张糊成一片奶油色
// 所以：光源/氛围词**保留**，只剔「无结构的泛白源」，另外补一列明暗结构词。
//
// SHOWCASE_LIGHT_KEEP 只留**有方向**的光：rim light / backlight / light rays / bokeh。
// 那是「有光也有影」的来源，剔了画风就塌了。
//
// 2026-11-28 修正（用户 m19314「好多都是这样的，曝光太高」）：原来这份白名单里还有
// bloom / glow / luminous atmosphere / diffused light —— 这四个是**没有方向的整体泛光**，
// 它们不是风格，是「整张糊成一片奶油色」本身。分镜早在 2026-11-13 就因为同一个原因
// 单独剔掉了这四个（见下面 SCENE_HOLLOW_GLOW 的注释与实测数据），
// 只有展示图这条路一直留着它们 —— 于是同一个风格串，分镜出得来明暗，展示图出不来。
// 这次统一：无方向的整体泛光，展示图也剔。
const SHOWCASE_LIGHT_KEEP = [
  'rim light',
  'backlight',
  'backlit',
  'lens flare',
  'light rays',
  'god rays',
  'bokeh',
  'sunlight',
  'sunbeam',
]

const SHOWCASE_STRIP_TAGS = [
  // ---- 只剔「无结构的泛白源」：这几种词写进去就是给整张图糊一层白
  'haze',
  'hazy',
  'mist',
  'fog',
  'milky',
  'veil',
  'overexposed',
  'washed out',
  'blown out',
  'glowing light',
  'light leaks',
  'light spill',
  'light spots',
  // ---- 美化 / 幼化（2026-11-12 实拍才发现）
  //
  // 这些是「立绘好看」的配方，用在展示图上会把人画成另一个人：
  //   translucent luminous skin  → 皮肤透光，40 岁男人的皮肤质感全没了
  //   rosy blush on cheeks       → 腮红，直接把中年男性画成少年
  //   large detailed eyes ...    → 大眼 + 锐利高光，五官比例被改成动漫脸
  //   delicate eyelash rendering → 睫毛根根分明，同样是幼化
  //   soft hair highlights       → 头发泛光，配合上面的发光一起把画面洗淡
  //
  // 实测（CH36 练仕豪，40 岁方脸窄眼）：带这些 tag 出图 = 尖下巴少年；
  // 去掉之后脸型/年龄感才回得来。**画法（线条/渐层/上色）全部保留**，
  // 只剔"让皮肤发光、让脸变嫩"的那一类。
  'translucent luminous skin',
  'luminous skin',
  'rosy blush on cheeks',
  'rosy blush',
  'blush',
  'large detailed eyes with sharp white highlights',
  'large detailed eyes',
  'delicate eyelash rendering',
  'delicate eyelash',
  'soft hair highlights',
]
// 这些 tag 里虽然含 glow / light，但它们是**画法**（皮肤通透、发丝吃光），必须保留。
// 用白名单挡住，免得 strip 把它们一起删掉——那会让整个风格消失。
// 明暗结构 = 沈月那张真正不一样的地方。
//
// 只保留光源词不够：MOSS 拿到 warm backlight 会把它铺满整张画面。
// 必须同时在正向点名「对比、暗部、中间调」，它才会画成「有光也有影」。
// 这串拼在展示图 subject 末尾（generateCharacterShowcase 里）。
// 2026-11-28 再换调（用户 m19314：「老张的展示图曝光太高了，凌娅也是」）。
//
// 上一版（今天 09:06 改的）是 high key lighting / bright airy atmosphere /
// soft even illumination / pale cream and warm beige tones —— 这四句**就是**
// 「整张糊成奶油色」的字面配方：high key 拆掉暗部，soft even 拆掉方向，
// pale cream 直接把颜色推到奶白。当时把 CH282-showcase-v7 当成了审美锚点，
// 而那张是旁路生成的脏数据（prompt 只有 30 字符人类备注），不该当标准。
// 实测后果：114 张展示图里 112 张是 09:00 之后按这套词生成的，平均亮度 105.7，
// 最亮的几张 CH07 206 / CH289 197 / CH324 182 —— 用户说的「好多都是这样的」就是这个。
//
// 现在取中间档：要**方向**和**明暗分离**，不要暗调也不要高调。
// 目标亮度落在 0.45~0.55（lum 115~140）之间，比暗调版（≈0.30）亮、比高调版（≈0.66）收。
export const SHOWCASE_CONTRAST = [
  'directional lighting',
  'clear light and shadow separation',
  'balanced midtones',
  'gentle natural shadows on face and clothing',
  'controlled highlights with crisp falloff',
  'medium contrast',
].join(', ')

// 旧值留档（MOSS 通道时代，2026-11-28 09:06 之前的暗调版）。
export const SHOWCASE_CONTRAST_MOSS = [
  'strong contrast',
  'deep shadows',
  'dark midtones',
  'rich shadow detail',
].join(', ')

// 旧值留档（2026-11-28 09:06 ~ 17:20 的高调版，已判定为「曝光太高」的元凶，勿再启用）。
export const SHOWCASE_CONTRAST_HIGHKEY = [
  'high key lighting',
  'bright airy atmosphere',
  'soft even illumination',
  'pale cream and warm beige tones',
  'delicate tonal range',
  'clear soft shadows',
].join(', ')

/**
 * 展示图的**画风锁**，拼在 prompt 最末尾（extra 段的最后）。
 *
 * 2026-11-28 实测定的（用户 m19314：「线条和颜色特别重，画风明显就不对」）。
 *
 * 为什么会跑到厚涂写实去：展示图必然带一整段场景叙述（sitting on wooden stool,
 * wiping glass jar, convenience store counter, faded movie posters, film grain,
 * warm bokeh, shallow depth of field…）。豆包画布（Seedream）看到这么多具体材质与
 * 光影词，会直接进「插画摄影」的先验，把 sunlit_soft 的
 * delicate fine lineart / watercolor-like 挤到一边 —— 风格词在，但权重不够。
 * 只加 styleEmphasis 到尾部还不够（实测：仍是半写实厚涂）。
 *
 * 实测对照（CH282 老张，同一段场景描述、同一个 1536x2730）：
 *   不加锁 → 半写实油画感、暗部厚涂、颜色浓
 *   加这把锁 → 干净的动漫赛璐璐、细而均匀的线、扁平上色、低饱和
 * 所以这把锁不是"锦上添花"，是"从写实拉回动漫"的唯一有效手段。
 *
 * 注意：豆包画布通道**不吃 negative**（doubaoCanvasImageOnce 没有 negative 参数），
 * 所以这里只能写成正向词；不许把 "no photo / not 3d" 这类否定句写进来。
 */
export const SHOWCASE_STYLE_LOCK = [
  'anime screencap, japanese animation style',
  'flat cel shading, two-tone shading',
  'thin clean unbroken outlines, uniform line weight',
  'flat color fills, pastel color palette, muted saturation',
  'simplified forms, minimal texture',
  '2d illustration',
].join(', ')

/**
 * 立绘专用尾巴（2026-11-29，用户 m20607 / m20781 两次追着说「线条颜色太浓 / 厚重」）。
 *
 * 为什么不能直接复用 SHOWCASE_STYLE_LOCK：
 *   styleEmphasis('sunlit_soft') = delicate fine lineart, pale soft outlines,
 *   **soft painterly shading, watercolor-like soft gradient shading**, high detail rendering
 *   —— 后三个词本身就是「厚涂 + 渐变 + 高细节」，压在线稿后面，模型就画成水彩厚涂。
 *   展示图带真实场景，需要一点体积感，留着还能接受；立绘是纯底角色板，这三个词是纯负担。
 *
 * 所以立绘的 extra 换成这一串：只留画法（细线 / 匀线 / 平涂 / 低饱和 / 少细节），
 * 一个「painterly / watercolor / gradient / high detail」都不给。它是 extra 段（keepTail 保护），
 * 又排在整个 prompt 最末尾，权重最高。
 */
export const PORTRAIT_STYLE_EXTRA = [
  'delicate fine lineart, pale soft outlines',
  'pale thin linework, soft grey outlines, low contrast lineart',
  'flat cel shading, two-tone shading',
  'flat color fills, pastel color palette, muted saturation',
  'simplified forms, minimal texture, minimal shading',
  'anime screencap, japanese animation style, 2d illustration',
].join(', ')

/**
 * 立绘的风格底（替代 `getStyle(styleId).positive`）。
 *
 * 为什么必须换掉整段 positive（2026-11-29，用户 m20781 第二次说「线条颜色太浓」）：
 *   sunlit_soft 的 positive 里有 `soft painterly shading`、`watercolor-like soft gradient shading`、
 *   `high detail rendering`、`fine hair strands catching light` —— 这四个词就是「厚涂 + 渐变 + 高细节」，
 *   排在 subject 前面权重极高。只在尾部补 flat/cel 是压不过去的（v20/v21 实测仍然牛仔布带笔触）。
 *   立绘是纯底角色板，不需要任何笔触与材质细节，所以直接换成这一串干净底。
 *
 * 展示图保留整段 positive —— 它带真实场景，需要一点体积感（用户只对**立绘**提过「厚重」）。
 */
/**
 * 分镜「别对着镜头摆拍」（2026-11-29 用户 m22466）。
 *
 * 症状：一章里大量镜头画成「人物正面站定、双手垂在身侧、看镜头」——
 * 像角色卡/证件照，而不是「他正在干活、镜头正好拍到他」的瞬间。
 * 两层原因：① visualEn 里普遍写着 standing / full body / looking …，
 * ② 又喂了一张纯底立绘的裁脸图，模型把两个先验叠成「摆拍」。
 *
 * 豆包画布**不吃 negative**（见 SHOWCASE_STYLE_LOCK 上面的注释），
 * 所以这条只能全用正向词，且必须放在 extra 最末尾（权重最高）压住前面的 standing。
 */
export const SHOT_ACTION_LOCK = [
  'candid moment caught mid-action',
  'absorbed in the task at hand, hands busy with the object in front of them',
  'body angled three-quarter away from the camera',
  'head turned away from the lens, gaze fixed on the object or off to the side',
  'unaware of the camera, not looking at the camera, not posing',
  'natural unposed posture, weight shifted, small motion in the limbs',
  'environmental storytelling, cinematic film still, off-center framing',
].join(', ')

export const PORTRAIT_STYLE_BASE = [
  'anime illustration',
  'delicate fine lineart, pale soft outlines',
  '2d anime illustration, animation still',
].join(', ')

const SHOWCASE_KEEP_TAGS = [
  // 只留"画法"（线条/上色方式/细节密度），不留任何"让皮肤发光 / 让脸变嫩"的词。
  // 2026-11-12 教训：上一版把 translucent luminous skin 放进了白名单，
  // 结果它和 bloom/glow 一起把整张图洗成发光少年 —— 白名单不能靠"看起来像画法"来判断，
  // 得看它对人脸做了什么。
  'fine hair strands catching light',
  'high detail rendering',
]

// 没有方向的整体泛光 —— 展示图与分镜共用这一档。
//
// 2026-11-13 实测（C01-S01 老街空镜）：分镜那套分级对空镜不够用。镜头里没有人脸压住画面，
// bloom + glow + luminous atmosphere + soft diffused light 会把整幅糊成奶油色
// （实测 ylow 132 / yavg 180，同一镜头换厚涂是 ylow 77 / yavg 150）。
// 有方向的光（rim light / backlight / light rays / bokeh）留，
// 没方向的整体泛光全剔 —— 要的是「有光也有影」，不是「到处都亮」。
//
// 2026-11-28：展示图也接上这一档（用户 m19314 报「曝光太高、好多都是这样」）。
const SCENE_HOLLOW_GLOW = ['bloom', 'glow', 'luminous atmosphere', 'diffused light']

/**
 * 剔掉**项目风格串**里的发光/美化 tag。导出是为了让验收脚本能钉这条规则
 * （verify-showcase-glow-guard 直接用真实 sunlit_soft 验证，不靠读源码字符串）。
 */
export function stripShowcaseAtmosphere(positive) {
  if (!positive) return positive
  // MANJU_SHOWCASE_LIGHT=off → 退回「全剔光」的旧行为，留着做 A/B 对照。
  const lightOff = String(process.env.MANJU_SHOWCASE_LIGHT || '').toLowerCase() === 'off'
  return String(positive)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => {
      const low = t.toLowerCase()
      if (SHOWCASE_KEEP_TAGS.some((keep) => low === keep || low.includes(keep))) return true
      // 无方向的整体泛光先剔 —— 必须在放行之前，否则 `soft diffused light`
      // 会被下面的 `diffused light` 白名单（历史）或 bokeh 之类带过去。
      if (SCENE_HOLLOW_GLOW.some((bad) => low.includes(bad))) return false
      // 分级：有结构的光先放行，再判泛白源。
      // 顺序不能反 —— `soft rim light from behind` 含 rim light，先放行才留得住。
      if (!lightOff && SHOWCASE_LIGHT_KEEP.some((keep) => low.includes(keep))) return true
      return !SHOWCASE_STRIP_TAGS.some((bad) => low === bad || low.includes(bad))
    })
    .join(', ')
}

/**
 * 分镜场景用的风格串清洗。展示图档已经包含了「剔无方向泛光」，
 * 所以这里和 stripShowcaseAtmosphere 等价 —— 保留这个导出是为了不破坏调用点与测试。
 */
export function stripSceneAtmosphere(positive) {
  return stripShowcaseAtmosphere(positive)
}

/**
 * 场景描述里的「雾化 / 泛光」词 —— 展示图发光的**第二个源**。
 *
 * 2026-11-12 实拍：把风格里的 bloom / glow 全剔干净之后，展示图**还是亮**。
 * 拆开 prompt 才看到，发光词是**文本 AI 自己写进 showcaseEn 的**：
 *
 *   soft light haze around subject      ← 直接就是一层白雾
 *   warm golden backlight from window   ← 逆光把边缘烧白
 *   warm glow on cigarette tip
 *   bokeh light spots
 *   warm light spill on wall
 *
 * stripShowcaseAtmosphere 只作用于**风格串**（st.positive），管不到 showcaseEn，
 * 所以这些词一路原样送到出图模型。CH257 实测：带上它们 = 整张图糊一层暖白雾。
 *
 * 判据要分得清才能留住画风：
 *   · 剔 —— 光的**性质**：haze / backlight / glow / bloom / bokeh / light spill
 *   · 留 —— 光的**位置**：ceiling light from above / window light / lamp light
 *          位置是布光信息，模型据此决定亮哪块脸，不会把整张图洗白
 */
/**
 * 场景描述里会发光的**词根**。
 *
 * 2026-11-12 二次修正（生产路径真跑 CH257 才抓到）：
 * 第一版用的是短语黑名单（`warm light` / `golden light` / `light spill` …），
 * 结果文本 AI 重写出来的 showcaseEn 写了
 *   `warm golden side light from window`  ← 中间隔了 "golden side"，`includes('warm light')` 不成立
 *   `dusk lighting`
 *   `warm color tone`
 * 三条全都漏过，一路送进 MOSS —— 生产图左上角还是一大片暖白光斑。
 *
 * 所以改成**词根级**：一个 tag 里只要出现「光 / 暖色」任一词根，整条剔掉。
 * 代价是连 `ceiling light from above` 这种中性的「光的位置」也一起没了，
 * 但实测（PoC 变体 F/G）全剔之后曝光正常、有自然光，画面并不发黑：
 * 基础布光由风格串 + 负向共同管，场景描述只需要交代**内容和构图**。
 * 用户反复投诉的是「发光」，误杀一点布光位置远好过漏杀一片暖雾。
 *
 * 特意不加 `soft` / `color` / `bright`：`soft focus`、`subtle film grain`
 * 要留，`warm color tone` 靠 warm 命中；加 soft 会把正常构图词一起杀掉。
 */
// 场景描述里的「光」也分级（2026-11-12 第三次修正）。
//
// 上一版是全词根剔：只要含 light / warm / golden 就整条删。副作用是
// 文本 AI 写的 `warm golden backlight` / `light from left paper window`
// 这些**布光信息**全没了，展示图于是没有方向光、没有光斑，风格一起消失。
//
// 现在：先看 SCENE_GLOW_KEEP（有明确方向/形状的光）→ 保留；
// 再看 ROOTS（雾化、泛白、外溢）→ 剔。
const SCENE_GLOW_KEEP = /\b(?:rim light|backlight|backlit|dappled (?:sun)?light|light from|light through|window light|lamp light|ceiling light|bokeh|sunlight|sunbeam|golden hour)\b/i

const SCENE_GLOW_ROOTS = [
  /\bglow(?:ing)?\b/i, /\bluminous\b/i, /\bbloom\b/i, /\bhalo\b/i,
  /\bhaz(?:e|y)\b/i, /\bmist(?:y)?\b/i, /\bfog(?:gy)?\b/i,
  /\bflare\b/i, /\boverexposed\b/i, /\bblown out\b/i, /\bwashed out\b/i,
  /\bmilky\b/i, /\bveil\b/i, /\blight spills?\b/i, /\blight spots?\b/i,
  /\blight leaks?\b/i,
]

/**
 * 剔掉场景描述里会发光的词。与 stripShowcaseAtmosphere 分工不同：
 * 那个是给**风格串**用的（保留画法），这个是给**文本 AI 写的场景**用的
 * （只留内容与构图，布光交给风格串 + SHOWCASE_GLOW_NEGATIVE）。
 */
/**
 * 「摄影感」词表（2026-11-29，用户 m20908「CH279 展示图的画风也不对，能不能和 CH278 一样的画风」）。
 *
 * 立绘是纯底角色板，展示图带真实场景。场景描述里这些词本身没错（景深、颗粒、光斑都是
 * 摄影语言），但它们会把 Seedream 推进「插画摄影」的先验 —— 于是同一张卡的展示图是
 * 精细厚涂、立绘是扁平赛璐璐，摆在一起就是两个人。画风锁（SHOWCASE_STYLE_LOCK）写在
 * 末尾也拉不回来：它压不过排在前面的景深与颗粒。
 *
 * 所以展示图合成前先把这类「摄影质感」剔掉，只留场景、光位、人物与情绪。
 * 注意：`warm golden sunlight` / `dappled sunlight` / `long shadows` 这些是**布光**，
 * 不是质感，一个都不能动 —— 用户 m06100 曾因为「光没了、风格变了」反问过。
 */
const SHOWCASE_PHOTO_ROOTS = [
  'film grain',
  'shallow depth of field',
  'depth of field',
  'soft focus background',
  'soft focus',
  'warm bokeh',
  'bokeh',
]

export function stripPhotoTexture(text) {
  if (!text) return ''
  const out = []
  for (const raw of String(text).split(',')) {
    const t = raw.trim()
    if (!t) continue
    const low = t.toLowerCase()
    if (SHOWCASE_PHOTO_ROOTS.some((bad) => low.includes(bad))) continue
    out.push(t)
  }
  return out.join(', ')
}

export function stripSceneGlow(text) {
  if (!text) return ''
  const out = []
  for (const raw of String(text).split(',')) {
    const t = raw.trim()
    if (!t) continue
    // ROOTS 已经收窄到「只认泛白 / 外溢 / 雾化」，
    // `warm golden backlight`、`dappled sunlight`、`ceiling light from above`、
    // `light beam with floating dust` 天然不会被命中；
    // `bokeh light spots` / `light spill` / `glowing light` 会被精确剔掉。
    // 所以这里不需要白名单先行 —— 少一层判断就少一处顺序陷阱。
    if (SCENE_GLOW_ROOTS.some((re) => re.test(t))) continue
    out.push(t)
  }
  return out.join(', ')
}

/**
 * 展示图固定要压的负向词：泛光 / 雾 / 过曝 / 皮肤自发光。
 *
 * 光靠「正向不写发光词」不够 —— MOSS 这类通道即使正向没写，遇到「窗边 / 夜里 / 楼梯间」
 * 也会自己补一层 bloom。负向这条路必须也堵上，两边一起才压得住（2026-11-12 实拍）。
 */
export const SHOWCASE_GLOW_NEGATIVE = [
  // 2026-11-12 第三次修正：负向不再禁「光」，改成禁「平」。
  // 旧列表里的 rim light / backlit / bloom / glow / luminous 与正向刚恢复的
  // 风格词**直接对冲**（正向要逆光，负向禁逆光），等于把画风自己打掉一半。
  // 现在只压：泛白、发灰、平光、低对比、颜色发虚。
  'washed out', 'overexposed', 'blown out highlights', 'blown out',
  'milky', 'hazy', 'white haze', 'fog', 'mist', 'grey veil', 'veil',
  'flat lighting', 'low contrast', 'faded colors', 'dull colors',
  'glowing skin', 'halo', 'light burst',
].join(', ')

function stripPortraitAtmosphere(positive) {
  if (!positive) return positive
  return String(positive)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => {
      const low = t.toLowerCase()
      // ① 光源 / 泛光 / 景深（原来就有）
      if (PORTRAIT_STRIP_TAGS.some((bad) => low === bad || low.includes(bad))) return false
      // ② 美化 / 幼化（2026-11-12 补）
      //
      // 立绘这条路以前只剔「光」，没剔「让皮肤发光、让脸变嫩」那一类。
      // 展示图那轮（CH257）已经证明这批 tag 会把 40 岁方脸画成尖下巴少年，
      // 而多形态全身图照着默认形态画时，用户看到的就是
      // 「还是会发光，而且和全身图都不是一个人」：
      //   translucent luminous skin        → 皮肤透光发白，整张图被洗淡
      //   rosy blush on cheeks             → 腮红，成年女性被画成少女
      //   large detailed eyes with sharp white highlights → 大眼高光，五官比例被改成动漫脸
      //   delicate eyelash rendering       → 睫毛根根分明，同样幼化
      //   soft hair highlights / fine hair strands catching light → 发丝泛光
      if (SHOWCASE_STRIP_TAGS.some((bad) => low === bad || low.includes(bad))) return false
      if (low.includes('catching light')) return false
      return true
    })
    .join(', ')
}

// 2026-11-11：分镜 visualEn 里模型会自己补一段「画风总结」，和软件统一加的
// 风格锚打架。实测 C01-S02 出现 realistic anime rendering / clean linework /
// high contrast，C01-S04 出现 cinematic lighting / muted saturation —— 这些词
// 都不在 visualEn 的生成规则里，是模型自己加的。
//
// 这里在拼装 prompt 之前按 tag 删掉「画法 / 渲染 / 影调 / 画质」噪声。
// 只删这一小类；内容、光向、配色、情绪一律保留
// （asphalt grain texture、warm yellow palette、backlit silhouettes 必须留着）。
// 画风噪声：模型会自己在 visualEn 结尾补一串「画法 / 渲染 / 影调」总结，
// 跟软件统一加的风格锚打架（2026-11-11 用户报「第三个分镜画风对不上」）。
// 用字符串判等而不是正则：整 tag 精确命中 + 多词短语包含，避免误伤
// asphalt grain texture 这类正常内容词。
const STYLE_NOISE_EXACT = new Set([
  'anime', 'anime style', 'anime illustration', 'anime screencap', 'manga',
  'illustration', 'watercolor', 'painterly', 'oil painting', 'sketch',
  'lineart', 'line art', 'linework', 'clean linework', 'cel shading',
  'flat color', 'flat colors', 'render', 'rendering', 'cgi', 'octane',
  'unreal engine', 'artstation', 'photorealistic', 'photo', 'realistic',
  'realism', 'cinematic', 'dslr', 'film still', 'bokeh',
  'shading', 'contrast', 'saturation', 'film grain', 'grain',
  'masterpiece', 'best quality', 'high quality', '8k', '4k',
  'ultra detailed', 'highly detailed', 'extremely detailed',
  'professional', 'award winning',
  // 2026-11-13 发现：文本 AI 会把**画风名**当成内容词写进 visualEn
  // （C01-S13/S14/S16/S17/S18/S30-S34 的 visualEn 开头就是 `city_cinematic`），
  // 结果这一批镜头被拉到另一种画风上去——
  // 同一章的分镜为什么会一半是一个样、另一半是另一个样，
  // 就是这一条造成的。画风只能由 styleId 决定，不能写在画面描述里。
  'city_cinematic', 'city cinematic', 'city-cinematic',
  'time_agents', 'korean_webtoon', 'anime_painterly', 'soft_pastel',
  'sunlit_soft', 'gongbi', 'american_comic', 'postapoc', 'anime_soft',
  'retro90s', 'donghua', 'lightnovel', 'pixar3d', 'manga_bw', 'ghibli',
  'cyberpunk',
])

const STYLE_NOISE_PHRASES = [
  // 画幅由出图尺寸决定，写进 prompt 只会让 MOSS 去勾图构图
  'vertical composition',
  'realistic anime', 'anime rendering', 'anime style', 'anime screencap',
  'cinematic lighting', 'cinematic composition', 'clean linework',
  'linework', 'lineart', 'cel shading', 'flat color', 'soft shading',
  'shading transitions', 'high contrast', 'low contrast', 'muted saturation',
  'film grain', 'material texture', 'texture detail', 'bokeh', 'render',
  'photorealistic', 'photoreal', 'best quality', 'high quality', 'masterpiece',
  'ultra detailed', 'highly detailed', 'extremely detailed', '8k', '4k',
]

function isStyleNoiseTag(tag) {
  const low = String(tag || '').toLowerCase().trim()
  if (!low) return true
  if (STYLE_NOISE_EXACT.has(low)) return true
  return STYLE_NOISE_PHRASES.some((p) => low.includes(p))
}

export function stripStyleNoise(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => {
      const low = t.toLowerCase()
      return !isStyleNoiseTag(low)
    })
    .join(', ')
}

// 主体是「成年/老年男性 + 制服/工装」，模型就会退回写实平涂（2026-11-10 D/F/J 组踩过）。
// 立绘在 prompt 末尾把画法词再说一遍，把风格权重拉回来。
const EMPHASIS_RE = /shading|lineart|outline|gradient|skin|render|texture/i
/**
 * 会把线稿推成「水彩厚涂」的词（2026-11-29，用户 m20781 第三次说「画风根本就没改」）。
 *
 * 起因：立绘/展示图的 subject 里都调了 `styleEmphasis(p.style)`，它按 EMPHASIS_RE 从
 * positive 里挑 6 个画法词强调 —— 挑出来的正好是
 * `soft painterly shading` / `watercolor-like soft gradient shading` / `high detail rendering`。
 * 这三句排在 subject 里、权重高于尾部 extra，所以哪怕 styleTags 已经换成干净的
 * `PORTRAIT_STYLE_BASE`、extra 里写满 flat cel shading，模型还是照 painterly 画 ——
 * 等于「锁在后面，厚涂在前面」。
 *
 * flat 模式把这类词整体剔掉：只留「细线 + 淡轮廓」这种与平涂相容的强调。
 */
const FLAT_STRIP_RE = /painterly|watercolor|gradient|high detail|thick|heavy|texture/i

export function styleEmphasis(styleId, { flat = false } = {}) {
  const st = getStyle(styleId)
  if (!st) return ''
  const src = (hasCjk(st.positive) || hasCjk(st.negative)) ? (enOf(st.id, st)?.positive || st.positive) : st.positive
  return String(src || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => EMPHASIS_RE.test(t))
    // 2026-11-12：EMPHASIS_RE 里的 skin 会命中 `translucent luminous skin`，
    // 于是「皮肤透光」被**重新塞回主体**，把 portrait 刚剔掉的又加了回来。
    // 画法该强调，但凡带发光/幼化效果的一律不强调。
    .filter((t) => {
      const low = t.toLowerCase()
      return !SHOWCASE_STRIP_TAGS.some((bad) => low === bad || low.includes(bad))
    })
    .filter((t) => !(flat && FLAT_STRIP_RE.test(t)))
    .slice(0, 6)
    .join(', ')
}

/**
 * 去掉重复的 tag，保留第一次出现的位置。
 *
 * 为什么要它（2026-11-12 用户报"参照参考图还是不一样 + 头这么大"）：
 * 展示图的最终 prompt 由「性别/年龄 + showcaseEn + characterAnchor + 用户备注」
 * 拼起来，而 showcaseEn 是文本 AI 写的、characterAnchor 来自角色卡 ——
 * 两处都会写脸和服装，实测 CH36 的整段面部+服装描述**重复了整整两遍**（约 200 字符）。
 *
 * 重复的后果不是"更准"而是"更重"：模型把重复出现的特征当成最高优先级，
 * 于是画面上脸部占比越来越大（头显大），参考图里"整个人在场景里"的信息被压掉。
 *
 * 判等用归一化后的完整 tag（去空格、小写），不做模糊匹配 ——
 * "dark brown eyes" 和 "brown eyes" 是两件事，不能合并。
 */
export function dedupeTags(text, { keepTail = 0 } = {}) {
  const src = String(text || '')
  if (!src) return src
  const all = src.split(',').map((t) => t.trim()).filter(Boolean)
  if (!all.length) return ''

  // keepTail：末尾这几个 tag **允许**与前文重复，不参与去重。
  //
  // 为什么需要（2026-11-12 实测）：styleEmphasis 会刻意把 6 个画法 tag 再写一遍到 prompt 末尾，
  // 用"重复"来把画风权重压到最后一段 —— 这是设计，不是手滑。
  // 一刀切去重会把尾部强调全吃掉，画风稳定性反而下降（verify-shot-style 抓到了这条回归）。
  const tailStart = keepTail > 0 ? Math.max(0, all.length - keepTail) : all.length
  const head = all.slice(0, tailStart)
  const tail = all.slice(tailStart)

  const seen = new Set()
  const out = []
  for (const t of head) {
    const key = t.toLowerCase().replace(/\s+/g, ' ')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  for (const t of tail) out.push(t)
  return out.join(', ')
}

/**
 * 把 `extra`（通常是文本模型写的画面描述）里**已经出现在 anchor 中**的 tag 删掉。
 *
 * 为什么需要（2026-11-12 CH36 实测）：
 *   展示图的最终 prompt = 风格 + showcaseEn + characterAnchor。
 *   而 showcaseEn（文本 AI 写的）里本身就抄了一整段脸和服装 ——
 *   和 characterAnchor 从角色卡给出的那段**逐 tag 相同**，只是字符串拼接两次。
 *   结果：整段约 200 字符的面部+服装描述在 prompt 里出现两遍。
 *
 *   dedupeTags 抓不到它，因为这两份不是同一个 tag，是"两个来源各写了一遍同样的 tag 列表"。
 *   所以要在拼接**之前**按 anchor 的 tag 集合去剔除。
 *
 * 只删 anchor 里有的；anchor 里没有的新信息（动作、场景、光线）一律留着。
 */
export function dropTagsAlreadyIn(text, anchorText) {
  const anchor = String(anchorText || '')
  if (!anchor) return String(text || '')
  const have = new Set(
    anchor.split(',').map((t) => t.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean),
  )
  if (!have.size) return String(text || '')
  const out = []
  for (const raw of String(text || '').split(',')) {
    const t = raw.trim()
    if (!t) continue
    if (have.has(t.toLowerCase().replace(/\s+/g, ' '))) continue
    out.push(t)
  }
  return out.join(', ')
}

export function composePrompt({ styleId, subject, characters = '', shotSize = '', extra = '', continuity = '', portrait = false, showcase = false, scene = false, styleOverride = '' }) {
  const st = getStyle(styleId)
  // 三种取风格的方式：
  //   立绘 portrait  → 连景深都剔（立绘不该有 bokeh）
  //   展示图 showcase → 只剔「发光/洗白」，保留景深（2026-11-12）
  //   分镜 scene     → 比展示图再一档：有方向的光留，没方向的整体泛光也剔（2026-11-13）
  //   其它（场景卡等）→ 照旧全保留
  // styleOverride：整段顶替风格串（立绘用 PORTRAIT_STYLE_BASE，甩掉 painterly/watercolor/高细节）。
  // 中文风格串（2026-12-03，用户 m07771）：出图前必须换成英文 tag。
  // 有译文用译文；没有（还没翻 / 翻失败）就退回原文 —— 宁可中文照发，也不卡住出图。
  const zhStyle = hasCjk(st.positive) || hasCjk(st.negative)
  const enStyle = zhStyle ? enOf(st.id, st) : null
  const posText = enStyle ? enStyle.positive : st.positive
  const styleTags = styleOverride || (portrait
    ? stripPortraitAtmosphere(posText)
    : showcase || scene ? stripShowcaseAtmosphere(posText) : posText)
  const parts = [styleTags]
  if (continuity) parts.push(continuity)
  if (shotSize) parts.push(shotSize)
  if (characters) parts.push(characters)
  if (subject) parts.push(subject)
  if (extra) parts.push(extra)
  // 最后统一去重：多来源拼接必然产生重复（角色卡 + 文本模型写的描述 + 用户备注），
  // 重复会把注意力拉到那几句上，脸越画越大、场景被压掉。
  //
  // 但要放过 extra 这一段：它通常是 styleEmphasis() 产出的"尾部画风强调"，
  // 靠**故意重复**把画风权重压到最后。把它去掉了，画风稳定性会下降
  // （verify-shot-style 专门钉着这条）。
  const extraCount = extra ? extra.split(',').map((t) => t.trim()).filter(Boolean).length : 0
  return dedupeTags(parts.filter(Boolean).join(', '), { keepTail: extraCount })
}

export function composeNegative(styleId, extra = '', priority = '') {
  const st = getStyle(styleId)
  // priority 放最前（2026-11-12）：ComfyUI 的 CLIPTextEncode 是 77 token 硬截断，
  // 长负向里排在末尾的词根本进不了模型。展示图的反发光词必须顶到最前面，
  // 否则「正向剔了发光、负向也写了 overexposed，图还是白成一片」。
  const enNeg = (hasCjk(st.positive) || hasCjk(st.negative)) ? enOf(st.id, st) : null
  return [priority, BASE_NEGATIVE, enNeg ? enNeg.negative : st.negative, extra].filter(Boolean).join(', ')
}

/** 给 LLM 看的风格清单（用于让它推荐或让用户挑）。走 resolved，增删改实时生效。 */
export function styleMenuForLlm() {
  return Object.values(resolved())
    .map((s) => `- ${s.id}｜${s.label}：${s.desc}（适用：${s.recommend}）`)
    .join('\n')
}

/**
 * 给「生成 / 重写角色描述」这类 LLM 调用看的画风上下文（中文，不是出图 tag）。
 *
 * 为什么用 resolved() 而不是 getStyle()：getStyle 对未知 id 会回退到内置 cel，
 * 那会把赛璐璐画法硬塞给一个「风格已被删 / id 打错」的项目，反而制造画风不符。
 * 这里查不到就返回空串，调用方整段不注入，让模型照原文和角色卡写。
 *
 * 注意：这段只是**上下文**，绝不把画法 positive tag 写进角色卡描述 ——
 * 画法由 composePrompt 的风格锁统一给，重复写进卡里只会打架、还会写死人物。
 */
export function styleContextForLlm(styleId = '') {
  const all = resolved()
  const st = all[String(styleId || '').trim()]
  if (!st) return ''
  const lines = [`【本项目画风】${st.label || ''}`]
  if (st.desc) lines.push(`画法：${st.desc}`)
  if (st.tip) lines.push(`要点：${st.tip}`)
  lines.push(`写描述时：把上面画法落到看得见的具体细节（线条、上色方式、光影质感、材质、配色倾向、氛围），别只重复风格名；原文 / 角色卡没写的细节别编造，也别把画法词、质量标签堆砌写进角色或画面内容里。`)
  return lines.join('\n')
}

/** 角色类描述的规矩：只写角色本身，画法词一个都不许混进来。 */
export const STYLE_RULE_FOR_PROFILES = `【写角色描述的规矩（重要）】
- 上面这个项目画风只是**上下文**，不是让你把画法写进角色卡。
- 只写角色本身：长相（年龄感 / 身高体型 / 脸型五官 / 肤色 / 发型发色）、服装（从里到外、颜色、材质）、鞋、配饰、气质、随身物件。
- **绝对不要写**画法词、配色方案、镜头 / 景别、风格名、英文画法 tag —— 那些由出图 prompt 的风格锁统一给，写进来只会重复打架。
- 服装与道具别跟这个画风明显打架（比如水墨写意国风里别整一身赛博机械铠甲），但**不强制**改成古装或现代：原文写了什么就写什么，人物形象优先听原文与角色卡。
- 原文没写的外形字段仍写「原文未细写」，不许编造；不许把别的角色的长相串过来。
- **逐项写具体**：长相 / 服装 / 鞋 / 配饰 / 气质 / 随身物件按上面清单逐项落到能出图的具体描述（是哪个形状、什么颜色、什么材质、怎么穿），少用「精致」「好看」「有气质」这类空词，换成具体是什么样。
- **别套通用模板**：不要把每个角色都写成同一套「年龄 + 脸型 + 服装」的填空句式；按这个角色真正有的特征写，该详该略看角色本身。
- **别把过程写进角色**：画法词、配色方案、镜头 / 景别、风格名、质量标签堆砌、以及 JSON / 坐标 / 生成步骤都不是角色描述，不要写进去。
- **修订时保留未要求改的内容**：只改被点名要改的地方，没要求改的外形 / 服装 / 道具原样留着。`

/** 分镜 / 场景画面描述的规矩（适配版）：允许写背景，但不许写死画法词。 */
export const STYLE_RULE_FOR_SHOTS = `【写画面描述的规矩（重要）】
- 上面这个项目画风只是**上下文**：你要写的是这一镜**画面里看得见的内容**（谁在哪、什么姿势、前景中景背景各有什么、光源方向、时间天气、色彩倾向、情绪）。
- 可以且应该写背景与画面内容；但**别写死画法词 / 风格名 / 英文画法 tag**（如「赛璐璐」「水彩渐层」「soft pastel illustration」这类），让画面内容与这个画风自然相容即可 —— 画法由出图 prompt 的风格锁统一给。
- 角色外形照角色卡，别在分镜里另编一套长相、别写死五官。
- **逐项写具体**：按「主体与动作 → 相关外观 → 场景（前景 / 中景 / 背景）→ 构图与景别 → 光线（方向、质感）→ 材质 → 配色倾向 → 情绪」逐项落到画面上真正看得见的东西；少用「好看」「有氛围」「精致」「很有感觉」这类空词，换成具体是什么样。
- **别编造**：原文 / 角色卡 / 项目画风里没写到的细节不要凭空发明；不确定的留白，别替用户补事实。
- **别套通用版式**：不要把每一镜都写成同一个「近景—中景—远景」或「主体 + 背景 + 氛围」的填空模板；按这一镜真正发生的内容写，该简就简、该细就细。
- **别把过程写进画面**：JSON 字段说明、坐标 / 布局换算、生成步骤、以及 best quality / masterpiece 这类质量标签堆砌都不是画面内容，不要写进描述。
- **修订时保留未要求改的内容**：重写某一镜时只改被点名要改的地方，其余原样留着。`
