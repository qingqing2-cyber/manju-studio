# 画布 + 白模预演 + UI 融合计划书

> 对象：Toonflow（<Toonflow>，完整源码）→ 漫剧工坊（<项目根>，Electron 33 + 原生 ESM）
> 落点：`<项目根>/docs/plans/canvas-fusion.md`
> 撰写依据：Toonflow 源码实测 + 漫剧工坊全仓实测（行号均为实测值，不是估计）

---

## 0. 一句话结论

**能融合，但三块东西的融合方式完全不同，不能用一种办法通吃。**

| 融合对象 | Toonflow 那边是什么 | 漫剧工坊现在的底子 | 结论 |
|---|---|---|---|
| **画布** | Vue 3 SFC + `@vue-flow/core 1.48`，最大业务组件 `panels/canvas/index.vue` 74 KB | 零图形能力（`renderer/app.js` 里"画布"7 处全是豆包账号的通道名）；但 `core/flow/toonflow-local.js` 已经把"读画布"这一半写完了 | **重写画布前端（原生 SVG），复用已有的读画布数据层**。不搬 Vue Flow |
| **白模预演** | `director3dNode` 17 文件 125 KB（轻量、schema 严格）/ `trumanMap` 19 MB（3D 世界编辑器） | 全仓零命中，纯新增 | **只搬 `director3dNode` 的算法层（5 个 .ts，约 700 行），不搬 Vue 层**。trumanMap 只当素材库参考 |
| **UI 界面** | Vue 3 + element-plus + dockview + 12 个设置目录 | `app.js` 单文件 590 KB、8 个 tab、`style.css` 116 KB 纯 CSS 变量主题 | **只吸收信息架构与交互约定，不搬组件库**。现有 CSS 变量体系原样承接 |

**核心判断：Toonflow 是"Vue 全家桶 + Bun + 有构建"，漫剧工坊是"零依赖 + 原生 ESM + 无构建"。跨这道坎搬代码，代价远大于重写。所以策略是「搬数据契约和算法，重写渲染与交互」。**

---

## 1. 目标与非目标

### 目标

1. 漫剧工坊里出现一块**真正能看、能拖、能连的可视化画布**，把现有的「章节 → 镜头 → 角色」结构画出来，改结构能回写项目。
2. 出现一个**白模预演导演台**：摆人偶、定机位、记关键帧、出运镜，把结果变成这一镜的参考图 / 运镜说明，喂给现有出图出视频链路。
3. 主界面**吸收 Toonflow 的三栏信息架构与设置面板分类**，让"结构"和"内容"能在同一个视野里操作。
4. 全程不引入运行时构建步骤（`npm start` 仍然只是 `electron .`）。

### 非目标（这一轮明确不做）

- 不搬 `trumanMap`（19 MB / 1214 文件 / 3D 世界 + 地形 + 天气 + 人群）。理由见 §3.2。
- 不做 UMD 插件体系（`toonflow://install`、`window.toonflowNodeHost`、20 MB 单包）。漫剧工坊没有插件市场，这套契约没有消费者。
- 不做多租户计费、作品广场、mobileLink、a2a。
- 不把 `app.js` 拆成 Vue。590 KB 单文件是现状也是约束，动它风险大于收益。
- 不替换现有 8 个 tab，画布是**新增的第九个入口**，不是替换。

---

## 2. 现状盘点（决定方案的三条硬事实）

### 2.1 漫剧工坊：零前端框架、零构建、CSP 极严

实测：

```
node_modules 顶层 227 个目录，但只有 electron ^33.2.0 与 electron-builder ^26.18.0
vite / vue / three / @vue-flow / esbuild —— Test-Path 全部 False
```

`renderer/index.html` 的 CSP：

```html
<meta http-equiv="Content-Security-Policy"
      content="default-src 'self'; img-src 'self' manju: data: blob:; media-src 'self' manju: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self';" />
```

三个必须记住的推论：

1. **`script-src 'self'` 不禁止本地 ESM**。把 `three.module.js` 放进 `renderer/vendor/` 用 `<script type="module" src="./vendor/xxx.js">` 加载，是 `'self'`，合法。
2. **`script-src 'self'` 禁止内联 script**。所以 `<script type="importmap">{...}</script>` 这种内联映射**用不了**——除非加 nonce 或 hash。这是"能不能零构建用 three"的唯一真实障碍。
3. **图片视频走 `manju://` 自定义协议**（`main.js:77-78` 注册、`main.js:259-260` handle），不是 http。新窗口要显示项目里的图，必须同样放行 `manju:`。

`renderer/workspace.html` 是**独立页面，没有 CSP meta**（实测 `Select-String "Content-Security-Policy"` 计数 0）。这是一个关键发现：

> **新开的画布窗口 / 导演台窗口可以自己定 CSP，不必受 `index.html` 那套约束。** 这给了白模预演一条干净的活路。

### 2.2 已经有现成的窗口通道，不用新造壳

`main.js` 里 `openWorkspaceWindow(kind, projectId, opts)` 已经做完这些事：

- `workspaceWindows` Map 按 kind 单例复用（已开则 restore + focus，返回 `reused: true`）
- `new BrowserWindow({ width:1180, height:820, minWidth:900, minHeight:620, backgroundColor: nativeTheme.shouldUseDarkColors ? '#1A1614' : '#FBF6EF', webPreferences:{ preload: path.join(__dirname,'preload.mjs'), contextIsolation:true, nodeIntegration:false, sandbox:false, webSecurity:true } })`
- `setWindowOpenHandler(() => ({ action:'deny' }))`
- `loadFile(renderer/workspace.html, { query: workspaceQuery(kind, projectId, chapterId) })`

而 `core/workspaces/model.js:12` 只有一个白名单：

```js
export const WORKSPACE_KINDS = Object.freeze(['toonflow', 'concat'])
```

**但这里有一个坑，计划书初稿漏了：`openWorkspaceWindow` 把页面硬编码死了。**

```js
// main.js:246
await child.loadFile(path.join(__dirname, 'renderer', 'workspace.html'), { ... })
```

往 `WORKSPACE_KINDS` 里加两个词之后，`canvas` 和 `stage` 两个窗口都会去加载 `workspace.html`，也就是那个「章节结构 / 剪辑决定书」的按钮页。所以必须同时加一层按 kind 分派：

```js
const PAGE_OF_KIND = { toonflow: 'workspace.html', concat: 'workspace.html', canvas: 'canvas.html', stage: 'stage.html' }
await child.loadFile(path.join(__dirname, 'renderer', PAGE_OF_KIND[req.kind] || 'workspace.html'), { query: ... })
```

同样地，`renderer/workspace.js:25` 里 kind 是二元判断：

```js
kind: params.get('kind') === 'concat' ? 'concat' : 'toonflow'
```

加 kind 后 `canvas` / `stage` 会误落 `toonflow` 分支。**本方案的处置是：画布与导演台各自有独立的 html + js，完全不复用 `workspace.js`**——那条二元判断保持原样不动，因为它只服务那两个老工作区。这一点必须写死在实施里，否则将来有人图省事往 `workspace.js` 里塞画布逻辑，就会撞上这个判断。

窗口壳、单例复用、preload、query 传参这四样确实是现成的，可以直接用。

### 2.3 「读画布」已经写完了，缺的是「画」

`core/flow/toonflow-local.js`（286 行）已经实现：

- `readCanvas(project, {limit, cursor})`（line 132）把项目投影成 nodes/edges：
  - `project:<id>` → `chapter:<id>`（边 type `contains`，line 150）
  - `chapter:<id>` → `shot:<id>`（边 type `contains`，line 165）
  - `shot:<id>` → `character:<名字>`（边 type `casts`，line 167）
  - 带 `hasMore` / `nextCursor` 分页
- `runWorkflow(project, {workflowId})`：两条内置 DAG（`canvas-audit` / `identity-audit`）
- `listMethods()` / `readMethod(path)`：读 `vendor/toonflow/skills/**`（24000 字符截断）

所有返回都带 `offline:true / external:false / modelCalled:false / networkCalled:false / balanceUsed:false`，硬约束是「零模型、零网络、零余额、零外部进程」。

**这是融合的地基：画布的数据源已经有了，缺的只是把它画出来 + 支持反向编辑。**

### 2.4 Toonflow 白模预演的两个实现，必须二选一

| | `director3dNode` | `trumanMap` |
|---|---|---|
| 体量 | 17 文件 / 125 KB | 1214 文件 / 19,324 KB |
| 核心 | 16 关节人偶 + 基础几何体 + 机位关键帧 + 运镜插值 | 完整 3D 世界：地形、天气、人群、演出时间轴、资产库 |
| 依赖 | `three 0.184` + `threejson 0.1.0-alpha.9` + `zod` + `@tweenjs/tween.js` | 同上再加大堆资产 JSON |
| 与「漫剧分镜白模预演」的相关度 | **高**：摆人偶 → 定机位 → 出关键帧 → 出运镜，正好是分镜要的东西 | 低：90% 的代码在做地形/植被/城市/天气，分镜用不到 |
| 单文件最大的 | `sceneEditor.vue` 31 KB | `characterAnimationData.json` **1,182 KB** |

**结论：白模预演 = `director3dNode`。trumanMap 只在需要"角色动画库"时当数据源参考。**

---

## 3. 技术方案

### 3.1 画布：原生 SVG，不引 Vue Flow

#### 为什么不用 Vue Flow

`@vue-flow/core 1.48` 是 Vue 3 组件库。要用它，宿主必须提供 Vue 3 运行时 + 让它跑 SFC/编译产物。而漫剧工坊：

- 没有 Vue，没有构建，`script-src 'self'` 还禁内联
- 画布只是 8 个 tab 之外的第 9 个页面，为它引一个 Vue 运行时（约 130 KB min）不划算
- 一旦引入 Vue，就产生"这一页是 Vue、那一页是原生 JS"的双栈维护成本

#### 画布真实需要的能力（逐项核对，都不难）

| 能力 | 原生实现方式 | 量级 |
|---|---|---|
| 平移 / 缩放 | 一个 `<g transform="translate(x,y) scale(k)">` + wheel/drag 事件 | 60 行 |
| 节点拖动 | pointerdown → pointermove → 改 x/y | 80 行 |
| 贝塞尔连线 | `<path d="M x1 y1 C ...">`，控制点按水平距离取 | 50 行 |
| 连线落点吸附 | 拖到目标 handle 上高亮，命中检测用 `getBoundingClientRect` | 90 行 |
| 框选 | 拖出矩形 → 遍历节点做 AABB 相交 | 60 行 |
| 小地图 | 缩略 `<svg viewBox>` 复用同一份节点数据 | 70 行 |
| 网格背景 | `<pattern>` | 15 行 |
| 右键菜单 | 绝对定位 div | 80 行 |
| 存读 / 自动保存 | `JSON.stringify` + debounce → IPC | 60 行 |

合计约 **600 行**能做出可用画布。对比之下，把 Vue Flow 拉进来要付出的适配成本远超这个数。

**唯一要抄的是 Toonflow 的交互约定**（这部分免费且值钱）：

- 节点内可滚动/可输入的容器必须挂 `class="nopan nowheel nodrag"`，否则节点内滚动会触发画布拖拽 —— 这条在原生实现里同样适用（判断 `event.target.closest('.nodrag')` 就跳过画布拖拽）
- 连线校验三步：拒自连 → handle 类型匹配 → `isValidTargetPos`
- 节点类型判别联合：`STRING|INT|FLOAT|BOOLEAN|IMAGE|MASK|VIDEO|AUDIO|FILE|LATENT|MODEL|CLIP|VAE|CONDITIONING|*`，`*` 是通配（任一侧含 `*` 即兼容）

#### 画布文件格式（对齐 Toonflow，但落在项目里）

Toonflow 用独立 `.json` 文件 + `toonflowCanvas: true` 头标识。漫剧工坊不需要独立文件——**画布是项目的一种视图，不是第二份数据源**。

所以采用「**投影 + 覆盖层**」双段结构：

```jsonc
// <项目>/canvas.json —— 只存画布特有的东西，不存业务数据
{
  "schema": 1,
  "viewport": { "x": 0, "y": 0, "zoom": 1 },
  "nodes": {
    // 只存用户手动调过位置的节点；没出现的节点用自动布局算位置
    "shot:s_abc123": { "x": 420, "y": 260, "pinned": true, "collapsed": false },
    "character:林晚": { "x": 40, "y": 80 }
  },
  "notes": [
    { "id": "n1", "x": 700, "y": 120, "text": "这一场要压暗", "color": "warn" }
  ],
  "groups": [
    { "id": "g1", "title": "第一幕", "x": 0, "y": 0, "w": 900, "h": 600, "members": ["chapter:c1"] }
  ]
}
```

**关键设计：业务数据永远只有一份（`project.json`），`canvas.json` 只存"位置、便签、分组"这类纯视图状态。**

好处：

- 画布删节点不会删业务数据（Toonflow 那条「复制画布要 `delete node.data.mediaTask`」「只清理节点所属目录」的踩坑，在这套结构下天然不存在）
- `readCanvas()` 的投影逻辑一行不改，直接复用
- 业务数据变了，画布自动跟着变（因为节点是算出来的，不是存下来的）

节点 id 前缀沿用 `toonflow-local.js` 已定的：`project:` / `chapter:` / `shot:` / `character:`。新增两类画布专有节点：`note:`（便签）、`group:`（分组框）。

#### 反向编辑（画布 → 项目）

画布能改的东西，全部通过**已有 IPC 通道**落地，不新开数据通路：

| 画布操作 | 落到哪 |
|---|---|
| 拖章节到别的项目下 | 不开放（项目内单一根节点） |
| 拖镜头到别的章节 | `project:patchChapter`（改 `shot.chapterId`） |
| 连线 shot → character | `flow:setShotRef`（已有 `set_shot_ref` 工具同款语义） |
| 双击镜头节点 | 直接跳到主界面「剧本」tab 的这一镜 |
| 便签 / 分组 / 位置 | 只写 `canvas.json`，不碰项目 |
| 删除节点 | **只允许删便签和分组**。镜头/章节/角色的删除仍在主界面做（避免画布误删业务数据） |

这条约束是刻意的：**画布是"看结构 + 调位置 + 建关系"的工具，不是"删数据"的工具。**

### 3.2 白模预演：搬 5 个算法文件，重写 UI 层

#### 要搬的（纯 TS，只依赖 three / zod，与 Vue 无关）

| 文件 | 行数 | 内容 | 搬运难度 |
|---|---|---|---|
| `mannequin.ts` | 86 | 16 关节人偶几何体生成，`bodyPart(parent, rings)` 用 16 段椭圆截面环 | **直接搬**，零改动（只依赖 `three`） |
| `motion.ts` | ~50 | `cameraFramesSchema` + `applyCamera` / `prepareMotion` / `sampleMotion`（机位插值，linear/smooth/cut 三种缓动） | **直接搬**，只依赖 `three` + `zod` |
| `scene.ts` | 258 | `sceneSchema`（严格 zod）+ `createStage` / `captureCamera` / `capturePreview` / `applySceneSettings` / `applyLighting` / `updateSunShadow` | 搬，但要替换 `threejson` 与 `zod` |
| `sceneAnimation.ts` | ~180 | 人偶关节动画 → `AnimationClip` / `AnimationMixer` | 搬，依赖 `threejson` 的 `getObjectByThreeJsonId` |
| `renderMedia.ts` | ~100 | `renderImage`（单帧 PNG）/ `renderVideo`（MediaRecorder 录 MP4） | **重写**，见下 |

人偶规格（搬过来必须保持，否则动画数据对不上）：

- 16 关节：`hips, spine, neck, head, leftShoulder, leftElbow, leftWrist, rightShoulder, rightElbow, rightWrist, leftHip, leftKnee, leftAnkle, rightHip, rightKnee, rightAnkle`
- 身高约 1.8，原点在脚底，`+Y` 向上，`+Z` 朝前，`+X` 是自身左
- 关节相对位移：`spine[0,0.15,0]`、`neck[0,0.425,0]`、`head[0,0.07,0]`、`shoulder[±0.235,0.3,0]`、`elbow[0,-0.3,0]`、`wrist[0,-0.26,0]`、`hip[±0.105,-0.04,0]`、`knee[0,-0.41,0]`、`ankle[0,-0.4,0]`
- pose 用**相对父关节的 XYZ 欧拉角（弧度）**，零旋转 = 自然垂臂站姿
- `hiddenParts` 隐藏指定关节及下游：Shoulder=整臂、Elbow=前臂含手、Wrist=仅手；Hip=整腿、Knee=小腿含脚、Ankle=仅脚

#### 三个必须替换的依赖

**① `threejson` → 自己写 30 行 `registerObject`**

`scene.ts` 用到 threejson 的只有两个函数：`createJsonScene` 和 `registerObject` / `getObjectByThreeJsonId`。而 `objectList` 里的 `objType` 只有 9 种基础几何体（`box|sphere|cylinder|cone|ring|torus|capsule|plane|mannequin`）。

自己写一个 `createPrimitive(objType, geometry)` 的 switch 就够了（每个分支 `new THREE.BoxGeometry(...)` 之类）。**省掉一个 alpha 阶段的第三方包（`threejson@0.1.0-alpha.12`，unpacked 4.3 MB）。**

> 注：threejson 是 MIT 公开发布的包（`npm view threejson` 可查，repo `github.com/nnrj/threejson`），不是闭源。但 alpha + 4.3 MB + 只用两个函数 = 不值得引。

**② `zod` → 手写校验器**

`sceneSchema` 的校验规则其实很硬也很简单：

- `version` 必须是字面量 `"next"`
- `objectList` 最多 200 项，`threeJsonId` 1..100 且不重复
- `lights` 最多 16 项，`intensity` 0..100
- `camera.fov` 10..120，`near` 0.01..10，`far` 20..10000
- `geometry` 里 `segments` 必须是 1..64 的整数
- `pose` / `hiddenParts` 只对人偶有效

写成约 80 行手写 `validateScene(doc)` 返回 `{ok, errors[]}`，比引 zod（约 60 KB）轻，且错误信息可以写中文。

**③ `renderVideo` 的 MediaRecorder → WebCodecs 逐帧编码**

这是最有价值的一处改造。Toonflow 用 `canvas.captureStream(30)` + `MediaRecorder` 是因为它是浏览器产品，它有四个硬伤（源码注释自己写了）：

- `if (document.hidden) stop(new Error("窗口已隐藏，视频导出已停止，请保持窗口可见后重试"))` —— 窗口最小化就停
- 导出耗时 ≈ 动画时长（实时录制，3 秒动画要等 3 秒）
- 累计超过 `100 * 1024 * 1024` 直接抛「导出视频超过 100 MB，请缩短动画时长」
- 依赖浏览器支持 `video/mp4;codecs=avc1.420028`

**Toonflow 自己的注释就写了解法**：

> `// ACT: 使用浏览器原生录制，导出耗时约等于动画时长；离线逐帧编码需换用 WebCodecs 和 MP4 封装器。`

所以直接照它指的路走：

> **`canvas` 逐帧渲染 → `VideoEncoder`（`avc1.42001f`）编码 → `mp4-muxer` 封装成 MP4。**

这条路的四个好处正好对上四个硬伤：

| 硬伤 | WebCodecs 方案 |
|---|---|
| 窗口隐藏就停 | 编码在 JS 里跑，与窗口可见性无关。最小化、切到别的应用都照样出 |
| 耗时 ≈ 时长 | 逐帧推进，3 秒动画约 0.5–2 秒出完（取决于分辨率与机器） |
| 100 MB 上限 | 自己控制，没有 |
| 依赖特定 codec 字符串 | `VideoEncoder.isConfigSupported()` 先探测，不支持就降级（见下） |

依赖只有一个：**`mp4-muxer`**（MIT，npm 上 5.2.2，纯 JS，无原生二进制）。它是 `VideoEncoder` 产出的 H.264 码流写进 MP4 容器的那一层，约 30 KB。

#### 关于 `bin/concat.exe`：它不是 ffmpeg，别打它的主意

这一条必须写清楚，因为很容易想当然：

```
& .\bin\concat.exe -hide_banner -version
→ Concat 0.2.11 · windows-x86_64 · commit 6584d34971ae · optimised build
→ ERROR start  could not start the window:
   usage: concat [--project <PROJECT_DIRECTORY> | --software | --mcp [auto|window|headless]
                | --schema | --version | --smoke | --whisper-cpu]
```

它是一个 Rust 写的**剪辑引擎宿主**（日志前缀 `concat_host::logs`），只认上面那 8 个开关，**不接 `-i frame%04d.png` 这种 ffmpeg 参数**。而全盘递归搜 `ffmpeg*.exe` / `ffprobe*.exe` **结果为空**——`bin/` 里只有 ffmpeg 的 DLL（`avcodec-62` / `avformat-62` / `avfilter-11` / `swscale-9`），没有可直接 spawn 的可执行文件。

所以"用 bin 里的 ffmpeg 合成帧序列"这条路**不存在**。真要借 Concat，只能走它自己的接口：

```js
// core/concat/engine.js:131 —— 已封装好的 stdio MCP 客户端
args: ['--mcp']
// 工具链：projectCreate → mediaImport → editApply → timelineRead → exportRun → exportWait
```

这是**兜底方案 A**（零新增依赖，复用 `core/concat/render.js` 已有的六步调用），但它把简单问题复杂化了：为了把 90 张 PNG 变成 3 秒视频，要先建工程、导入素材、下发 batch 剪辑命令、读时间轴、跑导出、轮询等待。**只有 WebCodecs 探测失败时才走它。**

**兜底方案 B**：设置里给一个"外部 ffmpeg 路径"输入框（和现在「设置 › 剪辑引擎」填 concat.exe 路径同款交互），用户自备 `ffmpeg.exe` 就 spawn 它。不预置、不下载、不随包分发。

#### 三级降级顺序

```
① WebCodecs VideoEncoder + mp4-muxer      ← 默认，纯 JS，零外部进程
   ↓ isConfigSupported 返回 supported:false
② concat --mcp（core/concat/engine.js）    ← 复用已有客户端，零新增依赖
   ↓ 用户没装 concat / 版本太老
③ 外部 ffmpeg 路径（设置里填）              ← 用户自备
   ↓ 都没有
④ 保留 Toonflow 原版 MediaRecorder          ← 最后兜底，功能可用但有四个硬伤
```

第 ④ 级不是摆设：它保证"即使前三级全不通，白模预演仍然能出视频"，只是要求窗口可见。**降级必须让用户看见**（toast 说明当前用的是哪一级、有什么限制），不能静默降级。

#### 需要新增的（Toonflow 没有的）

Toonflow 的白模预演是**独立的 3D 世界**，它不知道你的镜头表。漫剧工坊的白模预演必须**长在镜头卡上**：

- 每个镜头卡多一个字段 `stage: { scene, cameraFrames, duration, aspect, preview }`
- 打开某一镜的导演台时，从镜头卡的 `shotSize` / `cameraMove` / `visualZh` **预填**初始场景（景别决定机位距离、运镜决定 `cameraFrames` 的起止）
- 导出关键帧 → 直接写进这一镜的 `image.versions`（和现有出图产物并列，标记 `source: 'previs'`）
- 导出运镜说明 → 写进这一镜的 `videoPromptZh` 追加段（"参考运镜：从全景推至中景，时长 3 秒"）

**这才是"融合"而不是"内嵌"：白模预演的产物直接变成出图/出视频的输入。**

### 3.3 UI：吸收信息架构，不搬组件

Toonflow 的 UI 值得抄的是**结构**，不是**组件**。

#### 抄这四样

**① 三栏布局**

Toonflow 工作区是三块：文档面板（`document/`）+ 画布面板（`canvas/`）+ Agent 浮层（`floatingAgent`）。

漫剧工坊现在的 8 个 tab 是**平铺的单栏**，看不到"结构"。改成：

```
┌──────────┬────────────────────────────┬──────────────┐
│ 左栏      │ 中栏                        │ 右栏          │
│ 章节树    │ 当前 tab 的内容              │ Agent 对话     │
│ + 镜头列表 │ （章节/角色/剧本/…/剪辑）     │ （现有 chat）  │
│ 220px    │ 自适应                       │ 320px，可收起  │
└──────────┴────────────────────────────┴──────────────┘
```

左栏是新增的（现在章节树在"章节"tab 里，切到"图片"tab 就看不见了 —— 这是当前最大的结构缺陷）。右栏把现有的 `chat` 从弹层挪成常驻侧栏。

**② 设置面板的 12 个分类**

Toonflow：`general / account / languageModel / mediaModel / mcp / multiTenant / personalization / network / deviceLink / developer / pluginMarket / about`。

漫剧工坊现在设置是一个长抽屉（`#cfg-llm-key`、`#cfg-image-key`、`#cfg-video-key`、`#cfg-rate`… 全平铺）。改成分类：

| 保留并重排 | 砍掉 |
|---|---|
| 通用、账号通道、文本模型、媒体模型、MCP、个性化、网络、开发者、关于 | 多租户、设备连接、插件市场 |

每个分类里的字段沿用现有 `collectSettingsPatch()` 的取值逻辑，只换容器，不改数据流。

**③ 节点的 `nopan nowheel nodrag` 三件套约定**

这条在原生实现里同样必须遵守，否则画布上的输入框一打字画布就跟着拖。

**④ 「转人话」的输出层**

Toonflow 没有这个，这是漫剧工坊自己长出来的（`core/workspaces/plain.js`，用户原话「输出的文字不是大白话，都看不懂」）。**画布和白模预演的所有提示语、错误、状态都必须过这一层**，不能直接把 `zod` 的报错或 `sceneSchema` 的字段名甩给用户。

#### 不抄这四样

- **element-plus / tdesign**：现有 `style.css` 116 KB 的 CSS 变量体系（`--bg/--fg/--accent/--ok/--warn/--err/--radius` + 深色只覆盖变量）已经够用，且注释里写明了"只覆盖变量，不改任何选择器 —— 这是这套样式能一键换肤的前提"。新页面直接吃这套变量即可。
- **dockview-vue 多面板拖拽**：桌面软件不是 IDE，可拖拽面板是负担。
- **Tiptap 富文本**：现有剧本编辑用 textarea + Markdown 足够。
- **12 种语言**：中文一种。

---

## 4. 依赖决策：three 怎么进这个零构建项目

这是整个计划唯一的"硬技术抉择"，必须一次定死。

### 三个选项

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. importmap 内联** | `<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>` | 零工具 | **`script-src 'self'` 禁内联**，必须加 nonce 或 `'unsafe-inline'`。改 CSP 就是削弱现有安全基线 |
| **B. esbuild 一次性打包** | `npx esbuild entry.js --bundle --format=esm --outfile=renderer/vendor/stage.bundle.js` | 产物是单文件 ESM，`'self'` 直接加载；three 与自研代码一起打包；后续改代码重跑一条命令 | 引入一个 devDependency（esbuild 单 exe，约 10 MB） |
| **C. 手改 three 的相对路径** | 把 `examples/jsm` 里所有 `from 'three'` 改成 `from '../three.module.js'` | 零工具零依赖 | 一次性 sed 几百个文件；升级 three 就要重做；`three/examples/jsm` 内部互相 import 也是裸名，要全改 |

### 选定：B

理由：

1. **不改 CSP**。现有 `script-src 'self'` 是这套软件的安全基线，为一个新页面放宽它不值得。
2. **产物是静态文件**。打包一次，`renderer/vendor/stage.bundle.js` 就是普通本地文件，`npm start` 仍然只是 `electron .`，**没有构建步骤进入日常启动路径**。
3. **白模预演本来就要改 Toonflow 的代码**（替换 threejson、zod、renderVideo），既然要改，顺手用打包器收口是最省事的。
4. esbuild 是单文件可执行，`npm i -D esbuild` 一次装好，离线可用（npm registry 已配 `registry.npmmirror.com`）。

**esbuild 只在"改白模预演代码时"用。画布不需要它**（画布是纯 DOM/SVG，零依赖，直接 `<script type="module">`）。

打包命令写进 `package.json`：

```json
"scripts": {
  "build:stage": "esbuild core/stage/entry.js --bundle --format=esm --minify --outfile=renderer/vendor/stage.bundle.js"
}
```

### 第二个新增依赖：`mp4-muxer`

`three` 之外只有一个：**`mp4-muxer`**（`npm view mp4-muxer` → `5.2.2`，MIT，纯 JS 无原生二进制，约 30 KB）。用途见 §3.2 ③：把 `VideoEncoder` 吐出的 H.264 码流写成 MP4 容器。

它也是 **devDependency + 打进 bundle**，不进运行时依赖树。`core/stage/entry.js` 里 `import { Muxer, ArrayBufferTarget } from "mp4-muxer"`，esbuild 自动收进去，打包命令不用改。

### 依赖总账

| 包 | 版本 | 类型 | 为什么需要 | 打进 bundle |
|---|---|---|---|---|
| `esbuild` | 最新 | devDependency | 打包器（唯一不打包进去的） | — |
| `three` | `0.184.0` | devDependency | 白模预演的渲染引擎，版本与 Toonflow 锁一致 | ✅ |
| `mp4-muxer` | `5.2.2` | devDependency | VideoEncoder 的 H.264 码流 → MP4 容器 | ✅ |

**运行时依赖树仍然只有 `electron` + `electron-builder`。** 这三个都是 devDependency，产物是一个静态文件。

`package.json` 的 `files` 白名单要加 `renderer/vendor/**/*`（现在只列了 `renderer/**/*`，已覆盖，无需改）。

---

## 5. 文件清单

### 新增

```
core/canvas/model.js          画布数据层：投影 → 节点/边（复用 toonflow-local 的 readCanvas）
core/canvas/layout.js         自动布局（分层：project → chapter → shot → character）
core/canvas/overlay.js        canvas.json 读写（位置/便签/分组），含文件锁
core/canvas/validate.js       连线校验：拒自连 / 类型匹配 / 合法目标
core/canvas/actions.js        画布操作 → 项目写入（走已有 IPC 语义）
core/canvas/model.test.mjs    投影 + 校验 + 覆盖层合并的单测

core/stage/mannequin.js       从 director3dNode/mannequin.ts 搬（86 行，零改动）
core/stage/motion.js          从 motion.ts 搬（机位插值）
core/stage/scene.js           从 scene.ts 搬（替换 threejson → createPrimitive，zod → validateScene）
core/stage/animation.js       从 sceneAnimation.ts 搬
core/stage/primitive.js       自写：objType → THREE.BufferGeometry（替代 threejson）
core/stage/validate.js        自写：validateScene(doc) → {ok, errors[]}（替代 zod）
core/stage/previs.js          自写：镜头卡 ↔ 场景文档的双向映射（预填 + 回写）
core/stage/render.js          自写：逐帧渲染 + VideoEncoder 编码（替代 MediaRecorder）
core/stage/encode.js          自写：mp4-muxer 封装 / concat --mcp 降级 / 外部 ffmpeg 降级
core/stage/entry.js           esbuild 打包入口（把上面几个 + three 收成一个 bundle）
core/stage/motion.test.mjs    sampleMotion 的插值与缓动单测

renderer/canvas.html          画布窗口（独立 CSP，放行 manju:）
renderer/canvas.js            画布交互（SVG 渲染 + 拖拽 + 连线 + 框选 + 小地图）
renderer/canvas.css           画布专用样式（吃 style.css 的变量）
renderer/canvas.test.mjs      画布页面自证离线（静态读 html/js 原文，照 core/workspaces/page.test.mjs 范式）
renderer/stage.html           导演台窗口（独立 CSP，放行 manju: data: blob:）
renderer/stage.js             导演台 UI（人偶列表 + 机位面板 + 关键帧条 + 预览画布）
renderer/stage.css            导演台专用样式
renderer/stage.test.mjs       导演台页面自证离线（同上）
renderer/vendor/stage.bundle.js   esbuild 产物（three + core/stage/*）
renderer/vendor/three.LICENSE  three 的 MIT 许可（合规必需）

docs/plans/canvas-fusion.md   本文档
```

### 修改

| 文件 | 改什么 | 风险 |
|---|---|---|
| `core/workspaces/model.js:12` | `WORKSPACE_KINDS` 加 `'canvas'`、`'stage'`；`WORKSPACE_LABELS`（line 14，注意常量名不是 `WORKSPACE_TITLE`）加 `canvas: '项目画布'`、`stage: '白模预演台'`；`workspaceQuery` 放行 | 低（纯白名单扩展） |
| `main.js` | 新增 `handle('canvas:load'/'canvas:save'/'canvas:act')` 与 `handle('stage:load'/'stage:save'/'stage:renderFrames'/'stage:encode')`；`openWorkspaceWindow` 加 `PAGE_OF_KIND` 分派（line 246）；`STAGE_OF_CHANNEL` 加 `stage:encode → 'images'` 一项 | 中（`STAGE_OF_CHANNEL` 的阶段名必须是 `task-center.js` STAGES 的 11 个 id 之一，`auto-record.test.mjs` 会验；白模出帧映射 `images`，**不能新增阶段**） |
| `preload.mjs` | 加 `canvas: (id, opts) => call('canvas:load', ...)` 等 6 个透传 | 低（纯追加） |
| `renderer/app.js` | `#agent-more-menu` 里加两个入口按钮的点击绑定（`#btn-open-canvas`、`#btn-open-stage`）；line 8503 附近的 `for (const [sel, kind] of [...])` 数组加两项 | 低（app.js 里 `openWorkspaceWindow` 在 line 9643） |
| `renderer/index.html` | 在 `#agent-more-menu`（line 98-102）里、`#btn-open-concat-workspace` 之后加两个按钮的 DOM，与现有两个工作区按钮并列 | 低 |
| `renderer/style.css` | 追加左栏（章节树）与右栏（Agent）的三栏布局；**只加新选择器，不改现有变量** | 中（116 KB 单文件，改错会波及全站） |
| `core/store.js:1757` 起的 `createProject` | `shots[]` 的镜头卡加可选字段 `stage`（初始 `null`）；`PROJECT_SUBDIRS` 不变 | 中（项目 schema 变更，需兼容旧项目：读的时候 `shot.stage ?? null`） |
| `package.json` | 加 `build:stage` 脚本 + devDependency `esbuild`、`three`、`mp4-muxer` | 低 |

---

## 6. 分阶段任务

### P0 · 窗口与数据通路打通（1 天）

**目标：能开出一个空画布窗口，里面画出项目结构，只读。**

- **Task 0.1** 扩展工作区白名单
  - Files: `core/workspaces/model.js`、`core/workspaces/model.test.mjs`
  - Step: `WORKSPACE_KINDS` 加 `'canvas'`、`'stage'`；`WORKSPACE_LABELS` 加 `canvas: '项目画布'`、`stage: '白模预演台'`（**常量名是 `WORKSPACE_LABELS`，line 14，不是 `WORKSPACE_TITLE`**）
  - Run: `node --check core/workspaces/model.js && node --test`
  - Expected: `core/workspaces/model.test.mjs` 有 **3 个断言会红，必须同步改**：
    - `[1]`（line 13-15）`assert.deepEqual([...WORKSPACE_KINDS], ['toonflow','concat'])` → 改成 `['toonflow','concat','canvas','stage']`
    - `[3]`（line 30-35）`assert.deepEqual(r.available, ['toonflow','concat'])` → 同上四项
    - `[4]`（line 37-41）标题断言 → 补 `canvas`/`stage` 两个中文名
  - 其余 `[2][5][6][7][8]` 不应受影响；`core/flow/bridge.test.mjs` 的 `FLOW_ACTIONS.length === 38` 也不应受影响（本方案不碰 `bridge.js`）

- **Task 0.2** 画布数据层
  - Files: 新增 `core/canvas/model.js`
  - Step: `loadCanvas(project, overlay)` → 调 `toonflow-local.js` 的 `readCanvas(project, {limit: 100000})` 拿全量节点边，合并 `canvas.json` 的位置覆盖，返回 `{nodes, edges, viewport}`
  - Run: `node --test core/canvas/model.test.mjs`
  - Expected: 给定一个 3 章 / 12 镜 / 4 角色的 fixture，输出 1+3+12+4 = 20 个节点、3+12+12 = 27 条边

- **Task 0.3** 自动布局
  - Files: 新增 `core/canvas/layout.js`
  - Step: 四层分层布局，`project` 在最左，`chapter` 第二列，`shot` 第三列，`character` 最右；同列垂直均分；已被 `pinned` 的节点不参与布局
  - Run: 同上
  - Expected: 无重叠（两两 AABB 不相交），且 `pinned` 节点坐标不变

- **Task 0.4** 画布窗口骨架
  - Files: 新增 `renderer/canvas.html`、`renderer/canvas.js`、`renderer/canvas.css`、`renderer/canvas.test.mjs`；改 `main.js`（`handle('canvas:load')` + `PAGE_OF_KIND` 分派）、`preload.mjs`
  - Step: html 里自己写 CSP：`default-src 'self'; img-src 'self' manju: data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self';`；`canvas.js` 只做「拿数据 → 画矩形 + 连线 → 支持平移缩放」
  - Run: 主界面点「画布」→ 弹出 1180×820 窗口 → 看到 20 个节点 27 条线
  - Expected: 滚轮缩放、空白处拖动平移；窗口再点一次是 restore+focus（`reused:true`）；**且 `node --test renderer/canvas.test.mjs` 绿**（见 Task 0.5）

- **Task 0.5** 画布页面自证离线（照 `core/workspaces/page.test.mjs` 的范式）
  - Files: 新增 `renderer/canvas.test.mjs`
  - 为什么必须有：`page.test.mjs` 已经确立了「新页面必须自证离线」这个范式——它不跑浏览器，只静态读 `renderer/workspace.html` 与 `renderer/workspace.js` 的原文做断言。画布页面如果不照做，「零网络零余额」就只是一句口号，将来谁往里塞一个 `fetch()` 也没人发现。
  - Step: 静态读 `renderer/canvas.html` + `renderer/canvas.js` 原文，断言：
    - html 有 `<meta http-equiv="Content-Security-Policy"` 且含 `script-src 'self'`
    - html 不出现 `http://` / `https://`（除 CSP 里的 `manju:` 之外不得有任何外链）
    - js 不出现 `fetch(` / `XMLHttpRequest` / `new WebSocket` / `import(` 动态导入
    - js 必须只用 `window.manju` 这一个出口（`const api = window.manju`）
    - js 必须 `from '../core/canvas/model.js'` 之类只在本地 import
  - Run: `node --test renderer/canvas.test.mjs`
  - Expected: 全绿；故意加一行 `fetch('http://x')` 能让它红（先手动验一次再删掉，证明测试真的有效）

### P1 · 画布可编辑（3 天）

- **Task 1.1** 节点拖动 + 覆盖层持久化
  - Files: `renderer/canvas.js`、`core/canvas/overlay.js`、`main.js`（`handle('canvas:save')`）
  - Step: pointerdown 时 `event.target.closest('.nodrag')` 命中则跳过；拖动结束 debounce 400ms 写 `canvas.json`
  - Run: 拖 3 个节点 → 关窗口 → 重开 → 位置还在
  - Expected: `canvas.json` 里出现 3 条 `nodes` 记录；`project.json` 的 `updatedAt` **没有**变化（证明没碰业务数据）

- **Task 1.2** 连线 + 校验
  - Files: `core/canvas/validate.js`、`renderer/canvas.js`
  - Step: 从 shot 节点右侧 handle 拖出 → 悬停 character 节点高亮 → 松手调 `validate.js` 三步校验（拒自连 / `casts` 边只允许 shot→character / 目标必须存在）
  - Run: 故意把 shot 连到 chapter → 应被拒并提示「镜头只能连角色」
  - Expected: 合法连线写入项目（走 `flow:setShotRef` 同款语义）；非法连线只弹提示，不写任何文件

- **Task 1.3** 框选 + 小地图 + 右键菜单
  - Files: `renderer/canvas.js`
  - Step: 空白处拖出矩形 → AABB 相交选中；小地图复用同一份 nodes 数据画缩略；右键菜单「跳到这一镜 / 折叠 / 加便签」
  - Run: 框选 5 个节点 → 一起拖动 → 位置都更新
  - Expected: 小地图上的视口框跟随平移缩放实时变化

- **Task 1.4** 便签与分组
  - Files: `core/canvas/overlay.js`、`renderer/canvas.js`
  - Step: 便签是 `note:` 节点，可编辑文本、四色（沿用 `--ok/--warn/--err/--accent`）；分组是 `group:` 矩形，成员跟着一起拖
  - Run: 加 2 张便签、1 个分组 → 重开窗口还在
  - Expected: 删便签/分组只改 `canvas.json`；镜头/章节/角色节点**右键菜单里没有删除项**

### P2 · 白模预演（5 天）

- **Task 2.1** 依赖收口
  - Files: `package.json`
  - Step: `& npm.cmd i -D esbuild three@0.184.0 mp4-muxer`（注意：本机 `npm.ps1` 被执行策略禁掉，必须走 `npm.cmd`）
  - Run: `& npm.cmd run build:stage`
  - Expected: 生成 `renderer/vendor/stage.bundle.js`，大小约 700 KB–1 MB（three 全量 min 约 600 KB + mp4-muxer 30 KB）

- **Task 2.2** 算法层搬迁
  - Files: 新增 `core/stage/mannequin.js`、`core/stage/motion.js`、`core/stage/scene.js`、`core/stage/animation.js`
  - Step: 从 `<Toonflow>/packages/nodes/director3dNode/src/` 逐个搬，`.ts` → `.js`（去掉类型标注），`import` 路径改本地；`mannequin.js` 与 `motion.js` **逻辑零改动**
  - Run: `node --test core/stage/motion.test.mjs`
  - Expected: `sampleMotion` 在 `cut` 缓动下时间未到返回上一帧、到点直接跳；`smooth` 缓动下 `t=0.5` 得到 `progress=0.5`、`t=0.25` 得到 `0.15625`（`p*p*(3-2p)`）

- **Task 2.3** 替换 threejson 与 zod
  - Files: 新增 `core/stage/primitive.js`、`core/stage/validate.js`；改 `core/stage/scene.js`
  - Step: `createPrimitive(objType, geometry)` 用 switch 覆盖 9 种几何体；`validateScene(doc)` 覆盖 §3.2 列的 6 条硬规则，错误信息中文
  - Run: 喂一个 `segments: 100` 的场景 → 应报「分段数必须在 1 到 64 之间」
  - Expected: 不再有任何 `import ... from "threejson"` 或 `from "zod"`

- **Task 2.4** 导演台 UI
  - Files: 新增 `renderer/stage.html`、`renderer/stage.js`、`renderer/stage.css`
  - Step: 左侧人偶列表（可加多个、可隐藏部位）；中间 `<canvas>` 渲染；右侧机位面板（fov / 位置 / 朝向 / 光照 azimuth+elevation）；底部关键帧条（可拖动排序、点击回看、删除）
  - 操作约定照抄 Toonflow readme：鼠标调朝向、**WASD 移动、空格上升、Shift 下降、滚轮调焦**；右键记录取景或加关键帧；左键 / Esc 退出取景
  - Run: 加 2 个人偶 → 摆姿势 → 记 3 个关键帧 → 播放预览
  - Expected: 预览播放时相机按 `sampleMotion` 插值移动，人偶关节按 `AnimationMixer` 动

- **Task 2.5** 出帧与合成
  - Files: 新增 `core/stage/render.js`、`core/stage/encode.js`；改 `main.js`（`handle('stage:renderFrames')` / `handle('stage:encode')`）
  - Step: `renderFrames` 在离屏 canvas 逐帧渲染（渲染尺寸 `round(960*min(1,aspect)/2)*2` × `round(960/max(1,aspect)/2)*2`，与 Toonflow 一致），每帧喂给 `VideoEncoder`（`avc1.42001f`，`latencyMode:'quality'`），`mp4-muxer` 边编边封装；`encode` 只负责把 muxer 的最终 `ArrayBuffer` 写盘。**不落 PNG 中间文件**
  - 降级：`VideoEncoder.isConfigSupported()` 返回 `false` → 走 `core/concat/engine.js` 的 `concat --mcp` 六步（`projectCreate`→`mediaImport`→`editApply`→`timelineRead`→`exportRun`→`exportWait`）；再不行 → 设置里的外部 ffmpeg 路径；最后 → 原版 `MediaRecorder`
  - Run: 3 秒 30fps → mp4；然后最小化窗口再跑一次
  - Expected: mp4 时长 3.0±0.1 秒；**两次都成功**（第二次证明不依赖窗口可见）；toast 显示「已用 WebCodecs 逐帧编码（0.8 秒）」

- **Task 2.5b** 编码器探测（提前到 Task 2.1 同一天做）
  - Files: 临时页面 `renderer/_probe_encoder.html`（验完即删）
  - Step: 在 Electron 33 里跑 `await VideoEncoder.isConfigSupported({codec:'avc1.42001f', width:960, height:540, bitrate:2_000_000, framerate:30})`，把结果打到 console
  - Run: `npm start` → 打开这个页面 → 看 console
  - Expected: `supported: true`。若 `false`，直接把默认方案改成 `concat --mcp`，不要等到 Task 2.5 才发现

- **Task 2.6** 与镜头卡对接
  - Files: 新增 `core/stage/previs.js`；改 `core/store.js`（`shots[]` 加 `stage` 字段）、`renderer/app.js`（镜头卡加「预演」按钮）
  - Step: 打开某镜的导演台时，按 `shotSize` 预填机位距离（特写 2m / 中景 5m / 全景 12m）、按 `cameraMove` 预填 `cameraFrames` 起止；导出关键帧写进 `image.versions` 并标 `source:'previs'`
  - Run: 挑一镜 → 开预演 → 出关键帧 → 回到「图片」tab 看到这张图出现在版本列表里
  - Expected: 新版本 `source` 为 `previs`，与出图产物并列，不覆盖已有版本

### P3 · UI 三栏改造（3 天）

- **Task 3.1** 左栏章节树
  - Files: `renderer/index.html`、`renderer/app.js`、`renderer/style.css`
  - Step: 把现在「章节」tab 里的树抽成常驻左栏（220px，可收起）；点章节 → 中栏切到对应内容；点镜头 → 中栏切到该镜的剧本卡
  - Run: 在「图片」tab 时点左栏另一个章节 → 中栏直接跳到那一章的图片
  - Expected: 8 个 tab 的内容都随左栏选中项变化；`state.currentChapter` 与左栏高亮同步

- **Task 3.2** 右栏 Agent 常驻
  - Files: `renderer/index.html`、`renderer/app.js`、`renderer/style.css`
  - Step: 把现有 chat 从弹层挪到右栏（320px，可收起）；保留现有 `bindAgentEvents()` 全部行为
  - Run: 右栏发一句话 → Agent 正常回（现有 `core/agent/index.js` 链路不动）
  - Expected: 收起后中栏自适应变宽；刷新后收起状态记住（存 `config.ui.agentCollapsed`）

- **Task 3.3** 设置分类化
  - Files: `renderer/index.html`、`renderer/app.js`、`renderer/style.css`
  - Step: 现有长抽屉拆成 9 个分类（通用/账号通道/文本模型/媒体模型/MCP/个性化/网络/开发者/关于）；`collectSettingsPatch()` **一行不改**，只换容器
  - Run: 在「文本模型」分类改 key → 保存 → 重开设置看到新值
  - Expected: `config.json` 写入结果与改造前逐字段一致（用改造前的 `config.json` 做 diff）

### P4 · 打磨（2 天，可选）

- 画布：自动布局按钮、导出画布为 PNG、`Ctrl+F` 搜索节点
- 导演台：多机位、光照预设（沿用 `lightDirection.vue` 的 azimuth/elevation 模型）
- 主界面：`Ctrl+K` 命令面板

---

## 7. 验收标准

按 `docs/plans/builtin-workspaces.md` 的既有格式，逐条可验：

1. **零新增运行时依赖**：`node_modules` 顶层新增目录只有 `esbuild` / `three` / `mp4-muxer` 三个 devDependency，且都被 esbuild 打进 `renderer/vendor/stage.bundle.js`；`npm start` 仍然只是 `electron .`，启动路径无构建步骤。
2. **零网络**：画布与导演台全程不发任何外部请求（用 `webRequest` 日志验，或断网跑一遍）。
3. **零模型**：不开预演、不出帧时，不调用任何模型接口。
4. **业务数据单一来源**：`canvas.json` 删掉后，项目仍完全正常（画布只是重新自动布局）。
5. **画布不删业务数据**：画布右键菜单里对 `shot:`/`chapter:`/`character:` 节点**没有删除项**。
6. **白模预演导出不依赖窗口可见**：最小化窗口，3 秒动画照样出 mp4（WebCodecs 路径；若降级到 MediaRecorder，此条不适用，但 toast 必须说清）。
7. **旧项目兼容**：打开一个改造前的项目，`shot.stage` 为 `undefined` 时一切正常，不报错。
8. **语法与单测全绿**：
   ```
   node --check main.js
   node --check preload.mjs
   node --check renderer/app.js
   node --check renderer/canvas.js
   node --check renderer/stage.js
   node --check core/canvas/model.js
   node --check core/stage/scene.js
   node --test
   ```
9. **深色主题不破**：`style.css` 只追加新选择器，`:root[data-theme="dark"]` 块内不新增规则（沿用「只覆盖变量」的既有约定）。

---

## 8. 风险与回滚

| # | 风险 | 概率 | 影响 | 处置 |
|---|---|---|---|---|
| 1 | `STAGE_OF_CHANNEL` / `bridge.test.mjs` 钉死数量，加通道导致测试红 | 高 | 中 | 先看测试断言的是什么。若是 `Object.keys(STAGE_OF_CHANNEL).length`，加通道时同步改数字；若是 `FLOW_ACTIONS.length === 38`，**不要动 `bridge.js`**，新通道走独立 `handle()`（`toonflow-local.js` 就是这么做的） |
| 2 | `app.js` 590 KB 单文件，改三栏布局时改错波及全站 | 高 | 高 | 三栏改造**只加包裹层，不改现有 `renderXxx()` 内部**。先加 `#layout-left/#layout-main/#layout-right` 三个空 div 和对应 CSS，确认 8 个 tab 全都正常，再把章节树和 chat 分别搬进去。每搬一个跑一遍 `scripts/smoke.mjs`（16 项自检） |
| 3 | three 0.184 与 Electron 33（Chromium 130）的 WebGL2 兼容 | 低 | 高 | 开工前先写一个 20 行 demo 页面，在 Electron 33 里渲染一个立方体。不通就降 three 版本（0.170 附近）再试。**这一步放在 Task 2.1 之前做** |
| 4 | WebCodecs `VideoEncoder` 在 Electron 33 里不支持 `avc1.42001f` | 中 | 高 | **提前到 Task 2.1 当天验证**（Task 2.5b 的探测页面）。不支持就默认走 `concat --mcp`（`core/concat/engine.js` 已封装好六步调用），不阻塞进度。三级降级链见 §3.2 ③ |
| 5 | 白模预演的 40 次模型调用 / 10 分钟超时限制 | 低 | 低 | 漫剧工坊的 Agent 是另一套（`core/agent/index.js`），不继承 Toonflow 的节点内工具循环。**本轮不做"AI 生成场景"**，只做手动摆人偶 + 机位。要 AI 生成留给 P4 |
| 6 | 项目 schema 加字段导致旧项目读取失败 | 中 | 高 | 只加**可选**字段 `stage`，读时 `shot.stage ?? null`；`schema` 版本号**不升**（3 → 3），因为这是纯增量且向后兼容 |
| 7 | `canvas.json` 并发写（两个窗口同时改） | 低 | 中 | 窗口按 kind 单例复用，本来就不会有两个画布窗口。但仍加文件锁：写前 `fs.open(path, 'wx')` 抢 `.lock`，失败则 200ms 重试 3 次 |
| 8 | 加 `'canvas'`/`'stage'` 后 `core/workspaces/model.test.mjs` 的 3 个断言变红 | **必然** | 低 | 这不是意外，是设计如此——测试在保护「白名单不能被偷偷改」。Task 0.1 里同步改 `[1]`（`[...WORKSPACE_KINDS]`）、`[3]`（`r.available`）、`[4]`（标题）三处断言即可。**不要为了让测试变绿而删测试** |
| 9 | 加 kind 后新窗口都去加载 `workspace.html` | **必然**（不改就错） | 高 | `openWorkspaceWindow` 的 `loadFile` 是硬编码的（`main.js:246`）。必须加 `PAGE_OF_KIND` 分派，见 §2.2 |

**回滚**：全部新增文件在 `core/canvas/`、`core/stage/`、`renderer/canvas.*`、`renderer/stage.*`、`renderer/vendor/`，删掉即回到改造前。修改的文件只有 8 个（§5 表格），每个都是小改动，`git diff` 可逐条审。

**还原点**：开工前已整盘备份到 `<备份根>/20261127-precanvas`（17,917 文件 / 11,096 MB，排除 `node_modules` 等可重建目录）。还原方式：关掉漫剧工坊，把备份目录内容拷回 `<项目根>`。备份时 `canvas-fusion.md` 的 sha256 前 16 位是 `9fb9746d96877de1`。

---

## 9. 工期

| 阶段 | 内容 | 工期 | 累计 |
|---|---|---|---|
| P0 | 窗口 + 数据通路 + 只读画布 | 1 天 | 1 |
| P1 | 画布可编辑（拖动/连线/框选/便签） | 3 天 | 4 |
| P2 | 白模预演（搬算法 + 导演台 + 出帧合成 + 接镜头卡） | 5 天 | 9 |
| P3 | UI 三栏改造 | 3 天 | 12 |
| P4 | 打磨（可选） | 2 天 | 14 |

**关键路径是 P2**，因为它是唯一有未知数的一段（three 在 Electron 33 的 WebGL2、WebCodecs 的 H.264 编码支持）。**建议 P2 的第 1 天先做这两个验证（Task 2.1 + Task 2.5b），不通就当天换方案，不要拖到第 4 天才发现。**

**最小可用切片**（如果只想先看到效果）：P0 + Task 2.1/2.2/2.4，约 4 天，能得到「只读画布 + 能摆人偶定机位但不能出视频的导演台」。

---

## 10. 明确不做的事（写下来防止后期反复）

1. **不搬 Vue**。任何"要不我们还是引 Vue 吧"的提议，先回答：这一页能不能用 600 行原生 JS 做完？
2. **不搬 `trumanMap`**。19 MB 里 1,182 KB 是 `characterAnimationData.json`，剩下大部分是 `master*` 资产数据（`masterArchitecture` 459 文件、`masterNature` 243、`masterObjects` 171、`masterTransport` 197）与地形/天气/人群系统。要角色动画库就单独抽 JSON，不要整个包。
3. **不做 UMD 插件体系**。`window.toonflowNodeHost` 那套契约需要宿主先提供 `vue / vueFlow / elementPlus / three / modelIcons / ai` 六样，其中 vue 和 vueFlow 与本项目的技术栈根本冲突。
4. **不改 `index.html` 的 CSP**。新页面自己定 CSP，老页面一个字节不动。
5. **不把画布当数据编辑主力**。画布是"看结构 + 调位置 + 建关系"，删数据仍在主界面做。
6. **不在画布上做 AI 生成**。`director3dNode` 那套"每轮复制草稿 + 私有 `readDocument`/`editDocument` 工具 + 最多 40 次模型调用"的循环，是它作为独立节点插件的设计。漫剧工坊已有自己的 Agent（`core/agent/`），要接也是接到那里，不是在画布里再造一套。

---

## 附：三个可以直接抄的 Toonflow 约定

这三条是"踩过坑才写下来"的东西，抄过来等于白得：

1. **`class="nopan nowheel nodrag"`** —— 节点内任何可滚动或可输入的容器必须挂这三个 class，否则节点内滚动会触发画布拖拽。原生实现里等价于：pointerdown 时 `if (event.target.closest('.nodrag')) return`。
2. **连线校验三步顺序** —— 拒自连 → handle 类型匹配（`*` 通配） → 目标合法性。顺序不能换，换了错误提示就会说错原因。
3. **画布串行化** —— 如果将来做异步画布操作队列，关键行是 `queue = result.catch(() => {})`，**不是** `queue = result`。后者一次失败会让后续全部 reject。
