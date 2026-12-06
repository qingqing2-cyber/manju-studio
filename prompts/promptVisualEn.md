<!-- promptVisualEn · USER 段外置模板。{{变量}} 由 core/prompt.js 注入；删掉变量会让本条回退内置。 -->
===== USER =====
把下面这一镜的中文画面描述翻译成英文 Danbooru tag 串，给出图模型用。
{{styleCtx}}
【画幅】{{aspectRatioText}}（只是上下文，不用写进 tag）

【中文画面描述（visualZh，唯一依据）】
{{visualZhText}}

【要产出的 JSON 结构】
{ "visualEn": "english danbooru-style tags, comma separated" }

要求（严格遵守）：
- 数量按画面里真有多少样东西来定，通常 30-50 个，不设硬指标；每个 tag 只写一件事，并列的拆成原子 tag，带空间关系的不要拆。逗号分隔；NO sentences，不要句子、解释、小标题、编号，也不要镜头参数（35mm 这类）。
- **逐项覆盖**：中文点名的主体、动作、前景 / 中景 / 背景、光源方向、阴影落在哪、时间天气、配色与情绪、景别，一项都不许漏。
- **不许自己加**：中文没写的东西一律不许编进英文（中文没写就别编）。
- 角色外形 tag 要保留，保证多镜一致；**结尾不许补画风总结句**：realistic anime rendering / cinematic lighting / clean linework / muted saturation / soft shading / high contrast 这类画法、渲染、影调、画质词一个都别写——风格由软件统一加，你再写一遍只会跟它打架。
- 只输出上面这一个 JSON 对象，不要别的字段。