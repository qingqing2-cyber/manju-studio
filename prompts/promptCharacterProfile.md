<!-- promptCharacterProfile · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
重写这个角色的外形设定。
{{noteBlock}}
{{lockBlock}}
【当前设定】
名字：{{name}}
形态：{{formLabel}}
身份：{{role}}
外形：{{look}}
英文 tag：{{lookEn}}
{{identityLine}}
{{formDeltaLine}}

{{styleCtx}}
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
{{keepFaceRule}}
- faceEn / frameEn / formDeltaEn 三段的职责**不许互相渗透**：脸只在 faceEn、骨架体型只在 frameEn、发型服装只在 formDeltaEn。
- 和上面的「当前设定」相比要真的不一样：这次是重写，不是复制一遍。
- 名字和 role 如果不是用户明确要求改，保持和当前一致。
- **逐项写具体**：appearance / lookEn 按「年龄感 → 身高体型 → 脸型 → 五官 → 肤色 → 发色发长与基础发型 → 明显身体特征」逐项落到能出图的具体描述，少用「清秀」「漂亮」「普通」「精致」这类空词，换成具体是什么样。
- **年龄决定用词**：

{{ageLookRule}}
- **别编造**：原文和「当前设定」里没写到的细节不要凭空发明；不确定的写「原文未细写」或留白。
- **别套模板**：不要把每个角色都写成同一套填空句式；按这个角色真正有的特征写。
- **别把过程写进外形**：画法词、配色方案、镜头 / 景别、风格名、best quality 之类质量标签、以及 JSON / 坐标 / 生成步骤都不是外形，不要写进去。
- **修订时保留未要求改的内容**：只改被点名要改的地方，其余原样留着（上一条「和当前设定不一样」指的是被要求改的那部分，不是把没提的内容也全部推翻）。