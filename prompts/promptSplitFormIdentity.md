<!-- promptSplitFormIdentity · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
把下面这张角色卡的外形描述拆成「身份锚」和「形态增量」两段。
{{styleCtx}}{{lockedBlock}}
【这张卡】
名字：{{name}}
形态：{{formLabel}}
当前中文外形：{{appearance}}
当前英文 tag：{{lookEn}}
{{outfitLine}}
{{propsLine}}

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
- 不要编：当前描述里没写的特征不要凭空补。