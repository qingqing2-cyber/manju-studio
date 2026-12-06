# 内置工作区（Toonflow / Concat）Implementation Plan

> **Spec:** 本文件（用户 2026-11-15 的原话：Toonflow 和 Concat 完全融合进软件，点击启动按键后新建一个窗口，给它们当工作区）
>
> **Goal:** 在漫剧工坊里增加两个可见、可点的「启动工作区」入口。点击后在软件内部新建独立 Electron 窗口，分别作为 Toonflow 工作区和 Concat 工作区；日常使用不再需要外部 Toonflow、Token、下载 Concat 或启动外部程序。
>
> **Architecture:** 主进程用 `workspace:open` 统一开窗，窗口加载本地 `renderer/workspace.html`，把 `kind / project / chapter` 作为 query 传入；工作区页面只调用已有本地 IPC（`flow:toonflow`、`edit:engineStatus`、`edit:readEdl`、`edit:writeEdl`），不引入新模型、不联网、不动生成链。旧的「外部 MCP / Token」与「去下载 Concat」收进默认折叠的高级诊断，避免继续误导。
>
> **Tech Stack:** Electron 主进程 + 原生 ES Module + 现有 preload `contextBridge` + 现有 `renderer/style.css` 变量。不新增 npm 依赖。
>
> **用户约束:** 零余额；不跑出图/出视频/配音/成片；不联网；不启模型；不启外部 Toonflow/Concat 进程；不 commit/push；出图仍按「一镜一镜看了没问题再生成下一镜」。
>
> **现状:** `main.js` 只有单个主窗口 `win`，没有工作区窗口管理；`renderer/index.html` 设置页仍露出外部 Token 与下载 Concat；`core/flow/toonflow-local.js` 已提供本地三能力；`bin/concat.exe` 已随包存在，`core/concat/engine.js:concatStatus()` 只查路径。工作区页面与模型均不存在。`git status` 显示当前目录不是 git 仓库，本计划不做分支隔离、不提交。

---

## 完成定义

1. 主界面 Agent 工具条与设置页都能看到并点击「启动 Toonflow 工作区」「启动 Concat 工作区」。
2. 点击后主进程真的新建一个本软件窗口；同一类工作区已经开着时聚焦复用，不重复堆窗口。
3. Toonflow 工作区能读项目画布、跑 `canvas-audit` 本地工作流、列方法论、读单篇方法论、看能力清单。
4. Concat 工作区能看随包引擎状态、读取当前章 EDL、编辑并保存当前章 EDL；不启动外部 Concat。
5. 旧「外部 MCP / 访问凭证 Token」与「去下载 Concat」默认不可见，收进「高级诊断（日常不用）」折叠区。
6. 所有工作区输出明确写「本地只读/只写本地数据，零余额」；不调用出图、出视频、配音、成片、联网、模型。
7. TDD 红绿、IPC 回归、UI 回归、`node --check`、全部 `node --test` 通过；真机打开两个工作区截图确认。

---

## 文件清单

- 新增 `core/workspaces/model.js`：工作区 kind 白名单、请求规范化、窗口标题、query 生成、离线描述。
- 新增 `core/workspaces/model.test.mjs`：模型单测（红先写）。
- 修改 `main.js`：`workspaceWindows` Map、`openWorkspaceWindow`、`handle('workspace:open')`。
- 修改 `preload.mjs`：暴露 `openWorkspace(kind, projectId, opts)`。
- 新增 `renderer/workspace.html`：工作区页面骨架。
- 新增 `renderer/workspace.js`：按 kind 渲染按钮与本地结果。
- 修改 `renderer/index.html`：主工具条两个启动按钮；设置页「内置工作区」区；旧 Concat/外部 MCP 收进折叠高级诊断。
- 修改 `renderer/app.js`：`openWorkspaceWindow(kind)`、按钮绑定、旧下载按钮存在才绑、测试钩子。
- 修改 `core/concat/ipc.test.mjs`：PAIRS 加 `['openWorkspace','workspace:open']`。
- 修改 `core/concat/ui.test.mjs`：`workspace:open` 计数桩 + `[8]` 可见入口/零余额/旧入口默认不可见断言。
- 修改 `docs/使用手册-角色一致性与任务中心.md`：新增工作区入口与操作说明。

---

## Task 1: 工作区请求模型（TDD）

**Files:**
- Create: `core/workspaces/model.test.mjs`
- Create: `core/workspaces/model.js`

**Step 1: 写失败测试**

测试覆盖：
- `WORKSPACE_KINDS` 恰好是 `toonflow`、`concat`。
- `normalizeWorkspaceRequest('toonflow','p1',{chapterId:'C01'})` 返回 `ok:true`、`kind:'toonflow'`、`projectId:'p1'`、`chapterId:'C01'`。
- 未知 kind 返回 `ok:false`，`error` 含「不认的工作区」，`available` 列出两类。
- `workspaceTitle('toonflow')` 含「Toonflow 工作区」；`workspaceTitle('concat')` 含「Concat 工作区」。
- `workspaceDescriptor` 五项离线标记都为真/假：`offline:true`、`external:false`、`modelCalled:false`、`networkCalled:false`、`balanceUsed:false`。
- `workspaceQuery('toonflow','p1','C01')` 返回 `{ kind:'toonflow', project:'p1', chapter:'C01' }`；空章节返回 `chapter:''`。
- 描述文字明确「软件内新窗口」「不需要外部 Token」「不联网」。

**Step 2: 跑测试确认失败**

Run: `node --test core/workspaces/model.test.mjs`
Expected: `ERR_MODULE_NOT_FOUND`，因为 `core/workspaces/model.js` 尚不存在。

**Step 3: 写最小实现**

`core/workspaces/model.js` 只做纯数据，不 import Electron、不读文件、不联网：
- `WORKSPACE_KINDS = Object.freeze(['toonflow','concat'])`
- `WORKSPACE_LABELS = Object.freeze({ toonflow:'Toonflow 工作区', concat:'Concat 工作区' })`
- `normalizeWorkspaceRequest(kind, projectId, opts = {})`
- `workspaceTitle(kind)`
- `workspaceDescriptor(kind, info = {})`
- `workspaceQuery(kind, projectId, chapterId)`
- `workspaceOfflineFlags()`

**Step 4: 跑到绿**

Run: `node --test core/workspaces/model.test.mjs`
Expected: 全部通过。

---

## Task 2: 主进程开窗与 IPC

**Files:**
- Modify: `main.js`
- Modify: `preload.mjs`

**Step 1: 主进程**

- 在 `let win = null` 附近新增 `const workspaceWindows = new Map()`。
- 在 `createWindow()` 之后新增 `openWorkspaceWindow(kind, projectId, opts)`：
  - `const { normalizeWorkspaceRequest, workspaceDescriptor, workspaceQuery } = await import('./core/workspaces/model.js')`
  - 规范化失败直接抛错，由 `handle` 返回 `{ok:false,...}`。
  - 已存在同 kind 且未销毁：`restore()`、`focus()`，返回 `reused:true`。
  - 新窗口：`new BrowserWindow({ width: 1180, height: 820, minWidth: 900, minHeight: 620, title, autoHideMenuBar:true, backgroundColor: nativeTheme.shouldUseDarkColors ? '#1A1614' : '#FBF6EF', webPreferences:{ preload:path.join(__dirname,'preload.mjs'), contextIsolation:true, nodeIntegration:false, sandbox:false, webSecurity:true } })`
  - `loadFile(path.join(__dirname,'renderer','workspace.html'), { query: workspaceQuery(...) })`
  - `setWindowOpenHandler(() => ({ action:'deny' }))`
  - 关闭时从 Map 删除。
  - 不 spawn 外部程序、不调模型、不联网。
- 在 `handle('flow:agentLimits', ...)` 后新增：
  - `handle('workspace:open', async (kind, projectId, opts) => openWorkspaceWindow(kind, projectId, opts))`
- 返回描述包含 `ok:true`、`kind`、`title`、`projectId`、`chapterId`、`reused`、`windowId`、五个离线标记。

**Step 2: preload**

在 `agentLimits` 后新增：
- `openWorkspace: (kind, projectId, opts) => call('workspace:open', kind, projectId, opts)`
- 注释写明「在软件内新开一个本地工作区窗口，不连外部应用、不联网、零余额」。

**Step 3: IPC 测试**

在 `core/concat/ipc.test.mjs` 的 PAIRS 加 `['openWorkspace','workspace:open']`。
Run: `$env:ELECTRON_RUN_AS_NODE=$null; & .\node_modules\.bin\electron.cmd core\concat\ipc.test.mjs`
Expected: 34 对 / 68 项通过。

---

## Task 3: 工作区页面

**Files:**
- Create: `renderer/workspace.html`
- Create: `renderer/workspace.js`

**页面规则：**
- 用 `location.search` 读取 `kind`、`project`、`chapter`。
- 不自带生成按钮，不出现「生成」「渲染成片」「出图」「出视频」「配音」。
- 顶部固定写「软件内工作区 · 不连外部应用 · 不填 Token · 不下载 · 不联网 · 不动余额」。
- Toonflow 操作：
  - 读项目画布：`api.toonflow(project, { action:'readCanvas', limit:200 })`
  - 跑画布审查：`api.toonflow(project, { action:'runWorkflow', workflowId:'canvas-audit' })`
  - 列方法论：`api.toonflow(project, { action:'listMethods' })`
  - 读 `canvas/SKILL.md`：`api.toonflow(project, { action:'readMethod', path:'canvas/SKILL.md' })`
  - 能力清单：`api.toonflow(project, { action:'describe' })`
- Concat 操作：
  - 引擎状态：`api.concatStatus()`
  - 读 EDL：`api.readEdl(project, chapter)`
  - 保存 EDL：`api.writeEdl(project, chapter, JSON.parse(textarea.value))`
  - 没有 project/chapter 时禁用读写按钮并显示缺项目提示。
- 每次结果末尾写「本次只读 / 只写本地数据；没有调用出图、出视频、配音、成片，也没有联网、启模型或启动外部程序。」
- 关闭按钮调用 `window.close()`。
- 主题：`document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'`，并跟随变化。
- 样式只用现有 CSS 变量（`var(--bg)`、`var(--fg)`、`var(--line)`、`var(--accent)` 等），不写死颜色。

---

## Task 4: 可见入口与旧入口折叠

**Files:**
- Modify: `renderer/index.html`
- Modify: `renderer/app.js`

**主界面：**
- `#agent-bar .agent-bar-right` 在「内置 Toonflow 能力」后新增：
  - `#btn-open-toonflow-workspace` 文本「启动 Toonflow 工作区」
  - `#btn-open-concat-workspace` 文本「启动 Concat 工作区」
- `title` 写明「在软件内新开窗口；不连外部应用、不填 Token、不下载、不联网、不动余额」。

**设置页：**
- 新增 `#builtin-workspaces-section`：
  - 标题「内置工作区（Toonflow / Concat）」
  - 两个启动按钮：`#btn-open-toonflow-workspace-settings`、`#btn-open-concat-workspace-settings`
  - 文案：「点启动会开一个新的软件窗口当工作区；不需要外部 Token、不需要下载 Concat、不联网、不动余额。」
- 旧 Concat 区块和旧外部 MCP 区块收进 `<details id="legacy-external-advanced">`，`summary` 写「高级诊断（日常不用）」；保留旧 DOM id（`#cfg-concat`、`#btn-test-concat`、`#concat-status`、`#btn-get-concat`、`#btn-add-toonflow`、`#mcp-status`、`#mcp-servers`），默认折叠。

**app.js：**
- 新增 `async function openWorkspaceWindow(kind)`：
  - 没有项目时 `toast('还没打开项目','warn')` 并返回。
  - `const chapterId = currentChapter()?.id || ''`
  - `const r = await api.openWorkspace(kind, state.project.id, { chapterId })`
  - 失败 `toast('打开工作区失败：...','error')`
  - 成功 `toast(data.reused ? '工作区已切到前台' : '已新开工作区窗口','info')`
- `bindAgentBar()` 绑定两个主按钮与两个设置按钮。
- `#btn-get-concat` 绑定改为存在才绑，避免折叠/移除后空引用。
- `window.__manjuTestHooks` 加 `openWorkspaceWindow`。

---

## Task 5: UI 回归

**Files:**
- Modify: `core/concat/ui.test.mjs`

新增 `[8] 内置工作区：可见、开窗、零余额、旧入口默认不可见`：
- 两个主界面按钮存在，文本含「工作区」。
- 点 `#btn-open-toonflow-workspace` 后 `workspaceCalls` 增加，`imageCalls` 保持 0。
- 点 `#btn-open-concat-workspace` 后 `workspaceCalls` 增加。
- `#legacy-external-advanced` 默认没有 `open` 属性；`#btn-get-concat` 与 `#mcp-servers` 处于关闭的 details 内（`offsetParent === null` 或祖先 details 未 open）。
- `window.__manjuTestHooks.openWorkspaceWindow('toonflow')` 可直驱并触发 `workspace:open`。
- `shell:openExternal` 计数 0（如果测试里已有该桩，就复用；没有就加一个只计数的桩）。

Run: `$env:ELECTRON_RUN_AS_NODE=$null; & .\node_modules\.bin\electron.cmd core\concat\ui.test.mjs`
Expected: `[8]` 全过，总 `✅ 全部通过`。

---

## Task 6: 手册

**Files:**
- Modify: `docs/使用手册-角色一致性与任务中心.md`

补：
- 「Toonflow 工作区」入口、窗口内五个操作、零余额说明。
- 「Concat 工作区」入口、引擎状态/读 EDL/存 EDL、零余额说明。
- 「高级诊断（日常不用）」只用于排障；日常不需要外部 Token、不需要下载 Concat。
- 常见问题：为什么看不到旧 Token/下载入口（已折叠）；窗口关掉后如何重开。

Run: 人工检查目录与链接，`present` 给用户。

---

## Task 7: 全套验证

Run:
```powershell
node --check main.js
node --check preload.mjs
node --check renderer/app.js
node --check renderer/workspace.js
node --check core/workspaces/model.js
node --check core/workspaces/model.test.mjs
node --test
$env:ELECTRON_RUN_AS_NODE=$null; & .\node_modules\.bin\electron.cmd core\concat\ipc.test.mjs
$env:ELECTRON_RUN_AS_NODE=$null; & .\node_modules\.bin\electron.cmd core\concat\ui.test.mjs
```

Expected:
- 所有 `node --check` 退出 0。
- 全部 `node --test` 通过（含 `core/workspaces/model.test.mjs`）。
- IPC 68 / 68 项通过。
- UI `✅ 全部通过`。
- 真机重启后点击两个启动按钮，各出现一个新窗口；截图确认标题、离线说明、按钮与结果区。
- 清理本轮 `_*.txt` 临时结果文件；不删除用户旧文件。

---

## 风险与回滚

- **风险：重复开窗。** 用 `workspaceWindows` 按 kind 复用并 focus；关闭时删除。
- **风险：旧 DOM 绑定空引用。** 保留所有旧 id，放进关闭的 details；`#btn-get-concat` 绑定改为存在才绑。
- **风险：工作区误触发生成。** 页面不引用 `shotImage/images/renderFilm/concatTest/openExternal`；UI 测试断言 `imageCalls` 与外部打开计数为 0。
- **风险：窗口安全。** 新窗口沿用主窗口 `contextIsolation:true`、`nodeIntegration:false`、`sandbox:false`、`webSecurity:true`；`setWindowOpenHandler` 一律 deny。
- **回滚：** 删除 `core/workspaces/`、`renderer/workspace.html`、`renderer/workspace.js`；撤回 `main.js`、`preload.mjs`、`renderer/index.html`、`renderer/app.js`、`core/concat/ipc.test.mjs`、`core/concat/ui.test.mjs`、手册的对应 diff。无数据迁移，无项目 JSON 改动。
