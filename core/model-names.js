/**
 * 模型昵称表。
 *
 * 为什么要有：ComfyUI 列出来的是一串文件名
 * （`playground-v2.5-1024px-aesthetic-fp16.safetensors`），
 * 在界面上根本看不出它是「写实影调」还是「二次元」。用户选模型的时候
 * 得先记住文件名对应的风格，这不应该。
 *
 * 2026-11-08 用户两次纠正后的最终要求：**名字就是画风类别**，像「什么风」那样。
 *   · 第一版写成「丹青旧册」「墨痕仙踪」→ 错：意象词，看不出画什么
 *   · 第二版写成「二次元 · 赛璐璐动画」→ 还是错：像分类标签，不像画风
 *   · 现在 → 直接以「XX风」收尾，看到名字就知道出图会是什么调子
 *
 * 命名规则：
 *   ① 一律以「风」收尾，读起来就是画风
 *   ② 名字只讲**画面长什么样**，不讲「适合干什么」（用途写在 note 里）
 *   ③ 真名放括号 —— 换机、重装、看 ComfyUI 日志时能对上
 *   ④ 名字之间不能重复，否则「选哪个」还是靠猜
 */

/** 架构标签：让用户一眼看出这是哪个世代的东西。 */
const ARCH_TAG = {
  sdxl: 'SDXL',
  sd35: 'SD3.5',
  flux2: 'FLUX.2',
  qwen: 'Qwen-Image',
  qwenEdit: 'Qwen-Edit',
  zimage: 'Z-Image',
  anima: 'Anima',
  newbie: 'NewBie',
  moss: 'MOSS-Image',
  krea: 'Krea 2',
}

/** 文件名 → { name, note } */
export const MODEL_NICKNAMES = {
  // ---------------------------------------------------------------- 原有五位（SDXL）
  'NoobAI-XL-v1.1.safetensors': {
    name: '赛璐璐动画风',
    note: 'Danbooru tag 血统最纯。平涂色块、清晰描边，就是电视动画那种质感。同人图和角色设定图最稳。',
  },
  'GuoFeng4_XL_2.5D.safetensors': {
    name: '水墨国风',
    note: '宣纸质感、晕染笔触、古风服饰。仙侠古风人物与山水背景，要「国画」不要「日漫」。',
  },
  'animagine-xl-4.0-opt.safetensors': {
    name: '日系精细插画风',
    note: '840 万张动漫图训练。光影层次比 NoobAI 丰富，接近商业插画成品的完成度。',
  },
  'playground-v2.5-1024px-aesthetic-fp16.safetensors': {
    name: '百搭构图风',
    note: '构图与配色最讨喜，题材不限。不知道选哪个的时候先用它，出错概率最低。',
  },
  'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors': {
    name: '写实电影风',
    note: '皮肤有毛孔、光影有层次，戏剧性打光。要「照片」而不是「画」时选它。',
  },

  // ---------------------------------------------------------------- 新增 SDXL
  'ponyDiffusionV6XL_v6.safetensors': {
    name: '百搭二次元风',
    note: '画质不是最强，但社区 LoRA 生态最大。想要现成的角色/服装/姿势模型叠加时，先看它兼容没。',
  },

  // ---------------------------------------------------------------- SD3.5
  'sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors': {
    name: '现代插画风',
    note: '和 SDXL 完全不同的另一套架构，提示词理解更接近自然语言。想要「不那么 SDXL」的味道时试它。',
  },

  // ---------------------------------------------------------------- FLUX.2
  'flux-2-klein-4b.safetensors': {
    name: '场景改绘风',
    note: '4B 就能文生图 + 看图改图。换场景、换装、保持同一张脸，显存占用最小的一档。',
  },

  // ---------------------------------------------------------------- Qwen
  'Qwen_Image-Q4_K_M.gguf': {
    name: '中文海报风',
    note: '唯一能把中文字写对的。海报、招牌、漫画对话框、带字的界面截图，别的模型都是糊的。',
  },
  'qwen-image-edit-2511-Q4_K_M.gguf': {
    name: '多角度转绘风',
    note: '给一张图 + 一句话，换场景换装、保持同一张脸。跨形态保脸和分镜一致性主力。',
  },

  // ---------------------------------------------------------------- Z-Image
  'z_image_turbo_int8_convrot.safetensors': {
    name: '极速试稿风',
    note: '8 步出图，速度最快的一档，中文提示词也吃。适合大批量试构图、挑方案。',
  },

  // ---------------------------------------------------------------- Anima
  'anima-aesthetic-v1.1.safetensors': {
    name: '轻量插画风',
    note: '2B 小身板，8G 卡跑起来最轻松。头像、半身像、轻量插画的性价比首选。',
  },

  // ---------------------------------------------------------------- NewBie
  'NewBie-Image-Exp0.1-bf16.safetensors': {
    name: '新锐二次元风',
    note: 'lumina2 血统的新架构，画风与 SDXL 那批明显不同。想看「不一样的二次元」时试它。',
  },

  // ---------------------------------------------------------------- Krea 2（2026-11-10）
  // 实测：结构最准、细节最锐，带一层胶片颗粒，8 步就出。写实街景和厚涂插画都吃得下。
  'krea2_turbo_fp8_scaled.safetensors': {
    name: '高清胶片风',
    note: '8 步出图，最快也最锐。街景、写实人像、厚涂插画都压得住，出一版看构图最省时间。参考图看提示词：写「还是图里这个人」才保得住人。',
  },
  'krea2_raw_fp8_scaled.safetensors': {
    name: '写实胶片风',
    note: '同门的全量版，比 turbo 慢，细节更耐看。要「像照片」又不想用 SDXL 那批的时候试它。',
  },

  // ---------------------------------------------------------------- MOSS-Image（2026-11-10）
  // 实测：参考图遵从度最高 —— 给一张男生全身图 + 冲突提示词，它照样把那个男生保住，
  // 只换背景。跨形态保脸、换装都靠这个。代价是慢（t2i 约 100 秒、编辑约 160 秒）。
  'moss_image_sft_bf16.safetensors': {
    name: '轻小说CG风',
    note: '皮肤软、眼睛亮，轻小说封面那种质感。画面里写中英文最准；给参考图时连衣服都不让动，跨形态保脸首选。慢，一张 100 秒起。',
  },
  'moss_image_base_bf16.safetensors': {
    name: '轻小说插画风',
    note: '同门的基础版，没做审美微调，更素。想要「不油」的轻小说插画感时试它；编辑同样走参考图 LoRA。',
  },
  'moss_image_sft_int8_convrot.safetensors': {
    name: '轻小说CG量化风',
    note: 'sft 版的 int8 量化档，省显存，画质略降。8G 卡上同时开别的程序时用它。',
  },
  'moss_image_base_int8_convrot.safetensors': {
    name: '轻小说插画量化风',
    note: '基础版的 int8 量化档，最省显存的一档，细节最弱。只用来快速看构图。',
  },
}

/** 拿显示名：风格名 + （真名）。认不出来的就用原文件名。 */
export function modelLabel(file) {
  const m = MODEL_NICKNAMES[file]
  if (!m) return file
  return `${m.name}（${file}）`
}

/** 拿纯风格名（不含真名），给地方小的按钮用。 */
export function modelShortName(file) {
  return MODEL_NICKNAMES[file]?.name || file
}

/** 拿说明；没有就给空串。 */
export function modelNote(file) {
  return MODEL_NICKNAMES[file]?.note || ''
}

/** 这批模型是不是本地 ComfyUI 的（只有它需要昵称）。 */
export function isLocalCheckpoint(providerId) {
  return providerId === 'comfyui'
}

/** 架构标签，给界面打角标用。 */
export function modelArchTag(arch) {
  return ARCH_TAG[arch] || ''
}
