---
name: toonflow-methods
version: "1.0.0"
description: |
  Toonflow 方法论资产索引（地图，不是操作手册）。
  当你要做「剧本改编 / 故事开发 / 画风与视觉设计 / 分镜设计 / 图像或视频提示词 / 分集量产 / 色彩与光线」这类创作决策，想借一套成熟方法而不是凭感觉时，先读这一篇找对应文档，再用 read_reference 读具体那篇。
  这些文档描述的是 Toonflow 自己的画布工作流，本软件没有同名画布工具，所以别照抄里面的工具调用；只借它的方法论、判据、枚举和提示词结构。
allowed-tools: list_references, read_reference
triggers:
  - 改编
  - 故事开发
  - 画风
  - 视觉设计
  - 分镜
  - 提示词
  - 方法论
  - Toonflow
metadata:
  license: MIT
  source: https://github.com/HBAI-Ltd/Toonflow-app (packages/skills)
---

# Toonflow 方法论地图

## 怎么用

1. `list_references` 拿到全部方法论文档的相对路径（随时可用，只读）。
2. 按下面的「按任务查表」挑一篇，`read_reference({"path":"..."})` 读正文（截到 16000 字）。
3. `workflow/SKILL.md` 是 92757 字的大部头总纲，一次读不完；除非要通读全流程，否则优先读它 `references/` 下的单篇方法。

**重要**：这些文档里出现的 `getCanvas`、`nodeTools`、`appOperation` 之类是 **Toonflow 自己**的画布工具，本软件工具表里**没有**。借的是方法、判据、枚举、提示词结构，不是照抄工具调用。真要在外部 Toonflow 里动手，走 `mcp_servers` → `mcp_tools` → `mcp_call`（`mcp_call` 会在动手前问人）。

## 按任务查表

| 你要做的事 | 读这一篇 |
| --- | --- |
| 小说/原著改成短剧剧本 | `workflow/references/methods/screenAdaptation.md` 或 `v118workflow/references/adaptationStrategy.md` |
| 故事开发、人物弧光、爽点节奏 | `workflow/references/methods/storyDevelopment.md`、`v118workflow/references/storySkeleton.md` |
| 从剧情事实推导视觉设计 | `workflow/references/methods/visualDesign.md` |
| 色彩与光线组织观看 | `workflow/references/methods/colorAndLight.md` |
| 选画风 / 11 种视觉规则 | `v118workflow/references/knowledge/visualStyles.md` |
| 编剧与改编方法 | `v118workflow/references/knowledge/scriptCraft.md` |
| 12 类叙事与视听方法 | `v118workflow/references/knowledge/narrativeGenres.md` |
| 镜头设计、表演、审阅 | `v118workflow/references/knowledge/shotCraft.md` |
| 资产设计变体与提示词方法 | `v118workflow/references/knowledge/assetDesign.md` |
| 分镜图提示词与首帧知识 | `v118workflow/references/knowledge/imagePromptCraft.md` |
| 视频模式/模型模板/声音 | `v118workflow/references/knowledge/videoPromptCraft.md` |
| 分镜表结构 | `v118workflow/references/storyboardTable.md`、`storyboardPanel.md`、`storyboardImages.md` |
| 分集流程、源事件、源映射 | `v118workflow/SKILL.md` + `references/{projectSetup,sourceEvents,sourceMap,episodeScript,directorPlan}.md` |
| 资产派生/生成、基础资产 | `v118workflow/references/{baseAssets,deriveAssets,generateAssets}.md` |
| 画布执行、状态与交付 | `workflow/references/{canvasExecution,stateAndDelivery}.md`、`v118workflow/references/canvasOperations.md` |
| 视频制作通论 | `canvas/references/videoProduction.md`、`v118workflow/references/videoProduction.md` |
| 源材料与剧本 | `workflow/references/sourceAndScript.md` |
| 资产管理 | `workflow/references/assets.md` |

## 三大入口总纲（想通读才读）

- `workflow/SKILL.md` —— v2.7.0 视频制作工作流总纲（92757 字，最大）。
- `v118workflow/SKILL.md` —— v1.1.0 分集制作流程（11517 字）。
- `canvas/SKILL.md` —— v2.1.0 画布操作手册（18110 字，工具味最重，方法论价值最低）。

## 归档来源

- 仓库：https://github.com/HBAI-Ltd/Toonflow-app （默认分支 `master`），MIT，Copyright (c) 2026 HBAI-Ltd。
- 归档位置：`vendor/toonflow/skills/`，整仓归档见 `vendor/toonflow/LICENSE.txt`。
- 只搬方法论文档，没搬 Bun/TypeScript 运行时代码；外部连接能力由 `core/mcp/servers.js` 用通用 MCP 客户端实现。
