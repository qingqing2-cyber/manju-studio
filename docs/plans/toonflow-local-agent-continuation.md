# 内置 Toonflow 能力 + Agent 续跑改造计划

## 目标
1. 回答 Toonflow 是独立应用：本机「Toonflow → 设置 → MCP」打开开关、复制连接地址与访问凭证；默认 `http://127.0.0.1:10588/mcp`，Bearer Token。
2. 漫剧工坊不再依赖外部 Toonflow：内置「读项目画布、跑本地节点工作流、读 36 篇随软件分发的方法论资源」三类能力。
3. 解决 Agent 24 步到顶：可见步数配置、自动续跑不重头、每轮一句话进度。

## 范围
- 新模块：`core/flow/toonflow-local.js`、`core/agent/continuation.js`，各自配测试。
- 独立 IPC：`flow:toonflow` 与 `flow:agentLimits`；preload `toonflow(projectId, payload)` / `agentLimits()`；不进 `FLOW_ACTIONS` 38 项。
- 配置：`config.agent = { maxSteps, autoContinue, autoContinueRounds }`，设置页可见并保存。
- 界面：Agent 工具条新增「内置 Toonflow 能力」按钮 + 报告面板；设置页新增「Agent 续跑 / 内置能力」区；状态条显示一句话进度。
- Agent 主循环：动态读取步数配置；支持 `progress` 动作；到顶时写 `project.agent.progress`，按配置自动续跑，历史不重置。
- 手册：`docs/使用手册-角色一致性与任务中心.md` 增补内置能力、外部 Toonflow 高级选项、Agent 续跑、零余额。

## 约束
- 零余额：不跑生成，不联网，不启本地模型，不连真实 Toonflow，不写项目 JSON（测试用内存对象/沙盒）。
- 不动 `core/project-flow.js`（索引 44057 非法 UTF-8 `[FF]`）。
- 不动既有 preflight / 角色一致性闸门。
- 不 commit / push。
- 新能力必须有可见入口、可点反馈、中文手册；CSS 只用变量。

## 步骤
1. 写 `core/flow/toonflow-local.test.mjs` 红测，再落 `core/flow/toonflow-local.js`。
2. 写 `core/agent/continuation.test.mjs` 红测，再落 `core/agent/continuation.js`。
3. 改 `core/agent/index.js`：导入 continuation；`MAX_STEPS` 改为配置读取；`parseAction` 支持 progress；runLoop 记录/发送进度；到顶自动续跑。
4. 改 `core/store.js` DEFAULT_CONFIG 与 `main.js` / `preload.mjs`：新增 `flow:toonflow`、agent 配置读写；`core/concat/ipc.test.mjs` 加通道。
5. 改 `renderer/index.html` / `renderer/app.js` / `renderer/style.css`：可见按钮、报告面板、设置项、进度状态、测试钩子；`core/concat/ui.test.mjs` 加断言。
6. 更新手册并 present。
7. 全套回归：`node --check`、全部 `node --test`、Electron IPC/UI、真机截图确认；清理临时文件；汇总。

## 验收
- `toonflow-local.test.mjs`：三能力、离线标记、防 `../` 穿越、工作流节点/边/步骤、不写项目。
- `continuation.test.mjs`：默认 200、配置覆盖、自动续跑轮数、progress 解析、进度摘要、不重头标记。
- `ipc.test.mjs` 包含 `toonflow` 通道并全绿。
- `ui.test.mjs`：按钮存在、点击弹报告、报告显示画布/工作流/方法论、零生成调用、设置项与进度状态。
- 手册覆盖 Toonflow 入口/凭证、内置三能力、Agent 续跑/步数/一句话进度、零余额。
- 真机截图看到「内置 Toonflow 能力」按钮；设置页看到 Agent 续跑配置。

## 风险 / 回滚
- 风险：Agent 自动续跑可能重复调模型。控制：仅在达到单轮上限且 `autoContinue=true` 时按 `autoContinueRounds` 续跑；默认开启以符合用户「接着往下做，别重头再来」，设置页可关；每轮保留同一 `history`，轮数默认 2、上限 10。
- 风险：UI 测试依赖旧桩。控制：所有新 IPC 桩在 `ui.test.mjs` 里显式 stub。
- 回滚：删除新增两模块与测试；精确撤回其余文件 diff；不 commit。
