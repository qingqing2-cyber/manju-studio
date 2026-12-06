# Pagekin 学习包 → 许愿台 小说模式 移植方案

> 来源：`<外部参考>\Pagekin学习包\`（01–09 篇，逆向对象 书童 v1.5.3 / `<外部参考>\ai-novel-writer`）
> 目标：`<项目根>` 小说模式（`core/**` + `renderer/novel-*.js`）
> 日期：2026-12-04

---

## 零、一句话结论

**抄机制，不抄存储。** Pagekin 的价值在于「把长篇小说拆成可冻结、可重试、可追溯的状态机」这套**约束设计**；它的 SQLite 事务层、LanceDB、23 个模板、11 态状态机都是它自己技术栈的产物。本仓已经是「磁盘 .md 为权威 + JSON 元信息」的结构（`core/manuscript.js` 开篇就写死了这条），照搬 SQLite 只会让两套权威打架。

所以本方案的做法是：**把 Pagekin 的每一条约束翻译成本仓能表达的等价物**，而不是搬它的实现。

| Pagekin 用 | 本仓换成 |
|---|---|
| SQLite 事务 + `ON CONFLICT` upsert | 单文件原子写（`writeFileSync` 到 `.tmp` 再 `rename`）+ 内容哈希 |
| `import_run_receipts` 幂等回执 | `操作日志.jsonl`（追加式，每行带 `opId` + `payloadHash`） |
| `execution_epoch` + 租约 | 日志里的 `epoch` 字段 + 进程启动时间戳 |
| read-back 校验 | 写完立刻 `readFileSync` 比对（本仓已有的做法，推广即可） |
| LanceDB 向量库 | 现成的 `core/embeddings.js` |
| 23 个提示词模板 | 挑 8 个，正文进 `core/prompt-templates.js` |
| 11 态导入状态机 | 6 态（砍掉多端发布那三态） |

---

## 一、本仓现状盘点（逐个子系统）

### 1.1 已经有的（不用从零写）

| 子系统 | 已有 | 位置 |
|---|---|---|
| 蓝图 | 八格：`role / purpose / keyEvents / characters / relationships / hook / state / threads` | `core/blueprint.js` `BLUEPRINT_FIELDS`，落 `<书>/蓝图.json` |
| 线索板 | 不手填、章号是序数、状态是算的、`SLEEP_CHAPTERS=3` | `core/threads.js`，落 `线索/线索.json` |
| 模型分工 | 四阶段 `structure / draft / check / judge` | `core/routing.js`，设置页 `renderer/novel-settings.js:544` |
| 检索模型 | 向量通道 + 设置页 + 重建 | `core/embeddings.js`，设置页 `renderer/novel-settings.js:601` |
| 提示词模板 | 数据结构 + 五条 IPC + 设置页 UI | `core/prompt-templates.js`、`core/prompt-builder.js`、`main.js:1530-1548`、`renderer/novel-settings.js:129` |
| 手稿 | 一章一文件夹、正文权威在磁盘 | `core/manuscript.js` |
| 资料库 | 导入 + 检索 UI | `core/library*.js`、`view=library` |
| 拆解导入 | 拆章 + 富化 | `core/import-book.js`、`core/import-enrich.js` |
| Agent 工具 | `list_threads / plant_thread / read_blueprint / write_blueprint` | `core/agent/tools*.js` |

### 1.2 模板系统的真实状态：通了，但有三个洞

先说结论：**不是死的，已经完整接进生成链，21 个可编辑 key 全部有调用方。** 链路是通的——

```
设置页改模板
  └─► prompt-templates.js   EDITABLE_KEYS（21 项白名单）+ BUILTIN_TEMPLATES（20 个 key）
        └─► prompt-loader.js   resolveTemplate(key, lang)   按 项目层 > 用户层 > 内置层 找覆盖
              └─► prompt-builder.js   PromptBuilder.build()  六步拼装
                    └─► prompt-loader.js   overlay()   返回 { system, user }
                          └─► core/prompt.js（出图/出视频/角色/摘要，33 个 overlay 调用点）
                              core/novel-line.js（正文五动作）
                              main.js（rerank / 文风）
```

逐条核过的对应关系：

| 调用方 | 覆盖的 key |
|---|---|
| `core/prompt.js`（1161 行，出图出视频角色摘要全在这里） | `promptNovelSummary` `promptReviseSummary` `promptMergeSummary` `promptChapterDigest` `promptMergeChapterDigest` `promptChapterCards` `promptChat` `promptExtractCharacters` `promptClusterCharacterForms` `promptSplitFormIdentity` `promptCharacterProfile` `promptCharacterShowcase` |
| `core/novel-line.js`（正文链） | `promptAgentBrief` `novelFirstDraft` `novelConsistencyCheck` `novelRefineFromReview` `novelRefineChapter` |
| `main.js` | `promptLibraryRerank` `promptStyleProfile` |
| `core/import-enrich.js` | `promptNovelCharacters` |
| `core/agent/`（人设） | `novel-agent` |

**真正的三个洞：**

1. **有 6 个 key 有调用方、却不在白名单里 —— 用户根本改不了。** `core/prompt.js` 里 `overlay('promptShotPlan'|'promptShotScript'|'promptRewriteShot'|'promptVisualEn'|'promptVoiceProfile'|'promptLineEmotions', ...)` 都在真实使用，但都不在 `EDITABLE_KEYS`。这些恰好是**分镜、改镜、画面英译、音色、台词情绪**——出片链最核心的几段。用户改不了它们，只能改外层那些摘要类模板。这是缺口的方向反了：不是「有模板没调用方」，是「有调用方没模板」。

2. **两套覆盖体系并存。** `overlay()` 里有两条分支：命中 `EDITABLE_KEYS` 走 Pagekin 式 `resolveTemplate` + `PromptBuilder`；否则退回老的 `prompts/*.md` 覆盖（`===== SYSTEM =====` / `===== USER =====` / 追加段）。用户改哪一份生效，取决于这个 key 在不在白名单里 —— 而界面上没说。上面那 6 个 key 就只能走 `.md` 这条路，改法和别的不一样。

3. **看不见「当前实际生效的是哪一份」。** `resolveTemplate()` 已经返回 `{ source: 'builtin'|'user'|'project', file, error }`，但设置页没把来源显示出来。改了半天不知道生效没有；占位符写错时 `overlayWarning` 是算好了的，也没画到界面上。

> 这三条才是要补的地基。后面四件事（分工、拆解、蓝图、检索注入）全都要往提示词里塞东西；模板改不动、改了不知道生效没有，移植过来也是白搭。
## 二、七个子系统：差距与移植做法

### 2.1 检索模式系统

**Pagekin 的形状**

```
提问 ──► 向量化 ──► recall topK=40 ──► rerank ──► 取 5 ──► freeze（冻结成本轮事实）
                                                              │
                                       ┌──────────────────────┴──────────────────┐
                                  kb:search                  kb:search-writing-context
                              （用户手动查资料）              （写作时自动注入，排除参考语料）
```

硬参数：`chunkSize=500 / overlap=50 / batch=50`（低显存 300/30/4）；`score = 1/(1+distance)`；两个 handler **必须分开**，否则用户查资料会把「正在仿写的那本参考书」也捞出来污染正文。

**本仓差距**

- 有向量通道，没有分块规范（现在按什么切、切多大，没有契约）
- 没有两段式（recall → rerank → freeze），直接 top-k
- 没有 `search` 与 `search-writing-context` 的分离
- 没有维度/模型变更后的失效保护（`novel-settings.js:688` 注释里提到了「要重建」，但没成契约）

**做法**

1. `core/chunk.js`（新）：固定 `CHUNK = {size:500, overlap:50}`，中文按段落优先、超长再硬切；每个 chunk 存 `{id, sourceId, chapter, offset, text, hash}`。
2. `core/retrieve.js`（新）：`retrieve(query, {topK=40, rerank=true, take=5, excludeReference=false})` → 返回 `{hits, frozen, cost}`。`frozen` 是一次检索的不可变快照，本轮生成只读它，**不许中途再查**（这条防的是「写着写着资料变了，前后文对不上」）。
3. 两个入口：`search()`（用户查）与 `searchWritingContext()`（注入），后者强制 `excludeReference: true`。
4. 索引元信息 `索引.json` 存 `{model, dim, chunkSize, overlap, builtAt}`；任一字段与当前配置不符 → 该索引标记失效，不静默混用。

**工作量**：2 天。**依赖**：无（`embeddings.js` 已在）。

---

### 2.2 分工模型

**Pagekin 的形状**

- **五阶段**：`planning / drafting / review / refinement / finalization`
- **命令前缀 → stage 硬映射**（没登记的命令直接失败，不猜）
- **只两级选模型**：`stage 指定` → 否则 `default`。**没有 fallback 链** —— 失败就失败，让人看见。
- 每个 stage 声明自己需要的能力（结构化输出 / 长上下文 / 纯文本），选模型时校验。

**本仓差距**：四阶段（`structure / draft / check / judge`），没有命令→阶段的硬映射，选模型有 fallback 链（会静默降级）。

**做法**

1. `core/routing.js` 扩成五键：`planning(定结构) / drafting(写正文) / review(查) / refinement(改) / finalization(定稿收尾)`。原来的 `judge` 并入 `finalization`，`check` 改名 `review`（保留旧键别名读一次，迁移后删）。
2. 加 `COMMAND_STAGE` 表：每个 Agent 工具 / 每个内部调用点显式登记自己属于哪个 stage，未登记直接抛 `ROUTING_STAGE_UNKNOWN`。
3. 砍 fallback 链：`stage → default → 抛错`。失败在界面上说清「drafting 阶段没有可用模型」，不偷偷换一个便宜的。
4. 设置页 `:544` 那一块从 4 行扩成 5 行，每行显示「能力要求」小字。

**工作量**：1 天。**依赖**：无。

---

### 2.3 提示词模板系统（地基，先做）

**Pagekin 的三条硬规矩**

1. **`systemSuffix` 用户不可覆盖** —— 输出格式合同（JSON 形状、禁止客套话）锁在代码里。用户能改的是「说什么」，改不了「怎么说」。
2. **`requiredContextVariables` 校验** —— 模板声明自己必须拿到哪些变量，缺了就告警。
3. **兜底追加** —— 自定义模板没引用某个权威变量时，代码在末尾补一段「【自定义模板未引用但仍必须遵循的权威项目设定】…」。**这条防的是用户改模板改出失忆。**

**本仓做法**

1. `core/prompt-builder.js` 接线进 `core/novel-line.js` 的正文生成链：`buildPrompt(stage, ctx)` 统一出口，禁止调用点自己拼字符串。
2. 模板对象加 `systemSuffix`（代码常量，不从磁盘读）与 `required`（变量名数组）。
3. 实现兜底追加：渲染完检查 `ctx` 里每个 `authority` 变量是否出现在结果里，没出现就追加。
4. 内置 8 个模板（不是 23 个）：

| key | stage | 干什么 |
|---|---|---|
| `outline_volume` | planning | 卷纲 |
| `outline_chapter` | planning | 章纲（对应 Pagekin `chapter_blueprint_chunk`） |
| `draft_chapter` | drafting | 写正文（含 `{{writing_style}}` 占位） |
| `refine_chapter` | refinement | 按意见改（含文风适用边界） |
| `review_chapter` | review | 审稿出问题单 |
| `infer_config` | planning | 拆解时反推项目配置 |
| `infer_style` | planning | 拆解时反推文风 |
| `infer_chapter` | planning | 拆解时反推单章蓝图 |

**工作量**：1 天。**依赖**：无。**这是 P0，别的都排在它后面。**

---

### 2.4 小说拆解与仿写

**Pagekin 的形状（11 态）**

```
parsing → prepared → knowledge → global → style → blueprints
   → author-commit → author-publish → author-postprocess → refresh → completed
```

本仓砍掉 `author-commit / author-publish / author-postprocess`（那是多端发布，本仓没有），改成 6 态：

```
parsing → prepared → style → blueprints → refresh → completed
                        └─ global（可并入 style 前）
```

**硬参数（照抄）**

- 单次 ≤ 50 章，超了报「超过单次 50 章的安全成本上限；请按连续章节分段」，**章号必须连续**
- 每批 5 章
- 正文 6000 字/章；采样 3000 字/章；文风 2000 字/章，取**前 3 + 后 2**
- 语法修复只给 1 次，且只许修标点/闭合/包裹，**不许改事实**（用哈希比对，改了即丢弃重来）

**反直觉但必须抄的三条**

1. **文风产物是一个字符串**，故意不走结构化。结构化会让模型往「8 个维度各写一条」凑数；一个字符串反而更像人写的评价。
2. **文风分析禁止量化**：不许把「出现次数 / 每幕配额 / 样本文长」写成规则，但允许「3–6 条」这种**限域**。量化是给分析用的，不是给写稿用的。
3. **文风与世界观同级注入**：`{globalGuidance, writingStyle, coreOutline, worldSetting, goldenFinger, protagonistProfile}` 这六个字段从 `novelConfig` 里**剔出来单独注入**，其余才 `JSON.stringify`。理由：塞进 JSON 里模型会当成「背景资料」忽略，单独摆出来才是权威事实。

**本仓做法**

1. `core/import-run.js`（新）：状态机 + 操作日志 + 断点续跑。日志一行一个 stage 完成回执 `{opId, stage, payloadHash, at}`。
2. `core/import-book.js` 拆章逻辑保留，外面套状态机。
3. `core/writing-style.js`（新）：`analyzeStyle(samples)` → 单个字符串，落 `config.writingStyle`（**不是表**）。
4. `core/import-enrich.js` 改成「反推单章蓝图」，复用 2.5 的蓝图合同。

**工作量**：3 天。**依赖**：2.3（模板）、2.5（蓝图合同）。

---

### 2.5 蓝图系统

**Pagekin 的逐章合同（8 字段，`exactChapterCoverage: true`）**

```js
{
  chapterNumber,   // 必须 Number.isSafeInteger && >= 1
  title,
  role,            // 这一章在结构上干什么
  purpose,         // 目的
  keyEvents,       // 100–150 字（提示词要求，无硬校验）
  characters,      // ≥1、唯一、无空串
  relationships,   // [{from,to,relation}]，端点必须逐字出现在同章 characters，禁自指
  suspenseHook     // 永远必填 —— 没有谜团也要写具体的未决决定/威胁/后果
}
```

**本仓差距**：`core/blueprint.js` 已有八格，但字段名不同、没有 `chapterNumber` 主键语义、没有 `exactChapterCoverage`、没有分批与部分提交。

**做法**

1. `BLUEPRINT_FIELDS` 对齐成上面 8 个（保留 `state/threads` 作为本仓扩展的第 9、10 格，Pagekin 没有但本仓线索板要用）。
2. `core/blueprint-gen.js`（新）：
   - 每批 5 章，`recentBlueprints` 只带前 3 章的 `{chapterNumber,title,keyEvents,suspenseHook}`
   - `maxCalls = min(32, 2*n - ceil(n/5) + 1)`
   - **部分提交**：已有完整且**连续**的验证前缀就先提交，再抛 `PARTIAL_COMMIT`，带 `remainingRange`
   - 提交后立刻 read-back 比对
3. **校验器白名单投影**：只返回规定字段，未知字段静默丢弃（不是拒绝）。这点反直觉但重要 —— 模型多写字段是常态，为此报错会让整批重试，成本极高。
4. **容量冲突不截断**：作者给的事件塞不进字数，就在 `keyEvents` 里写「容量冲突：…」，交作者决定。**不许模型替作者删情节。**

**工作量**：2 天。**依赖**：2.3。

---

### 2.6 剧情与伏笔（剧情树）

**Pagekin 的形状**

- `status` 是**派生值**：取最后一条 confirmation 的 `event_type`，闭集 `planted | progressing | resolved | abandoned`
- `dormantChapters` 也是**算的**：最后一次 progress 到当前章的距离
- `resolve` 会改计划终点；删分配要回滚
- **候选 ≠ 落库**：LLM 只产候选，人工 confirm 才写
- **剧情树不进正文提示词** —— 正文只吃 `threadTasks`（本章要碰哪几条线）。这条很关键：把整棵树塞进提示词，模型会开始「按树写作」，人味全没。

**本仓现状**：`core/threads.js` 已经把「状态是算的」「章号是序数」「不手填」三条做到了（`SLEEP_CHAPTERS=3`），缺的是 event 表、候选流、与蓝图的联动。

**做法**

1. `线索.json` 每条加 `events: [{chapter, type, at, by, note}]`，`type ∈ planted|progressing|resolved|abandoned`。`threadState()` 改成读最后一条 event（现在是读字段）。
2. `dormantChapters = 当前章 - 最后一条 progressing/resolved 的章`。
3. 加 `proposals`：模型产 `{threadId, type, chapter, evidence}` 进候选区，设置页/线索板给「采用 / 丢弃」。**采用才写 events。**
4. `threadTasks(projectId, chapterId)` → 本章该碰的线，喂给 `draft_chapter` 模板的 `{{thread_tasks}}`，**不喂整棵树**。
5. 与蓝图联动：`syncFromBlueprint` 已存在，扩展成「蓝图 `threads` 格 → 候选」。

**工作量**：2 天。**依赖**：2.5。

---

### 2.7 知识库

**本仓现状**：`core/library*.js` + `view=library`，有导入和浏览，但检索契约与写作注入没绑。

**做法**：这一块**不新写**，直接吃 2.1 的产出 —— `retrieve()` 的 `source` 里多一类 `library`，`searchWritingContext()` 的 `excludeReference` 覆盖它。工作量并入 2.1。

---

## 三、七个子系统之间的关系（谁先做）

```
        ┌──────────────────────────────────────────┐
        │  P0 提示词模板接线（地基，1 天）            │
        └───────────────────┬──────────────────────┘
                            │  所有生成链都从这里出
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
   P1 分工五阶段       P2 检索两段式       P3 蓝图合同
      （1 天）            （2 天）            （2 天）
                            │                   │
                            │                   ▼
                            │             P4 剧情树 event 化
                            │                （2 天）
                            ▼                   │
                       P5 知识库 ───────────────┤
                        （并入 P2）              ▼
                                          P6 拆解仿写 6 态
                                             （3 天）
```

**总工作量：约 11 个工作日**（不含联调）。可按 P0 → P2 → P3 → P4 → P6 → P1 → P5 的顺序做，P1 最便宜可以插空。

---

## 四、清单之外，还值得学的 8 条

按「投入产出比」排序。这些都不在用户列的七项里，但都是这个学习包里**最锋利**的东西。

### 4.1 候选 ≠ 落库（★★★★★）

模型产出的东西**一律先进候选区**，人工点「采用」才写进权威文件。

这一条能直接治本仓的老毛病：模型写坏一次蓝图/角色卡，用户得手工去 `蓝图.json` 里改。加了候选区之后，坏数据根本进不去。

Pagekin 里到处是这个模式：角色卡（`mode:'fill-empty'` + 提议保留）、剧情树（proposals）、导入的 global facts（`import_global_fact_operations`）。

**代价**：每处多一个「待采用」列表 UI。**收益**：所有模型写入都变成可撤销的。

### 4.2 审稿闭环的哈希审计（★★★★☆）

Pagekin 的 `review_cycles` / `review_findings` 表：

```
review_findings(span, excerpt_hash, occurrence, kind, problem_text, expected_text, status)
   kind   ∈ objective | literary
   status ∈ unverified | unresolved | unknown | resolved | author-waived
```

关键在 `span + excerpt_hash`：每条审稿意见**钉在正文的哪一段**，改完能验「这条修没修」。本仓 `check` 阶段现在是一次性调用，出的意见没有回执，用户改完不知道改对没有。

**代价**：中（要算 span 和 hash）。**收益**：审稿从「一次性建议」变成「可追踪的工作单」。

### 4.3 一致性预检（纯计算，★★★★☆）

三类检查，**一个模型都不用调**：

1. 角色已死亡（终态）但蓝图仍列他出场
2. 蓝图写的关系与定稿相反（A 救 B vs B 救 A）
3. 作者设定与定稿冲突且未决

在写下一章之前跑一遍，命中就提示。极便宜，收益高。

### 4.4 容量冲突写进文本，不截断（★★★★☆）

作者的「必现事件」塞不进目标字数时，Pagekin 的做法是在 `keyEvents` 里写「容量冲突：…」，**交作者决定**，绝不删情节、绝不加字段。

反例（大多数写作软件的做法）：让模型自己取舍 —— 模型一定删掉最难写的那个。

### 4.5 部分提交 + remainingRange（★★★★☆）

长任务（写 50 章蓝图）跑到第 30 章崩了，Pagekin 会把「已验证且连续的 1–30 章」先提交，返回 `remainingRange = {31, 50}`，下次从 31 继续。

本仓现在的长任务一崩全丢。这条对「拆解一整本书」尤其重要。

### 4.6 派生状态，不存状态字段（★★★☆☆）

`thread.status`、`dormantChapters`、蓝图是否完成 —— 全都是算出来的，不落字段。

理由写在 Pagekin 里很直白：「让人维护一个状态字段，三天后就会不准」。本仓 `core/threads.js` 已经在做，值得**推广到章节状态、导入进度、审稿进度**。

### 4.7 systemSuffix 锁格式（★★★☆☆）

用户能改「说什么」，改不了「怎么说」。JSON 形状、禁止客套话、禁止 Markdown 围栏 —— 这些锁在代码里。

配合 4.1 的「兜底追加」，用户改模板改出失忆的风险基本消除。

### 4.8 两级选模型 + 无 fallback 链（★★★☆☆）

`stage → default → 抛错`。**明确失败比静默降级好** —— 静默降级会让人以为「今天模型变笨了」，实际是悄悄换了个小模型。

---

## 五、不该抄的（明确排除）

| Pagekin 有 | 为什么本仓不要 |
|---|---|
| SQLite 全套事务 / ETL / CHECK 约束 | 本仓权威在磁盘 `.md`，双权威必打架。用「原子写 + 日志 + 哈希」等价替代 |
| LanceDB | `core/embeddings.js` 已在，换库没收益 |
| 23 个提示词模板 | 挑 8 个够用。模板越多，用户越不敢改 |
| `author-commit / author-publish / author-postprocess` | 多端发布，本仓没有这个概念 |
| 11 态状态机 | 砍成 6 态 |
| 五阶段里的 `finalization` 独立成阶段 | 本仓没有「发布」，可并入 `review` 之后 |
| 硬链接去重 | 本仓素材量级用不上 |

---

## 六、验收标准（每阶段可独立验收）

| 阶段 | 验收 |
|---|---|
| P0 模板接线 | 改一个模板正文 → 重新生成一章 → 输出里能看到改动生效；删掉模板文件 → 报错说清缺哪个 |
| P1 分工 | 给 `drafting` 指定一个不存在的模型 → 明确报错，不偷偷换；未登记的命令 → 抛 `ROUTING_STAGE_UNKNOWN` |
| P2 检索 | 同一 query 连查两次 → `frozen` 快照一致；`searchWritingContext` 的结果里不出现参考书片段 |
| P3 蓝图 | 生成 12 章蓝图 → 中途杀掉进程 → 重启后从断点续；故意让模型多写一个字段 → 静默丢弃、不报错 |
| P4 剧情树 | 手工改 `线索.json` 里的 events → 状态跟着变（证明是算的）；模型产候选 → 不点采用则不落库 |
| P6 拆解 | 导入一本 40 章的书 → 6 态走完 → `writingStyle` 是**一个字符串**不是对象；断点续跑能接上 |

---

## 七、立即可以动的第一步

P0 三件小事，都能独立验收，加起来约一天。

### P0-a 把 6 个「有调用方没模板」的 key 补进白名单

`core/prompt-templates.js:22` 的 `EDITABLE_KEYS` 追加：

```
'promptShotPlan', 'promptShotScript', 'promptRewriteShot',
'promptVisualEn', 'promptVoiceProfile', 'promptLineEmotions',
```

再在 `BUILTIN_TEMPLATES` 里给这 6 个补 `define({...})` 条目（`name` / `desc` / `category` / `variables` / `role` / `content` / `guidance` / `suffix`，正文直接从 `core/prompt.js` 里那 6 个 `overlay()` 的第二个参数搬）。`overlay()` 的 `EDITABLE_KEYS.includes(name)` 分支会自动接管，`core/prompt.js` 一行不用改。

**这是收益最高的一步**：分镜/改镜/画面英译/音色/台词情绪是出片链最核心的六段，补进去用户立刻能改。

### P0-b 设置页把「生效来源」显示出来

`resolveTemplate()` 已经返回 `{ source, file, error }`，只是没画到界面上。在 `renderer/novel-settings.js:129` 那块每个模板行加一个来源角标（内置 / 用户 / 项目）；有 `error` 时把 `overlayWarning` 原样显示 —— `prompt-loader.js` 已经算好了，白拿。

### P0-c 统一两套覆盖的说法

界面上明确写清：白名单内的 key 走「设置页模板」，白名单外的走 `prompts/*.md`。或者更干脆 —— P0-a 补完这 6 个之后，白名单已经覆盖了全部 `overlay()` 调用点，老 `.md` 体系就可以只留 `novel-agent` / `editor-agent` 两个人设文件，其余全部走模板。**这一步做完，两套体系自动收敛成一套。**

### 验收

改一个模板正文 → 重新生成一章 → 输出里能看到改动；把模板改成不合法的占位符 → 界面显示回退原因；删掉模板文件 → 报错说清缺哪个；在设置页改 `promptShotScript` → 重新拆一次分镜 → 结果变了。

这三步做完，P1 才有意义。顺序不能反：先让人知道「改了会不会生效」，再谈「按阶段换模型」。
