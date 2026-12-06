# Pagekin → 许愿台 移植方案（v2 · 按双模式校准）

> 依据：`<外部参考>\Pagekin学习包`（9 篇 + 2 附录，app.asar 静态逆向）+ 本仓库实测源码。
> **v2 修正 v1 的根本误判**：v1 把许愿台当「短剧制片台」，把 Pagekin 当「长篇小说 IDE」，判成「错位移植」。
> 实际许愿台是**双模式一体**（`core/modes.js`：`MODE_IDS = ['drama','novel']`），小说模式是独立页面
> `renderer/novel-mode.html`（本书详情 / 大纲 / 角色 / 其他 / 正文），读 `skills-novel/`，
> 跑 `runner: 'novel'`。**Pagekin 的对口位置就是小说模式，不是短剧模式**——两者都是「一本书从头写到尾」，
> 对齐度比 v1 判断的高得多。

---

## 0. 校准：许愿台到底有什么（实测，不是推测）

| 层 | 已有 | 出处 |
|---|---|---|
| 双模式定义 | drama / novel；各自 tabs、skillsDir、runner、settingsGroups、importTarget | `core/modes.js:19,31,54` |
| 小说五视图 | 本书详情 / 大纲 / 角色 / 其他 / 正文 | `renderer/novel-mode.html`（`data-view` 各 2 处） |
| 本书详情 | 14 字段：title/subtitle/genre/style/logline/synopsis/audience/length/**person/pov**/tone/refs/sellpoint/note | `core/novel-doc.js:97` |
| 大纲三段 | 总纲 master / 卷纲 volume / 章纲 chapter，条目 = `{id,title,body,done}` | `core/novel-doc.js:47` |
| 设定四类 | 世界观 / 势力 / 地点 / 物品，每类给示例字段但**不强制** | `core/novel-doc.js:70` |
| 角色 | 小说与短剧**共用** `project.characters`（cards.js），另有 md 镜像（10 字段） | `core/novel-doc.js:12`、`novel-fs.js:579` |
| 正文 | 一章一文件 `章节/C01.md`；原子写（.tmp→rename）；字数/段数/对话数；章卡 `{id,name,summary,chars,status,shotIds}` | `core/manuscript.js:13,73,104` |
| 章纲存储 | `章节/章纲/01-第 1 章.md`，front matter 支持 `id/title/done/updated/chapter` | `core/novel-fs.js:543,566` |
| 文件树写回 | `writeGroup` 三阶段（让位改名 → 按需写 → 清孤儿），内容没变不碰 mtime | `core/novel-fs.js:406` |
| 提示词外置 | `prompt-loader.js`：**调整模式**（整份追加）/ **完全覆盖模式**（`===== SYSTEM/USER =====` + `{{var}}`）；未知占位符整段回退内置并挂 `overlayWarning`；mtime+size 缓存；`MANJU_PROMPT_DIR` 切整包；`MANJU_PROMPT_OFF` 总开关 | `core/prompt-loader.js:47,59,99,137,139` |
| 外置模板存量 | `prompts/` 20 个 `promptXxx.md` + `agent.md` / `novel-agent.md` / `editor-agent.md` | 目录实测 |
| Agent | 三套 runner `maker/editor/novel`，novel 预设 `novelist` | `core/agent-presets.js:10,51` |
| 小说 IPC | `novelDoc:read/write/patch/schema/addEntry/updateEntry/removeEntry`、`manuscript:read/write/list/addChapter/removeChapter/patchChapter/export/newBook`、`novel:listBooks/pick/prepare/readText/syncCharacters` | `main.js` |
| 小说→短剧交接 | `exportManuscript()` 按章拼原文、一个字不改，交给短剧模式拆镜头 | `core/manuscript.js:228` |
| 技能资产 | `skills-novel/` 33 个（story-long-write / story-import / story-deslop / story-review / story-long-analyze / story-short-* / plot-structure / long-form-continuity / continuity-check / character-management / voice-style / worldbuilding …），`skills/` 35 个（短剧侧 + novel-* 系列） | 目录实测 |

**真空缺（grep 全文核实）**：
1. **伏笔/线索零实现**——整个仓库只有 `modes.js` 注释和 `agent-presets.js:55` 人设文案提到「伏笔」，没有任何数据结构、没有 UI、没有提示词注入。
2. **章纲无字段契约**——front matter 只有 `id/title/done/chapter`，正文自由写；模型可以写飞，没有任何校验。
3. **无检索/知识库**——`core/memory.js` 是跨会话记忆（Agent 用），不是项目资料检索；没有 embedding、没有 chunk、没有 FTS。
4. **无 stage 分模型**——`llm.js` 单默认模型；`agent-presets.js` 分 runner 但那是「Agent 人设」，不是「同一任务内按阶段换模型」。
5. **无导入流水线**——`story-import` 是技能指令，不是产品内可断点续跑、失败可重入的阶段机。
6. **无 revision / 无项目会话冻结 / 无证据核验**——三个防污染不变量全缺。
7. **文风只有 80 字的 `style` 字段**，没有 Pagekin 那种 8 维档案，也没有回流到提示词的独立通道。

---

## 1. 缺口对齐图

```
                        Pagekin（小说 IDE）        许愿台小说模式（现状）      移植动作
体裁权威      ───────  novelConfig + premise     本书详情 14 字段        ★ 基本对齐，补 writingStyle
章节骨架      ───────  blueprint 8 字段契约      章纲（自由 md）          ★★ 加契约 + 校验 + gate
情节线索      ───────  thread plans/assignments  无                      ★★★ 全新建（价值最高）
人物          ───────  character card + evidence  共用 cards.js + md 镜像  ☆ 已够，补 evidence 定位
正文          ───────  draft/review/revise 状态机 一章一文件 + 统计       ★★ 加状态机 + revision
检索          ───────  LanceDB + FTS + rerank    无                      ★★★ 全新建（轻量方案）
提示词        ───────  23 模板 × 三层覆盖        overlay 单层 + 20 md    ★ 加层级 + 元数据 + UI
分工模型      ───────  5 stage 路由 + 预算冻结   单默认模型               ★★ 加 stage 路由
拆解仿写      ───────  import-run 11 阶段 + 文风  技能包（非流水线）       ★★ 流水线化 + 复用脚本
──────────────────────────────────────────────────────────────────────────
下游制片      ───────  ✗ 没有                  短剧模式全链路           ☆ 许愿台独有，是增量不是缺口
```

★ 越多越痛。**最痛的是「线索」「检索」「章节骨架」**——这三样决定「能不能连写 60 章不崩」。

---

## 2. 七个系统的移植设计

### 2.1 检索模式 / 知识库（P1，优先级上调）

**为什么上调**：v1 把它排 P2。但小说模式已能写正文、已有 33 个写作技能，**唯一让长文崩掉的就是「模型看不到前面写过什么」**。检索不是锦上添花，是长文的前提。

**Pagekin 语义（照抄的部分）**
- 双存储：结构化 + 向量（LanceDB，`chunks__space_<dim>.lance`）。
- 四要素：Base URL / API Key / 模型 / **维度靠探测不手填**；embedding 与 rerank 是两个独立槽位。
- 空间指纹三件套 `fingerprint + metric + dim`：不匹配 `SPACE_NOT_MATCHED`；metric 不在 `{l2,cosine,dot}` → `SPACE_UNPROVEN`。
- 评分：`dot → 1/(1+exp(distance))`，其余 `1/(1+distance)`；BM25 降级 `score` 固定 `.5`。
- 降级链：向量失败 → FTS；rerank 失败 → 回原序 + reason；向量结果与 canonical chunk 不一致 → `VECTOR_CANONICAL_MISMATCH`。
- 副本模型：导入即固化 `knowledge-copies/<sha256>.json`（`content/indexedHash/edited/indexDirty`），保存带旧 hash，不符 → `KNOWLEDGE_BASE_COPY_CHANGED`。
- 两个入口分开：`kb:search`（给人看） vs `kb:search-writing-context`（top-5 + score/rank 冻结成 `knowledgeSnapshot` 喂模型）。

**许愿台落点（不上 LanceDB）**
```
<项目>/资料库/
  docs.json            # {id,fileName,importedAt,chunkCount,kind}
  copies/<sha256>.json # 正文副本（导入即固化，原文件改了不影响）
  chunks.jsonl         # {id,docId,text,index,hash}
  vectors.f32          # Float32 平铺，dim 固定，偏移 = index*dim*4
  space.json           # {fingerprint,dim,metric,model,builtAt}
```
- 新增 `core/kb.js`：`import / reindex / search / searchContext / stats / editCopy / remove`。
- **零原生依赖**：embedding 走已有的 OpenAI 兼容通道 `/embeddings`；没有就纯 BM25（自实现，不引库）。
- 理由：LanceDB 带 `win32-x64-msvc` 原生包，Electron 打包与跨机分发都疼；许愿台资料量（几本参考书 + 设定集）用平铺 float32 + 暴力余弦足够（1 万块 × 1024 维 = 40MB，JS 遍历 <50ms）。
- 三个消费者都要接：①小说写作（前文/设定/参考作品）②短剧改编（原著章节定位）③Agent 工具（`read_book_doc` 之外新增 `search_book`）。

**验收**
- 导入 10 篇 → 检索「玉佩」返回片段 + score + 来源文件名。
- 关掉 embedding 通道 → 自动走 BM25，UI 显示「全文检索（未启用向量）」，不崩。
- 换 embedding 模型 → `space.json` 指纹不符 → 提示重建，旧向量不被误用。
- 手改副本再保存，hash 不符 → 拒绝覆盖。
- 检索结果进提示词时带 `rank/score/docName`，并冻结进 `runs/<runId>/knowledge.json`。

---

### 2.2 剧情与伏笔 / 剧情树（P1，价值最高）

**现状**：零。这是 Pagekin 学习包里**唯一完全没有对应物**的系统，也是长篇最吃的东西。

**Pagekin 语义（照抄）**
- 三张表：
  `narrative_thread_plans(title,type,target_start_chapter,target_end_chapter,author_intent)`
  `narrative_thread_assignments(plan_id,chapter_number,kind∈{advance,resolve},note)`，`UNIQUE(plan_id,chapter_number)`
  `narrative_thread_confirmations(plan_id,draft_id,event_type,evidence,reason)`
- 休眠阈值默认 **3**：非终态线索连续 3 章无确认事件 → 显示「已沉寂 N 章」。
- 展示态：`assigned(0)/overdue(1)/due(2)/in-window(3)/later(4)/terminal(5)`；`resolved|abandoned` 为终态，`dormantChapters` 归零。
- **进提示词的是 `threadTasks`（本章要推进/回收的线索 + 作者意图），不是剧情树快照**；剧情树被 `plot-tree-not-manuscript` 明确排除。
- 提示词硬约束：「本章正文必须让每条都有实质变化——写出新的线索、行动、代价或真相，或按作者意图收束；只让人物提一句或由旁白概括不算推进。」

**许愿台落点**
```
<项目>/线索/
  plans.json     # {id,title,type,targetStart,targetEnd,authorIntent,createdAt,updatedAt}
  events.jsonl   # {planId,chapterNumber,kind,note,evidence,reason,at}  只追加
  snapshot.json  # 派生（状态 + 休眠章数），可由前两者重建
```
- `core/threads.js`：`schedule(plan, currentChapter)` → 六态；`dormant()` = 非终态 ? `max(0, current - 最后事件章或 targetStart)` : 0。
- UI：小说模式新增第 6 个视图 **「线索」**（`modes.js` 的 `novel.tabs` 加 `threads`，`novel-mode.html` 加 `data-view="threads"`；`tabsForMode` 已做过滤，加一处即可）。
  - 默认只显示 `assigned/overdue/due`；`later` 折叠；每条带「已沉寂 N 章」徽标；按钮「本集推进 / 本集回收 / 本集不涉及」。
- 注入点：`promptChapterDraft` 类模板加 `{{thread_tasks}}`；`core/novel-doc.js` 的 `docDigest()` 增加一段「伏笔进度」（给 Agent 读）。
- **短剧侧增值**（Pagekin 没有的能力）：`exportManuscript()` 时附带每章 `threadTasks`，短剧拆分镜时自动把「到期未回收」的线索变成该集的钩子要求。这条打通后，小说模式写完直接拍，伏笔不会在改编时丢。

**验收**
- 3 条线索写到第 5 章：一条 resolved、一条 dormant=2、一条 overdue，线索视图状态与徽标正确。
- 删 `snapshot.json` 能由 plans+events 完整重建。
- 第 6 章生成时提示词出现「伏笔线索任务」段，且只含该章相关线索。

---

### 2.3 蓝图系统（P1）

**现状**：章纲已有存储（`章节/章纲/NN-标题.md`，front matter 支持 `chapter` 键），但**没有字段契约**，正文自由 Markdown。

**Pagekin 语义（照抄）**
- `schemaVersion:1` 必填 8 字段：`chapterNumber,title,role,purpose,keyEvents,characters,relationships,suspenseHook`。
- `characters` ≥1 且唯一；`relationships` 必填可为 `[]`，每项 `{from,to,relation}` 且两端必须出现在同章 `characters`。
- `suspenseHook` **永远必填**——没有谜团也要写一个具体的未决决定/威胁/揭示/后果。
- 精确覆盖：重复/越界/缺失分别 `duplicate_item / unexpected_item / missing_item`，返回按章号升序。
- 批量：每批 5 章 / 32 calls / 131072 tokens，超限递归二分。
- 别名兼容：`relationshipHints/relations`、`source/target`。

**许愿台落点（复用 writeGroup 的 extraKeys 机制）**
- `core/novel-fs.js:543` 已支持 `readGroup(dir, 'CH', ['chapter'])` —— 把 extraKeys 从 `['chapter']` 扩成
  `['chapter','role','purpose','keyEvents','characters','relationships','suspenseHook']`，写回时同理（`extraOf`）。
  这样**零新增存储格式**，蓝图就是章纲 md 的 front matter。
- 新增 `core/blueprint.js`：`validate(list, expectedNumbers)` / `normalize()`，错误码同名。
- **gate 位置**：短剧模式「拆成分镜」前必须过蓝图校验（章节卡 → 分镜前）；小说模式「按章纲写正文」前也过一遍（缺 suspenseHook 就提示）。
- 章纲正文（`body`）继续放自由备注，不动。

**验收**
- 少一章 → `missing_item` 指出缺哪章；重复章号 → `duplicate_item`。
- `suspenseHook` 空 → 拒绝进分镜，提示「必须写一个具体未决点」。
- 手写章纲（自由 md）→ 校验报「字段不全」但**不阻塞保存**，只阻塞下游。
- 生成 10 章蓝图只发 2 批（5+5），第 2 批失败只重发第 2 批。

---

### 2.4 提示词模板（P0，但工作量比 v1 估计小一半）

**修正**：v1 说 `prompt.js` 1160 行硬编码、要从零建注册表。**实际已有 `prompt-loader.js` overlay 层**：
调整模式/完全覆盖模式、`{{var}}`、未知占位符整段回退并告警、mtime 缓存、`MANJU_PROMPT_DIR` 切整包、`MANJU_PROMPT_OFF` 总开关。`prompts/` 已有 20 个外置 md。

**所以不是「建」，是「补三层」**：
1. **层级**：现在是「一个目录 + 环境变量」。改成 `内置(prompt.js) < 全局(~/.manju/prompts) < 项目(<项目>/prompts)`，同 key 逐层覆盖，返回 `source: 'builtin'|'global'|'project'`。
   - 兼容：`MANJU_PROMPT_DIR` 仍最高优先（保留 A/B 与整包切换能力）。
2. **元数据**：`prompts/manifest.json` → `{key:{name,desc,variables[],required[],stage,editable}}`。
   - `required` 对应 Pagekin 的 `requiredContextVariables`：模板漏引关键变量 → 告警（现在只检查「未知占位符」，不检查「该有却没有」）。
   - `editable:false` 给契约类模板（蓝图校验、审稿 JSON 合同、导入推演）——**可执行 ≠ 可编辑**。
3. **UI**：设置 → 写作 → 提示词模板页。左 key 列表带 `内置/全局/项目` 徽标，右编辑器 + 变量插入 + 「试渲染」（用 `overlay()` 的 dry-run 输出）。

**Pagekin 的四段拼装**要照抄（现在许愿台是 system+user 两段）：
`systemRole + 不可变合同` → `模板正文（变量替换）` → `taskGuidance（用户创作指导）` → `systemSuffix`，最后过空块清理。
对应许愿台：`SYSTEM_BASE/SYSTEM_TEXT`（prompt.js 已有）作为第 1 段，`overlay()` 的 user 作为第 2 段，
详情页的 `note`/`style` 作为第 3 段，模板自带尾巴作第 4 段。

**验收**
- 项目级放一份改过的 `promptChapterDigest.md`，渲染以项目级为准；删掉回落全局→内置。
- 模板故意删掉 `{{chapter_text}}` → `render` 返回 `missingVariables` 并 UI 标红。
- 旧 `promptShotScript(...)` 输出与改造前逐字一致（golden 样本）。

---

### 2.5 分工模型（P0）

**现状**：`llm.js` 单默认模型；`agent-presets.js` 的三 runner 是「Agent 人设」，不是「同任务按阶段换模型」。

**Pagekin 语义（照抄）**
- 三套 stage 命名空间必须分开：写作 Skill 绑定四键 `planning/drafting/review/refinement`；模型路由五键（多 `finalization`）；工作流展示 `draft/review/revise/finalize(+batch)`。
- 解析优先级 + `staleAssignmentId`：模型下线后旧分配标失效，**不静默换模型**。
- 生成所有权：**主进程持预算与模型，渲染进程只持 run handle**。
- 预算：`maxAttempts=32`、`maxRequestedOutputTokens=147456`、每次 32768、`deadlineMs=3600000`、`PROMPT_BUDGET_EXHAUSTED`；取消正则 `/^(?:[A-Z0-9]+_)*CANCELLED$/`。

**许愿台落点（双模式双轨）**
```js
// 小说轨（modes.js: novel.settingsGroups 已含 'model'）
NOVEL_STAGES  = ['planning','drafting','review','refinement','finalization']
// 短剧轨（modes.js: drama.settingsGroups 已含 'stage'）
DRAMA_STAGES  = ['shotPlan','script','visual','review','finalize']
// 媒体轨（两模式共用）
MEDIA_STAGES  = ['image','video','tts','vision']
```
- `core/model-routing.js`：`resolve(stage, {projectId})` → `{model, channelId, assignmentId, stale}`；
  配置存 `config.json` 的 `stageModels`，按模式分组（沿用 `settingsGroupVisible` 的可见性规则）。
- 生成入口收口 `core/generation.js`：`run({stage, promptVars, budget, signal})` → `{runId,text,usage,attempts,cancelled}`。
- 预算按短剧/小说分档：小说 `planning 64k / drafting 32k / review 32k`，`maxAttempts 3`，`deadline 10min`。
- **创作所有权**：`novel-mode.js` 现在直接调 `chat()` 的地方逐步改道 `generation.run`，前端不再自己拼参数。

**验收**
- 同一章：规划用 A 模型、写稿用 B、审稿用 C，日志可追溯。
- 模型清单刷新后消失的模型 → stage 标 `stale`，UI 要求重选，不自动替换。
- 取消返回 `*_CANCELLED`，UI 显示「已取消」。

---

### 2.6 小说拆解与仿写（P2）

**现状**：`skills-novel/` 有 `story-import`、`story-long-analyze`、`story-deslop` 等 33 个技能（含 `scripts/storyctl.js` 47KB、`tracking_commit.js` 106KB、`check-ai-patterns.js` 122KB），但那是**给 Agent 读的指令 + 脚本**，不是产品内可断点续跑、失败可重入的流程。

**Pagekin 语义（照抄骨架）**
- 11 阶段状态机，`db:import-run-*` 可恢复，租约互斥，两级取消。
- 结构化批处理器：预算感知 + 递归拆分 + 失败边界。
- 逆向推演：`infer_novel_config(_with_vectors)`、`infer_single_chapter_blueprint`、`planning_material_character_extraction`。
- 文风：无样本取最近 5 章各前 2000 字；代表章 = ≤5 全取，否则前 3 + 后 2。
- 文风不是打分表，是三重约束：**8 维限域 / 3–6 条上限 / 每字段最多一条**；禁抄剧情/角色名/地点/专有设定；禁把统计特征当写作规则。
- 输出固定骨架：`风格档案（节奏与结构 / 句式与场景 / 对话与情绪）+ 仿写指南（可选有效技法 / 谨慎采用 / 适用边界）`。
- 回流：`writingStyle` 单独注入 `{{writing_style}}`，与 `novelConfig` 其他字段分开。

**许愿台落点**
- `core/import-run.js`：`prepare → parse → sample → infer-config → extract-characters → style → blueprint → commit`，
  每阶段落 `runs/<runId>/stage-<n>.json`，断点可续，加租约。
- **复用技能脚本**：`story-long-analyze/scripts/*` 作为阶段实现被调用，产物规范成 `stage-<n>.json` 契约，不重写。
- 文风落 `本书详情.md` 的 `## 文风档案` 段（`DETAIL_LONG` 加一项 `writingStyle`），8 维骨架照抄。
- 注入：`promptChapterDraft` 加 `{{writing_style}}`；`docDigest()` 带上文风（Agent 也要知道作者要什么味道）。

**验收**
- 导入 30 章，中途杀进程，重开从断点续，不重跑已完成阶段。
- 产出配置 + 角色卡 + 文风档案 + 每章蓝图；用该文风写一章，提示词里能看到 `{{writing_style}}`。

---

### 2.7 四条不变量（P0，贯穿）

| 不变量 | Pagekin | 许愿台落法 |
|---|---|---|
| **项目会话冻结** | 每写请求带 `projectId+sessionId`，切项目即拒（`GENERATION_PROJECT_SESSION_REQUIRED`） | 生成启动时快照 `projectId+revision`；回写前校验，变了就丢弃并提示 |
| **实体修订号** | draft/final/review 带 `revision` + `authoritySequence` | `project.json` 加 `revision`（每次写 +1）；章/镜/角色各自 `rev`；覆盖前比对 |
| **证据逐字唯一** | `evidence` 必须是正文中**单一连续、逐字、只出现一次**的子串，按 UTF-16 位置核验 | 审稿/改镜引用必须能唯一定位；失败则该条 finding 作废并报错 |
| **作者事实优先** | 作者配置/世界观/角色卡 > 派生摘要；冲突报 error/warning，不用蓝图覆写 | 生成时分槽传「作者设定」与「模型推断」；推断只能进 `suggestions`，不能改事实 |

**验收**：切项目后旧任务回写被拒；手改正文后旧审稿 evidence 定位失败并作废。

---

## 3. 许愿台独有、Pagekin 没有的：小说 → 短剧交接

这是**增量**，也是这次移植最大的复利点。Pagekin 停在「写完」，许愿台能「写完直接拍」。

现有交接只有一件事：`exportManuscript()` 按章拼原文，`importTarget: 'shots'` 拆镜头。
移植后应扩成三件事：

1. **原文**（已有）→ 短剧拆镜头。
2. **线索到期项**（新增）→ 每一集自动带「本集必须推进/回收的伏笔」，改编时不会丢。
3. **文风档案**（新增）→ 短剧的画面基调 / 台词语感，视觉与文字不打架。

接口：`exportManuscript()` 返回值加 `threads: [{chapter, tasks}]` 与 `style: {profile, guide}`，
短剧侧 `importNovelFile` 消费（`project.json` 存 `novelHandoff`）。**原文一个字不改**这条铁律保持。

---

## 4. 学习包里还值得学的（v1 保留 + 按双模式补充）

1. **生成所有权契约**：主进程持预算与模型，前端只持 run handle。`novel-mode.js` 现在能直接拼请求，收口后「前端乱传参打爆预算」消失。
2. **后处理流水线**：`retryCount=2 / onlyFailed / stopOnFailure / critical` + 失败汇总。短剧导出前整备（字幕/响度/封面/清单）正好该用这形状。
3. **取消错误码正则**：一套正则统一识别取消，UI 不再把「用户取消」显示成「失败」。
4. **结构化批处理器**（预算感知 + 递归二分）：长章拆分镜、整本拆蓝图、批量提取角色都用得上。
5. **资源 URI**：`ai-novel://draft/ch12/v3` → 许愿台 `manju://shot/S12/v2`，图/视频/音频/字幕引用不再靠路径拼。
6. **可编辑 ≠ 可执行**：契约类模板给执行不给编辑。
7. **卷能力前置检测**：宁可前置报错点名文件系统，也不静默降级。这是「一致性优先于可用性」的工程态度。
8. **双检索入口**：`search`（给人看）与 `search-writing-context`（喂模型，冻结 rank）分开。
9. **（新增）压缩层的「确定性一行」**：`core/compact.js:99` 已有「只给每条确定性一行，让它组织成叙事」的思路，与 Pagekin 的摘要派生同源——两边可以共用一套摘要契约，别各写各的。
10. **（新增）`writeGroup` 的让位-写-清三阶段**：这已经是 Pagekin「原子写 + 孤儿清理」的等价物，移植蓝图时**复用它**，不要另起一套写盘。

**不抄**：LanceDB 原生依赖、`.vela` 旧格式迁移、`legacy-roster` 角色名单修复、222 个 IPC 全量照搬、portable export 作业系统。

---

## 5. 分期（按双模式重估）

| 阶段 | 内容 | 新增/改动 | 估算 |
|---|---|---|---|
| **P0 地基** | 四条不变量 + 提示词三层/元数据/UI + stage 路由 + 生成收口 | `prompt-registry.js`（包 `prompt-loader`）、`manifest.json`、`model-routing.js`、`generation.js`、`evidence.js` | 3–4 天 |
| **P1 骨架** | 蓝图契约 + 线索板/剧情树 + 分镜 gate | `blueprint.js`、`threads.js`、`modes.js` 加 `threads` tab、`novel-fs` extraKeys 扩容 | 5–6 天 |
| **P2 记忆** | 资料库 + BM25/向量 + 双检索入口 + 快照 | `kb.js`、`vectors.f32`、`资料库/` 目录、检索 UI | 4–5 天 |
| **P3 逆向** | 导入状态机 + 文风 8 维 + 仿写回流 | `import-run.js`、`本书详情.md` 加文风段、复用技能脚本 | 5–6 天 |
| **P4 收口** | 后处理流水线 + URI 统一 + 小说→短剧交接扩展 | 导出整备、`manju://`、`novelHandoff` | 3–4 天 |

对比 v1：总量 20–25 天 → **20–25 天**（未变），但**顺序变了**：检索从 P2 提到 P1 之后立刻做，因为它是长文前提；提示词从「4–6 天从零」降到「3–4 天补层」。

**只能做一件事**：P0 的 stage 路由 + P1 的线索板。前者让「不同阶段用好模型」立刻生效，后者补上仓库里唯一完全缺失的系统。

---

## 6. 决策点（按校准更新）

1. **存储要不要上 SQLite？** 不上。项目规模（几十万字、几十章）文件树够；`novel-fs.writeGroup` 已实现原子写 + 孤儿清理 + 不碰未变文件。引入 `better-sqlite3` 要处理 Electron 原生重编译，收益不成正比。除非做「上千章 + 多人协作」。
2. **向量先真 embedding 还是先 BM25？** 先 BM25（零依赖、当天可用），embedding 做成可选增强。BM25 对「人名/设定词/专有名词」命中率很高，向量对「换个说法」更强——两步走。
3. **提示词模板开放到什么程度？** 分两级：`story`（草稿/分镜/台词/章纲）全开放；`contract`（蓝图校验、审稿 JSON 合同、导入推演）只读可执行。用户改合同 = 整条链解析崩。
4. **（新增）线索板挂哪？** 挂小说模式第 6 个 tab，不挂短剧。理由：线索是「写的时候管」的，短剧只是消费「到期项」。挂错地方会让短剧用户被一堆线索淹没。

---

## 7. 风险

| 风险 | 表现 | 对策 |
|---|---|---|
| 蓝图契约卡住创作 | 8 字段太严，用户嫌麻烦 | 「自由 md → 自动补字段」一键转换；校验只 gate 下游（分镜/写正文），不 gate 保存 |
| 线索板变负担 | 每章都要维护 | 默认只显 `assigned/overdue/due`，`later` 折叠，一键「本章不涉及」 |
| 向量与模型漂移 | 换 embedding 后检索变垃圾 | `space.json` 指纹，不匹配强制重建，旧索引不混用 |
| 提示词三层打架 | 项目级/全局级同时改同一个 key | 渲染结果带 `source`，UI 明示「当前生效：项目级」；一键「回落到内置」 |
| 小说→短剧交接膨胀 | 交接字段越加越多，短剧侧读不动 | 交接只允许三样：原文 / 到期线索 / 文风；其余一律不进 |
| 文件树扫描变慢 | 几百个 md 全量读 | 每目录 `index.json` 缓存（mtime 失效），`readGroup` 已按目录批读，别逐文件 stat 两次 |

---

## 8. 总验收（P0–P2 完成时）

1. 小说模式建项目 → 导入 30 章 → 生成 10 章蓝图（分两批，可重试）→ 校验通过。
2. 线索视图 3 条线索，第 6 章生成时提示词带上「伏笔线索任务」。
3. 资料库导入 10 篇，写第 7 章时检索到设定并冻结进运行记录。
4. 规划/写稿/审稿三 stage 三模型，日志可追溯；取消显示「已取消」。
5. 项目级提示词覆盖生效，删掉回落内置；`source` 徽标正确。
6. 切项目后旧任务回写被拒；手改正文后旧审稿 evidence 作废。
7. 小说模式导出 → 短剧模式收到原文 + 到期线索 + 文风，原文逐字未改。

---

# 附：界面与交互规格

> 上文 1–8 回答「加什么、为什么」；以下回答「加在哪个控件上、按钮在哪、没有按钮时怎么用、怎么排版」。全部对齐 `renderer/novel-mode.html` 的现有骨架（行号为实测），不新造布局语言。

## 9.0 先立三条排版约定

现有骨架：`aside#nm-nav`（宽可拖）→ `main#nm-main` → `aside#nm-agent`。所有「列表 + 详情」视图统一为 `.split`（`grid-template-columns: var(--sub-w,208px) 5px 1fr`）：左 `div.sub`（`.sub-head` 标题+＋ / `.sub-list` / `.sub-foot` 计数与按钮），右 `div.pane`（`.pane-scroll` 或自身滚动）。

1. **新增视图一律套这个骨架**，不自创布局。视觉与「角色」「其他」两个视图完全同构，用户不需要重新学习。
2. **`nav-foot` 六个按钮已满**（回主页/书架/新建/工作台/交给短剧/设置）：回主页、书架·换一本、新建一本书、小说工作台、交给短剧模式、设置。新增功能**不得往底栏加第七个按钮**。所以每个新功能的入口只有三种合法落点：进 `nav-list`（视图级）、进设置抽屉（配置级）、进 Agent 栏（对话级）。下面的分配全部服从这条。
3. **主路径尽量不是按钮**。Pagekin 的七套系统里，除「资料库导入」外都不是人手维护的——由模型产出、用户点一次「采纳」。界面给人留的是**看与改**的位置，不是**填**的位置。

### 总览：加了什么、以什么方式进

| 功能 | 落点 | 有按钮？ | 位置 |
|---|---|---|---|
| 线索板 | 新视图 `threads` | 有（＋ / 只看本章 / 采纳卡片） | nav-list 第 3 项 |
| 蓝图契约 | 章纲条目内的折叠区 | 有（校验并补齐 / 从正文反推） | 大纲 → 章纲 → 右 pane 顶部 |
| 资料库 | 新视图 `library` | 有（＋ 导入 / 检索 / 插入到正文） | nav-list 第 6 项 |
| 提示词模板 | 设置抽屉新项 | 有（试渲染 / 层级切换） | 设置左列「写作」之后 |
| 分工模型 | 设置抽屉新项 | 有（每行下拉 / 测试） | 设置左列「文本模型」之后 |
| 导入已有小说 | 弹层向导（4 步） | 半个（入口两个，流程无按钮） | **新建书弹层里「建这本书」上方** + **书架左上竖栏** |
| 文风档案 | 本书详情折叠段 | 有（重新分析 / 复制） | 详情右 pane 末尾 |
| 书架改版 | 已有页面重排（非新增） | 有（左竖栏三个动作） | 见 9.13，**已落地** |
| 短剧侧 | 不加任何东西 | — | 用户 2026-12-02 决定：短剧侧保持原样 |

## 9.1 nav-list 从 5 项变 7 项

现状（`novel-mode.html:186`）：`detail 本书详情` / `outline 大纲` / `characters 角色` / `other 其他` / `manuscript 正文`。

改为：

```
本书详情
大纲
线索          ← 新增（情节层，紧跟大纲）
角色
其他
资料库        ← 新增（外部资料，紧跟自写设定）
正文
```

顺序理由：线索是「写的时候要盯的情节」，与大纲同层；资料库是「别人的字」，放在自己写的设定之后、正文之前。**角色与正文的相对位置不动**（正文是最高频，保持在最长按的位置）。

同步改两处，否则视图切换认不到：`core/modes.js:67` 的 `tabs` 数组，以及 `novel-mode.js` 里遍历 `.nav-item[data-view]` 的逻辑。`#nm-nav` 宽度不变。

## 9.2 线索板（`data-view="threads"`）

**入口**：nav 第 3 项「线索」。徽标只在有逾期时出现——一个红点，不带数字（数字每天涨会变成压力源）。

**排版**

```
.sub#thread-nav  (208px)
  .sub-head  「线索」   3 条 · 1 逾期        ＋
  .sub-list   ● 沈月的信     3–12 章   ▲本章
              ○ 玉佩来历     1–40 章
              ✓ 师父之死     2–6 章 已收
  .sub-foot  [只看本章 ●]
.pane#thread-body
  [ 列表 | 时间线 ] 分段控件    本章到期 2    校验
  ─────────────────────────────
  折叠块 × N（列表模式）
  或 横条轨道（时间线模式）
```

**列表模式**：一条线索一个折叠块，头行 `● 名称 + 六态标签 + 跨度 + ▲本章`；展开后是 kind 期望（advance/resolve）、起止章、睡眠阈值（默认 3）、说明、关联人物。底部小字 `指派 3 次 · 确认 2 次`——给人「这条线索被推进过几次」的实感，不是装饰。

**时间线模式**：横轴章节，每线索一条横条，起止之间填色，到期章一个 ▲。超过 40 章时只画当前 ±10 章，右上「看全部」。纯 DOM + CSS，不上 canvas（要能选中、能 hover、能 kbd 操作）。

**按键**

| 位置 | 控件 | 行为 |
|---|---|---|
| `.sub-head` 右侧 | ＋ | 新线索：右侧 pane 出空表单，名称输入框自动聚焦 |
| `.sub-foot` | 「只看本章」开关 | 开：只列 `due/overdue/in-window`；关：全列（`later` 才有意义） |
| pane 顶部 | 分段控件「列表 / 时间线」 | 切视图，记进 `localStorage.nm-thread-view` |
| pane 顶部 | 「校验」文字按钮 | 契约校验，结果直接列在下方，不弹窗 |
| 折叠块内 | 「本章不涉及」 | 写一条 skip 事件，本章不再计入 due（避免「误报逾期」） |
| 折叠块内 | 「提前收」 | 强制 resolved，写 confirmation 事件 |
| Agent 消息卡 | 「采纳」 | 把模型给的 `threadTasks` 写回线索板（主路径） |

**没有按钮的路径（重要）**：不要求用户手点。三个自动入口——

1. **写正文时**：模型产出 `threadTasks`，Agent 栏出现「本章线索任务」卡，卡上一个「采纳 → 写回」。这是主路径。
2. **生成章纲时**：蓝图 JSON 里带 `threads:[{id,kind}]`，保存时静默 upsert，不弹窗、不打断。
3. **短剧侧**：只读展示，不可编辑（见 9.9.3）。

**空状态**：`还没有线索。写正文时模型会提出伏笔，你点「采纳」它就记在这里；也可以右上 ＋ 手动建一条。`

## 9.3 蓝图契约（不新增视图，挂在章纲条目内）

**蓝图是什么（人话版）**：一章动笔之前先填的一张**施工单**，八格——这一章在整本书里干什么（铺垫/推进/高潮/收尾）、目的是什么、必须发生哪几件事、谁出场、人物关系怎么变、结尾留什么钩子、章末世界状态、要回收哪条伏笔。

它不是正文的缩写，也不是给人看的提纲。它是**写正文时喂给模型的那张约束卡**：模型拿到「本章只负责：让沈月发现玉佩是假的，结尾让她听见门外有人叫她的名字」，就不会在这一章里顺手写完三章的事，也不会忘了上一章埋的东西。正文仍然由模型写成好看的字，结构由这张卡管住。

为什么八格里「结尾钩子 suspenseHook」永远必填：读者是拿这一句决定要不要翻下一页的。别的可以空，这一格空着，这一章就等于没写完。

「大纲」→ 左列表「章纲」段 → 点一条 → 右 pane。现有右 pane 是「字段 chips + 正文 textarea」。蓝图插在**字段 chips 之前**，作为默认折叠的一段：

```
第 12 章 · [标题输入____________]
▸ 蓝图契约   ✓ 7/8                    ← 折叠头（默认收起）
    （展开）
    作用 role      [铺垫 ▾]
    目的 purpose   [________________]
    关键事件 keyEvents  [chips...]      ＋
    出场角色 characters [chips...]      ＋
    关系 relationships [列表]           ＋
    悬念钩子 suspenseHook [________]    ← 必填
    章末状态 endState   [________]
    回收伏笔 threads    [列表]           ＋
    [校验并补齐]  [从正文反推]
──────────────────────────────
自由字段 chips（现有）
正文 textarea（现有）
```

**按键**

- 「校验并补齐」：先校验，缺的字段由模型补一次；补出来的内容**黄底标「AI 补」**，用户改过变白。
- 「从正文反推」：有正文的章，从正文抽字段（Pagekin 的 extract 思路）。
- 折叠头右侧状态：`✓ 7/8` 或红字 `缺：悬念钩子`。**只红字，不弹 modal**。
- 保存（Ctrl+S）**不校验**，现有行为一格不改。校验只 gate 两个下游：拆镜按钮、写正文按钮。
- gate 时的表现：按钮 disabled + 旁边一行红字 + 「去补」（点了展开折叠区并聚焦缺的字段）。**不用 toast，不用 dialog**。

**没有按钮的路径**：模型批量出 10 章章纲时，蓝图字段与章纲一起生成，写进同一 md 的 front matter（`novel-fs.js:543,566` 的 `extraKeys` 从 `['chapter']` 扩到 8 个）。用户可以永远不展开这个折叠区——那才是设计成功。

## 9.4 资料库（`data-view="library"`）

**入口**：nav 第 6 项「资料库」。

**排版**：仍是 split，但左列用 280 而非 208（导入的文档名比章节名长）。实现方式是给该 section 覆写 `--sub-w: 280px`，不改全局。

```
.sub#lib-nav (280px)
  .sub-head  「资料库」  12 篇        ＋
  .sub-list  标题 / 类型徽标(设定|考据|参考|其他) / 状态点(已索引·待索引·已改)
  .sub-foot  [导入]  [全部重建]
.pane#lib-body
  检索条  [_______________]  [检索]  [只看本作品 ▾]
  结果  ┌ 命中段（截 3 行） 0.82  看看 · 插入到正文
        └ …
  ─────────────────────────
  选中文档预览（只读）+ [编辑][重建]
```

**按键**

| 位置 | 控件 | 行为 |
|---|---|---|
| `.sub-head` ＋ | 导入 | 三选一：选文件（多选 md/txt）、选文件夹、粘贴文本 |
| `.sub-foot` | 全部重建索引 | 进度条（chunks 计数），可取消 |
| 行尾 `⋯` | 编辑 / 重建 / 删除 | 删除二次确认 |
| 检索条 | Enter / ↑↓ / Enter | 检索 / 选结果 / 看看 |
| 结果卡 | 「插入到正文」 | 以引用块插入光标处（**不自动改写正文**） |
| 结果卡 | 「看看」 | 展开原文，标出命中位置 |

**没有按钮的路径**：在正文编辑器里选中一段文字，工具条浮出「查资料」（或 `Ctrl+Shift+F`）——把选中当查询，不打断写作。这是真正的使用场景：写到「玉佩」想确认自己前面怎么写它的。

**本章冻结的可视**：正文视图底部一行小字「本章引用了 3 条资料」，点开看 id 列表。这是「回去核对」的入口，也是 P1 验收的肉眼证据。

## 9.5 提示词模板（设置抽屉新增一项）

**入口**：设置抽屉左列 `.sn-item`，插在「写作」之后、「文本模型」之前，名「提示词」。位置理由：它属于「写作行为」，而不是「模型配置」。

**排版**（抽屉内二级左右分）

```
左 240px                     右
[搜索____________]            名称 · [层级：项目级 ▾] · [回落到内置]
写作                           变量: {{chapter_text}} {{outline}} …
  章摘要        [项目]         ┌──────────────────────────┐
  蓝图生成      [内置]         │ 模板正文（等宽，可编辑）    │
  分镜脚本      [全局]         └──────────────────────────┘
分工                           [试渲染] [保存]
  审稿合同      [只读]          ▸ 渲染结果（source / 警告）
契约
  蓝图校验      [只读]
```

**按键**

- 层级下拉：项目级 / 全局 / 内置。选「内置」= 删除该项目覆盖（有二次确认）。
- 「试渲染」：拿当前书第一章做样本，输出 system / user / 拼装后三段，**不调模型、不花钱**。
- 变量 chips：点击插入到光标；缺 required 变量时顶部黄条 `缺 2 个必要变量`，点开列名。
- 契约类模板：编辑区只读 + 灰底 + 角标「只读（契约）」，右上只有「查看」。**可执行 ≠ 可编辑**在界面上就是这一条灰底。

## 9.6 分工模型（设置抽屉新增一项「模型分工」）

**入口**：设置左列，放在「文本模型」之后。理由：它是「文本模型的用法」，不是新模型，不该混进模型列表。

**排版**：一张表，没有卡片、没有折叠。

```
阶段         模型            温度   近期用量          状态
规划 planning  [deepseek-v3 ▾] 0.8   12 次 / 38k tok   正常
写稿 drafting  [claude-sonnet▾]1.0   40 次 / 210k tok  正常
审稿 review    [deepseek-r1 ▾] 0.3   8 次 / 22k tok    正常
收尾 refining  [同写稿 ▾]      1.0   —                 未启用
最终化 final   [同审稿 ▾]      0.3   —                 未启用
```

- 「同写稿」是**显式选项**，不是留空。留空会静默落回默认模型——正是 Pagekin 用 `staleAssignmentId` 要避免的事。
- 模型下线：整行变红 + 「原分配已失效」+ 必须重选，不自动替换。
- 行尾 `⋯`：测试连通（发一次极小请求）、复制该行配置。

## 9.7 导入已有小说（弹层向导，不新增视图）

**两个入口（2026-12-02 用户指定位置）**

1. **新建书弹层里，在「建这本书」按钮上方**：`导入已有的小说（按章节切开）`。已经有稿子的人不该被逼着先建一本空书再往里贴。
2. **书架左竖栏第二项**：`导入已有小说`，在 `新开一本小说` 下面（书架左上角，logo 那一列）。

**流程**：一个弹层内换 4 页，不跳页、不弹第二个窗。

```
1 选文件    md/txt/docx，可多选 → 检测编码 + 章标题规则
2 预检      识别 43 章 / 12.6 万字 / UTF-8 / 「第N章」    [改章节规则][跳过前 N 章]
3 抽取      进度条 + 每行一步日志（章纲 3/43、角色 2、文风…）  [暂停][取消]
4 落盘      列出将创建的文件与数量                        [开始写入]
```

- **可关窗**：第 3 步点 `×` = 后台继续，左 nav「书架」旁出现小进度点，点它回到向导。长时间抽取不该绑住界面。
- **失败**：显示停在哪一阶段 + 「从第 N 章重试」，不整本重来。
- **取消**：`已取消（保留已写入的 12 章）`——明说保留了什么。
- 第 2 步全部本地完成，不发一个 token。

## 9.8 文风档案（本书详情里新增一段）

**位置**：「本书详情」右 pane 末尾，现有 `note` 之后，加折叠块「文风档案」。

```
▸ 文风档案   8 维 · 来自 43 章
   节奏与结构   短句推进，三章一个小高潮…
   句式与场景   …
   对话与情绪   …
   描写密度     …
   场景推进 / 情绪曲线 / 结构模板 / 仿写避坑
   [重新分析] [复制为提示词]
```

- 只在「导入」或点「重新分析」后生成；**空白新书不显示这一块**（避免一排空壳）。
- 存 `本书详情.md` 的 `## 文风档案`，不新增文件、不新增 IPC。
- 「复制为提示词」给的是拼好的段落（`writingStyle` 注入用），不是 JSON。

## 9.9 短剧模式：不加任何东西

2026-12-02 用户决定：**短剧侧保持原样**。原方案里的「拆镜前蓝图检查」「交接横幅」「每集线索卡」三处全部取消。

原因（记下来，免得将来又加回去）：短剧模式的界面已经够密（8 个 tab），再插三处提示会把「小说怎么写」的问题泄漏到「怎么拍」的界面上。小说模式的线索板与蓝图已经能独立站住，交接只在数据层（`exportManuscript` 返回值）发生，界面不动。

如果以后确实需要提示，也只做一句只读的 toast，不做常驻徽标与横幅。

## 9.10 快捷键总表（新增，全部带焦点保护：输入框/文本域内不触发字母键）

| 键 | 作用 | 范围 |
|---|---|---|
| `Ctrl/Cmd+S` | 保存（现有） | 全局 |
| `Ctrl/Cmd+1…7` | 切视图（详情/大纲/线索/角色/其他/资料库/正文） | 小说模式 |
| `Ctrl/Cmd+Shift+F` | 用选中文字查资料 | 编辑区 |
| `Ctrl/Cmd+K` | 「跳到…」（章/线索/资料，模糊匹配） | 小说模式 |
| `N` | 新建当前列表项 | 列表视图（非输入态） |
| `Esc` | 关弹层 / 取消（现有） | 全局 |

`Ctrl+K` 是这批里最值的一个：章节过百之后，左列表滚动找章会变成主要痛点。

## 9.11 空状态四句（可直接抄进代码）

- 线索：`还没有线索。写正文时模型会提出伏笔，你点「采纳」它就记在这里；也可以右上 ＋ 手动建一条。`
- 资料库：`把设定、考据、参考文章拖进来，写正文时自动被检索到。`
- 提示词项目级：`这一层是空的 —— 你改的模板会存在这本书的 prompts/ 里，不影响其他书。`
- 时间线：`线索少于 2 条时看不出时间线，先切回列表。`

## 9.12 界面验收（照着点一遍）

1. 左 nav 从 5 项变 7 项，顺序如上；`Ctrl+3` 落到线索。
2. 线索 ＋ → 右 pane 表单 → 保存 → 左列表出现、计数更新、`.sub-foot` 开关能过滤。
3. 章纲条目展开「蓝图契约」，缺悬念钩子时折叠头红字；点「校验并补齐」→ `✓ 8/8`；补出的字段有黄底「AI 补」。
4. 资料库导入 3 个 md → 检索「沈月」命中 → 「插入到正文」在光标处出现引用块 → 正文底部显示「本章引用了 N 条资料」。
5. 设置左列出现「提示词」「模型分工」；项目级覆盖后列表徽标变绿，选「回落到内置」变灰。
6. 导入向导 4 步走完；第 3 步 `×` 后后台继续，书架旁进度点可回；取消后明说保留了多少章。
7. 书架：左竖栏三项动作可用；卡片显示书名 / 作者 / 章数 / 字数；窗口拉宽只增列、不拉宽单张卡。

## 9.13 书架页改版（2026-12-02 已落地）

**问题**：整页内容挤在中间一列（`max-width: 980px` 居中），两侧大片空白，视觉重心全压在一条中轴上。

**新布局**（按用户手绘草图取意，不照搬位置）：

```
┌ 201px（顶栏）────────────────────────────────────────┐
├─────────────┬───────────────────────────────────────┤
│ 书架         │  ┌──────┐ ┌──────┐ ┌──────┐            │
│             │  │书名   │ │书名   │ │书名   │            │
│ ＋ 新开一本小说│  │作者   │ │作者   │ │作者   │            │
│ ↧ 导入已有小说│  │3 章   │ │12 章  │ │1 章   │            │
│             │  │2.4 万字│ │…     │ │未署名 │            │
│             │  │3 天前 删│ │…     │ │…     │            │
│ ‹ 回主页      │  └──────┘ └──────┘ └──────┘            │
└─────────────┴───────────────────────────────────────┘
   左栏 224px              右侧：只剩卡片网格
```

**删掉的**：`写哪一本`、`挑一本接着写…`、「＋ 开一本新的」与「回主页」（这两个动作移到左竖栏，右侧不再重复）。

**保留与新增**：卡片本身上下留白充足；hover 时右下出现「删掉」（原有，不新增常驻按钮）。

**卡片四行**

| 行 | 内容 | 来源 |
|---|---|---|
| 1 | 书名（最多两行） | `project.title` |
| 2 | 作者名，空则「未署名」 | `project.author`（新建书时填） |
| 3 | `N 章 · x.x 万字`（字数不足 1 万显示「N 字」） | `chapters[].chars` 求和 |
| 4 | 相对时间（3 天前） + hover「删掉」 | `updatedAt` |

**代码落点（全部已改）**

- `renderer/novel-mode.html`：`#shelf` 由「标题 + 网格 + 底栏」改为「`aside.shelf-rail` + `div.shelf-main`」；新增 `#btn-rail-new` / `#btn-rail-import` / `#btn-rail-home`；`#modal-book` 加 `#book-author-input` 与「建这本书」上方的 `#btn-book-import`。
- `renderer/novel-mode.css`：`.shelf` 由 flex column 改 `grid-template-columns: 224px minmax(0,1fr)`；新增 `.shelf-rail` / `.rail-item` / `.shelf-main`；`.book-card-meta` 与 `.book-card-bar`（那条永远 100% 的假进度条）删除，换成 `.book-card-author` + `.book-card-stats`。
- `renderer/novel-mode.js`：`renderShelf()` 改卡片四行；删 `shelfStats()`；`askBookName()` 返回 `{title, author, root}`；新增 `openImportHint()`。
- `core/store.js`：`createProject({ author })`；`listProjects()` 投影加 `author` 与 `words`（`chapters[].chars` 求和）。
- `main.js`：`manuscript:newBook` 透传 `author`；`novel:listBooks` 透传 `author` / `words`。

**「导入已有小说」当前状态**：按钮已在两处就位，点击显示一句说明（说明这条路将来做什么、现在先走「新开一本小说 + 贴正文」）。向导本体按 P3 实现，接上后把 `openImportHint()` 整体换成 `openImportWizard()`。

**老书**：没有 `author` 字段的显示「未署名」；字数在首次打开该书、章卡刷新后才准确（新写/改过的章会即时反映）。

---

# 10 实施记录（2026-12-02 第二批：五块已落地）

第一批只落了书架。这一批把**蓝图、线索板、资料库、提示词模板、模型分工**真正写进界面——都能打开、能改、改完落盘。下面按「人在哪儿看见它」写。

## 10.1 章节蓝图（挂在大纲里，不占新视图）

**入口**：`nav` 第 2 项「大纲」→ 左侧章纲条目 → 右栏正文下方。

**长什么样**

```
┌ 第 1 章 · 坑里醒来 ──────────── 已是第 1 章 ┐
│ 作用 [铺垫 / 推进 / 高潮 / 收尾]           │
│ 目的     [                              ] │
│ 关键事件 [一行一件，2–4 件               ] │
│ 出场人物 [每行一个人名                   ] │
│ 关系变化 [谁跟谁从什么变成什么           ] │
│ 结尾钩子 [读了这段的人凭什么翻下一页 ← 必填]│
│ 章末状态 [这一章写完，世界/人物停在哪     ] │
│ 要回收的伏笔 [一行一条，线索板从这里长出来]│
│ ───────────────────────────────────────── │
│ 结尾钩子还空着     [让 Agent 起草这一章蓝图]│
└───────────────────────────────────────────┘
```

**怎么用**：直接在格子里写，停手 700ms 自动存（`blueprint:save`，落 `<书>/蓝图.json`）。最后一格「要回收的伏笔」是线索板的上游。填写区上方有一行「这八格是什么？」，点开是人话说明。

**为什么放这儿**：蓝图是**一章的事**，人已经在看章纲，不该为它再开一页——抽出去等于每次写章来回切两次。

**代码**：`core/blueprint.js`（新）、`main.js` 的 `blueprint:list|save|remove|digest|fields`、`preload.mjs` 桥、`renderer/novel-mode.js` 的 `blueprintBlock()` + `queueBpSave()`、`novel-mode.css` 的 `.bp-*`；HTML 无新增（复用右栏）。

## 10.2 线索板（`data-view="threads"`，nav 第 3 项）

**入口**：`nav` 第 3 项「线索」，紧跟「大纲」——同一件事两面（大纲是安排，线索是追踪）。

```
.sub 208px                          .pane
┌───────────────┐  ┌──────────────────────────────┐
│ 线索 3 条·1 逾期 ＋│ │ 沈月的信                      │
│ ● 沈月的信 3–12 ▲本章│ │ 第 3 章埋 · 第 12 章到期 · 未收 │
│ ○ 玉佩来历 1–40   │ │ ┌ 名字 [沈月的信        ] │
│ ✓ 师父之死 2–6 已收│ │ │ 埋于[3] 到期[12] 已收□ │
│ [从蓝图同步]      │ │ │ 备注 [读者只见过信封一角…]│
└───────────────┘  │ └──────────────────────────────┘
                     │ [标记为已收]  [删掉这条线]     │
                     └──────────────────────────────┘
```

**状态六态**：`已收`（灰、打勾）、`逾期`（红，过了到期章没收）、`休眠`（黄，超期 3 章以上没动）、`本章到期`（高亮）、`未定`、`在后面`。排序按严重度，不按字母。

**两条入口**，都做成「人点一下」而不是自动：

1. 底栏「从蓝图同步」——扫全书章纲蓝图，把每章「要回收的伏笔」里没登记过的名字加成新线索（同名不重复、不改已有条目、不删任何东西）。
2. 左上 `＋`——手加一条，先落「新线索」，右栏聚焦名字格直接改。

**代码**：`core/threads.js`（新）、`main.js` 的 `threads:list|add|patch|remove|sync`、`novel-mode.js` 的 `loadThreads/paintThreadsNav/paintThreadPane/addThreadManually/syncThreadsFromBlueprint`、HTML `section[data-view="threads"]`、CSS `.thread-row/.th-state`。

## 10.3 资料库（`data-view="library"`，nav 第 6 项）

**入口**：`nav` 第 6 项「资料库」，夹在「其他」和「正文」之间——它不是要写的东西，是写的时候查的。

```
.sub 208px                        .pane
┌────────────────┐  ┌────────────────────────────────┐
│ 资料库 5 篇 2.4 万字 ＋│ │ [搜点什么…                    ] [搜]│
│ ─────────────── │ │ 命中 3 处 · 民国上海物价           │
│ 民国上海物价 D8k2│ │ …米价每石四元二角，**[米价]** 比战前…│
│ 老宅布局考  D8k3│ │ ──────────────────────────────── │
│ [导入文件]       │ │ 米价每石四元二角，比战前涨了三成…    │
└────────────────┘  └────────────────────────────────┘
```

**两种进料**：`＋` 贴一段文本（标题留空取首行）；底栏「导入文件」选 `.md/.txt/.csv/.json/.log`（多选；超 2MB 或二进制明确报错并跳过，不静默截断）。

**搜索**：右栏顶部常驻，不用切页。中文按 2-gram 切，正文命中次数 + 标题命中×3 排序，命中的那截高亮成 snippet——**「带出处」就是它跟「AI 知识」的分界线**。

**代码**：`core/library.js`（新）、`main.js` 的 `library:list|add|read|remove|search|import`、`novel-mode.js` 的 `loadLibrary/paintLibNav/paintLibPane/addLibraryText/importLibraryFile`、`#modal-text` 弹层、CSS `.lib-hits/.lib-snippet/.lib-text`。

## 10.4 提示词模板（设置 →「提示词模板」，可自己改）

**入口**：左下「设置」→ 左列「提示词模板」（在「写作」下面）。

```
设置左列        右栏
┌──────────┐  ┌──────────────────────────────────┐
│ 通用      │  │ 提示词模板                        │
│ 写作      │  │ 现在改：[本书 ▾]     [内置][本书]  │
│ 提示词模板◀│  │ 内置 4.2 千字 · 项目层未改 · 用户层已改│
│ 模型分工  │  │ ┌──────────────────────────────┐ │
│ 文本模型  │  │ │ 你是这本书的写作者…（可整份重写）│ │
│ …        │  │ └──────────────────────────────┘ │
└──────────┘  │ [保存] [恢复内置] [重新读盘]      │
              └──────────────────────────────────┘
```

**三层，改哪层就是哪层**：`内置`（随版本走，只读起点）→ `用户`（这台机器所有书共用，在 `<userData>/prompts`）→ `本书`（只有这本书，在 `<书>/提示词/`）。读取顺序 本书 > 用户 > 内置：改一次全书生效选用户层，「这本要另一种写法」选本书层。

- 「保存」写当前层；内容清空即删该层覆盖、回落到下一层。
- 「恢复内置」只删当前层覆盖，不碰另一层。
- 「重新读盘」清缓存，用于你在外部编辑器改了模板文件之后。

**为什么做成可改**：那 20 个模板原来是代码里的事，改一句得改代码再重启；挪到文件之后，「我们这本书的腔调」是作者的事。

**代码**：`core/prompt-loader.js`（重写：三层查找 + 读写 + 安全名校验）、`main.js` 的 `prompt:list|read|write|reset|reload` 与 `withPromptRoots()`（`flow:agentSend` 生成前挂上本书覆盖层，**改了就真吃**）、`novel-settings.js` 的 `renderPromptCat/catPrompt`、HTML `#tpl-*`。

## 10.5 模型分工（设置 →「模型分工」）

**入口**：设置左列「模型分工」（提示词模板下面）。四行，一行一类活，右边一个下拉（列出已配通道的模型，首项「跟随默认」）。

```
设置 ─ 模型分工
按「这一类活在干什么」选模型。留「跟随默认」就用主模型。
┌────────────────────────────────────────────┐
│ 定结构（拆章、写蓝图、理伏笔） [跟随默认 ▾] │
│ 写正文（一章一章往下写）       [跟随默认 ▾] │
│ 查与改（错别字、前后不一致）   [便宜模型 ▾] │
│ 判结构（这卷该不该这么走）     [跟随默认 ▾] │
│                              [保存]        │
└────────────────────────────────────────────┘
```

理由很朴素：写正文要最好的，检查要最便宜的；一个模型通吃，钱花在检查上、质量丢在正文上。

**代码**：`core/routing.js`（新）、`main.js` 的 `routing:read|write|stages`、`novel-settings.js` 的 `renderRoutingCat/catRouting`、HTML `#route-*`。

## 10.6 现在到哪一步了（第二轮：六项全部接线）

| 项 | 状态 | 落点 |
|---|---|---|
| 模型分工 | **已接** | `core/agent/index.js` 的 `askModel`：取最后一条 tool 记录 → `routing.pickStage` → `routing.resolveStageModel` → `store.resolveLlm(cfg, providerId)` 换 `model`；显式传了 providerId 时不动（探测场景不受影响） |
| 线索埋点 | **已接** | 正文里选中一句 → 浮条「埋成伏笔」→ `threads:add`（planted = 当前章，due = +3） |
| 资料库检索 | **已接（块级 BM25）** | `core/library.js`：700 字分块、`k1=1.2 / b=0.75`；返回仍按篇，多带一个「第 N 段」 |
| 蓝图起草 | **已接** | 工具 `read_blueprint` / `save_blueprint`（`hook` 必填，缺了直接拒） |
| 文风档案 | **已接** | `core/style-profile.js` + `prompts/promptStyleProfile.md` + 详情页八格 + 「从正文抽一份」 |
| 导入已有小说 | **已接** | `core/import-book.js` 切章 + `#modal-import` 三步向导 |
| 导入后补料 | **已接** | `core/import-enrich.js`：章纲本地生成（正文首段前 110 字）+ 角色调一次模型（`prompts/promptNovelCharacters.md`），向导里勾选、建完自动跑，两半分开报结果 |

顺带加上、模型可自己调的工具（只给小说模式）：`read_blueprint` / `save_blueprint` / `list_threads` / `plant_thread` / `search_library`。

## 10.7 还没做的（诚实清单）

- **资料库没有向量**：`core/llm.js` 只有 `chat`，全仓没有 embeddings 通道。所以默认检索是块级 BM25，不是语义检索。**替代路线已接**：搜索条上的「判一次」用已选的文本模型逐段判相关（见 10.10），语义匹配这件事已经不缺，缺的是「毫秒级」——判定要几秒和一次调用。将来真接向量只改 `search()` 内部，界面与 IPC 契约不用动（`hits` / `snippet` / `where` 已定型）。
- **没有「批量起草一卷蓝图」的按钮**：现在模型会自己调 `save_blueprint`，人也能填；但没有一个「把卷纲摊成十章蓝图」的一键动作。
- **导入后的补料只补两样**：章纲与角色。蓝图（每章八格）不自动生成 —— 那是「想清楚这一章要干什么」，不该由机器替作者一次填满十章。
- **短剧侧仍然一个字没动**（按你定的）。
- **没做启动实测**：见 10.9，首测三条重点。

## 10.8 第二轮代码落点

新增：`core/style-profile.js`、`core/import-book.js`、`prompts/promptStyleProfile.md`。
改动：`core/routing.js`（`TOOL_STAGE` / `stageForTool` / `pickStage` / `splitModelRef`）、`core/agent/index.js`（stage 取模型 + 注入文风块）、`core/agent/tools.js`（五个新工具 + `blueprint`/`threads`/`library` 的 import）、`core/library.js`（分块 + BM25）、`main.js`（`style:*` / `import:*` handler；`importBook` import）、`preload.mjs`（`styleRead…styleExtract`、`importPickFile/importPreview/importCreate`）、`renderer/novel-mode.js`（文风八格、选区浮条、导入向导）、`renderer/novel-mode.html`（`#modal-import`）、`renderer/novel-mode.css`（`.quote-bar`、`.imp-*`）。

## 10.9 静态验证（已做 / 首测要点）

**已做**：10 个文件逐个 `node --check` 通过；`$('#…')` 的 96 个 id 引用全部在 HTML 中存在；`novel-mode.html` 用 `html.parser` 校过嵌套（未闭合 `[]`、错配 `[]`）；`splitChapters()` 用真样本跑过（`第N章` 四行切出「前言 + 3 章」，章名与字数正确）。

**没做**：启动 Electron 点一遍。首测重点：
1. 大纲点章纲条目 → 蓝图八格出现在正文下方；填钩子后切走再回来还在。
2. 线索页「从蓝图同步」真的长出条目；正文选一句点「埋成伏笔」后列表多一条 `due = 当前章+3`。
3. 设置 → 提示词模板，改一条保存，再生成时生效（`overlay` 走三层查找，`prompt:reload` 清缓存）。
4. 导入：选一个真 .txt → 看切章清单 → 建书 → 书架多一本，打开有章有文。

## 10.10 第三轮：让模型逐段判一次（LLM rerank）

**为什么不是向量**：`core/llm.js` 只有 `chat`，没有 embeddings 通道；让聊天模型「吐向量」不可行（不可复现、不同次不可比）。所以做成「用已选的文本模型读原文判相关」——比向量更懂意图，代价是慢几秒、花一次短文钱。

**链路**（一次点击四步）：

1. `library.candidates(projectId, q, 30)`：关键词初筛，**块级**（每块 700 字，带自己的 BM25 分与段号）。原来 `search()` 每篇只留最佳块，对模型不够——同一篇里真正回答问题的常是另一块。
2. `libraryRerank.renderCandidates()`：写成 `【候选 1】《标题》第 N 段` + 正文，每段最多 900 字、总量 12000 字（约 17 段），超出部分标注「后面还有 N 段没给」。正文里的 `{{` 会被拆成 `{ {`，否则模板渲染会把资料正文误判成占位符写错、整条 prompt 静默回退内置。
3. `promptLoader.overlay('promptLibraryRerank', builtin, {question, candidates})` → `llm.chat(..., jsonMode:true)`，用 `store.resolveLlm()`（**就是设置里已选的文本模型**，不走分工槽）。
4. `libraryRerank.parsePicks()` 容错读回：`{picks:[…]}` 或裸数组、```json 围栏、`score` 写成字符串、0 起编号（出现 i=0 就整体 +1）、越界丢弃、分数夹到 0–3。`mergePicks()` 丢掉 0 分、按判定分降序（排序在 merge 里再做一次，不靠调用方）。

**失败处理**：模型没按格式回 → **不抛异常**，返回 `{items:[], judged, warning}`，界面弹 warning「再点一次，或在设置里换更稳的模型」，关键词结果仍在。初筛为空 → 直接返回提示「换个词再搜」。

**界面**：资料库搜索条右侧多一个 `判一次`（`btn ghost mini`，title 说明「慢几秒，花一次调用」）。结果行 = `《标题》· 第 N 段` + `模型 2/3`，下面两行：`为什么：<20 字>`（`.lib-why`，暖色）+ 段落摘要。点行仍跳到该资料全文。

**可改**：`prompts/promptLibraryRerank.md`（SYSTEM/USER 两段，占位符 `{{question}}` `{{candidates}}`）。改口径最直接的一处是给分那段：想更严就把「2 = 只讲了一半」压到「2 = 只提到这件事，没讲清」。

**验证**：`node --check` 5 个文件通过；`core/library-rerank.js` 8 组纯函数断言全过（编号 1 起、超预算截断并报剩余、双花括号拆开、`picks` 对象 / 裸数组 / 围栏 / 字符串分 / 0 起编号 / 越界 / 分数夹紧、prose 必须抛、merge 丢 0 分并按分排序）。

**成本参考**：17 段 × 700 字 ≈ 1.2 万字符，一次判定约等于写 300 字正文；延迟视模型 3–10 秒。

## 10.11 实测记录（2026-12-02，三套，全部跑真东西）

这一节记的不是「应该能跑」，是「跑过、数字在这」。三套脚本留在 `_verify/`，随时可重跑。

### A. 核心模块（`_verify/e2e.mjs`）—— 19 组断言全过

临时 `MANJU_STUDIO_HOME` 建一本新书，不用碰你的 `userdata`。覆盖：建书与章、蓝图八格读写与必填拒绝、线索同步与状态边界（逾期/休眠/到期）、资料库增删读搜与块级 BM25、rerank 纯函数、文风档案读写与取样、导入切章与建书、导入后补料（幂等，跑两遍不重复建章纲）、提示词三层覆盖与未知占位符回退、分工映射、Agent 五个新工具 + 既有读写工具。

首跑 11 passed / 8 failed，逐条修完才绿。**修掉的真 bug（都是会让人用不下去的那种）**：

| 现象 | 根因 | 修法 |
| --- | --- | --- |
| 分工永远不生效 | `TOOL_STAGE` 每条正则都带行首锚定 `^`，而工具名是「动词_宾语」（`save_blueprint` / `plant_thread` / `search_library`），全部落进默认 `draft` | 去掉 `^` 改包含匹配，顺序即优先级 |
| 界面永远「还没填」 | `filledCount()` 只收 profile 对象，调用方常只有 id → 静默返回 0 | 兼容字符串，自己 `readProfile` |
| 模型查不到「这段在第几段」 | `search_library` 返回体只有 `docId/title/snippet` | 补 `where`（段号）与 `hits`（全文命中数） |
| 字面不重合时 rerank 完全失业 | BM25 一个词都不命中就返回空，候选池空了没法判 | 字面全空时回落「每篇前 2 块」，`fallback: true` |
| 文风取样永远取不到 | `listManuscript()` 返回 `{chapters,total,written,count}` 不是数组，直接 `.filter` 抛错 | 取 `.chapters` |

另外三处是**测试脚本自己错了**（诚实记下来，免得下次重踩）：章数按 3 写但落盘会补一张占位 C01；`createBookFromText` 是 async 漏了 `await`，`made.chapters` 才是那句 `reading 'length'`；按位置取 `r.chapters[1]` 会整体错开一格，应按 id `find`。

### B. 真模型（`_verify/agent-live2.mjs`，走本机 magpie `group/ds4.1f`）

- 检索判定：问「治咳嗽的那个药方怎么配」，原文只写「方子」→ 候选用回落补到 4 段，清单 167 字，**1273ms** 返回 `{"picks":[{"i":3,"score":3,…},{"i":2,"score":2,…}]}`，合并后按 3/3、2/3 排序。
- 文风档案：取样 3 章 103 字，**9711ms** 返回完整 JSON，八格全填（例：「句式与段落：短句为主，一句一个动作…」；「仿写避坑：没有心理独白，没有成段环境描写」）。
- 注意：`core/llm.js:chat()` 返回 `{text, usage, raw}`，不是字符串。

### C. 真界面（`_verify/ui-cdp.mjs`，CDP 真点）—— 20/20

独立 `--user-data-dir` 起应用 → 点「新开一本小说」→ 填名字 → 真建出书 → 七视图逐个点开（`detail,outline,threads,characters,other,library,manuscript`）→ 设置分类（`prompt` / `routing` 已就位）→ 模板下拉 28 项、分工下拉各 288 项 → 章纲条目下蓝图 **8 个输入格**（标签全对）→ 详情页末尾文风档案 **8 格** → 线索页新增一条 0→1 → 资料库 IPC 放一篇后列表 1 条、点开右栏显示正文。

两处坑值得记：`renderer/novel-mode.js:17` 是 `window.manju`（不是 `window.api`），CDP 探针写错会白查一轮；所有 IPC 返回是 `{ok,data}` 信封，界面新写的调用漏 `unwrap()` 就恒 undefined（`novel-settings.js` 里 11 处已补）。

**事故与恢复**：第一版 CDP 脚本硬编码 `--remote-debugging-port=9333`，而 9333 是 DeepSeek Harness 自己的调试端口，脚本连过去把 DSH 窗口 `location.replace` 成了 `novel-mode.html`。已用 `_verify/cdp-rescue.mjs` 修回 `dsh-app://app/` 并复核。此后脚本改为随机挑空闲端口 + 只接受 `file://…renderer…` 的 target。

### D. Agent 能不能用这些功能

第一轮**自然语言、不点名工具**（`_verify/agent-live.mjs`）：三个任务分别让它查资料库、写第二章蓝图、记一条伏笔。结果它走的是老路——`mcp_servers → project_info → list_chapters → read_chapter×3`、`list_skills → read_skill×2`、`patch_chapter×2`，**三个新工具一次都没被选中**。结论直白：模型不会自己想到新工具，得在话里点名，或者把 desc 写得更像「这件事只能用我」。

第二轮**点名工具**（`_verify/agent-live2.mjs`）：暴露两个真 bug，都是参数契约：

1. `search_library` 只认 `a.q`，模型发了 `query` → 连试三次都是「没给要查什么」（且 `bad()` 没告诉它正确写法，它就一直重试同一个错参数）。
2. `save_blueprint` 只从顶层取八格，模型把字段包进 `fields`/`blueprint`/`data` → 「八格一个都没给」。

修法：`search_library` 的键改成 `query` 并兼容 `q/keyword/keywords/text/term`，空值时返回**带用法示例**的提示；`save_blueprint` 的章引用兼容 `chapterId/ch/chapterName/id`，八格「顶层优先、容器兜底」，空值同样给用法。修完重跑：

- 查资料库：`["search_library"]` → `ok:true 找到 1 条`
- 写蓝图：`save_blueprint` ×2 落盘成功，`{"role":"铺垫","hook":"药渣被她收进袖子"}`（`keyEvents` 空——它只填了给的格，符合「只写你给了的那几格」）
- 记伏笔：`plant_thread` → 线索板 `["T01:方子只写了三味药"]`

`RESULT=PASS`。**结论**：Agent 能用这五个工具，但「自己想起来用」仍然弱，这一点靠提示词模板里的工具引导来补（`promptNovelAgent` 这类系统提示里写一句「蓝图/伏笔/资料库各有专用工具，别用 patch_chapter 代劳」）。

### E. 仍然没有的

1. **向量检索**：`core/llm.js` 只有 `chat`，没有 embeddings 通道。语义匹配由 10.10 的 rerank 顶上，缺的是毫秒级速度。
2. **「把卷纲摊成十章蓝图」的一键动作**：模型现在会自己调 `save_blueprint`，人也能填，但没有一键批量。
3. **UI 实测是 CDP 真点，不是你手上点**：脚本覆盖了入口与渲染，但滚动、拖拽、窄屏这些没测；重跑一次 `node _verify/ui-cdp.mjs` 就能复核。

## 10.12 第四轮：模板卡片化、字体与缩放、检索模型（语义）

用户这一轮提了四件事，全部落地并通过实测。

### A. 模型分工下拉「字显示不全」

`renderer/novel-mode.css` 的 `.route-pick` 原为 `width:210px;height:28px;padding:0 8px;font-size:12px`。
Chromium 在这种「固定高度 + 固定上下 padding」的组合下会把中文切掉上下两截。改成
`width:232px;height:34px;padding:0 10px;font-size:12.5px;line-height:1.45`，并把理由写进注释 ——
这类问题下次换人写样式很容易再犯一次。

### B. 提示词模板改成卡片列表（照 Pagekin 的样子）

- `core/prompt-loader.js` 的 `listTemplates()` 每条补 `desc`：读文件头 400 字，先找 `<!-- … -->` 注释，
  退而找第一个 `# 标题`。实测 28 份里 26 份有说明。
- HTML：`.tpl-wrap` 两栏（`300px minmax(0,1fr)`，窄屏一列）—— 左 `#tpl-list` 卡片列，右 `#tpl-text` 编辑器。
  原来那个「模板下拉 + 一个大文本框」的组合撤掉了：下拉里塞 28 个英文名，等于让人在一堆
  `promptShotScript` 里猜哪份是「分镜脚本」。
- JS：`renderPromptCat()` 重画成 `promptCard(it)` —— 中文名（`TPL_LABEL` 27 条映射）+ 徽标
  （本书已改 / 全局已改 / 内置）+ 一句说明；点卡片切换，选中态 `.on`，改过的加 `.changed`。
- 范围按钮（我的全局 / 这本书）与「重新读取」保留在卡片列表上方：改哪一层是这张页最重要的一个开关。

### C. 写作页：字体、缩放、定稿后翻下一章

| 项 | 落点 | 行为 |
|---|---|---|
| 界面字体 | `#set-ui-font`（系统 / 思源黑体 / 微软雅黑 / 苹方 / 霞鹜文楷） | 写 `--novel-ui-font`，菜单列表立刻变 |
| 写作字体 | `#set-write-font`（霞鹜文楷 / 思源宋体 / 思源黑体 / 宋体 / 系统） | 写 `--novel-write-font`，`#ch-text` 立刻变 |
| 字体预览 | `#font-preview` | 固定一句样本，选哪个立刻看到 |
| 界面缩放 | `#btn-zoom-out` / `#zoom-val` / `#btn-zoom-in` / `#btn-zoom-reset` | 80–140%，存 `ui.zoom`，用 CSS `zoom` |
| 定稿后打开下一章 | `#cfg-open-next` | 只有**编辑触发的自动保存**才翻页；切章/换书/关窗的保存不跳 |

两个刻意的小设计：字体只换 CSS 变量、不重画页面（重画会让正在编辑的正文丢焦点）；缩放夹在
80–140%（再大就只剩两行字，再小按钮点不中）。

### D. 检索模型（向量）：`core/embeddings.js`

**为什么要有**：BM25 只认字面。作者问「治咳嗽的药方」，资料里写的是「方子」「那三味」——
候选池空的时候，连 10.10 的 rerank 都没东西可判。向量把意思变成坐标，这类同义不同词才搜得到。

**接口**：OpenAI 兼容 `/embeddings`（SiliconFlow / OpenAI / Ollama / LM Studio 都是这个形状），不引 SDK。
默认 `https://api.siliconflow.cn/v1` + `BAAI/bge-m3` + 1024 维（bge-m3 多语言、单条能吃 8k 字）。

**三条硬规矩**（都在代码注释里写了理由）：
1. **空间冻结**：模型名与维度写进 `space.json`，换模型后旧索引一律不用 —— 不同模型的余弦值不可比，
   混着比会得到「看着像分数、其实是噪声」的东西。搜的时候会直接说「请重建」。
2. **增量索引**：签名是 `docId|where|text 前 64 字`，没变过的块直接沿用。全量重建每次都白烧一遍调用。
3. **失败必须吭声**：没 key / 超时 / 非 2xx / 非 JSON / 条数不符 / 维度不符，六种情况各有一句人话，
   绝不静默返回空数组 —— 那会让人以为「资料里没这段」。

**检索三路**（资料库搜索条右侧的下拉）：`关键词`（BM25，毫秒、0 成本）／`语义`（要建索引）／
`混合`（RRF 融合两路排名，结果标 `why: kw / sem / kw+sem`）。

**key 的三个来源**：检索页填的 → 环境变量 `SILICONFLOW_API_KEY` → **文本模型里已经填过的 SiliconFlow**。
第三条是为了省事：作者先在「文本模型」填过一次，到这一页不该再粘一次；但也只在检索页自己没填时才借，
绝不去猜别家（OpenAI 的 key 打不了 SiliconFlow，那是两个账）。

**界面**：设置 →「检索模型」—— Base URL / API Key / 模型 / 维度 / 测试连接 / 建索引 / 删索引 / 索引状态。

### E. 实测（这一轮真跑的）

| 套件 | 结果 |
|---|---|
| `node _verify/embed-test.mjs` | **19/19**（本地假 `/embeddings` 服务，覆盖 6 条失败路径 + 增量索引 + 空间冻结 + 混合检索） |
| `node _verify/e2e.mjs` | **19/19**（回归：蓝图/线索/资料库/文风/导入/模板三层/分工/Agent 五工具） |
| `node _verify/ui-cdp.mjs` | **22/22**（新增：模板卡片 28 张且有名字与说明、检索模型页默认值 bge-m3/1024、按钮齐） |
| `node _verify/embed-live.mjs` | 真连 SiliconFlow：**402 余额不足**（`{"code":30001}`）。鉴权与请求形状都对，卡在余额 |

修掉的两个真 bug：
1. `unf32()` 用 `Buffer.from(b64,'base64').buffer` 直接套 Float32Array —— 拿到的是 Node 内部 8KB 池的整个
   ArrayBuffer，维度读出 16400（读串了内存）。必须先 `new Uint8Array(ab).set(src)` 复制。
2. 增量索引判「沿用」时用了 `Array.isArray(hit.vec)`，而文件里 vec 是 base64 字符串 —— 永远不命中，
   每次全量重算。改成 `if (hit) kept.push(hit)`。

### F. 现在的状态与代价（诚实）

- **搜索默认仍走关键词**：不建索引、不花钱、毫秒级。语义是加法，不是替代。
- **SiliconFlow 那条余额不足**：要么充值，要么把 Base URL 换成别的 OpenAI 兼容通道
  （本地 Ollama 起 `bge-m3` 也可以，`http://127.0.0.1:11434/v1`，模型名 `bge-m3`）。
  接口是通用的，换通道只改这一页三格，代码不用动。
- **索引不会自己更新**：新增/改写资料后要再点一次「建索引」（增量，只算变动块）。
- **仍未做**：把卷纲一键摊成十章蓝图。

## 10.13 两个模式的左下角互跳（2026-12-02，已实测）

原来换模式只有一条路：回主页 → 再点另一个模式。写小说时想过去看一眼镜头，这一趟是纯摩擦。

- **小说模式左下角**（`#btn-goto-drama`，在「交给短剧模式」下面）：`await flushSave()` 之后
  `location.replace('index.html')`。先存一次，是因为刚打的字会跟着页面一起没。
  它和上面那个「交给短剧模式」是两件事：一个是导数据过去拍，一个只是换过去看 —— 分开摆，
  免得只想看一眼镜头的人以为自己要交一次稿。
- **短剧模式左下角**（`#btn-rail-novel`，在「短剧工作台」下面）：`location.replace('novel-mode.html')`。
  **不带 `?project`** —— 小说页的 boot 在不点名项目时就停在书架，由人自己挑一本。
  直接扎进上次那本书，等于替人决定他今天要写哪本。
- 两处都用 `replace` 不用 `href`：否则返回键会在两个模式页之间来回跳，历史变成随机。

实测（`node _verify/ui-cdp.mjs`，26 项全过）：
- 小说页有「去短剧模式」；点它真的落到 `index.html`；
- 短剧页有「小说模式」；点它落到 `novel-mode.html`，URL 不含 `project=`，且书架（`#shelf`）显示出来。

## 10.14 检索模型按 Pagekin 补齐（2026-12-02）

### 先回答两个问题（都实测过，不是转述）

**bge-m3 是不是免费？** 是。SiliconFlow 的 embedding 列表里就有 `BAAI/bge-m3`（另有 `Pro/BAAI/bge-m3`
是付费档）。但那次的 402 **不是模型收费，是账号层门槛**：用同一个 key 分别调 bge-m3、bge-large-zh、
一个免费 chat 模型，三个全部回

```
402 {"code":30001,"message":"Sorry, your account balance is insufficient"}
```

模型列表接口 200 正常、八个 embedding 模型都列得出来 —— 读得到目录、发不出请求。SiliconFlow 要求
账户余额 > 0 才会放行任何推理，免费模型也从余额池里过一道账（不扣钱）。所以：充一元（或任意小额）
就能用免费模型；不充就得走本地。复跑脚本 `node _verify/free-check.mjs`。

**本地 bge-m3 吃多少？** 568M 参数（XLM-R-large 架构）：

| 形态 | 磁盘 | 显存 | 备注 |
|---|---|---|---|
| 原版 fp32 | 2.27 GB | ~4.5 GB | 不要用这个跑 |
| fp16 | 1.13 GB | ~2–2.5 GB（512 token） | 8192 全长要 6–8 GB |
| Ollama `bge-m3` | ~1.2 GB | ~2 GB | 默认上下文小，够用 |
| ONNX int8 | ~0.6 GB | ~1 GB | 质量略掉 |
| GGUF Q4_K_M | ~0.4 GB | ~1 GB | 最省，排序会钝一点 |

CPU 也能跑：700 字一段约 80–200 ms（8 核），一本书 100 段建索引约 20 秒。真正贵的是「首次装
环境」（torch 那一坨 2–3 GB），不是模型本身。

### 按 Pagekin 补齐了什么

Pagekin 的检索配置是「四要素 + 一个空间判据 + 一条降级链」。原来这边只有前两样的半截：

1. **比较方式（metric）**：新增 `cosine` / `dot` 选择，写进 `space.json`，并**参与空间一致性判断**。
   文档进索引前统一做 L2 归一化，所以两者数值相同 —— 保留这个字段是为了「换了一家非要 dot 的服务」
   时能明确记下来，而不是靠猜。
2. **空间指纹（fingerprint）**：`sha1(model|dim|metric|首发块前 64 字)` 取前 12 位。光比模型名不够：
   同一模型换维度、换比较方式、甚至服务端换了分词实现，坐标就变了。把取样拌进去，至少能在
   「模型名没变但口径变了」这种最难查的情况下留下痕迹。
3. **三种空间状态**（原来只有一个 if 判等，报错还混在一起）：
   - `SPACE_UNPROVEN` 还没建过索引 —— 不是错，是「没验证过」，要人做的事是**建一次**
   - `SPACE_NOT_MATCHED` 模型/维度/比较方式与索引不一致 —— 旧向量不能比，要人做的事是**重建**
   - `OK` 能比
   分开报的理由很实在：前者点「建索引」，后者也得点「建索引」但**心里要知道为什么慢**——
   界面因此会把不一致的具体项写出来（`模型 A → B；维度 1024 → 768`）。
4. **降级要显性**：混合检索里语义那一路挂了，原来 `catch { sem = [] }` 静默吞掉，界面和「两路都跑通」
   长得一模一样。现在 `hybrid()` 返回 `{ items, semOk, warning }`，界面在结果上方写
   「这次只走了关键词：<原因>」。静默降级最坑 —— 你会以为自己搜过语义，其实没有。
5. **重建要解释**：`retrieval:index` 先 `checkSpace`，不一致就自动 `force` 全量重建，并把
   `rebuilt` 与 `why` 回给界面，toast 写「索引重建好了：N 段（模型 A → B）」。
6. **界面**：`设置 → 检索模型` 多了「比较方式」下拉与一枚空间徽标（左边色条 + 三种说法各不同），
   读失败也会写在徽标上（否则看起来像「没建索引」，其实是没读到）。

### 测试

- `node _verify/embed-test.mjs` → **21/21**，新增三条：空间三态（删索引→未验证、换维度→不一致、
  换 metric→不一致）、指纹 12 位、归一化后自身近邻高分；另有一条专测「语义挂了 → 关键词照给 +
  warning」。
- `node _verify/ui-cdp.mjs` → **27/27**（新增：比较方式下拉为 `cosine`、徽标显示「空间未验证」）。
  这条断言第一版偶发失败（徽标靠一个 IPC 回来才写），改成轮询等它出现再判 —— 连跑两次都全过。
- `node _verify/e2e.mjs` → **19/19** 未回归。
