<!-- promptCharacterShowcase · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
给这个角色写一段「展示画面」描述，用来出一张带场景光影的图。
{{noteBlock}}
【角色（只给你"这是谁、什么年纪、什么身份"，**外形细节故意不给**）】
名字：{{name}}
形态：{{formLabel}}
身份：{{role}}
年龄感：{{ageHint}}

> 为什么不给脸 / 骨架 / 发型服装的 tag（2026-11-12 改）：
> 以前把这三行完整喂进来，模型就照着抄进 showcaseEn，而出图时软件还会把同样的
> 内容再接一遍 —— 同一批五官 tag 在最终 prompt 里出现两遍，实测后果是脸被反复
> 强调、越画越大，场景被压掉。
> 外形由「角色卡 + 脸特写参考图」负责，**你只负责画面**。

{{styleCtx}}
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
- 只输出这一个 JSON 对象，不要数组、不要解释。