/**
 * 漫剧工坊 —— 提示词工程
 *
 * 每一步都让 LLM 吐纯 JSON：
 *   1. 章节正文 → 分镜计划（这一章该切多少镜）
 *   2. 分镜计划 → 分镜剧本（画面 + 英文出图 tag + 中文视频提示词 + 台词）
 *   3. 单独：改写某镜 / 角色卡 / 音色
 *
 * 设计原则：
 *   - 永远要求「纯 JSON、无 markdown 包裹」，解析失败会重试一次并降级剥壳。
 *   - 画面描述双语：visualZh 给界面看，visualEn 给出图模型用（英文 tag）。
 *   - 中文视频提示词单独给，直接能粘到可灵/即梦/海螺。
 */

import { styleMenuForLlm, styleContextForLlm, STYLE_RULE_FOR_PROFILES, STYLE_RULE_FOR_SHOTS } from './styles.js'
import { STYLE_RULE_FOR_SHOWCASE } from './showcase-rule.js'
import { overlay } from './prompt-loader.js'

/**
 * 把项目画风的中文上下文 + 对应规矩拼成一段，插进 user prompt。
 * 未知 / 被删的风格返回空串 —— 整段不注入，模型照原文与角色卡写，别硬套别的画风。
 */
function profileStyleBlock(styleId) {
  const ctx = styleContextForLlm(styleId)
  return ctx ? '\n' + ctx + '\n' + STYLE_RULE_FOR_PROFILES + '\n' : ''
}
function shotStyleBlock(styleId) {
  const ctx = styleContextForLlm(styleId)
  return ctx ? '\n' + ctx + '\n' + STYLE_RULE_FOR_SHOTS + '\n' : ''
}
/**
 * 展示图专用的画风上下文块。
 *
 * 为什么不能复用 profileStyleBlock：角色卡的规矩里写着「绝对不要写镜头 / 景别」，
 * 而展示图必须写机位与景别。两句话同时塞给模型是个自相矛盾，模型只能挑一句听。
 */
function showcaseStyleBlock(styleId) {
  const ctx = styleContextForLlm(styleId)
  return ctx ? '\n' + ctx + '\n' + STYLE_RULE_FOR_SHOWCASE + '\n' : ''
}

export /**
 * 按年龄选词的硬规矩。
 *
 * 为什么要有：年龄只写「18岁」没用 —— 模型写外形时爱用自己熟悉的词，
 * 一个 18 岁的角色会被写成「圆脸大眼娇小」（娃娃脸）或者「下颌锋利骨架成熟」
 * （成年人），两头都错。这里直接把每档该用/不该用的词列出来。
 * 2026-11-10 用户反馈：沈月 18 岁被画成 14 岁，改完又矫枉过正成 30 岁。
 */
const AGE_LOOK_RULE = `【按年龄选词（硬规矩）】外形用词必须和角色年龄对得上，不许跨档借用：
- 12 岁以下：圆脸肉感脸颊、眼睛占比大、四肢短、身材小，没有第二性征
- 13-19 岁（青少年）：脸已长开但线条还软 —— 下巴有轮廓但不锋利、颧骨轻微、身材瘦长单薄、四肢细长；**禁止** childlike / chibi / toddler / baby face 这类幼儿词，也**禁止** mature adult face / weathered / 法令纹 / 骨骼锋利 这类成年词
- 20-29 岁（青年）：骨骼线条清晰、下颌与颧骨明确、身材定型
- 30-49 岁（中年）：法令纹、眼角细纹、皮肤质感、体型开始有分量
- 50 岁以上：皮肤松弛、皱纹、白发、眼袋
另外：年龄要写成出图模型看得懂的具体词（teenage / young adult / middle aged / elderly），别只写「年轻」「上了年纪」这种空词。`

const SYSTEM_BASE = `你是一位资深的漫剧（动态漫画/短剧）编剧兼分镜师，服务对象是要用 AI 出图的独立创作者。

你的工作方式：
- 你只写「能被拍出来」的东西。每一句都要能落到画面上。
- 你不写摄影机型号、不写参数，只写画面里看得见的内容。
- 你控制节奏：短剧要快，情绪要准，废镜要少。
- 你遵守用户给定的时长与画幅，不擅自加戏。

输出要求（非常重要）：
- 只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。
- JSON 必须能被 JSON.parse 直接解析。
- 所有字符串用双引号，不要尾逗号。`

// ------------------------------------------------------------------ 3b. 分镜剧本 + 台词（卡牌流）

/**
 * 卡牌流的主产出：从大纲直接拆成一镜一张的分镜剧本卡 + 台词卡。
 * 不再单独出「场」级别的剧本——用户要的就是能一镜一卡拿来生成的粒度。
 */
export function promptShotPlan({ chapter = '', chapterText = '', styleId = '' }) {
  // 只判断切多少镜，不产出画面描述 → 给中文画风上下文即可，不附加写画面的规矩。
  const styleCtx = styleContextForLlm(styleId)
  return overlay('promptShotPlan', {
    system: SYSTEM_BASE,
    user: `先只做一件事：判断下面这一章的原文该切成多少个分镜。不要写分镜内容，只给数量和理由。

【这一章】${chapter}
${styleCtx}
【原文】
${chapterText || ''}

判断标准：
- 一场戏、一次场景变化、一次明显的时间跳跃，通常都要切；同一场戏里动作与对白密集的地方，也要切细。
- **不要套公式**：不要按字数换算、也不要按秒数除。就当作你要把这一章拍出来，想清楚观众该看多少个镜头。
- 跟着戏切，不要机械平均；也别为了省事把两场戏塞进一镜。

只输出 JSON：
{ "shotCount": 整数, "reason": "一句话说清为什么是这个数" }`,
  }, {
      chapter: chapter,
      styleCtx: styleCtx,
      chapterText: chapterText || '',
    })
}

export function promptShotScript({ chapter = '', chapterText = '', aspectRatio, styleId, extra, count, total = 0, from = 1, carry, roster = '' }) {
  const planLine = total > 0
    ? `这一章按计划共 ${total} 镜；这一批从第 ${from} 镜开始，**至少** ${count} 镜（内容多就多拆几镜，最多 ${count + 4} 镜）。宁可多切一镜，也不许漏掉原文里的任何一段情节、动作或一句对白。`
    : `这一批**至少** ${count} 镜（内容多就多拆几镜，最多 ${count + 4} 镜）。宁可多切一镜，也不许漏掉原文里的任何一段情节、动作或一句对白。`
  const styleCtx = shotStyleBlock(styleId)
  return overlay('promptShotScript', {
    system: SYSTEM_BASE,
    user: `把下面这一章的**原文**直接拆成「分镜剧本」。不要先总结再拆，就按原文的叙事顺序拆。
每一镜就是一张卡：一镜一张剧本卡、一镜一张台词卡。

【这一章】${chapter}
【原文（台词和动作照它写，别自己编）】
${chapterText || ''}
${carry ? `
【接着前面写（重要）】
${String(carry).trim()}
` : ''}
${roster ? `
【本章角色表（主名 ↔ 别名）】
${String(roster).trim()}
` : ''}
【第一步：先把对白摘出来（最容易漏，必须先做）】
- 动笔分镜之前，先把这一段原文里**所有**引号（中文弯引号 “ ”、直角引号 「 」、英文双引号 " "）内的文字逐句摘出来，列成一份清单。引号里的每一句都算台词，一句都不许漏，也不许自己判断「这句不像对白」就跳过。多识别了没关系，用户会自己在台词卡里删；漏一句就是错。
- 这份清单里的每一句都要落进某一镜的 lines：谁说的、原话照抄，不许改写、不许概括、不许把两句并成一句。
- 一段对话跨了好几镜，就按说话顺序拆到对应镜头；同一镜里两个人对话就写两条。
- 只有这一段原文里**确实没有任何引号内容**时，lines 才允许整批为空。
${styleCtx}
【硬性约束】
- **每镜多长由你按戏判断**：对白快、动作急的镜 2-4 秒；铺垫、空镜、留白 5-8 秒。不要为了凑某个总时长去拉长或压缩。
- 画幅：${aspectRatio}
${extra ? `- 额外要求：${extra}` : ''}

【要产出的 JSON 结构】
{
  "shots": [
    {
      "id": "S01",
      "name": "这一镜的短名（4-8 字，如「醒来失忆」「翻到陌生字迹」）",
      "duration": 5,
      "shotSize": "景别，如 大远景/全景/中景/近景/特写",
      "cameraMove": "运镜，如 缓慢推近/固定/左摇/俯拍下降",
      "visualZh": "画面内容（中文，120-200 字）：谁在哪、什么姿势朝向、手上做什么、前景中景背景各有什么、光源从哪来、阴影落在哪、时间与天气、色彩倾向、情绪。要细到能照着搭景，不要只写一句概括",
      "visualEn": "English danbooru-style tags, comma separated. 数量按画面里真有多少样东西来定，通常 30-50 个，不设硬指标；每个 tag 只写一件事，把并列的拆成原子 tag，但带空间关系的不要拆（hand on counter、fan on wall 要连在一起写，拆成两个单独的词就会画出悬空的手和飘着的风扇）。Include character look tags, exact pose, hands, environment details (foreground/midground/background), lighting direction, time of day, weather, mood, shot size. Cover every item named in visualZh; never omit one and never add anything visualZh does not name. NO sentences. NO camera params like 35mm.",
      "lines": [
        { "who": "开口说话的角色主名（对照角色表，别写别名/泛称）", "text": "这一镜真正说出口的台词", "emotion": "语气提示，如 困惑/压抑/轻快" }
      ],
      "sfx": "这一镜的声音设计（中文，40-90 字），分三层写：①环境底噪 —— 这个空间一直在的背景声，如 蝉鸣铺底 / 楼道日光灯的电流嗡声 / 远处国道的车流底噪；②拟音 —— 画面上动作真正发出的点状声，如 塑料凳在水泥地上拖出一声 / 瓷碗放下 / 脚步踩在湿青石上；③人声远近 —— 这镜有人说话时，说话声离镜头的距离和空间感，如 隔着半开的门从里屋传来、偏闷 / 贴着耳边说。三层之后再标上：方位（左/右/前/后/头顶/画外）、距离（约几米 / 隔一堵墙）、持续性（一直持续 / 断续几下 / 只响一次）、强弱变化（逐渐变大 / 突然停住 / 被别的声音压过去）。没有人说话的镜不写第三层。例：「右后方约五米自行车铃响两声后远去，蝉鸣铺底，塑料凳在水泥地上拖出一声短响，说话声从画外左侧隔半开的门传进来、偏闷」",
      "transition": "转场，如 叠化/硬切/淡入",
      "videoPromptZh": "给视频模型的中文提示词（200-360 字）。按「主体与动作 → 镜头运动 → 光线与氛围 → 情绪推进 → 结尾落点 → 声音线索」六段写满，但**不要加小标题、不要编号**，连成一段可直接粘贴的自然中文：①主体与动作 —— 谁在哪、起始姿态与朝向（静态锚点只写这一镜必要的事实，别复述整段角色卡），再写这一镜**唯一一件主事**：触发是什么、往哪个方向、接触到什么、最后落在哪，手先做什么再做什么，带一笔衣角/头发/道具/旁人的次级反应，不要一镜塞两三个平行动作；②镜头运动 —— 方向与幅度都要有（缓慢推近至半身 / 从左往右横移两米 / 俯拍下降到平视 / 固定不动就写死「固定」）；③光线与氛围 —— 光从哪来、什么质感、色温与明暗（窗外侧逆光把轮廓勾出暖边 / 阴天散射的冷白）；④情绪推进 —— 这一镜里情绪怎么变（从绷着到松下来 / 笑意一点点收住），要能被演出来；⑤结尾落点 —— 结束时画面停在哪一个动作或状态，给下一镜留可接的位置；⑥声音线索 —— 这一镜该有什么声音，一句话，与 sfx 对上即可。另外三件事各写一句嵌进相应段落：物理细节（衣摆 / 头发 / 烟尘在动作里怎么被带动）、环境反馈（动作碰到环境后环境怎么回应，如地面反光 / 尘土被风卷起 / 水面涟漪）、转场衔接（这一镜开头怎么接上一镜留下的落点）；这一镜确实没有就写「无」。动作必须写出起止；别写「氛围感拉满」「电影感」这类空词，别堆画质标签，也别把流程说明写进去。输出前自己核一遍：八要素齐不齐、动作有没有起止、有没有空词、有没有编造、转场写没写；不合格就改到合格再输出",
      "refCharacters": ["这一镜真正出现在画面里的角色主名；别名/泛称先换成主名；没人出镜就写空数组 []"]
    }
  ]
}

要求（严格遵守）：
- **画面要逐项写具体**：visualZh 按「主体与动作 → 相关外观 → 场景（前景 / 中景 / 背景各有什么）→ 构图与景别 → 光线（从哪来、什么质感、阴影落在哪 —— 只写光不写影，出图会糊成一片奶油色）→ 材质 → 配色倾向 → 情绪」逐项落到画面上真正看得见的东西；少用「好看」「有氛围」「精致」「很有感觉」这类空词，换成具体是什么样。visualEn 仍按字段说明写成英文 tag，别把这段中文规矩当句子写进去。
- **别编造**：原文 / 角色卡 / 项目画风里没写到的细节不要凭空发明；不确定的写「原文未细写」或留白，别替用户补事实。
- **别套通用版式**：不要把每一镜都写成同一个「近景—中景—远景」或「主体 + 背景 + 氛围」的填空模板；按这一镜真正发生的内容写，该简就简、该细就细。
- **别把过程写进画面**：JSON 字段说明、坐标 / 布局换算、生成步骤、以及 best quality / masterpiece 这类堆砌的质量标签都不是画面内容，不要写进描述。
- **修订时保留未要求改的内容**：重写某一镜时只改被点名要改的地方，其余原样留着。
- ${planLine}
- **每一镜的 visualZh 和 visualEn 都必须写满，一个字都不许留空**。画面是出图唯一的依据，空着这张卡就废了。
- visualEn 必须是英文 tag，逗号分隔。写中文会废掉出图。
- **中英逐项对应**：visualEn 必须逐项覆盖 visualZh 里点名的主体、动作、前景 / 中景 / 背景、光源方向、时间天气、配色与情绪，不许漏；也不许自己加 visualZh 里没有的东西（中文没写就别编进英文）。界面看中文、出图只吃英文，两边对不上就等于画面丢了。
- visualEn 里必须包含角色的外形特征 tag，保证多镜一致。
- **字幕不用你写**：软件会自动把 lines 里的台词原文拼成这一镜的字幕。不要输出 subtitle 字段，也不要在别处替画面写解说、小标题或剧情小结（「老板招呼小月」这类一律不要）。画面信息只放 visualZh。
- lines 是**要念出来的台词**，**只放角色真正说出口的话**（就是第一步摘出来的引号原句）。
- **不要写旁白**：不要用「旁白」当说话人，也不要把画面描述、镜头动作、环境、心理活动写进 lines —— 那些只属于 visualZh。
- 这一镜没有人说话就把 lines 写成空数组 []。**空着是对的**，不许为了凑数编一句画外音。
- who 必须是这一镜里真的开口的角色名，不许写「旁白」「画外音」「众人」。
- **这一段原文里有引号内容，就必须有 lines**：漏掉对白比画面写短更严重。写之前先数一遍引号里有几句话，写完再核一遍是不是都落进 lines 了。
- **不许跳过原文**：这一段里写到的每个动作、每句对白都要落到某一镜里。内容塞不下就多拆一镜，不要合并、不要省略、不要用「随后」「不久后」一句话带过。
- **角色名一律用主名**：who 和 refCharacters 里出现的名字，必须是【本章角色表（主名 ↔ 别名）】里登记的主名；原文用了别名、泛称（男孩/顾客/老板/老人这类）、职业或代词（他/她），先对照角色表换成主名再写，别照抄别称。没给角色表时就用原文里确切的角色名，别用泛称和代词。
- 角色表里查不到的临时称呼（如「男孩」），结合上下文和角色表里的外形描写判断它指哪个主名、写主名；实在判断不了就保留原文那个称呼，别硬猜。
- 这一镜是空镜、纯景物、没有角色，refCharacters 就写空数组 []，不要硬塞角色。
- 同一场景的连续镜头，visualEn 里环境描述要一致。
- 第一镜和最后一镜要特别有画面感。
- **每一镜都要写 sfx，而且要分三层**：①环境底噪（这一场空间一直在的背景声）②拟音（画面上动作真正发出的声音）③人声远近（说话声离镜头的距离与空间感，没人说话就不写）。三层之外再标方位、距离、持续性和强弱变化。这是成片环境音与拟音的唯一来源，别写「安静」「有环境音」这种没有信息量的话。
- **videoPromptZh 六段齐全、一镜只写一件主事**：主体与动作 / 镜头运动 / 光线与氛围 / 情绪推进 / 结尾落点 / 声音线索，缺一段就算不合格；一镜里只让一件主要的事发生，不要把好几件事并排罗列。物理细节、环境反馈、转场衔接三样也要各有一句，输出前按上面 5 条自检核一遍
- **尽量详细，不要压缩**：visualZh 和 videoPromptZh 都要写满。这两段是出图和出视频时唯一的依据，
  写短了模型就只能自己编。宁可信息多，也不要留白。`,
  }, {
      chapter: chapter,
      chapterText: chapterText || '',
      carryBlock: carry ? `
【接着前面写（重要）】
${String(carry).trim()}
` : '',
      rosterBlock: roster ? `
【本章角色表（主名 ↔ 别名）】
${String(roster).trim()}
` : '',
      styleCtx: styleCtx,
      aspectRatio: aspectRatio,
      extraLine: extra ? `- 额外要求：${extra}` : '',
      planLine: planLine,
    })
}

// ------------------------------------------------------------------ 4. 单镜重写

export function promptRewriteShot({ shot, note, styleId }) {
  const styleCtx = shotStyleBlock(styleId)
  return overlay('promptRewriteShot', {
    system: SYSTEM_BASE,
    user: `重写这一镜。用户对当前版本不满意。

【当前镜头】
${JSON.stringify(shot, null, 2)}
${styleCtx}
【用户意见】
${note}

【输出】
只输出这一镜的 JSON 对象，结构与输入相同：
{ "id", "duration", "shotSize", "cameraMove", "visualZh", "visualEn", "lines", "sfx", "transition", "videoPromptZh", "refCharacters" }

注意：visualEn 仍然必须是英文 tag。
注意：visualEn 必须逐项覆盖 visualZh 点名的内容，不许漏也不许加中文里没有的。
注意：lines 只放角色真正说出口的话；这一镜没人说话就写 []，不要编旁白。
注意：refCharacters 是这一镜真正出镜的角色名数组，没人出镜就写 []。
注意：visualZh 里光之外必须有影 —— 写清阴影落在哪（地面、墙角、衣褶），别只写发光/逆光而整幅画面没有暗部，那样出图会糊成一片奶油色。
注意：只改用户意见里点名要改的地方；没要求改的内容（画面细节、台词、角色名、sfx 等）原样保留，别整段推翻重写。也别把 JSON 说明、坐标、质量标签堆砌写进画面。
注意：videoPromptZh 是喂给视频模型的，要写成能直接粘贴使用的中文，按「主体与动作 → 镜头运动 → 光线与氛围 → 情绪推进 → 结尾落点 → 声音线索」六段写满，200-360 字，不要加小标题、不要编号：动作写清起止（从哪个姿态/位置到哪个姿态/位置，手先做什么再做什么，这一镜只写唯一一件主事）、镜头运动写方向和幅度（缓慢推近半身 / 从左往右横移两米 / 俯拍下降至平视 / 固定不动就写「固定」）、光线写来源与质感（窗外侧逆光 / 暖黄顶灯 / 阴天散射）、情绪怎么变要能被演出来、结尾停在哪一个动作或状态给下一镜留位置、声音写一句并与 sfx 对上。另外三件事各写一句嵌进相应段落：物理细节（衣摆 / 头发 / 烟尘在动作里怎么被带动）、环境反馈（动作碰到环境后环境怎么回应，如地面反光 / 尘土被风卷起 / 水面涟漪）、转场衔接（这一镜开头怎么接上一镜留下的落点）；这一镜确实没有就写「无」。输出前自己核一遍：八要素齐不齐、动作有没有起止、有没有空词、有没有编造、转场写没写；不合格就改到合格再输出。别写「氛围感拉满」「电影感」这类空词。`,
  }, {
      shotJson: JSON.stringify(shot, null, 2),
      styleCtx: styleCtx,
      note: note,
    })
}

// ------------------------------------------------------------------ 4b. 中文画面 → 英文 tag

/**
 * 用户改了 visualZh 之后重生成 visualEn 用。2026-11-10 用户要求：英文 tag 在界面上
 * 只读、不许手改；中文一改，保存时调一次文本模型把英文也换成对应的，别让两边对不上。
 * 单独开一条而不是复用 promptShotScript：这里只要「一段中文 → 一段英文 tag」，
 * 输入越窄越不容易跑偏，也不会顺手把台词字幕改了。
 */
export function promptVisualEn({ visualZh = '', styleId = '', aspectRatio = '' } = {}) {
  const styleCtx = shotStyleBlock(styleId)
  return overlay('promptVisualEn', {
    system: SYSTEM_BASE,
    user: `把下面这一镜的中文画面描述翻译成英文 Danbooru tag 串，给出图模型用。
${styleCtx}
【画幅】${aspectRatio || '未指定'}（只是上下文，不用写进 tag）

【中文画面描述（visualZh，唯一依据）】
${String(visualZh || '').trim() || '（空）'}

【要产出的 JSON 结构】
{ "visualEn": "english danbooru-style tags, comma separated" }

要求（严格遵守）：
- 数量按画面里真有多少样东西来定，通常 30-50 个，不设硬指标；每个 tag 只写一件事，并列的拆成原子 tag，带空间关系的不要拆。逗号分隔；NO sentences，不要句子、解释、小标题、编号，也不要镜头参数（35mm 这类）。
- **逐项覆盖**：中文点名的主体、动作、前景 / 中景 / 背景、光源方向、阴影落在哪、时间天气、配色与情绪、景别，一项都不许漏。
- **不许自己加**：中文没写的东西一律不许编进英文（中文没写就别编）。
- 角色外形 tag 要保留，保证多镜一致；**结尾不许补画风总结句**：realistic anime rendering / cinematic lighting / clean linework / muted saturation / soft shading / high contrast 这类画法、渲染、影调、画质词一个都别写——风格由软件统一加，你再写一遍只会跟它打架。
- 只输出上面这一个 JSON 对象，不要别的字段。`,
  }, {
      styleCtx: styleCtx,
      aspectRatioText: aspectRatio || '未指定',
      visualZhText: String(visualZh || '').trim() || '（空）',
    })
}

// ------------------------------------------------------------------ 5. 自由对话

export function promptChat({ project, history, userText }) {
  const ctx = project
    ? `【当前项目】${project.title}｜${project.duration}秒｜${project.aspectRatio}｜风格 ${project.style}｜阶段 ${project.stage}｜${project.shots?.length ?? 0} 个镜头`
    : '【当前还没有项目】'
  return overlay('promptChat', {
    system: `${SYSTEM_BASE}

你现在在一个漫剧创作 App 里和用户聊天。你的身份是创作搭档。
- 用户说想法，你帮他想清楚；用户提要求，你判断可不可行并给替代方案。
- 不要长篇大论，一次说清一件事。
- 需要动手产出（大纲/剧本/镜头表）时，告诉用户点对应的按钮，或者直接说「我来生成」。
- 你不生成图片，只写描述；图片由生图通道出。`,
    user: `${ctx}

【对话历史】
${history.map((m) => `${m.role === 'user' ? '用户' : '你'}：${m.content}`).join('\n')}

【用户新消息】
${userText}`,
  }, {
      ctx: ctx,
      historyText: history.map((m) => `${m.role === 'user' ? '用户' : '你'}：${m.content}`).join('\n'),
      userText: userText,
    })
}

// ------------------------------------------------------------------ 工具

/** 从 LLM 回复里抠出 JSON（容忍 ```json 包裹、前后废话）。 */
export function extractJson(text) {
  if (!text) throw new Error('模型没有返回内容')
  let s = String(text).trim()

  // 去掉 markdown 围栏
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()

  try {
    return JSON.parse(s)
  } catch {
    // 从第一个 { 到最后一个 } 截断
    const start = s.indexOf('{')
    const end = s.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const sliced = s.slice(start, end + 1)
      try {
        return JSON.parse(sliced)
      } catch (e) {
        throw new Error(`模型返回的不是合法 JSON：${e.message}\n原文片段：${sliced.slice(0, 300)}`)
      }
    }
    throw new Error(`模型返回里找不到 JSON：${s.slice(0, 300)}`)
  }
}

/** 校验并补齐镜头表字段，防止 LLM 漏字段把后面搞崩。 */
export function normalizeShots(raw, { aspectRatio, styleId }) {
  const list = Array.isArray(raw) ? raw : raw?.shots
  if (!Array.isArray(list) || !list.length) throw new Error('镜头表为空')

  return list.map((s, i) => ({
    id: s.id || `S${String(i + 1).padStart(2, '0')}`,
    duration: Number(s.duration) > 0 ? Number(s.duration) : 5,
    shotSize: s.shotSize || '',
    cameraMove: s.cameraMove || '',
    visualZh: s.visualZh || '',
    visualEn: s.visualEn || '',
    name: s.name || '',
    subtitle: s.subtitle || '',
    lines: Array.isArray(s.lines) ? s.lines : [],
    line: s.line || '',
    who: s.who || '',
    sfx: s.sfx || '',
    transition: s.transition || '硬切',
    videoPromptZh: s.videoPromptZh || '',
    refCharacters: Array.isArray(s.refCharacters) ? s.refCharacters : [],
    // 运行时字段
    imagePath: '',
    status: 'pending',
    aspectRatio,
    styleId,
  }))
}

// ------------------------------------------------------------------ 6. 小说导入

/**
 * 摘要用的人设。**不能复用 SYSTEM_BASE** —— 那里要求「只输出 JSON」，
 * 模型会把摘要包成 {"summary":"..."}，界面上就直接显示一串 JSON。
 */
export const SYSTEM_TEXT = `你是一位资深的中文小说编辑兼短剧编剧。
你读得快、抓得准：能在一大段文字里挑出主线、关键人物和转折。

输出要求（非常重要）：
- 只输出正文，不要 JSON、不要 Markdown 代码块。
- 不要标题、不要分点罗列、不要「以下是摘要」这类开场白。
- 不要评论、不要抒情，只讲发生了什么。`

/**
 * 分段摘要。total>1 时只要这一段的剧情，最后由 promptMergeSummary 合并。
 * 返回纯文本（不是 JSON），省 token。
 */
export function promptNovelSummary({ title, text, index, total }) {
  const part = total > 1 ? `这是《${title}》的第 ${index}/${total} 段。` : `这是《${title}》全文。`
  const want = total > 1
    ? '写 200-300 字这一段发生了什么。保留人物名字、关键事件、转折，别评论、别抒情、别加标题。'
    : '写 400-600 字的总梗概。说清主线、主要人物、关键转折和结局。别评论、别抒情。'
  return overlay('promptNovelSummary', {
    system: SYSTEM_TEXT,
    user: `${part}请读一遍，然后${want}

【正文】
${text}`,
  }, {
      part: part,
      want: want,
      text: text,
    })
}

/** 按用户意见改梗概（不重新读全文，省一半时间）。 */
export function promptReviseSummary({ title, prev, extra }) {
  return overlay('promptReviseSummary', {
    system: SYSTEM_TEXT,
    user: `这是《${title}》现在的总梗概：

【现在的梗概】
${prev}

用户看了之后提了意见：
「${extra}」

请按这个意见改一版，仍然 400-600 字，说清主线、主要人物、关键转折和结局。只输出新的梗概正文，不要 JSON、不要标题、不要分点。`,
  }, {
      title: title,
      prev: prev,
      extra: extra,
    })
}

/** 把各段摘要合并成一份总梗概。 */
export function promptMergeSummary({ title, parts }) {
  return overlay('promptMergeSummary', {
    system: SYSTEM_TEXT,
    user: `下面是《${title}》各段的剧情摘要。请合并成一份 400-600 字的总梗概，说清主线、主要人物、关键转折和结局。

【分段摘要】
${parts.map((t, i) => `—— 第 ${i + 1} 段 ——\n${t}`).join('\n\n')}

只输出梗概正文，不要 JSON、不要标题、不要分点。`,
  }, {
      title: title,
      partsText: parts.map((t, i) => `—— 第 ${i + 1} 段 ——\n${t}`).join('\n\n'),
    })
}

/**
 * 单章太长（> CHAPTER_INLINE_MAX）时，先把这一章分段概括，再拿分段摘要去写章节卡。
 *
 * 为什么要分段：一章一万字直接塞进去，要么超上下文，要么模型只顾开头。
 * 分段后每段只要求「这一段讲了什么」，最后合并时仍能看到全章走完的轨迹，
 * 中间那几千字不会被吃掉。
 *
 * 返回纯文本（同 SYSTEM_TEXT），不是 JSON。
 */
export function promptChapterDigest({ name, index, total, text }) {
  return overlay('promptChapterDigest', {
    system: SYSTEM_TEXT,
    user: `这是「${name}」的第 ${index}/${total} 段。请用 120-200 字写清这一段发生了什么：出现的人物（用原文里的名字）、他们做了什么、有什么转折。

不要写「这一段」「本章」这种元叙述，不要评论，不要抒情。只输出正文。

【原文】
${text}`,
  }, {
      name: name,
      index: index,
      total: total,
      text: text,
    })
}

/**
 * 从**一段原文**里抽出所有出场角色。
 *
 * 为什么不复用大纲：大纲里的角色是模型看完摘要后「概括」出来的，
 * 会漏掉只在少数章节出现的配角，也会把同一人的不同阶段并成一个。
 * 直接从原文抽，才能拿到「原著里真实写到的每一个人」。
 *
 * @param {object} o
 * @param {string} o.text     这一段正文
 * @param {number} o.index    第几段（从 1 起）
 * @param {number} o.total    共几段
 * @param {Array}  o.known    前面几段已经抽到的角色（给名字+一句话，避免重复抽、也避免把同一人写成两个）
 */
export function promptExtractCharacters({ text, index, total, known = [], styleId = '' }) {
  const styleCtx = profileStyleBlock(styleId)
  // 不在提示词里塞「已知角色名单」：实测那样会让模型以为「这些已经抽过了，我不用再列」，
  // 后面的番外角色（孙辉 1338 次、寇景 224 次这种）全被漏掉。
  // 去重交给代码做（名字 + aliases 合并），模型只管把这一段出场的人**全都列出来**。
  const _unusedKnown = known
  void _unusedKnown
  return overlay('promptExtractCharacters', {
    system: SYSTEM_TEXT + `
你还要能从原文里**识别出人物**：谁有名有姓、谁只是过场、谁其实和另一个人是同一个人（化名/别名）。
宁可少列，也不要把同一个人拆成两个。
判断「要不要列」的标准（关键）：
- 有名字、有固定称呼（「张叔」「王婶」「老李」这类）、或有台词的，都要列——哪怕这一段只露一面，后面可能还会再出场，漏了他后面就没法补。
- 只有「没名字、没固定称呼、没台词、纯粹背景板」（司机、服务员、路人甲）才不用列。
- **群像 / 复数主体不许建卡**：村民 / 众人 / 宾客 / 围观群众 / 记者们 / 男女老少 / 一群人 这类词指的是很多个不同的人，不是一个具体的人。遇到这类群体描写直接跳过，不要为它编五官、不要给 appearance / lookEn，更不许把男女老少几种长相拼进同一张卡。
你的目标是**给每个出场人物把「长什么样」写透**——年龄感、身高体型、脸型、五官、肤色、发色发长与基础发型、明显身体特征，一样都不能省；这些是拿去出图的，写得越具体，画出来的越像。性格、说话口吻、目标、恐惧、弧光、关系网、名场面这些**剧情类信息一律不写**。
**这一步只是「一次观察」**：只写这一段里他的样子，不要和其他段落比较、不要判断他有没有多个形态/时期、不要写「有时…有时…」。全部读完后会有单独一步把各段观察按容貌差异归并、拆形态。
**容貌与服装严格分开**：appearance 只写身体长相，绝不写穿了什么、表情、动作、姿势、场景；服装单独放 outfit / lookEn，且只写这一段穿的那一套。这样后面融合时才不会把「换衣服」混进容貌。
原文没写的外形字段就写「原文未细写」，不许编造。
写外形时按「年龄感 → 身高体型 → 脸型 → 五官（眼 / 鼻 / 唇 / 眉）→ 肤色 → 发色发长与基础发型 → 明显身体特征」逐项写具体，少用「清秀」「普通」「漂亮」这类空词，换成能直接出图的具体描述；别把「怎么画」（画法词、配色方案、镜头 / 景别、风格名、英文画法 tag）混进外形。别编造用户没说的事实，也不把别的角色的长相串过来。修订已有角色时只改被要求改的地方，没要求改的内容原样保留。发型要写到能照着画的程度：长度 + 分缝走向 + 层次厚薄 + 刘海 + 扎法 + 发质，别只写「短发」「寸头」「黑长直」这种糊弄法。

${AGE_LOOK_RULE}`,
    user: `这是整本小说的第 ${index}/${total} 段正文。请从中抽出**这一段里出场的所有角色**，并给每个角色写一份**用于出图的外形画像**。
${styleCtx}
【正文】
${text}

【要输出的 JSON】
{
  "characters": [
    {
      "name": "原文里用的名字（不要自己改，不要加「主角」这类代号）",
      "role": "在故事里的位置：主角 / 配角 / 反派 / 路人。注意：商店老板、邻居、老师、同事、医生、警察这类有名有姓或有固定称呼的，都算「配角」，不要标成路人",
      "aliases": ["原文里出现过的别名、化名、称呼（没有就空数组）"],
      "appearance": "**只写身体长相**：年龄感、身高体型、脸型、五官（眼/鼻/唇/眉）、肤色、发色发长与基础发型、明显身体特征（喉结/伤疤/眼镜/体型特征等）。4-6 句，写足写细，要有具体信息量（如「鹅蛋脸、单眼皮、眼尾微挑、鼻梁不高、薄唇、冷白皮、齐耳黑发」），不要写「清秀」「普通」「漂亮」这种空词。**严禁写任何服装、表情、动作、姿势、场景、性格**——那些会让「换衣服」混进容貌判断。原文没细写的可按身份/年龄/性别合理推断一个能出图的形象，但绝不能把别的角色的外形套到他身上；实在推不出就写「原文未细写」；以已有信息为限，不许为凑篇幅编造",
      "lookEn": "English danbooru tags, comma separated, 30-45 tags: gender tag first (1girl / 1boy), then an explicit age tag (18-year-old / teenage / young adult / middle-aged / elderly), hair length+color+style, eye shape+color, face shape, eyebrows, nose, lips, skin, body type, distinctive features, then this scene's clothing layers with color and fit, footwear, accessories, signature prop. 眼睛写形状（almond / upturned / downturned / hooded / double eyelids）、脸写轮廓（oval / round / heart-shaped / angular jaw）、鼻子写鼻梁鼻头、嘴唇写厚薄唇形 —— 只写颜色会画出一张平庸默认脸。身高体重别写 165cm 这类数字，用 tall / short / slim / stocky / thick torso。**男性禁写 petite**——danbooru 的 petite 是「瘦小」不是「矮」，写上去矮壮男会被画成细长条；矮壮必须写 stocky + short stature + thick torso。**原文没细写外形时，按这个角色的身份/年龄/性别/职业合理推断一个能出图的形象**（商店老板=中年男人+围裙、外卖骑手=年轻男人+外卖服头盔、护士=年轻女人+白大褂），但绝不能把别的角色的外形套到他身上",
      "outfit": "**只写这一段穿的这一套**服装（从里到外、颜色、材质、配饰）。原文没写就写「原文未细写」。不要罗列多套、不要写「有时穿…有时穿…」",
      "props": "随身物件 / 标志性武器 / 不离身的东西（没有就写「无」）",
      "firstSeenIn": "这个人第一次出现在第几段（数字）"
    }
  ]
}

要求：
- 只列**这一段里真的出场**的角色，没出场的不要列。
- 名字用原文写法。同一人多个称呼放进 aliases，别拆成两条。
- 原文没写的外形字段写「原文未细写」，**不许编造**——后面要拿去出图的，编出来的会长得不像。
- 路人（没名字、没固定称呼、没台词、纯背景板）不用列。有固定称呼（「张叔」「王婶」这类）或有台词的，都要列，别当路人漏掉。
- 一张卡只能是**一个可辨识的单一主体**：群像 / 复数主体（村民、众人、宾客、围观群众、记者们、男女老少、一群人…）是很多个不同的人，不是一个人，**不许给它们建角色卡**——原文里遇到这类群体描写直接跳过，不要编五官、不要写 appearance / lookEn。泛称但本段确实只指某一个具体的人（「张叔」「王婶」），照常建卡并按单一个人写死一张脸、一种体型。
- 只写外形，**不要输出**性格、说话口吻、目标、恐惧、弧光、关系网、名场面、标签这些剧情字段，**也不要输出 forms / 形态字段**——形态由后面单独一步按全书观察聚类。
- appearance 里**绝对不写服装**（衣服/鞋/帽/首饰都放 outfit / lookEn），否则同一个人换件衣服会被误判成两个长相。
- **出图 tag 字段卫生（lookEn / appearance 同样适用）**：
- 否定式 tag 一律不写：no hat / no glasses / no visible moles / no accessories 这类 no 开头的 tag 出图模型不认，不写就等于没有，别拿来凑 tag 预算。
- 身高别默认写 average height 凑数：原文没提身高就用 petite / tall / short / slim / stocky 这类能画的词，实在没线索就干脆不写，别把每个人都写成「中等身高」；明确写了近一米九 / 185cm / 不足八十公分的，要换成 tall / short（**男性一律不换 petite**：petite 是瘦小，不是矮），不要照抄数字；矮而壮写 stocky + short stature + thick torso。
- 花白 / 灰白发（salt-and-pepper hair / grey hair / white hair）必须和年龄对得上：只有原文明确写了白发、鬓角灰白、或人物本身是老年人时才写；十几岁、二十出头、三十几岁且没写白发的角色一律用黑发 / 深棕发，别套花白模板。
- 非人 / 婴幼儿不套人类五官模板：犬只、烟雾 / 无实体角色、新生儿、婴儿不要写 round face / full rounded lips / light cream skin / visible Adam's apple / almond inner double eyes / medium bone frame 这类成人人类 tag；按物种 / 年龄段换成能画的词（short muzzle, broad black nose, newborn proportions, small frame）。
- 道具 / 剧情设定不进外形：钢笔、烟盒、胸袋物件、缺手指、伤疤这类是 props 或剧情，不是长相，别塞进 appearance / lookEn。
- 每个角色都要写足长相，不要因为「角色多」就把每个写得短。宁可少列几个路人，也要把主角/配角/反派写透。
- 只输出 JSON。`,
  }, {
      index: index,
      total: total,
      styleCtx: styleCtx,
      text: text,
    })
}

/**
 * 第二遍：把「逐段外貌观察」按容貌差异聚类成若干形态。
 *
 * 为什么要这一步：逐段读时模型看不到全书，无法判断「沈月」到底是同一个长相换了衣服，
 * 还是变性/跨年龄后真的长成了另一副样子。读完全部段落再把同一个人的所有观察摆在一起，
 * 让模型只看「长相」分组 —— 容貌相近的融成一张卡，容貌有大差别的拆成多张形态卡。
 * 服装不参与判断（换衣服不算换形态），所以判断依据里只给 appearance，不给 outfit。
 */
/**
 * @param {object} o
 * @param {Array} o.characters 待归并的角色与观察
 * @param {string} [o.extra] 追加要求（字数不足时用它让模型「写满」）
 */
export function promptClusterCharacterForms({ characters, extra = '', styleId = '' }) {
  const styleCtx = profileStyleBlock(styleId)
  return overlay('promptClusterCharacterForms', {
    system: SYSTEM_TEXT + `
你要做**人物形态候选拆分**：把同一个人在全书不同段落里被观察到的样子，按「出图时会不会画成两个人」分成几组。
每一组会单独画一张立绘角色卡。这一步不是终审，是**给用户准备候选**：多给一张卡只是多一个选项，用户出图时自己挑；但漏掉一个明显不同的样子，用户就没得选。

【可以拆成不同候选卡 —— 只要出现可辨认的外形差异，就给一张】
- 性别 / 性别呈现变了：男身↔女身、术前↔术后、male↔female、1boy↔1girl、束胸↔发育后、有无喉结、男装身份↔女装身份。
- 年龄跨了阶段：少女↔青年↔成年↔中年↔老年，有年龄数字或「多年后 / 十年后 / 老了」这类时间证据。
- 发型 / 发色明显不同：短发↔长发、直发↔卷发、黑发↔白发 / 浅黄发、盘发↔披发，且是稳定造型而非临时打理。
- 服装打扮成体系地不同：男装身份套装↔女装、职业装↔居家服、礼服↔便服、穷困期↔富贵期——**整套气质不一样**才拆。
- 身体结构 / 体型换样：变身 / 换物种 / 魂穿换身体、毁容前后、怀孕 / 产后（只限原文真写了）。
- 脸型五官整套不同：鹅蛋脸↔方脸、单眼皮↔双眼皮，且是稳定特征。

【不许拆成两张卡 —— 同一副长相只是写得详略不同、用词不同】
- 圆脸 / 鹅蛋脸 / 瓜子脸这类形容词差异；偏瘦 / 清瘦 / 纤细；身高几厘米之差；「看起来年轻些 / 成熟些」。
- 表情 / 动作 / 姿势 / 场景 / 气色 / 受伤淤青 / 疤痕 / 疲惫 / 病容这类临时状态。
- 只是英文 tag 里服装词不同、或一条写得细一条写得粗。
这些差异并进最接近的那一组，不要单独开卡。

【每张卡必须自洽 —— 一张卡只能有一种长相】
- 挑一条主稿作为这张卡的长相基准，其余观察只用来补充细节，**不许在一张卡里写「有时…有时…」这种并列矛盾描写**。
- 同一张卡内，发型 / 发色 / 脸型 / 体型都要写死成一种；互相矛盾的写法选最能代表这个形态的那一种，另一种丢掉。

【五条硬禁 —— 违反就是污染候选，比漏拆更糟】
- **不许串角色**：每组的长相只能来自这个角色自己的观察；原文没写这个角色怀孕 / 生产 / 哺乳 / 某套五官，绝不许凭空编进去。
- **不许编五官**：观察写「原文未细写」时，不许编脸型五官，只能写「原文未细写长相」并并进默认组。
- **不许自相矛盾**：见上「每张卡必须自洽」。
- **一张卡只能是一个可辨识的单一主体**：村民 / 众人 / 宾客 / 围观群众 / 记者们 / 男女老少 / 一群人 这类名字指的是**很多个不同的人**，不是某个具体的人，遇到就**直接跳过、不许建卡**——不要按性别或年龄拆成好几张，也不要合成一张「群体形象」卡（那样一张卡里会混进好几种脸和体型，出图必崩）。泛称但本段确实只指某一个具体的人（张叔 / 王婶 / 店员 / 警察同志），照常建卡并按单一个人写死一种长相。带姓氏的具体人（凌总 / 沈爷爷 / 张警官）不适用本条。
- **不许含糊表述**：不许写「部分观察显示」「有时…有时…」「或」「可能」「大概」这类并列或不确定的写法。每张卡的发型 / 发色 / 脸型 / 肤色 / 体型都必须写成**单一定值**——「脸型圆润或偏方」等于没定，出图只能瞎猜。

【形态名】用能一眼区分的简短固定词（默认 / 少年期 / 成年期 / 中年期 / 术前男身 / 术后恢复期 / 男装身份期 / 女装期 / 白发期 / 孕后期 / 变身后 …），不要用「有点瘦」「好看」「清纯」这类形容词。

每组要重新写一份完整、细致、能直接出图的外形画像：把这一组所有观察里的长相细节取并集、别丢信息，但**不要混入别组的长相**，也**不要写任何服装 / 换装内容**（服装只放进 lookEn 的那一套默认服装）。
每组给一个符合上面规则的简短固定形态名。
只输出 JSON，不要解释。`,
    user: `${extra ? `【这一轮特别注意】
${extra}

` : ''}${styleCtx}下面是 ${characters.length} 个角色，各自在全书不同段落里被观察到的长相（中文长相 + 英文标签 + 段号）。请**逐个角色**按上面的拆分规则分组，一个都不能漏。

${characters.map((c) => `【角色：${c.name}】共 ${c.observations.length} 条观察\n${c.observations.map((o, i) => `—— 观察 ${i + 1}（第 ${o.batch ?? '?'} 段）——\n中文长相：${o.appearance || '（原文未细写）'}\n英文标签：${o.lookEn || '（无）'}`).join('\n')}`).join('\n\n')}

【要输出的 JSON】
{
  "results": [
    {
      "name": "角色名（和上面给的一字不差）",
      "forms": [
        {
          "form": "形态名（默认那张写「默认」；其余用简短固定大形态词）",
          "appearance": "这一组融合后的完整细致外形画像：**150-220 字，必须写满**（只写长相，不写服装/表情/动作）。少于 150 字算不合格，会被退回重写。写法要有具体信息量：年龄感、身高体型的准确描述、脸型、眼型眼色、眉眼鼻唇的具体形态、肤色、发色发长与发型细节、身体特征（喉结/疤痕/痣/眼镜/肌肉或纤弱程度等）。不许用「清秀」「漂亮」「普通」这类空词凑字数。写满只在已有信息范围内成立：不许为了凑字数编造原文里没有的长相，宁可写短也不要补假特征",
          "lookEn": "这一组专属的完整出图 tag：**30-45 个 tag**（不是句子），逗号分隔。**第一个 tag 写性别**（1girl / 1boy），再写长相（年龄感/发型写到具体样式：长度+分缝+刘海+扎法+质感/眼型眼色/脸型/眉/鼻/唇/肤色/体型/特征），最后补**一套**最有代表性的默认服装（上衣/下装/鞋/配饰的颜色与款式）。眼写形状（almond / upturned / downturned / hooded / double eyelids）、脸写轮廓（oval / round / heart-shaped / angular jaw）、鼻子写鼻梁鼻头、嘴唇写厚薄 —— 只写颜色会画出一张平庸默认脸；身高体重别写 165cm 这类数字，用 tall / short / slim / stocky / thick torso。**男性禁写 petite**——danbooru 的 petite 是「瘦小」不是「矮」，写上去矮壮男会被画成细长条；矮壮必须写 stocky + short stature + thick torso。**只写一套，不要罗列多套、不要写『有时穿…有时穿…』**——这是这张卡固定的出图形象",
          "obs": [这一组最有代表性的 1-3 条观察序号，从 1 开始，如 [1, 3]]
        }
      ]
    }
  ]
}

要求：
- results 必须覆盖上面每一个角色，name 一字不差。
- **宁可多给候选，不要漏掉明显不同的样子**：凡是【可以拆成不同候选卡】里列的外形差异，都可以拆成独立的一组；但【不许拆成两张卡】里列的差异（详略 / 措辞 / 临时状态 / 只差一件衣服）一律并进最接近的那组，不要为它们单独开卡。
- 拿不准两种写法是不是同一副长相时：差别大到出图会像两个人 → 拆；只是形容词不同 → 合并。
- 每张卡必须自洽：一张卡里只写一种发型、一种发色、一种脸型、一种体型，不许出现「有时…有时…」。
- 每组 appearance 只写这个角色自己观察里有的长相，原文没写的不许编：尤其不许给「原文未细写」的角色编五官、不许给没写怀孕生产的角色写孕产体态、不许把别的角色的长相串进来。形态名禁止用「有点瘦」「好看」这类形容词。
- 一张卡只能是**一个可辨识的单一主体**：群像 / 复数主体（村民、众人、宾客、围观群众、记者们、男女老少…）是很多个不同的人，**不许建卡**——遇到这类条目直接跳过，不要给它编「群体形象」、不要写 appearance / lookEn。泛称但确实只指某一个具体的人（张叔、王婶、店员、警察同志），照常建卡，且一张卡内只写一张脸、一种体型、一套发型，不许把男女老少几种长相拼进同一张卡。带姓氏的具体人（凌总、沈爷爷、张警官）照常按规则拆。
- 每张卡的描写必须是**单一定值**：不许出现「或」「有时…有时…」「部分观察显示」「可能」「大概」。发型、发色、脸型、肤色、体型各写一种，互相矛盾的写法挑一条主稿，其余丢掉。
- **出图 tag 字段卫生（lookEn / appearance 同样适用）**：
- 否定式 tag 一律不写：no hat / no glasses / no visible moles / no accessories 这类 no 开头的 tag 出图模型不认，不写就等于没有，别拿来凑 tag 预算。
- 身高别默认写 average height 凑数：原文没提身高就用 petite / tall / short / slim / stocky 这类能画的词，实在没线索就干脆不写，别把每个人都写成「中等身高」；明确写了近一米九 / 185cm / 不足八十公分的，要换成 tall / short（**男性一律不换 petite**：petite 是瘦小，不是矮），不要照抄数字；矮而壮写 stocky + short stature + thick torso。
- 花白 / 灰白发（salt-and-pepper hair / grey hair / white hair）必须和年龄对得上：只有原文明确写了白发、鬓角灰白、或人物本身是老年人时才写；十几岁、二十出头、三十几岁且没写白发的角色一律用黑发 / 深棕发，别套花白模板。
- 非人 / 婴幼儿不套人类五官模板：犬只、烟雾 / 无实体角色、新生儿、婴儿不要写 round face / full rounded lips / light cream skin / visible Adam's apple / almond inner double eyes / medium bone frame 这类成人人类 tag；按物种 / 年龄段换成能画的词（short muzzle, broad black nose, newborn proportions, small frame）。
- 道具 / 剧情设定不进外形：钢笔、烟盒、胸袋物件、缺手指、伤疤这类是 props 或剧情，不是长相，别塞进 appearance / lookEn。
- obs 只需标每组最有代表性的 1-3 条，不必覆盖全部，也不要求各组不重复。
- **appearance 必须写满 150 字以上**（上限 220）：这是这张卡以后出图的唯一长相依据，写短了出图就只剩「大概长这样」。宁可少写一组形态，也不要把每组的画像写薄；但写满不许靠编造：原文没写的就写「原文未细写」，宁可短也不补假特征。
- 只输出 JSON。`,
  }, {
      extraBlock: extra ? `【这一轮特别注意】
${extra}

` : '',
      styleCtx: styleCtx,
      charCount: characters.length,
      charactersText: characters.map((c) => `【角色：${c.name}】共 ${c.observations.length} 条观察\n${c.observations.map((o, i) => `—— 观察 ${i + 1}（第 ${o.batch ?? '?'} 段）——\n中文长相：${o.appearance || '（原文未细写）'}\n英文标签：${o.lookEn || '（无）'}`).join('\n')}`).join('\n\n'),
    })
}

/**
 * 老数据迁移：把一张形态卡现有的 lookEn 拆成「身份锚 + 形态增量」。
 *
 * 为什么要拆：过去 lookEn 是一整串混合 tag（脸+发型+衣服+道具全在一起），
 * 同名几个形态各写各的，出图时脸描述本来就不同 → 画成几个人。
 * 拆开之后，身份锚在同名所有形态之间逐字复用，脸才锁得住。
 *
 * 为什么要 AI 拆而不是代码拆：tag 没有边界，代码分不清「这五个词是眼睛还是衣服」。
 *
 * @param {object} o
 * @param {object} o.character 要拆的那张卡
 * @param {string} [o.sharedIdentityEn] 组内已经定的身份锚（有就照抄，只让模型写形态增量）
 * @param {string} [o.sharedIdentity]   同上（中文）
 */
export function promptSplitFormIdentity({ character, sharedIdentityEn = '', sharedIdentity = '', styleId = '' }) {
  const styleCtx = profileStyleBlock(styleId)
  const c = character || {}
  const locked = String(sharedIdentityEn || '').trim()
  const form = String(c.form || c.formLabel || '').trim()

  const lockedBlock = locked
    ? `
【已经定好的身份锚（同名的所有形态共用这一份，逐字照抄，不许改）】
${locked}
`
    : ''

  return overlay('promptSplitFormIdentity', {
    system: SYSTEM_TEXT + `
你还要懂**出图用的人物 tag 结构**：一张角色卡的 tag 必须能拆成两段——
「脸」是这个人一辈子不变的部分，「造型」是随形态变的部分。
混在一起，同一个角色换个形态就会画成另一个人。`,
    user: `把下面这张角色卡的外形描述拆成「身份锚」和「形态增量」两段。
${styleCtx}${lockedBlock}
【这张卡】
名字：${c.name || ''}
形态：${form || '（默认形态）'}
当前中文外形：${c.appearance || c.look || '（没写）'}
当前英文 tag：${c.lookEn || '（没写）'}
${c.outfit ? `当前服装：${c.outfit}` : ''}
${c.props ? `随身物件：${c.props}` : ''}

【要输出的 JSON】
{
  "face": "脸的部分（中文，2-4 句）：脸型、眼型眼色、眉、鼻、唇、肤色、永久标记（痣/疤/眼镜/胎记）。**不许写骨架体型、性别特征、发型、服装、鞋、道具、年龄感**",
  "faceEn": "脸的部分（英文 danbooru tag，**10-14 tags**，逗号分隔）：face shape, eye shape+color, eyebrows, nose, lips, skin, permanent marks。眼睛写形状、脸写轮廓、鼻子写鼻梁鼻头、嘴唇写厚薄 —— 只写颜色会画出一张平庸默认脸。**不许写性别 tag（1girl / 1boy）**——这个角色可能男变女、女变男；**也不许写 hair / dress / shirt / shoes / body frame / 年龄数字**",
  "frame": "身体骨架（中文，1-2 句）：骨架大小、胖瘦、肩宽、腿长比例、身高感、性别特征（喉结/胸部/体型）。**不许写脸、发型、服装、年龄感**",
  "frameEn": "身体骨架（英文 danbooru tag，**5-8 tags**，逗号分隔）：bone frame size, build, shoulder width, leg proportion, height feel, sex traits。**不许写 face shape / eye / skin color / hair / clothing**",
  "formDelta": "造型的部分（中文，1-2 句）：发型（长度+分缝+层次+刘海+扎法）、发色、服装从里到外、鞋、配饰、年龄感",
  "formDeltaEn": "造型的部分（英文 danbooru tag，14-24 tags，逗号分隔）：**发型必须写全四样：长度 + 具体样式（swept-back / side part / undercut / layered / bob / low ponytail / twin braids）+ 刘海有无 + 质感与发色**；可以用一个复合 tag 一口气写完（shoulder-length dark brown messy layered hair with side bangs），也可以拆成 2-3 个 tag，但绝不许只写 short hair / buzz cut, clothing layers with color and fit, footwear, accessories。**不许写 face shape / eye / skin / body frame / 性别 tag**"
}

要求（严格）：
- 三段的职责**不许互相渗透**：同一个特征只能出现在一段里。
- **三段字段卫生（faceEn / frameEn / formDeltaEn 都适用）**：
- 不写否定式 tag：no visible scars / no glasses / no accessories 这类 no 开头的 tag 出图模型不认，不写就等于没有，别拿来凑数。
- frameEn 只写骨架体型，不塞道具 / 身高默认值：钢笔、烟盒、胸袋物件、手表是 props，别进 frameEn；别用 average height 当默认，没身高线索就省掉，有明确身高就换 tall / short，**男性禁写 petite**（petite 是「瘦小」，壮汉写了会被画细），矮壮写 stocky + short stature + thick torso。
- formDeltaEn 不写年龄与剧情设定：18-year-old / middle-aged appearance / age 70s / missing two fingers 这类年龄词和残疾设定归 look / appearance 和剧情，别混进造型增量；软件会另外拼一次年龄，写进来只会重复加权甚至让模型真画残手。
- 脸 / 骨架不许自相矛盾：plump build 与 slim、round face 与 oval face、两种脸型同时出现，只留一种。
- 花白发核对年龄：salt-and-pepper hair / grey hair 只给明确写了白发或老年人的角色，年轻人别套。
- 非人 / 婴幼儿不套人类模板：犬只、烟雾无实体、新生儿、婴儿别写 full rounded lips / light cream skin / visible Adam's apple / almond inner double eyes / medium bone frame，按物种 / 年龄段换词。
- 发型一律进 formDeltaEn，即使它是这个角色的固定发型 —— 因为换形态常常就是换发型。
- 眼睛颜色、脸型、肤色一律进 faceEn；骨架、胖瘦、肩宽、腿长、喉结/胸部进 frameEn。
- 只输出 JSON，不要解释。
- 若这张卡是群像 / 复数主体（村民、众人、男女老少、一群人…），**不要拆、不要重写**：一张卡只能是一个可辨识的单一主体，群像卡本身就不该存在，直接跳过。
- 不要编：当前描述里没写的特征不要凭空补。`,
  }, {
      styleCtx: styleCtx,
      lockedBlock: lockedBlock,
      name: c.name || '',
      formLabel: form || '（默认形态）',
      appearance: c.appearance || c.look || '（没写）',
      lookEn: c.lookEn || '（没写）',
      outfitLine: c.outfit ? `当前服装：${c.outfit}` : '',
      propsLine: c.props ? `随身物件：${c.props}` : '',
    })
}

export function promptMergeChapterDigest({ name, parts }) {
  return overlay('promptMergeChapterDigest', {
    system: SYSTEM_TEXT,
    user: `下面是「${name}」这一章各段的摘要。请合并成一份 300-500 字的**全章脉络**，按时间顺序讲清：谁做了什么、关键事件、这一章的小高潮和收尾。

保留原文里的人名和事件，别概括掉具体的人和事。只输出正文，不要分点、不要标题。

【分段摘要】
${parts.map((t, i) => `—— 第 ${i + 1} 段 ——\n${t}`).join('\n\n')}`,
  }, {
      name: name,
      partsText: parts.map((t, i) => `—— 第 ${i + 1} 段 ——\n${t}`).join('\n\n'),
    })
}

/**
 * 出章节卡：一章一集，每张卡有章名 / 该章概要 / 建议时长。
 * digest 是「每章名 + 开头一小段」拼起来的文本，让模型有据可依。
 */
/**
 * 角色音色设定：出角色卡时顺手跑一遍，全片复用。
 * 让 AI 把「这个角色是什么人」翻译成一段能喂给 TTS 的声音描述。
 */
export function promptVoiceProfile({ characters, styleId, availableVoices }) {
  const roster = (characters || [])
    .map((c) => `- ${c.name}${c.form ? `·${c.form}` : ''}${c.role ? `（${c.role}）` : ''}：${c.look || c.lookEn || ''}`)
    .join('\n')
  const voiceMenu = (availableVoices || [])
    .map((v) => `- ${v.id}${v.gender ? `（${v.gender}）` : ''}`)
    .join('\n')
  const hasMenu = Boolean(String(voiceMenu).trim())
  // 清单为空 = 这个通道不靠音色 id（克隆通道按角色名找参考音频、豆包靠描述定音色），
  // 这时候不能拿「从清单里挑」框住模型 —— 那会把描述往别人的音色上掰。
  const menuBlock = hasMenu ? `【可选音色（有合适的就挑，没有就留空）】
${voiceMenu}
` : ''
  return overlay('promptVoiceProfile', {
    system: SYSTEM_TEXT + `
你还要懂配音：能把「这个人是什么人」翻译成一段可以直接喂给语音模型的音色描述。`,
    user: `给下面每个角色定一条音色。要让听众闭眼也能分出谁在说话。

【角色】
${roster}

【风格】
${styleId || ''}

${menuBlock}【要产出的 JSON 结构】
{
  "voices": [
    {
      "name": "角色名，必须和上面一致（不带形态）",
      "form": "形态名，照抄上面「角色名·形态」里的形态；没有形态就留空字符串",
      "traits": {
        "age": "性别+年龄，6-10 字，如「十七八岁少女」",
        "timbre": "音色质地，10-14 字，如「声线偏薄发脆，带一点没睡醒的沙哑」",
        "pitch": "音高，6-9 字，如「音高偏高，偏清亮」",
        "pace": "语速，6-9 字，如「语速偏快，句子连得紧」",
        "breath": "气息与口音，10-14 字，如「气声轻，普通话标准，句尾带一点鼻音」",
        "habit": "说话习惯，10-14 字，如「句尾常轻轻上扬，着急时压低声线」"
      },
      "matchedVoice": "${hasMenu ? '从上面可选音色里挑一个最接近的 id；都不合适就留空字符串' : '留空字符串 —— 这个通道不用音色 id，全靠 traits 定音色'}",
      "reason": "为什么这么配（一句话）",
      "params": { "rate": "-8%" }
    }
  ]
}

要求：
- voices 数量必须和角色数一样，一个都不能漏。**同一个角色有几个形态（如「沈月·青年期」「沈月·少女期」）就要出几条** —— 形态不同往往年龄/性别都不同（少年期是男身、成年期是女性），声音必须各配一套，绝不能共用一个。
- traits 的六项**每一项都必须填**，空的算不合格：①age 性别+年龄 ②timbre 音色质地 ③pitch 音高 ④pace 语速 ⑤breath 气息与口音 ⑥habit 说话习惯。六项拼起来总长控制在 45-75 字（这就是最终喂给语音模型的那段话）。**每项都写短一点，超了就是不合格** —— 宁可少写两个字，也不要凑满上限。
- timbre 要写具体的声学词：清脆/沙哑/厚实/发闷/圆润/颗粒感/偏薄/偏暗，不要写「温柔」「好听」这种不知道落在哪儿的词。
- 同一部戏里两个角色的 traits 不能雷同——就算都是少女，也要靠音高/语速/气息/习惯分开。
- matchedVoice 不是必填：清单里有明显合适的才填，没有就留空字符串（不要硬凑、不要自己编 id）。填的时候只写 id 本身，不要带括号、不要带中文说明、不要带【｜】。
- params.rate 是给不支持描述的通道做微调的语速，一般 -15% ~ +10%。
- **六项要写成可执行的表演指令，不是形容词堆砌**（六项加起来仍控制在 45-75 字，要留出给人名读音的位置）。照这个顺序落地：①年龄段音区 —— age 里带上音区（如「二十岁上下，中低音区」）；②语速与停顿 —— pace 里写清语速，以及在哪里停（句中短停 / 句尾拖长 / 几乎不留缝）；③重音 —— habit 里写清哪些字会咬重（把「不」咬重 / 人名念清 / 疑问句尾巴挑上去）；④情绪底色 —— habit 或 timbre 里写这个人的默认基调（多半压着 / 习惯带笑 / 永远像没睡够）；⑤气息 —— breath 里写气声比例与换气位置。
- 人名、生僻字、多音字在 breath 里补一句怎么念（如「『褚』念 chǔ」）—— 语音模型不认识就会念错，这一句比一堆形容词管用。`,
  }, {
      roster: roster,
      styleId: styleId || '',
      menuBlock: menuBlock,
      menuHint: hasMenu ? '从上面可选音色里挑一个最接近的 id；都不合适就留空字符串' : '留空字符串 —— 这个通道不用音色 id，全靠 traits 定音色',
    })
}


/**
 * 重写一个角色的外形（名字/身份/外形/英文 tag/服装/配饰）。
 *
 * 为什么需要它：这些字段是生成大纲时一次性写好的，之后用户在角色卡上
 * 只能手改、没法让 AI 重写。「这个角色我不满意，换个写法」是很自然的需求。
 * 只重写外形类字段——性格/弧光/欲望这些剧情字段不生成短剧、用不上，已精简掉。
 *
 * 2026-11-09 加「身份锚 / 形态增量」拆分（跨形态保脸）：
 *   · 默认形态：拆成 identityEn（脸）+ formDeltaEn（发型服装），
 *     身份锚会成为同名所有形态共用的那一份。
 *   · 非默认形态：identityEn 由调用方从默认形态传进来锁死，
 *     模型只允许改 formDeltaEn。这是「同一个人换装」而不是「另一个人」。
 *   · 老 prompt 那句「要真的不一样」是脸漂移的直接推手，按形态拆开写。
 *
 * @param {object} o
 * @param {object} o.character 当前角色（带已有的 look/lookEn 等）
 * @param {string} o.note      用户这次的修改要求（可空）
 * @param {string} [o.sharedIdentity] 同名默认形态的身份锚（非默认形态必传）
 * @param {boolean} [o.keepFace] 这张形态要不要跟默认形态同一张脸
 */
export function promptCharacterProfile({ character, styleId, note, sharedIdentity = '', keepFace = true }) {
  const styleCtx = profileStyleBlock(styleId)
  const c = character || {}
  const isForm = Boolean(String(c.form || c.formLabel || '').trim())
  // 锁脸模式：这是非默认形态，且要求保持同一张脸 → 身份锚不许动
  const lockIdentity = isForm && keepFace !== false
  const identity = String(sharedIdentity || c.identityEn || '').trim()

  const lockBlock = lockIdentity && identity
    ? `
【绝对不能改的身份特征（同名角色的所有形态共用这一份，逐字照抄进 identityEn）】
${identity}
`
    : ''

  const keepFaceRule = lockIdentity
    ? `- **identityEn 必须与上面「绝对不能改的身份特征」逐字一致**，一个字都不许增删改。
  允许变的只有 formDeltaEn（发型/发色/服装/鞋/配饰/年龄感/这一形态特有的身体变化）。
- 你要产出的效果是「同一个人换了个样子」，不是「另一个长得很像的人」。`
    : `- identityEn 是这个角色的**脸部基准**（同名所有形态共用）：只写脸型、眼型眼色、眉、鼻、唇、肤色、骨架体型、不变特征（痣/疤/眼镜）。
  把发型、服装、鞋、道具、年龄感这些**能随形态变的东西全部剔出去**，写进 formDeltaEn。
- 如果你是默认形态：formDeltaEn 写它当前这套造型（发型/服装/配饰）。`

  return overlay('promptCharacterProfile', {
    system: SYSTEM_TEXT + `
你还要懂人物设定：给出的外形要能**直接拿去出图**，写得越具体，画出来的越像。
你尤其要懂「同一个角色的不同形态」——脸是同一个人的，变的是发型、服装、年龄。`,
    user: `重写这个角色的外形设定。
${note ? `
【这次要改的地方】
${note}
` : ''}
${lockBlock}
【当前设定】
名字：${c.name || ''}
形态：${String(c.form || c.formLabel || '').trim() || '（默认形态 / 没有变装）'}
身份：${c.role || ''}
外形：${c.look || '（还没写）'}
英文 tag：${c.lookEn || '（还没写）'}
${identity && !lockIdentity ? `已有身份锚：${identity}` : ''}
${String(c.formDeltaEn || '').trim() ? `已有形态增量：${String(c.formDeltaEn).trim()}` : ''}

${styleCtx}
【要产出的 JSON（只给这一个角色，不要给别的角色）】
{
  "name": "角色名（保持原样，除非用户要求改名）",
  "role": "身份 / 在故事里的位置",
  "look": "外形特征，要能直接拿去出图：年龄、身高体型、发型发色、脸型五官、服装（从里到外）、鞋、标志性物件。中文 80-160 字，写足写细，不要写「清秀」「普通」这种空词",
  "lookEn": "same in English danbooru tags, **30-45 tags** (comma separated): gender tag first (1girl / 1boy), then an explicit age tag (18-year-old / teenage / young adult / middle-aged / elderly), hair covering length + specific style (swept-back / side part / undercut / layered / messy fringe) + bangs + texture + color, one compound tag is fine, never bare short hair or buzz cut, eye shape+color, face shape, eyebrows, nose, lips, skin, body type, every clothing layer with color and fit, footwear, accessories, signature prop",
  "face": "脸的部分（中文，2-4 句）：脸型、眼型眼色、眉、鼻、唇、肤色、永久标记（痣/疤/眼镜/胎记）。**不要写骨架体型、性别特征（喉结/胸部）、发型、服装、年龄感**",
  "faceEn": "same in English danbooru tags, **10-14 tags** (comma separated, not a sentence): face shape, eye shape+color, eyebrows, nose, lips, skin, permanent marks. NO gender tag (1girl / 1boy), NO hair, NO clothing, NO body frame, NO age number",
  "frame": "身体骨架（中文，1-2 句）：骨架大小、胖瘦、肩宽、腿长比例、身高感、性别特征（喉结/胸部/体型）。**不要写脸、发型、服装、年龄感**",
  "frameEn": "same in English danbooru tags, **5-8 tags**: bone frame size (small / medium / large frame), build (slim / lean / stocky / muscular), shoulder width, leg proportion, height feel, sex traits (visible Adam's apple / flat chest / narrow hips / broad chest). NO face shape, NO eye, NO skin color, NO hair, NO clothing",
  "formDelta": "这一形态和默认形态不一样的地方（中文）：发型（长度+分缝+层次+刘海+扎法）、发色、服装鞋配饰、年龄感、变身特征。1-2 句",
  "formDeltaEn": "same in English danbooru tags, **14-24 tags** (comma separated): **发型四样写全：长度 + 具体样式（swept-back / side part / undercut / layered / bob / low ponytail / twin braids）+ 刘海有无 + 质感与发色**；复合 tag 一口气写完也行（shoulder-length dark brown layered hair with side bangs），别只写 short hair / buzz cut, every clothing layer with color and fit, footwear, accessories, age feel. NO face/skin/eye traits",
  "appearance": "外形特征：年龄、身高体型、发型发色、脸型五官、气质。**150-220 字，必须写满**；少于 150 字算不合格，会被退回重写。要写具体形态，不许用「清秀」「漂亮」「普通」这类空词凑数。写满只在已有信息范围内成立：不许为了凑字数编造原文 / 当前设定里没有的细节，宁可写短也不要补假特征",
  "outfit": "标志性服装：从里到外、颜色、材质、配饰（1-2 句）",
  "props": "随身物件 / 标志性武器（没有就写「无」）"
}

要求：
- 只输出这一个角色的 JSON 对象，不要包数组、不要解释。
- 若这张卡是群像 / 复数主体（村民、众人、男女老少、一群人…），**不要重写**：一张卡只能是一个可辨识的单一主体，群像卡本身就不该存在，直接跳过。
- 只写外形类字段，**不要输出**性格、说话口吻、目标、恐惧、弧光、欲望、关系网、名场面、标签这些剧情字段。
- lookEn 必须是逗号分隔的英文 tag，能直接喂给出图模型；不要句子、不要镜头参数。
- **脸要写成「形态」不是「颜色」**：出图模型只认具体的形状词。眼要写形状（almond eyes / upturned eyes / downturned eyes / hooded eyes / double eyelids / monolid），脸要写轮廓（oval face / round face / heart-shaped face / angular jaw / square face / long face），鼻要写鼻梁鼻头（straight nose / upturned nose / high nose bridge / button nose），唇要写厚薄唇形（full lips / thin lips / cupid's bow / downturned mouth）。只写 eye color 或「nice face」画出来就是一张平庸的默认脸。
- **不许写模型看不懂的数值**：身高写 165cm、体重、三围这类数字对出图模型没有意义，换成 tall / short / slim / stocky / broad-shouldered 这类它能认的词（**男性禁写 petite**：它是「瘦小」，会把矮壮男画成细长条）。
- **外形固定分三段，各管各的**：faceEn（脸）/ frameEn（骨架体型）/ formDeltaEn（发型服装）。出图时按这个顺序拼，**同一个特征只准出现在一段里**，写重了等于白占预算。
- **发型必须写具体，不许糊弄**：只写 short hair / 寸头 / 短发 会让出图模型退回到最平庸的默认发型（男性一律寸头、女性一律黑长直）。按 长度 → 分缝走向 → 层次厚薄 → 刘海 → 扎法 → 质感 逐项写，例如「chin-length layered bob, side part on the left, wispy curtain bangs, soft inward curls at the ends, glossy straight texture」。发型要跟这个人的年龄、职业、性格对得上：工地上的老工人可以是花白平头，但要写出 close-cropped 与发茬质感；年轻学生可以是 messy short hair with textured fringe；职场成年期可以是 slicked-back hair —— 别所有人都吃同一款。
- **不许自相矛盾**：同一张卡里 slim 与 stocky、round face 与 angular jaw、petite 与 broad-shouldered 只能留一个（男性本来就不该出现 petite，矮壮用 stocky + short stature）。
- **faceEn 不写性别**：faceEn 只写脸本身（脸型/眼型/鼻/唇/肤色/骨相/永久标记）。这个角色可能男变女、女变男，脸锚写死 1girl / 1boy 会让另一个形态保不住脸。**性别写 lookEn（形态级）**，每个形态各写各的。
- **三段字段卫生（faceEn / frameEn / formDeltaEn 都适用）**：
- 不写否定式 tag：no visible scars / no glasses / no accessories 这类 no 开头的 tag 出图模型不认，不写就等于没有，别拿来凑数。
- frameEn 只写骨架体型，不塞道具 / 身高默认值：钢笔、烟盒、胸袋物件、手表是 props，别进 frameEn；别用 average height 当默认，没身高线索就省掉，有明确身高就换 tall / short，**男性禁写 petite**（petite 是「瘦小」，壮汉写了会被画细），矮壮写 stocky + short stature + thick torso。
- formDeltaEn 不写年龄与剧情设定：18-year-old / middle-aged appearance / age 70s / missing two fingers 这类年龄词和残疾设定归 look / appearance 和剧情，别混进造型增量；软件会另外拼一次年龄，写进来只会重复加权甚至让模型真画残手。
- 脸 / 骨架不许自相矛盾：plump build 与 slim、round face 与 oval face、两种脸型同时出现，只留一种。
- 花白发核对年龄：salt-and-pepper hair / grey hair 只给明确写了白发或老年人的角色，年轻人别套。
- 非人 / 婴幼儿不套人类模板：犬只、烟雾无实体、新生儿、婴儿别写 full rounded lips / light cream skin / visible Adam's apple / almond inner double eyes / medium bone frame，按物种 / 年龄段换词。
- **性别特征归 frameEn，不归 faceEn**：喉结、胸部、肩宽这些会随性别变的东西，写进 frameEn —— 脸是不变的，身体是会变的，混在一起两种形态就会打架（2026-11-10 沈月男变女踩过这个坑）。
- **写满 ≠ 编造**：appearance / lookEn 的字数要求只在原文与「当前设定」已有的信息范围内成立；不许为了凑字数补原文里没有的五官、体型、特征，宁可短也不要编假特征。
- **跨形态自检**：同名其它形态的脸（faceEn）必须与本形态逐项一致 —— 脸型、眼型、眉、鼻、唇、肤色、永久标记，一项不同就算串脸；允许不同的只有 frameEn（骨架 / 性别特征）与 formDeltaEn（发型 / 服装 / 配饰 / 年龄感）；性别 tag 只写 lookEn，faceEn 里不许出现。
${keepFaceRule}
- faceEn / frameEn / formDeltaEn 三段的职责**不许互相渗透**：脸只在 faceEn、骨架体型只在 frameEn、发型服装只在 formDeltaEn。
- 和上面的「当前设定」相比要真的不一样：这次是重写，不是复制一遍。
- 名字和 role 如果不是用户明确要求改，保持和当前一致。
- **逐项写具体**：appearance / lookEn 按「年龄感 → 身高体型 → 脸型 → 五官 → 肤色 → 发色发长与基础发型 → 明显身体特征」逐项落到能出图的具体描述，少用「清秀」「漂亮」「普通」「精致」这类空词，换成具体是什么样。
- **年龄决定用词**：

${AGE_LOOK_RULE}
- **别编造**：原文和「当前设定」里没写到的细节不要凭空发明；不确定的写「原文未细写」或留白。
- **别套模板**：不要把每个角色都写成同一套填空句式；按这个角色真正有的特征写。
- **别把过程写进外形**：画法词、配色方案、镜头 / 景别、风格名、best quality 之类质量标签、以及 JSON / 坐标 / 生成步骤都不是外形，不要写进去。
- **修订时保留未要求改的内容**：只改被点名要改的地方，其余原样留着（上一条「和当前设定不一样」指的是被要求改的那部分，不是把没提的内容也全部推翻）。`,
  }, {
      noteBlock: note ? `
【这次要改的地方】
${note}
` : '',
      lockBlock: lockBlock,
      name: c.name || '',
      formLabel: String(c.form || c.formLabel || '').trim() || '（默认形态 / 没有变装）',
      role: c.role || '',
      look: c.look || '（还没写）',
      lookEn: c.lookEn || '（还没写）',
      identityLine: identity && !lockIdentity ? `已有身份锚：${identity}` : '',
      formDeltaLine: String(c.formDeltaEn || '').trim() ? `已有形态增量：${String(c.formDeltaEn).trim()}` : '',
      styleCtx: styleCtx,
      keepFaceRule: keepFaceRule,
      ageLookRule: AGE_LOOK_RULE,
    })
}

/**
 * 角色展示图（带场景光影的一张「写真」）的文本 AI 提示词。2026-11-10 用户批准。
 *
 * 为什么单开一条：立绘（full）是「证件照」—— 正面站姿 + 柔光渐变底 + 剔掉逆光，
 * 适合看设定、当参考图；但它天然出不了「场景插画」那种质感。用户给了一张秋千少女的
 * 参考图说「就要这种」，差别不在形容词够不够多，在类型：那张图写的是
 * pose + scene + camera + light + depth + mood。所以展示图另写一份描述，
 * 立绘的字段一个都不动。
 */
/**
 * 给展示图提示词用的「年龄感」摘要。
 *
 * 只回答两件事：**多少岁**、**什么身份气质**。
 * 不写脸长什么样 —— 那部分交给角色卡和脸特写参考图，
 * 文本模型越少重复五官，最终 prompt 越干净（2026-11-12 改）。
 */
function showcaseAgeHint(c) {
  const raw = [c?.lookEn, c?.look, c?.appearance, c?.formLabel].map((v) => String(v || '')).join(' ')
  // ① 数字年龄
  let n = 0
  let m = raw.match(/(\d{1,2})\s*[-_ ]?\s*(?:years?|yrs?)\s*[-_ ]?\s*old/i)
  if (m) n = Number(m[1])
  if (!n) { m = raw.match(/(\d{1,2})\s*(?:周岁|岁)/); if (m) n = Number(m[1]) }
  // ② 中文约数（四十岁 / 四十二岁 / 四十多岁 / 二十来岁）
  //
  // 原来的写法有个 bug：捕获组 m[1] 只匹配到"四十"，后面的"二"被当成
  // 单独的 m[2] 又加了一次，但 m[1] 里面已经含了十位 —— CH282 的"四十岁"
  // 配上文本里别处的数字，算出过"402 岁"。
  // 现在先把「十位 + 个位」作为一个整体抓出来，一次性换算。
  if (!n) {
    const cn = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
    // 把「四十二」「四十」「十二」「二十」这类整体换算成数字
    const cn2num = (txt) => {
      const arr = [...txt]
      let v = 0
      let cur = 0
      for (const ch of arr) {
        if (ch === '十') { v += (cur || 1) * 10; cur = 0 }
        else cur = cn[ch] || 0
      }
      return v + cur
    }
    m = raw.match(/([一二两三四五六七八九十]{1,3})\s*(?:来|多)?\s*(?:岁|周岁)/)
    if (m) n = cn2num(m[1]) + (/来|多/.test(m[0]) ? 4 : 0)
  }
  // ③ 描述词兜底
  if (!n) {
    if (/middle[-_ ]?aged|中年/.test(raw)) n = 45
    else if (/elderly|老年|老人/.test(raw)) n = 70
    else if (/teenager|\bteen\b|少年|少女|十几岁/.test(raw)) n = 16
    else if (/young adult|青年|小伙子|姑娘/.test(raw)) n = 24
    else if (/\bchild\b|\bkid\b|孩童|幼童|小孩/.test(raw)) n = 8
  }
  // ④ 身份气质：只取"这个人是个什么角色"，一句短的就够
  const vibe = []
  const role = String(c?.role || '').trim()
  if (role && role.length <= 12) vibe.push(role)
  // 职业/身份关键词（不取外形）
  const occ = raw.match(/(医生|护士|警察|教师|老师|司机|厨师|店主|老板|学生|军人|工人|农民|保安|演员|记者|律师|会计|快递员|外卖员)/)
  if (occ && !vibe.includes(occ[1])) vibe.push(occ[1])
  const parts = []
  if (n) parts.push(`大约 ${n} 岁`)
  if (vibe.length) parts.push(vibe.join('、'))
  if (!parts.length) return '（以角色卡为准）'
  return parts.join('，') + '（只需知道这个，不要复述长相）'
}


export function promptCharacterShowcase({ character, styleId, note = '' }) {
  // 展示图不能复用「角色卡」那套画风规矩（它明确禁止写镜头 / 景别），单开一条。
  const styleCtx = showcaseStyleBlock(styleId)
  const c = character || {}
  // 只给「多少岁 + 什么身份」，不给五官（见 showcaseAgeHint 的注释）
  const ageHint = showcaseAgeHint(c)
  return overlay('promptCharacterShowcase', {
    system: SYSTEM_TEXT + `
你还要懂「角色展示图」：这不是证件照，是一张有场景、有光线、有情绪的写真。
同一张角色卡、同一套画法，变的只有「她在干什么、在哪、光从哪来、镜头怎么摆」。`,
    user: `给这个角色写一段「展示画面」描述，用来出一张带场景光影的图。
${note ? `
【这次要改的地方】
${note}
` : ''}
【角色（只给你"这是谁、什么年纪、什么身份"，**外形细节故意不给**）】
名字：${c.name || ''}
形态：${String(c.form || c.formLabel || '').trim() || '（默认形态）'}
身份：${c.role || ''}
年龄感：${ageHint}

> 为什么不给脸 / 骨架 / 发型服装的 tag（2026-11-12 改）：
> 以前把这三行完整喂进来，模型就照着抄进 showcaseEn，而出图时软件还会把同样的
> 内容再接一遍 —— 同一批五官 tag 在最终 prompt 里出现两遍，实测后果是脸被反复
> 强调、越画越大，场景被压掉。
> 外形由「角色卡 + 脸特写参考图」负责，**你只负责画面**。

${styleCtx}
【要产出的 JSON（只给这一个角色）】
{
  "showcaseZh": "中文 100-160 字：她正在做什么、在哪、镜头怎么摆、光从哪来、什么氛围",
  "showcaseEn": "same in English danbooru tags, **30-50 tags**, comma separated, not a sentence"
}

要求（严格遵守）：
- **六件事都要写到**：① 动作姿态 —— 具体到手在做什么、身体朝哪边、重心在哪（sitting on a swing, swinging forward, hands gripping the chains 这种），不要只写 posing；② 场景环境 —— 在哪、前中后景各有什么；③ 镜头角度 —— 机位高低、平视/俯拍/仰拍、视角、景别（full body / three-quarter body / close-up）；④ 光线 —— **必须写光源方向，也必须写暗部**：光从哪边来、打在什么上面（light from the left paper window, backlight from behind, overhead beam），同时点出阴影落在哪（deep shadows on the floor, dark shaded corners under the table）。**鼓励**写暖金逆光、叶隙光、发丝轮廓光、暖色散景（warm golden backlight, dappled sunlight through leaves, rim light on hair, warm bokeh）—— 这些是画风的来源，不要回避；**禁写只有效果没有来源的泛白词**：haze / mist / fog / glow / bloom / luminous / overexposed / washed out / milky（它们不会带来光，只会把整张图糊成一片奶油色）；⑤ 景深与质感 —— shallow depth of field, soft focus background, film grain；散景要写成 warm bokeh 这种「有颜色的光斑」，不要写 light spots / light bloom；⑥ 情绪氛围 —— 用画面能表现的方式写（安静地看向远处、笑得眼睛弯起来）。
- **服装发型一个字都不许换**：角色卡上写什么就穿什么、什么发型就什么发型。想换装是改角色卡的事，不是这条的事。
- **只有这一个人**：不要第二个人、不要人群（用户明确要求除外）。
- **画面里不许有任何文字**：不要标题、不要字幕、不要招牌字、不要水印。
- **不许证件照**：禁止 standing + front view + arms at sides + neutral expression + 纯色/纯白/渐变底。必须有场景。
- **不许堆质量标签**：best quality / masterpiece / 8k / ultra detailed 这类不写；画法由项目风格决定，不要在这里重复。
- **要有明暗层次，不要写成一片奶油色**（2026-11-12 二次修正）：可以有强光 —— 窗边逆光、午后阳光、叶隙光都可以用，但画面里必须同时存在**明确的暗部**（深色家具、背光的墙角、地面阴影、深色衣料），明暗差要看得出来。别选整面白墙 / 白瓷砖 / 雪地这类**纯浅色高反光**场景：不是因为它亮，是因为它没有暗部，光一进来就整片糊掉。判断标准不是亮不亮，是有没有黑。
- **外形一个 tag 都不要写进 showcaseEn**（2026-11-12 新规则，最重要的一条）：上面给的「脸 / 骨架体型 / 发型服装」只是让你知道**这个人在什么状态下**做这些动作 —— 比如老年角色不会荡秋千。这些外形描述软件出图时会**自动接在 showcaseEn 后面**，你再抄一遍就变成同样的内容出现两遍，实测后果是脸被反复强调、越画越大，场景被压掉。
  · 该写：动作、场景、镜头、光线、景深、氛围、表情神态（他在看什么、什么心情）
  · 不该写：face shape / eyes / eyebrows / nose / lips / skin / frame / build / shoulders / hairstyle / hair color / 服装 / 鞋 / 配饰
  · 表情可以写（笑得眼睛弯起来、皱着眉打量），但**不要重述五官长什么样**
- **参考图会把脸对上**：软件会把全身图裁成脸部特写当参考喂给出图模型，所以脸的长相**不需要靠文字再保一次**。你越少重复五官，参考图的作用越干净。
- showcaseEn 必须是逗号分隔的英文 tag，不要句子；不要写 35mm 这类镜头参数数值，用 wide shot / close-up / low angle 这类词。
- **不要重复性别 tag（1girl / 1boy）和角色名**：这两样软件会自己加在开头，你写了就是重复占权重。
- 只输出这一个 JSON 对象，不要数组、不要解释。`,
  }, {
      noteBlock: note ? `
【这次要改的地方】
${note}
` : '',
      name: c.name || '',
      formLabel: String(c.form || c.formLabel || '').trim() || '（默认形态）',
      role: c.role || '',
      // 只给「多少岁 + 什么气质」，**不给脸长什么样**（2026-11-12）。
      // 原来这里塞的是 look 的前 80 字 —— 实测那 80 字全是「窄长脸，颧骨到下颌
      // 的线条硬朗，下巴偏方…内双眼皮」，等于又把脸喂了一遍，模型照样往 showcaseEn 里抄。
      ageHint,
      faceEn: c.faceEn || c.face || '（还没写）',
      frameEn: c.frameEn || c.frame || '（还没写）',
      formDeltaEn: c.formDeltaEn || c.formDelta || '（还没写）',
      // 不再拼「完整外形 tag：…」那一行 —— 脸 / 骨架 / 发型已经三行分开给了，
      // 再拼一遍等于让同一个信息占两份权重，模型会重复描写。
      styleCtx: styleCtx,
    })
}

export function promptChapterCards({ title, summary, digest, count }) {
  return overlay('promptChapterCards', {
    system: SYSTEM_BASE,
    user: `把《${title}》拆成章节卡。全书一共 ${count} 章，下面给了每一章的章名和开头片段。

【全书梗概】
${summary}

【各章开头】
${digest}

【要产出的 JSON 结构】
{
  "chapters": [
    {
      "id": "C01",
      "name": "章名（沿用给的名字，别改）",
      "summary": "这一章讲了什么（中文，60-120 字，写清人物、事件、这一章的小高潮）",
      "duration": 180
    }
  ]
}

要求（严格遵守）：
- chapters 必须正好 ${count} 条，id 按 C01、C02… 顺序排，和给的章一一对应。
- name 原样照抄给的名字，不要改写、不要加「第几集」。
- duration 是「这一章做成视频大概要多少秒」，整数，取 5 的倍数，范围 60-600。
  按这一章的剧情密度估：短章 / 过场章 60-90，正常一章 120-240，信息量大的高潮章 300-600。
- 各章 duration 不必相同，按内容量给，别一律填同一个数。
- summary 里不要写「本章」「这一章」这种元叙述，直接讲发生了什么。`,
  }, {
      title: title,
      count: count,
      summary: summary,
      digest: digest,
    })
}

// ------------------------------------------------------------------ 9. 台词语气

/**
 * 给一章里每一句台词推断「怎么说」。
 *
 * 语气是表演，不是构图：这里只读这一章正文、台词、角色设定，
 * 不碰画面、不碰画风 —— 画风归风格锁，长相归角色卡。
 */
export function promptLineEmotions({ chapter = '', chapterText = '', shots = [], characters = [] } = {}) {
  const NL = '\n'
  const roster = (characters || [])
    .map((c) => `- ${c.name}${c.form ? `·${c.form}` : ''}${c.role ? `（${c.role}）` : ''}：${c.personality || c.appearance || ''}`)
    .join(NL)
  const body = (shots || [])
    .map((s) => {
      const rows = (s.lines || [])
        .map((l, i) => `  [${i}] ${l.who || '旁白'}：${l.text || ''}`)
        .join(NL)
      return `- ${s.id}${s.name ? `（${s.name}）` : ''}${NL}${rows}`
    })
    .join(NL)
  const src = String(chapterText || '').trim()
  return overlay('promptLineEmotions', {
    system: `${SYSTEM_BASE}

你还要懂表演：同一句话，哄着说和咬着牙说是两回事。`,
    user: `给下面每一句台词定一个说话语气（情绪）。${chapter ? `${NL}${NL}【这一章】${chapter}` : ''}${src ? `${NL}${NL}【这一章正文】${NL}${src.slice(0, 6000)}` : ''}${roster ? `${NL}${NL}【角色设定】${NL}${roster}` : ''}

【台词（镜号 / 序号：说话人：台词）】
${body}

【要产出的 JSON 结构】
{
  "emotions": [
    { "shotId": "镜号，照抄上面", "index": 0, "emotion": "语气词，2-6 字，如 压抑/困惑/轻快/强忍哭意" }
  ]
}

要求（严格遵守）：
- 每一句台词都要有一条，shotId + index 必须和上面一一对应，不许漏、不许自己加。
- emotion 只写「这一句怎么说」，不写画面、不写动作、不写音乐。
- 用具体的中文语气词，而且要能直接指导发声：如 压低嗓子硬撑 / 带笑哄 / 气音发虚 / 一字一顿 / 尾音发颤 / 强忍着不哭出来；别用「正常」「普通」这种没有信息量的词 —— 真的平静就写「刻意放平，不带起伏」。
- 结合上下文：这一句是谁在什么处境下、对谁说的，语气要跟剧情对得上。
- **一句一个语气**：一句台词就是一个独立的表演决定，不要按角色批量套同一个词。
- **同一角色的不同句可以有不同语气**：上一句还在忍、下一句可能就崩了；照这一句的具体处境给，别为了「统一人设」把一个人整章的台词写成同一个词。
- 语气只写「怎么说」：不写画面、不写动作、不写音乐，也不写长相与年龄。`,
  }, {
      chapterLine: chapter ? `${NL}${NL}【这一章】${chapter}` : '',
      srcLine: src ? `${NL}${NL}【这一章正文】${NL}${src.slice(0, 6000)}` : '',
      rosterLine: roster ? `${NL}${NL}【角色设定】${NL}${roster}` : '',
      body: body,
    })
}
