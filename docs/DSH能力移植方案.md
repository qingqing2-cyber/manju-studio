# 许愿台「全选能力层」移植方案

> 目标：把 DSH 那 13 项能力按**功能语义**原生重写进 `<项目根>`，让许愿台自身就是一个带全套能力的独立软件。
> 硬边界：**零 DSH 文件、零 DSH npm 依赖、不起子进程、不读 `<DSH_HOME>`**。状态与索引走 `dataRoot()`（默认 `<项目根>\userdata`，可被 `MANJU_STUDIO_HOME` 覆盖）；项目流水写 `projectPath(id)` 指向的项目目录，别写死 `userdata/projects/<id>`。
> 13 项清单：`dsh-base、dsh-web-app、auto-review、session-search、ralph、inspector-profile、personalized-recommendations、subagent/agent-team、goal/goal-round-driver、plan-mode、tool-todo、token-meter、approval/sandbox`。
> 本轮只出方案，代码保持原样。文中标注「新增」的路径都是**计划新建**，现在还不存在。

---

## 1. 完成标志

13 项全部做到：

1. 在 `设置 → 插件` 页能看见（短剧模式 + 小说模式同一份清单）。
2. 每项能启停、能"卸载/恢复"（原生内置项卸载 = 停用并隐藏，源码保留以便恢复）。
3. Agent 对话里真能调到：每一项要么注册成工具，要么挂进主循环钩子。
4. 每一项的验收步骤能照着点完，看到预期结果，文件落到预期路径。

现有小说/短剧/skill/Agent/约 120 个工具/四预设/continuation/compact/memory **全部保留**。候选与落盘机制**不动**。

---

## 2. 现有代码锚点（只在这里改，别到处找）

| 文件 | 位置 | 现在是什么 | 本方案怎么用 |
|---|---|---|---|
| `core/plugins.js` | `:27` | `PLUGIN_TYPES = ['node','tool','ext','skill','agent']` | 改成由 bundle 注册表派生；五类变成 row 种类，不双轨 |
| `core/plugins.js` | `:29-36` | `TYPE_PATTERNS` 五类文件名规则 | 迁移时按文件名猜 row 种类 |
| `core/plugins.js` | `:68-71` | `pluginsRoot(dataRoot)` | 老插件目录不变，作为 `legacy` bundle 的扫描根 |
| `core/plugin-runtime.js` | `:43-72` | `listToolPlugins` 只加载 `tool` | 扩展成 row 运行时；超时沿用 `:25` 的 15 秒 |
| `main.js` | `:313-316 / :403-406` | `contextIsolation:true, nodeIntegration:false` | 渲染进程没有 fs；所有能力状态只能走 preload IPC，main 侧做工具名白名单与字段校验 |
| `main.js` | `:110` | `import * as plugins from './core/plugins.js'` | 旁边新增 `import * as caps from './core/dsh-lite/index.js'`；必须在 agent 工具表构造前完成注册 |
| `main.js` | `:3957` | `handle('plugin:list', …)` | 同一个 IPC 出口返回「老插件 row + 新能力 row」；新增少量专属 IPC |
| `preload.mjs` | `:738-749` | `pluginList / pluginInstall* / pluginSetEnabled / pluginUninstall / pluginConfig*` | 新增 `capList / capSetEnabled / capUninstall / capConfigGet / capConfigSave / capInvoke` |
| `renderer/index.html` | `:919-943` | 短剧模式插件页 | 在 `#plugin-list` 后、`#plugin-detail` 前插「能力分组」容器 |
| `renderer/novel-mode.html` | `:1083-1104` | 小说模式插件页 | 同上，共用同一份渲染函数 |
| `renderer/app.js` | `:16291` | `SETTINGS_CATS` | **不新增分类**；仍进 `plugins` |
| `renderer/app.js` | `:16802-16910` | `renderPluginCat()` | 在文件插件列表后追加能力分组；复用 `.plugin-row` 样式 |
| `renderer/app.js` | `:16913+` | `renderPluginDetail(type,name)` | 按 row 种类分发：老插件走 configRules，能力 row 走自己的详情 |
| `renderer/novel-settings.js` | `:17-21 / :118 / :1049-1170` | 小说侧插件页；顶部只 import `memory-ui.js / sort.js / friendly.js / skill-panes.js`，**没有 import `app.js`** | 新建共享 `renderer/capability-ui.js`，两侧各自 import；别写「调 app.js 里的函数」 |
| `core/agent/index.js` | `:30` | 引入 `toolsForMode` | 新增引入 `capEnabled` 过滤；候选与落盘分支保持原样 |
| `core/agent/index.js` | `:71` | `SEARCH_TOOLS`（`SEARCH_BUDGET=5`） | 只把 `dsh_session_search` 加进去；`dsh_cap_list / dsh_inspect_profile / dsh_token_usage` 是状态读取，不占搜索预算 |
| `core/agent/index.js` | `:144 / :385 / :584` | 工具清单与"没这个工具"提示 | 工具清单要包含启用的能力工具；新工具返回 `{ok,summary,...detail}` 形状，复用现有 `feedOf` |
| `core/agent/index.js` | `:395-416` | 重复调用守卫（`argsKey` + `hits>=2`，仅 `kind!=='read'`） | `dsh_*_status/list/inspect` 必须声明 `kind:'read'`，否则连查两次就被当成卡住 |
| `core/agent/index.js` | `:424-447` | 三档确认（`step/auto/full`）与 `mustAsk`，产出 `pending` + `need-confirm` | 审批与沙箱合并进这里，别另起一套弹窗；详见 §9 |
| `core/agent/index.js` | `:555-636` | `execTool()` 统一执行、spill、错误兜底 | 新能力工具从这里走，自动获得 spill 与失败兜底 |
| `core/agent/tools.js` | `:2299-2315` | `TOOLS` 由 15 组数组拼成 | 新增 `CAP_TOOLS` 数组并拼进 `TOOLS`；`BY_NAME` 在 `:2364` 模块加载时定型，运行时往 `TOOLS` push 无效 |
| `core/agent/tools.js` | `:2323 / :2332 / :2372 / :2375` | `NOVEL_ONLY / DRAMA_ONLY / MAINTAIN_ONLY / MAINTAIN_ALL` | `CAP_TOOLS` 不进前三张互斥表；必须显式拼进 `MAINTAIN_ALL`，否则维护者预设调不到 `dsh_cap_*` |
| `core/agent/tools.js` | `:2391 / :2397` | `toolsForMode / toolByName` | 过滤时叠加 `capEnabled(name)`；维护表也要过滤 |
| `core/agent-presets.js` | `:49-86 / :95` | 四预设、`RUNNERS` | 保持原样；维护者预设的 flavor 可复用 hook |
| `core/store.js` | `:31-37 / :76-78` | `dataRoot()` 可被 `MANJU_STUDIO_HOME` 覆盖；`project-roots.json` 让项目目录可在任意位置 | 状态文件写 `dataRoot()`；项目流水写 `projectPath(id)`，别拼 `userdata/projects/<id>` |
| `package.json` | `:9-18` | scripts 无 `test` | 加 `"test": "node --test tests/*.test.js"`，用内置 `node:test`，零新依赖 |

---

## 3. 总体架构：原生能力层

### 3.1 新增目录

```
<项目根>\core\dsh-lite\
  index.js                # 总入口：注册 bundle、row、IPC 桥接
  registry.js             # bundle/row 注册表（读 state、判启停、生成清单）
  state.js                # userdata/capability-state.json 读写（原子写）
  hooks.js                # 主循环钩子：preTool / postTool / onRound / onDone
  tools.js                # 把 row 暴露成 Agent 工具，统一 dsh_ 前缀
  log.js                  # userdata/capability-events.log 追加写
  bundles\
    base.js               # ① dsh-base
    inspector-profile.js  # ② inspector-profile
    session-search.js     # ③ session-search
    token-meter.js        # ④ token-meter
    subagent.js           # ⑤ subagent / agent-team
    goal.js               # ⑥ goal / goal-round-driver
    plan-mode.js          # ⑦ plan-mode
    todo.js               # ⑧ tool-todo
    approval.js           # ⑨ approval / sandbox
    ralph.js              # ⑩ ralph
    web-app.js            # ⑪ dsh-web-app
    recommendations.js    # ⑫ personalized-recommendations
    auto-review.js        # ⑬ auto-review
```

### 3.2 bundle / row 数据形状

```js
// 一个 bundle = 一组功能；一个 row = 一个可显示/可启停/可调用的最小单元
{
  id: 'session-search',
  name: '会话检索',
  group: '基础能力',
  enabled: true,
  removable: false,          // 原生内置项：可"卸载"隐藏，源码不删
  rows: [{
    id: 'session_search',    // 工具名（去掉 dsh_ 前缀后）
    kind: 'tool',            // tool | hook | ui | service
    label: '搜历史会话',
    callable: true,          // Agent 是否可调
    panel: 'search',         // 有面板时指向 UI 分区；无面板为空
    module: './bundles/session-search.js'
  }]
}
```

### 3.3 五类插件融合映射（不是双轨）

| 老类型 | 融合后 bundle | row.kind | 老文件怎么处理 |
|---|---|---|---|
| `node` 画布节点 | `canvas` | `ui.node` | `*.umd.js` 仍从 `userdata/plugins/node/` 读，登记为 row |
| `tool` 工具 | `core` | `tool` | `*.tool.js` 仍走 `core/plugin-runtime.js`，登记为 row |
| `ext` 界面扩展 | `web` | `ui.ext` | `*.ext.js` 登记为 row，设置页可启停 |
| `skill` 技能 | `agent` | `skill` | `SKILL.md` 仍由 `core/agent/skills.js` 读，登记为 row |
| `agent` 团队包 | `agent` | `team` | `*.agent.zip` 登记为 row |
| MCP 服务（老 MCP 页） | `mcp` | `mcp` | 保留 MCP 页，但清单同源；设置→插件可看到"MCP·N 个" |

迁移规则：启动时读一次老目录 → 写进 `capability-state.json` 的 `legacy` bundle → **老目录不动**。以后一切启停/卸载都走新注册表。

### 3.4 存储路径（全部在 `userdata/`，绝不碰 `.dsh`）

| 文件 | 内容 |
|---|---|
| `userdata/capability-state.json` | 每个 bundle/row 的 `enabled / removed / config` |
| `userdata/capability-events.log` | 追加式流水：谁在何时启停、谁调了哪个工具、审批结果 |
| `userdata/session-index.json` | 会话检索索引（倒排索引 JSON，中文 2-gram）；损坏时自动改名留证并降级为逐项目扫描 |
| `userdata/capability-backups/` | 卸载/迁移前的 state 快照，用于"恢复" |
| `<项目目录>/.agent/capability.log` | 该项目内的能力调用流水，和现有 `run.log` 并列 |

---

## 4. 分期

| 期 | 内容 | 依赖 |
|---|---|---|
| 一期：运行时骨架 + 基础能力 | `dsh-base`、`inspector-profile`、`session-search`、`token-meter` | 无 |
| 二期：Agent 核心 | `subagent/agent-team`、`goal/goal-round-driver`、`plan-mode`、`tool-todo`、`approval/sandbox`、`ralph` | 一期 |
| 三期：界面外壳 | `dsh-web-app`、`personalized-recommendations`、`auto-review` | 二期（auto-review 挂 approval hook） |

---

## 5. 13 项逐项施工表

> 「有UI按钮」和「界面排版」写的是**计划新增**的位置；「无UI怎么用」写的是 Agent 工具名或钩子名（全部 `dsh_` 前缀，防与现有 120 个工具撞名）。

### 一期

#### ① dsh-base（能力骨架）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/index.js`、`registry.js`、`state.js`、`hooks.js`、`tools.js`、`log.js`；`main.js:110` 旁加 import；`main.js:3957` 附近加 6 个 IPC；`preload.mjs:749` 后加 6 个桥接 |
| 作用 | 所有能力的注册表、启停、状态落盘、日志、工具分发。没有它其余 12 项没有统一入口 |
| 有UI按钮 | `设置 → 插件` 顶部分组头右侧「能力总览」按钮（只读弹层，列出 13 项状态） |
| 界面排版 | `renderer/index.html:940` 后、`#plugin-detail` 前插入 `#capability-list`；短剧/小说两份 HTML 各一处；分组顺序：基础能力 / Agent 核心 / 界面与推荐 |
| 无UI怎么用 | `dsh_cap_list`（`kind:'read'`）、`dsh_inspect_profile`（`kind:'read'`）；无需用户点界面 |
| 验收步骤 | 打开 `设置 → 插件` → 点「能力总览」→ 看到 13 行分组；在 Agent 输入"列出能力"→ 看到同样清单；检查 `userdata/capability-state.json` 已生成且含 13 个 id |

#### ② inspector-profile（状态诊断）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/inspector-profile.js`；挂 `hooks.js` 的只读探针 |
| 作用 | 汇总当前 Agent 状态：步数、上次进度、卡住计数、工具失败数、启用的能力数，给用户一键诊断 |
| 有UI按钮 | 每个能力行右侧「诊断」小按钮；分组头「导出诊断」按钮 |
| 界面排版 | 诊断结果在 `#plugin-detail` 内以键值表展示，不新开页面 |
| 无UI怎么用 | Agent 调 `dsh_inspect_profile`；返回 JSON 摘要 |
| 验收步骤 | 点任一行「诊断」→ 详情区出现"步数/进度/工具失败/启用能力"四行；点「导出诊断」→ `userdata/capability-diagnostic.json` 落盘；Agent 问"现在什么状态"→ 调用 `dsh_inspect_profile` |

#### ③ session-search（会话检索）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/session-search.js`；`main.js` 加 `cap:rebuild-index` IPC（能力页那行的「重建索引」按钮走它） |
| 作用 | 把本软件自己的项目会话写入倒排索引（JSON，中文 2-gram），可按关键词找回历史对话与产出 |
| 有UI按钮 | 分组「基础能力」内 `会话检索` 行；展开后有搜索框 + 「重建索引」按钮 |
| 界面排版 | 搜索框在 `#plugin-detail` 顶部，结果列表在下；每组结果显示项目名、时间、命中的一句话 |
| 无UI怎么用 | `dsh_session_search {query, project?, limit?}`（加入 `SEARCH_TOOLS`，声明 `kind:'read'`） |
| 验收步骤 | 在任一项目聊一句"紫藤花计划"→ 点「重建索引」→ 搜"紫藤花"→ 看到那条会话；Agent 问"搜一下紫藤花"→ 调 `dsh_session_search` 返回同一条；检查 `userdata/session-index.json` 存在 |

#### ④ token-meter（用量计量）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/token-meter.js`；挂 `hooks.js` 的 `preRound / postRound` |
| 作用 | 记录每轮输入/输出 token、累计用量；模型返回没给用量时标 `estimated:true`，不猜数字 |
| 有UI按钮 | 无专属按钮；状态条显示"用量"小徽标，点开看明细 |
| 界面排版 | 徽标放在设置页分组头右侧，与「能力总览」并列；明细在 `#plugin-detail` |
| 无UI怎么用 | `dsh_token_usage {project?}`（`kind:'read'`）读自己的消耗 |
| 验收步骤 | 跑一轮 Agent → 徽标数字变化；点徽标看到本轮/累计两行；Agent 问"用了多少 token"→ 返回同数；`userdata/capability-events.log` 有 `token` 记录 |

### 二期

#### ⑤ subagent / agent-team（子任务与协作）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/subagent.js`；`hooks.js` 加深度上限（默认 3）；`tools.js` 注册 3 个工具 |
| 作用 | 主 Agent 把独立子任务派给子 Agent，共享任务表，收集结果；子 Agent 崩了不影响主对话 |
| 有UI按钮 | 「新建子任务」按钮（在 Agent 侧栏，不在设置页）；设置页该行「协作设置」按钮 |
| 界面排版 | 设置页行内显示"最大深度 / 当前活跃数"；Agent 侧栏树形显示子任务状态 |
| 无UI怎么用 | `dsh_spawn_subagent {prompt, label}`、`dsh_team_task_create`、`dsh_team_task_update` |
| 验收步骤 | Agent 说"派两个子任务分别查 A 和 B"→ 侧栏出现两条；子任务完成后主对话收到汇总；深度 4 的派发被拒并提示上限；`userdata/capability-events.log` 有 `spawn` 记录 |

#### ⑥ goal / goal-round-driver（常驻目标）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/goal.js`；`hooks.js` 挂 `onDone`，与现有 `core/agent/continuation.js` 串联（先走老续跑，再走目标续跑） |
| 作用 | 用户设一个跨多轮的目标；每轮结束按目标决定是否自动续跑，不用每轮手动说"继续" |
| 有UI按钮 | 设置页该行「目标」按钮；Agent 侧栏目标卡「暂停 / 继续 / 清除」 |
| 界面排版 | 目标卡放 Agent 侧栏顶部，单行显示"目标 + 剩余轮次 + 状态" |
| 无UI怎么用 | `dsh_goal_create {objective, maxRounds?}`、`dsh_goal_update`、`dsh_goal_status` |
| 验收步骤 | 在 Agent 说"目标是写完第三章"→ 侧栏出现目标卡；连续两轮结束都自动续跑；点「暂停」后不再续跑；`userdata/capability-state.json` 里 `goal` 有记录 |

#### ⑦ plan-mode（计划模式）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/plan-mode.js`；`hooks.js` 挂 `preRound` |
| 作用 | 进入计划态后 Agent 只出方案、文件保持原样；用户确认后才退出执行态 |
| 有UI按钮 | Agent 输入框上方「计划模式」开关；设置页该行「说明」按钮 |
| 界面排版 | 开关与现有模式选择并排；计划文本在对话流里用引用块展示 |
| 无UI怎么用 | `dsh_plan_enter`、`dsh_plan_exit {approve:boolean}` |
| 验收步骤 | 打开「计划模式」→ 让 Agent"改一章"→ 只看到方案、文件未变；点「退出并执行」→ 才允许写文件；日志有 `plan` 事件 |

#### ⑧ tool-todo（任务清单）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/todo.js`；`tools.js` 注册 `dsh_todo_write` |
| 作用 | Agent 把多步工作拆成清单，用户能看到进度，避免模型跳步 |
| 有UI按钮 | Agent 侧栏「清单」小面板；设置页该行无按钮 |
| 界面排版 | 侧栏清单面板三条以内摘要，多于三条折叠"展开全部" |
| 无UI怎么用 | `dsh_todo_write {todos:[{content,status}]}` |
| 验收步骤 | 让 Agent"列三步"→ 侧栏出现三条；勾完一条后状态更新；Agent 下一轮能读到清单；`capability-events.log` 有 `todo` 记录 |

#### ⑨ approval / sandbox（审批与沙箱）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/approval.js`；**合并进 `core/agent/index.js:424-447` 现有 `mustAsk`**，复用 `pending + need-confirm`；`main.js` 加 `cap:approval:decide` IPC（详见 §9.1-4） |
| 作用 | 敏感工具（删文件、跑命令、改配置）执行前弹确认；沙箱按会话模式限制路径 |
| 有UI按钮 | 审批弹窗「允许 / 否决 / 本次会话允许」三个按钮；设置页该行「权限设置」 |
| 界面排版 | 审批卡在对话流对应那条消息下方，不遮住输入框；权限设置放 `#plugin-detail` |
| 无UI怎么用 | `dsh_approval_decide {requestId, decision}`；Agent 被拦时会拿到 requestId |
| 验收步骤 | 让 Agent 删一个测试文件 → 弹审批卡；点「否决」→ 文件还在、日志记 `denied`；点「本次会话允许」→ 同会话同类操作不再弹；设置页能看到当前沙箱模式 |

#### ⑩ ralph（目标迭代轮）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/ralph.js`；复用 `hooks.js` 的 `onDone`（排在 goal 之后：单轮续跑先走 goal，跨轮 fresh 迭代走 ralph） |
| 作用 | 对一个固定目标开"新上下文迭代轮"：每轮用干净的对话从头攻同一个目标，工作区文件就是轮间记忆；适合 goal 卡住后的重启式攻坚 |
| 有UI按钮 | Agent 侧栏目标卡上「迭代重启」按钮；设置页该行「迭代设置」按钮（最大轮数、每轮上限） |
| 界面排版 | 迭代轮以"轮次徽标 + 一行进度"叠在目标卡下方；设置页显示当前轮次历史摘要 |
| 无UI怎么用 | `dsh_ralph_start {objective, maxRounds?}`、`dsh_ralph_status`（`kind:'read'`）、`dsh_ralph_cancel` |
| 验收步骤 | 设一个目标跑 2 轮后点「迭代重启」→ 侧栏出现轮次徽标、新一轮对话不含旧对话内容；`dsh_ralph_status` 返回当前轮次与历史摘要；点取消后停止迭代；日志有 `ralph` 事件 |

### 三期

#### ⑪ dsh-web-app（界面外壳）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/web-app.js`；在 `renderer/app.js:16802` 与 `renderer/novel-settings.js:1049` 各插一次分组渲染；两份 HTML 各插一次容器 |
| 作用 | 把 13 项的行、按钮、详情、徽标统一渲染出来，两个模式共用一份数据 |
| 有UI按钮 | 分组头「刷新」「能力总览」；每行「详情 / 启用或禁用 / 卸载或恢复」 |
| 界面排版 | `设置 → 插件` 页内三段：① 老插件（原样）② 基础能力 ③ Agent 核心 ④ 界面与推荐；每段一个小标题 + 行列表 |
| 无UI怎么用 | 界面本身；无对应工具 |
| 验收步骤 | 短剧模式打开插件页看到 13 项；切到小说模式同样 13 项；在短剧页禁用一项，回小说页也是禁用；点「刷新」状态不回退 |

#### ⑫ personalized-recommendations（下一步推荐）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/recommendations.js`；挂 `hooks.js` 的 `onDone` |
| 作用 | 按当前项目阶段推荐下一步（例如"该拆角色了""该出分镜了"），只建议不自动执行 |
| 有UI按钮 | Agent 侧栏「下一步」卡；设置页该行「关闭推荐」开关 |
| 界面排版 | 侧栏底部一张卡，最多 3 条建议，每条一行 + 「让 Agent 执行」链接 |
| 无UI怎么用 | `dsh_recommend_next {project?}` |
| 验收步骤 | 完成一轮后侧栏出现建议；点「让 Agent 执行」→ 建议文字填进输入框；关掉开关后不再出现；日志有 `recommend` 事件 |

#### ⑬ auto-review（工具级自动审查）

| 项 | 内容 |
|---|---|
| 加在哪 | 新增 `core/dsh-lite/bundles/auto-review.js`；挂 `hooks.js` 的 `preTool`，在 approval 之前 |
| 作用 | 对高风险工具调用做一次轻量模型审查，给出"放行 / 需人工确认 / 否决"建议；最终决定权仍在人 |
| 有UI按钮 | 设置页该行「审查设置」按钮；审查触发时在审批卡上多一行「审查建议」 |
| 界面排版 | 审查建议放审批卡内部，不单独弹窗；设置里放风险名单与开关 |
| 无UI怎么用 | `dsh_review_tool {tool, args}`（只读，返回建议） |
| 验收步骤 | 配一条"写文件需审查"→ Agent 写文件时审批卡出现审查建议行；关掉审查后该行消失；`capability-events.log` 记 `review` 及结论 |

> 13 项清点：① dsh-base ② inspector-profile ③ session-search ④ token-meter ⑤ subagent/agent-team ⑥ goal/goal-round-driver ⑦ plan-mode ⑧ tool-todo ⑨ approval/sandbox ⑩ ralph ⑪ dsh-web-app ⑫ personalized-recommendations ⑬ auto-review。

---

## 6. 用户没想到的点（必须一起做）

1. **工具名撞车**：现有约 120 个工具，新工具统一 `dsh_` 前缀；`toolByName` 遇到重名要报错，不静默覆盖。
2. **goal 与老 continuation 双续跑**：`core/agent/continuation.js` 已经有 200 步自动续跑。新 goal 必须串在它后面，避免两个都触发，否则一轮跑两遍。
3. **auto-review 递归**：审查本身若用模型，审查调用避免再次触发审查；用 `isReview` 标记跳过。
4. **沙箱与已有文件工具**：`run_command / write_file / delete_file` 若已有自己的确认逻辑，审批 hook 只做"补拦"，不重复弹两次。
5. **session 索引损坏**：索引文件损坏会导致搜索全挂；提供「重建索引」按钮，损坏时自动改名留证并降级为逐项目扫描。
6. **token 用量缺失**：模型响应没带 usage 时标估算，不许编数字；累计值要能按项目分组。
7. **子任务深度与预算**：默认深度 3、活跃子任务上限 5；防止无限派生把额度烧光。
8. **卸载不等于删源码**：原生能力"卸载"只写 `removed:true`，提供「恢复」；否则用户恢复不了。
9. **双端状态同步**：短剧页禁用后小说页必须立刻同步；同一份 `capability-state.json`，不要两份缓存。
10. **写状态原子性**：跟 `core/plugins.js:16-17` 一样，先写临时文件再改名，中途失败留 `.bak`。
11. **回归边界**：候选、落盘、项目数据结构保持原样；任何新状态文件都只进 `userdata/`，不进项目目录（除 `.agent/capability.log` 流水）。
12. **日志可观测**：每次启停、工具调用、审批、审查都追加 `capability-events.log`；出问题能倒查。
13. **无界面使用**：所有能力都要有 Agent 工具名；只做按钮不算。反过来，所有工具都要能在设置页看到状态。
14. **迁移旧插件**：老五类插件要变成 row，用户原来的安装避免丢失；迁移前写 `capability-backups/` 快照。
15. **名称约束**：UI 上不出现「DSH能力」字样；用「能力」「内置增强」这类本软件自己的叫法。
16. **ralph 与 goal 的顺序**：单轮续跑先走 `goal`（同上下文续），跨轮 fresh 迭代才走 `ralph`（新上下文重启）；两把开关同时开时每轮结束只允许触发一个，避免双跑。
17. **ralph 的轮间记忆边界**：新一轮对话不含旧对话内容，但工作区文件、`capability-state.json`、`.agent/` 流水必须保留——这是 fresh 迭代的全部轮间记忆，避免被清掉。

---

## 7. 总验收清单（照着点）

| # | 操作 | 预期 | 文件落点 |
|---|---|---|---|
| 1 | 打开 `设置 → 插件`（短剧） | 13 项分三组可见，均可启停 | `userdata/capability-state.json` |
| 2 | 切到小说模式插件页 | 同样 13 项，状态一致 | 同上 |
| 3 | 禁用 `会话检索` 再刷新 | 两页都显示停用；Agent 工具清单里没有 `dsh_session_search` | 同上 + `capability-events.log` |
| 4 | 点「卸载」再点「恢复」 | 行隐藏 → 恢复后出现，配置不丢 | `userdata/capability-backups/` |
| 5 | Agent 调 `dsh_cap_list` | 返回 13 项状态 | `capability-events.log` |
| 6 | 派两个子任务 | 侧栏两条，主对话收汇总 | `.agent/capability.log` |
| 7 | 设一个目标并跑两轮 | 自动续跑两次，无双跑 | `capability-state.json` |
| 8 | 开计划模式让 Agent 改文件 | 只出方案，文件未动 | 无文件改动 |
| 9 | 让 Agent 删测试文件并否决 | 文件仍在，日志记 `denied` | `capability-events.log` |
| 10 | 搜"紫藤花" | 命中历史会话 | `userdata/session-index.json`（不是 sqlite：`core/` 零原生依赖，走倒排索引 JSON） |
| 11 | 跑一轮看 token 徽标 | 数字变化，能按项目看 | `capability-events.log` |
| 12 | 开 auto-review 后写文件 | 审批卡出现审查建议行 | `capability-events.log` |
| 13 | 五类老插件迁移 | 老插件都在新清单里，类型映射正确；原文件未动 | `capability-backups/` + `capability-state.json` |
| 14 | 改 `<DSH_HOME>` 名字后启动软件 | 软件照常启动，13 项照常可用 | 不读该目录 |
| 15 | 候选/落盘回归 | 原有候选、落盘流程行为与改前一致 | 无改动（用例见 `tests/candidate.test.js`） |
| 16 | ralph 迭代重启 | 新一轮对话不含旧上下文，工作区文件成为轮间记忆；取消即停 | `capability-events.log` + `capability-state.json` |

---

## 8. 完成定义

上面 16 条全过，且 13 项每一项都满足：

- 设置→插件 页可见（两模式）；
- 可启停、可卸载/恢复；
- Agent 对话里真能调到（工具或钩子）；
- 该项的验收步骤能照着点完。

才叫"全选的许愿台"做完。本轮到此为止，代码保持原样。

---

## 9. 复查补强（2026-12-04）

> 下面是照着现有代码再过一遍后补的。§1–§8 是主体，这一节是施工前的强制合并项与优化项；冲突处**以本节为准**。

### 9.1 原方案写错或写漏，开工前并进去

1. **共享 UI 文件位置写错**：`renderer/novel-settings.js:17-21` 只 import 了 `memory-ui.js / sort.js / friendly.js / skill-panes.js`，压根没引 `app.js`。原方案写「小说侧调 `renderCapabilityGroups()`」落不了地。改为新建 `renderer/capability-ui.js`，导出 `renderCapabilityGroups(container, {mode})`、`renderCapabilityDetail(row)`、`bindCapabilityEvents(container)`；`renderer/app.js` 与 `renderer/novel-settings.js` 各自 import。

2. **工具注册时机写错**：`core/agent/tools.js:2364` 的 `BY_NAME = new Map(TOOLS.map(...))` 在模块加载时就定型了，运行时往 `TOOLS` push 新工具不会进 `BY_NAME`。改为在 `tools.js` 里静态新增 `CAP_TOOLS` 数组，拼进 `TOOLS`（`:2299-2315`），启停只由 `toolsForMode/toolByName` 里的 `capEnabled(name)` 过滤。

3. **三张互斥表漏了能力工具**：`:2323 NOVEL_ONLY`、`:2332 DRAMA_ONLY`、`:2372 MAINTAIN_ONLY`、`:2375 MAINTAIN_ALL`。`CAP_TOOLS` 是两模式共用，别进前三张；但必须显式拼进 `MAINTAIN_ALL`，否则维护者预设（`scope:'any'`）调不到 `dsh_cap_list / dsh_cap_set`。

4. **审批弹窗会出两套**：现有 `core/agent/index.js:424-447` 已经有 `step/auto/full` 三档确认，产出固定 `pending = {tool,args,label,kind,thought,at,cost}` 并 `onEvent({type:'need-confirm',pending})`。§5⑨ 的审批别另起弹窗，合并成一行判据：
   `mustAsk = 原三档结果 || (capApproval.enabled && capApproval.requires(tool.name, act.args))`。
   决策复用现有 `pending` 通道；`deny` 直接回 `{ok:false,summary:'已否决'}` 不产生 `pending`；`session-allow` 按 `(mode, tool.kind)` 记在内存，重启失效。

5. **重复调用守卫会误伤查询工具**：`:395-416` 的 `argsKey + hits>=2` 只对 `kind !== 'read'` 生效。`dsh_cap_list / dsh_session_search / dsh_token_usage / dsh_inspect_profile / dsh_ralph_status` 必须在 `CAP_TOOLS` 里声明 `kind:'read'`，否则连查两次就被当卡住。

6. **搜索预算漏算**：`:71 SEARCH_TOOLS` 配 `:72 SEARCH_BUDGET=5`。只把 `dsh_session_search` 加进 `SEARCH_TOOLS`（它确实是搜索）；状态读取类工具不加，否则用户问一句"现在什么状态"就白扣一次搜索额度。

7. **项目路径写死**：`core/store.js:76-78` 的 `project-roots.json` 让项目目录可以在任意位置，§3.4 的 `<项目目录>/.agent/capability.log` 必须用 `projectPath(id)` 求，别拼 `userdata/projects/<id>`；会话索引也只索引 `readAgentState()` 的 `history`，别扫整个项目目录。

8. **没有测试入口**：`package.json:9-18` 无 `test`。加 `"test": "node --test tests/*.test.js"`，用 Node 内置 `node:test`（零新依赖），至少四个用例：注册表启停、`capEnabled` 过滤、goal/ralph 互斥、`kind:'read'` 防误伤。

### 9.2 优化空间

1. **默认开关策略**：首次安装别把 13 项全开。`base / web-app / inspector / session-search / token-meter / todo / approval` 默认开；`auto-review / ralph / recommendations / subagent / goal / plan-mode` 默认关，等用户主动开（这几项会派生、续跑或额外调模型）。设置页给「全选启用」按钮，点前显示一行成本提示。
2. **复用 `need-confirm` UI**：审批卡、审查建议都塞进现有 `need-confirm` 事件与 `#plugin-detail`，不新建模态框，少写一套 CSS 和键盘事件。
3. **复用 `feedOf` spill**：`core/agent/index.js:615-621` 已经把大结果落盘+给预览。新工具只要返回 `{ok,summary,...detail}`，大 JSON 自动走 spill，别自己再写截断。
4. **状态文件加 `schemaVersion:1`**：以后加字段可迁移；`capability-state.json` 写前先写 `.tmp` 再 `renameSync`，失败留 `.bak`（沿用 `core/plugins.js:16-17` 的写法）。
5. **日志轮转**：`capability-events.log` 超过 5 MB 就转 `.1`，最多留 3 份；否则天天跑 Agent 会把日志撑爆。
6. **会话索引增量**：按项目文件的 `mtime:size` 指纹增量搬上次的文档，别每次全量重抽；给「重建索引」按钮留全量入口（`rebuild({full:true})`）。
7. **token 用量兼容**：模型返回的 usage 字段名各家不同（`prompt_tokens/completion_tokens`、`input_tokens/output_tokens`），写 `extractUsage()` 兼容两种；拿不到就 `estimated:true`，别填 0。
8. **UI 事件驱动**：能力启停后通过 `onEvent` 推给两个设置页刷新，别让页面轮询 `capList`。
9. **main 侧白名单**：`contextIsolation:true / nodeIntegration:false`（`main.js:313-316 / :403-406`），渲染进程无 fs。`capInvoke` 只接受 `CAP_TOOLS` 里的名字；`capConfigSave` 按 row 声明的字段校验，别让渲染进程传任意路径。
10. **设置页别再拉长**：能力分组默认折叠，只展开「基础能力」；分组头加搜索框（按名称/工具名过滤）和"已启用 N/13"计数；复用 `.plugin-row`，只在现有样式表尾部加十几行 CSS。
11. **文档同步**：更新 `docs/插件开发指南.md`，写清 `row.kind` 五值与两种注册方式（老五类文件 / 新能力 row）；用户看文档就会知道以后加能力往哪塞。
12. **错误隔离**：`hooks.js` 每个 hook 用 `try/catch` 包住，单个能力抛错只记日志并放行，别把主循环带崩。

### 9.3 可选增强（不占 13 项，二期后再排）

DSH 的 `dsh-base` 里还有几样低成本、高收益的东西，先别混进 13 项，二期稳了再排：

- `tool-result-pruner`：长会话里把旧工具结果换成摘要，省上下文。
- `image-offload`：图片结果落盘留预览，跟现有 `feedOf` 思路一致。
- `session-title-llm`：给会话自动生成一行标题，配合会话检索更好用。
- `attachment-local`：本地附件登记，Agent 能引用文件而不塞全文。
- `timeout-policy`：工具级超时（现有 `plugin-runtime.js:25` 只有 15 秒总超时）。
- `session-checkpoint-policy`：动手前留项目快照，配合「卸载/恢复」回滚。

### 9.4 验收补充

| # | 操作 | 预期 | 文件落点 |
|---|---|---|---|
| 17 | 小说模式打开插件页 | 能力分组由 `renderer/capability-ui.js` 渲染，与短剧页同源 | 无新文件 |
| 18 | 让维护者预设调 `dsh_cap_list` | 能返回清单（证明拼进了 `MAINTAIN_ALL`） | `capability-events.log` |
| 19 | 连查两次 `dsh_cap_list` | 不触发"重复调用"守卫 | 无 `need-confirm` 事件 |
| 20 | 开审批后让 Agent 删测试文件 | 只出现现有一种确认卡，不双弹 | `capability-events.log` |
| 21 | 把项目目录挪到 D 盘再索引 | 流水写进新目录 `.agent/capability.log`，索引仍命中 | `projectPath(id)` |
| 22 | `npm test` | 用例全绿 | `tests/*.test.js` |
| 23 | 首次启动看默认开关 | 6 开 7 关（`web-app` 默认关：开端口得人自己决定）；点「全部启用」出现成本提示，再点一次才全开 | `capability-state.json` (`schemaVersion:1`) |

> **实机项与自动项的划分（2026-12-04 实施记录）**
>
> 上表 16 条 + 本节 6 条里，能脱离 Electron 在 Node 层验的已经全部写成 `tests/acceptance.test.js` 的用例，
> 每条标题带 §7 编号，`npm test` 一条命令跑完对着表划：
>
> | 已自动覆盖 | 用例标题前缀 |
> |---|---|
> | #1 #2 | `§7-1/2` 两个模式读同一份清单 |
> | #3 | `§7-3` 关掉会话检索后工具消失 |
> | #4 | `§7-4` 卸载 → 标 removed，恢复后回来 |
> | #5 | `§7-5` `dsh_cap_list` 真能调，返回 13 项 |
> | #6 | `§7-6` 派两个子任务（含深度 4 被拒、没接执行器明说） |
> | #7 | `§7-7` 设了目标就续跑，不占自动续跑额度 |
> | #8 | `§7-8` 方案模式挡住每一个会写盘的工具（拿真实工具表跑） |
> | #9 | `§7-9` 否决记 `denied`；流水事件类型不被覆盖 |
> | #10 | `§7-10` 搜得到历史对话，坏索引降级为扫描 |
> | #11 | `§7-11` token 按项目分组，无 usage 标估算 |
> | #12 | `§7-12` 自查挑出 false-success / no-artifact，不审自己 |
> | #13 | `§7-13` 老插件类型映射正确、原文件零改动 |
> | #14 | `§7-14` 源码里没有 `.dsh` 路径 |
> | #16 | `§7-16` ralph 新一轮不带旧对话，轮间记忆靠文件 |
> | #18 #19 #20 #21 | 维护者表含 `dsh_cap_list` / `kind:'read'` 不被重复守卫误伤 / 审批只补拦不双弹 / 项目搬家后路径跟着走 |
> | §9.2-6 §9.2-7 §9.2-8 | 索引增量、usage 两家字段名、启停推 `cap:changed` |
> | #15 | `§7-15` 候选模式四个写工具只回 candidate 不写盘；采用后字节一致；十三项全开时不受影响 |
> | 钩子接线 | `hooks.js 导出的每个入口都有调用点`：preRound / preTool / postTool / postRound / onDone 五个插入点逐个断言主循环真调了 —— 导出没人调等于永远不生效（`onDone` 就这样漏接过一次） |
> | #22 | 就是 `npm test` 本身：64 条全绿（`node --import ./tests/loader.mjs --test tests/`） |
> | #23 | e2e 第一轮断言状态条 `6/13 个能力在跑 · 7 个关着`；`tests/capability-ui.test.js` 另验「全部启用」两步确认（第一次只警告不写盘，第二次才逐个开） |
> | §9.4-17 同源 | `§9.4-17 两个模式的能力页是同源渲染`：逐 id 断言 `renderer/index.html` 与 `renderer/novel-mode.html` 都有 `cap-list/cap-status/cap-detail/cap-diagnose/btn-cap-*` 七个节点、都有 `data-cat="capability"`、小说设置页真调了 `bindCapabilityCat`、两个壳都引了 `cap-side.js` 并调了 `mountCapSide` —— id 拼错一个就是一片空白且不报错 |
> | §9.4-17 渲染 | `tests/capability-ui.test.js`：用 DOM 桩把 `renderer/capability-ui.js` 真渲染一遍 —— 默认折叠只画 4 行、点组头展开到 11 行、搜索按工具名命中、点「关掉」真调 IPC、点详情列出工具名、卸载后标「已卸载」、诊断面板画得出路径、「全部启用」两步确认、推送 debounce 成一次、页面没显示时不拉 IPC |
>
> 「长得对不对」由第二条命令验：`npm run e2e` 开一个真 Electron 窗口，加载
> `tests/e2e/capability.html`（真 `renderer/style.css` + 真 `renderer/capability-ui.js` +
> 真 IPC），16 项断言（侧栏 11 项、老插件档 6 项，合计 `npm run e2e` 33 项）：默认只画 4 行、三个分组头、状态条 `6/13`、折叠箭头 ▾▸、
> **每行 `getBoundingClientRect()` 高度 >10 且相邻行不重叠（CSS 塌陷只有真浏览器看得出）**、
> 点组头展开到 11 行、搜工具名命中 1 行、点「关掉」后主进程状态真变、详情面板有高度、
> 诊断面板画出真实路径、页面无 console 错误；并落 5 张截图到 `tests/e2e/out/`。
>
> **侧栏能力卡**（目标 / 换人重跑 / 子任务树 / 清单 / 下一步建议 / token 徽标，见
> `renderer/cap-side.js`）也进了同一套 e2e：第二轮加载 `tests/e2e/capside.html`（真
> `renderer/cap-side.js` + 真 CSS + 真 IPC，380px 窄栏），11 项断言 —— 五张卡都画出来、
> 目标卡带「第 0/10 轮」、子任务只在跑的 + 最近两条完成的、清单只显示未完成的且最多三条
> （多的折成「还有 N 条」）、用量徽标显示量、**卡片之间不塌陷不重叠**、
> **长目标不把侧栏撑出横向滚动**（`scrollWidth <= clientWidth`）、点建议把文字填进输入框
> 且不自动发、关掉清单包后清单卡立刻消失、无 console 错误。
>
> **老插件那一档也进了 e2e**（第三轮）：往 `home/plugins/tool/` 放一个 `demo.tool.js`，
> 注入 `setLegacyLister` 后重载页面，断言多出第四个分组头「老插件 · 1 个开 1/1」、
> 汇总行写「1 个工具」、有「去插件页」按钮、点详情能列出 `demo.tool.js` 并保留原始类型 `tool`、
> 状态条仍是 `N/13`（虚拟档不进 summary）。**那一档默认就是展开的，不去点它** ——
> 点一下反而把它折起来，行消失（第一版用例就栽在这）。
>
> **§7-12 已经用真对话流验过了**（`tests/approval-flow.test.js`）：起一个本地假模型
> 服务（`http.createServer` 回固定 JSON 动作），让它「决定」调 `write_manuscript` 且参数里
> 带 `rm -rf`，于是走完 approval.preTool → hooks.preTool → pending.reason/review →
> `need-confirm` 事件 → 落盘五段，断言审批卡要画的那两行字真的到得了界面。
> 同一轮还验了 auto-review 的自查提醒：`postRound` 现在收得到 `steps` 与 `history`
> （以前只给 `round`，`steps` 恒为 0，第一行就 return，**自查从来没触发过**）。
>
> 仍然**只能在 Electron 里看**的只剩纯视觉项：侧栏卡片在真窗口里的留白与配色、
> 审批卡在长对话里是否遮住输入框、以及所有「看到弹窗」的东西。
> 数据、逻辑与渲染代码已经由 `npm test`（64 条）与 `npm run e2e`（33 项）两套用例覆盖。
---

## 10. 真应用验收（2026-12-04 收尾，新增）

前面 §7 / §9.4 的自动项验的都是「组件自己对」与「替身页里对不对」。它们验不出一件事：
**真 `main.js` + 真 `renderer/index.html` 有没有把这个能力层接进去**。
少一个 `<div id="cap-side">`、import 路径写错、IPC 通道名拼错一个字 —— 替身页照样全绿，
真软件却是一片空白，而且不报错。

所以补了第三条命令：`npm run e2e:real`（**15 项，真窗口**）。

### 10.1 它到底怎么跑

| 环节 | 做法 |
|---|---|
| 起真应用 | `spawn(node_modules/electron/dist/electron.exe, ['.', '--user-data-dir=…'])`，env 设 `MANJU_STUDIO_HOME`（隔离 userdata）+ `MANJU_CDP_PORT=9411` |
| 不改 `main.js` | `main.js:126-128` 本来就有 dev 下的 CDP 开关，直接用，不插桩 |
| 驱动 | 手写 CDP 客户端（复用仓库已有的 `ws@8.23.1`）：`/json/list` 找 page target → `Runtime.evaluate` |
| 进主界面 | `main.js:327` 启动先开 `renderer/home.html`，**必须点模式卡**（`#mode-grid .mode-card[data-mode="drama"]`）才 `location.replace` 到 `renderer/index.html` |
| 清场 | 每次跑前 `Remove-Item -Recurse -Force` 掉 HOME，否则上一轮写的 `enabled:false` 会带过来 |

### 10.2 15 项断言（全 PASS 记录）

| # | 断言 | 实测值 |
|---|---|---|
| 1 | 真应用窗口起来了 | `home.html` |
| 2 | 首页画出模式卡 | `["drama","novel"]` |
| 3 | 点「短剧模式」真进了 index.html | `/<项目根>/renderer/index.html` |
| 4 | 八个能力节点全在 DOM | `cap-list/cap-status/cap-detail/cap-diagnose/btn-cap-*×3/cap-side` 全 true |
| 5 | 侧栏容器有挂载痕迹 | `found:true, hidden:true`（零卡时整块收起是设计） |
| 6 | 点齿轮能开设置抽屉 | `#drawer.show` |
| 7 | 有「能力」导航项 | `BUTTON.sn-item[data-cat="capability"]`，active |
| 8 | 画出三个分组 | `▾基础能力 · 4 个开 4/4 / ▸Agent 核心 · 7 个开 2/7 / ▸界面与推荐 · 2 个开 0/2` |
| 9 | 画出 4 行（默认折叠） | `4` |
| 10 | 状态条 N/13 | `6/13 个能力在跑 · 7 个关着` |
| 11 | 能力页真显示（不是藏在幕后） | `true` |
| 12 | 点「关掉」文案翻转 | `关掉 → gone`，`plugin-row off` |
| 13 | 主进程状态文件真写入 | `{enabled:false,removed:false,config:{}}` |
| 14 | 诊断面板能画 | 文本含 `capability-state.json` + `共 13 个，在跑 5 个，schema v1` |
| 15 | 开「目标」+ 设目标后侧栏真长出卡 | `目标 / e2e 真应用验收：侧栏卡能长出来 / 进行中 · 第 0/40 轮 · 还剩 40` |

### 10.3 这一步才暴露出来的三个真坑

1. **`capCall` 只能调 `bundle.api[method]`，调不了 `bundle.tools[*].run`。**
   `registry.js` 的 `callApi` 只查 `b.api[method]`。设目标得走 `cap:config`（`main.js:4804`）
   或 Agent 主循环里的 `dsh_goal_create` —— 渲染进程没有调工具的入口。
   第一版用例写 `capCall('goal','create',…)`，报 `目标 没有这个方法：create`。
2. **设置页的行在分组折叠时根本不进 DOM。**
   `renderer/capability-ui.js` 的 `renderList()` 里 `const open = kw ? true : !collapsed.has(g)`，
   组头 `.cap-group-head` 点一下才展开。而且开关按钮文案是「**打开**」不是「开启」，
   行选择器应写 `#cap-list .plugin-row[data-cap="goal"]`（`row.dataset.cap = b.id`）。
3. **`cap:config` 的返回值是 `setConfig` 的回执，不是 `goal.cfg()`。**
   拿 `r2.objective` 判「写进去了」会永远 false。真正的判据是**侧栏卡自己长出来**
   —— 那才证明 `goal/current` 读到了 objective。

### 10.4 三条命令的分工

```
npm test         64 条   纯 Node，不启 Electron。数据/逻辑/过滤/互斥/降级
npm run e2e      33 项   真 Electron + 替身页。渲染、CSS 塌陷、IPC 往返
npm run e2e:real 15 项   真 Electron + 真壳子。接线、id、路径、事件推送
```

### 10.5 仍然只能人眼看的

侧栏卡片在真窗口里的留白与配色、审批卡在长对话里是否遮住输入框、弹窗观感。
数据、逻辑、接线、渲染代码已被上面三条命令覆盖。
