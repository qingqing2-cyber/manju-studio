<!-- promptExtractCharacters · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
这是整本小说的第 {{index}}/{{total}} 段正文。请从中抽出**这一段里出场的所有角色**，并给每个角色写一份**用于出图的外形画像**。
{{styleCtx}}
【正文】
{{text}}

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
- 只输出 JSON。