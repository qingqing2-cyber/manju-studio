## 目标
把「角色一致性」从隐藏底层能力做成主界面可见入口，并在逐镜/批量出图前执行身份库 + 分镜表闸门；把 `identity.refs` 接进真实出图 prompt 链，同时保留多参考图云端 provider 槽位；交付一份可照着点的中文使用手册。全程零模型、零联网、零余额消耗。

## 验收
1. `node --test core/flow/preflight.test.mjs` 通过：能构造多角色身份 refs、能挡住未建卡/空画面/台词超时、能给单镜补 `refImages` 与 `promptHint`、批量出图在硬错误时拒绝。
2. `node --test core/concat/edl.test.mjs core/concat/pipeline.test.mjs core/flow/task-center.test.mjs core/flow/core.test.mjs core/flow/extra.test.mjs core/flow/bridge.test.mjs core/mcp/servers.test.mjs core/mcp/server.test.mjs` 全绿。
3. `node --check` 所有改动 js/mjs 与 `package.json` JSON 解析通过。
4. Electron IPC 测试 `core/concat/ipc.test.mjs` 和离屏 UI `core/concat/ui.test.mjs` 全绿；新增主界面入口按钮可见性与「检查角色一致性」面板 DOM 断言通过。
5. 主界面右侧工具条出现「角色一致性」入口；点击显示冲突/镜头问题/参考图槽位，不触发任何生成。
6. 文档 `docs/使用手册-角色一致性与任务中心.md` 存在，覆盖：设置页能力控制台、主界面角色一致性检查、出图前拦截逻辑、反向 MCP、Toonflow、任务中心、Skill 包、gen-log/轨迹、零余额说明。
7. 不修改 `core/project-flow.js` 原文件（含非法 UTF-8）；出图链接线只在 main.js 包装层和新增模块里完成。

## 步骤
1. 读取 `main.js` 的 `flow:shotImage` / `flow:images` 包装层与 `core/project-flow.js` 清洗副本里 `generateShotImage` / `generateImages` / `shotRefGroupsOf` 的关键签名和 prompt 组装点，确认不碰原文件。
2. 新建 `core/flow/preflight.js` + `core/flow/preflight.test.mjs`：身份库构建、冲突判定、分镜 review、按镜引用角色 refs 生成 `identityRefs/promptHint/refImages`、兼容多参考图云端 provider 槽位；先红后绿。
3. 修改 `main.js`：逐镜/批量出图前跑 preflight；硬错误拒绝；把 refs/hint/providerSlot 通过 opts 传给底层 `flow.generateShotImage/generateImages`，不改 `project-flow.js`。
4. 修改 `renderer/index.html` / `renderer/app.js` / `renderer/style.css`：主界面工具条加「角色一致性」按钮与可关闭面板；面板含刷新、逐镜检查、冲突列表、参考图槽位说明；调用 `api.flowCall('identityLibrary')` 等已有能力，不付费。
5. 新建中文使用手册；必要时在 `package.json` build.files 加 `docs/**/*`。
6. 跑语法、Node 单测、Electron IPC/UI、重启真机截图确认入口；清理临时日志并汇总。

## 风险
- `project-flow.js` 有非法 UTF-8，强改或全文读取会炸；只用清洗副本探查，所有包装在 main.js/新模块。
- 底层出图函数可能忽略新增 opts；接 refImages/promptHint 必须看真实 prompt 拼装点，必要时在包装层把字段合并到 shot 对象的临时副本，但绝不自动写回项目。
- 用户硬要求「不要动余额」：preflight 默认拒绝任何模型/网络调用；新增测试只用 fixture，且主界面按钮只跑检查。
- UI 新增入口不能污染原制作 Agent/剪辑师切换器、不能影响现有 110 镜项目加载。

## 回滚
- 新增文件直接删除：`core/flow/preflight.js`、`core/flow/preflight.test.mjs`、`docs/使用手册-角色一致性与任务中心.md`。
- `main.js` / `renderer/index.html` / `renderer/app.js` / `renderer/style.css` / `package.json` 按本次 diff 精确撤回；不 git commit，不 push。
- 若真机界面异常，重启 Electron 前恢复上述界面文件即可；已落盘项目数据不被本改动写入。
