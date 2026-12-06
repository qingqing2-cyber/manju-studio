---
name: doubao-canvas
description: 用豆包桌面版「工作区画布」出图/出视频，账号池驱动（自动挑有额度的号、用完换号）、支持本地立绘当参考图保持角色一致。当需要批量出分镜图、按角色立绘锁人物、或对话页出图/出视频被拒时使用。关键词：豆包画布、canvas 出图、canvas 出视频、ref_images、角色一致性、分镜出图、Seedream、Seedance、批量出图、豆包账号池。
---

# 豆包工作区画布（账号池 + 纯 HTTP 出图/出视频）

豆包桌面版有两条创作通道。**工作区画布是首选**：纯 HTTP 接口，不点按钮、不触发人机验证、参考图真生效、20–30 秒出图 / 90–120 秒出视频。

| 通道 | 入口 | 参考图 | 视频 | 状态 |
| --- | --- | --- | --- | --- |
| **工作区画布**（本 skill） | `chrome://doubao-chat/chat/<convId>` | ✓ `ref_images` 真生效 | ✓ 画布工具栏「视频生成」 | 推荐 |
| 对话页 | `chrome://doubao-chat/chat` 输入框 | 上传入口常挂不出来 | ✗ **只回提示词，永不出片** | 兜底（仅出图） |

**对话页出视频是死路**：不管怎么问，助手只会回「你可以直接复制这个提示词，在豆包的视频生成入口提交生成」。视频必须走画布工具栏。

## 一、先跑这三条（排障顺序，别跳）

```bash
cd <仓库根>

# 1) 看哪些号真的能用（走 passport 接口，不信本地 loggedIn 字段）
node scripts/doubao-login.mjs

# 2) 有号过期就重登（会开窗口等你扫码，登录成功自动落库）
node scripts/doubao-login.mjs q10
node scripts/doubao-login.mjs --dead      # 只处理已过期的

# 3) 出图（不写 --account 就自动挑有额度的号）
node scripts/canvas-gen.mjs gen --prompt "anime illustration, 1boy, ..." --ratio 9:16 --out a.png
```

**登录态会集体过期**：豆包服务端会踢掉旧会话。症状是接口回 `{"code":710012000,"msg":"用户不合法"}`，而**页面上可能根本不显示「登录」按钮**——所以只认接口，不认页面。只能人工扫码重登一次，`captureSession()` 会把新会话存回账号池。

## 二、账号池（`core/doubao-canvas-pool.js`）

```js
import * as pool from '../core/doubao-canvas-pool.js'

await pool.poolView()                          // [{idx,id,label,port,loggedIn,state,remaining,usable}]
await pool.pickBestAccount({exclude:['db-x']}) // 已登录 + 有额度，按 remaining 降序
await pool.ensureAccount({id:'db-b276c1'})     // → {id, port}；没写 id 就自动挑
await pool.ensureCanvas(port)                  // → {workspaceId, conversationId, execUrl, docUrl, version, items}
await pool.generate({prompt, refs, ratio, outPath})
await pool.generateRotating({prompt, ratio, maxTry:5})   // 失败自动换号
await pool.uploadLocalImage(port, 'D:/a/CH01-full-v17.png')  // → {uri,width,height,format}
await pool.probeAccount(port)                  // → {ok,code,msg} 权威可用性判据
```

### `probeAccount` 的响应码就是判据

| code | 含义 | 处理 |
| --- | --- | --- |
| `0` / `11902` / `11907` | 号可用 | 继续（11902 只是这个会话还没画布，`doc/create` 建一个） |
| `710012000` | 用户不合法（cookie 已失效） | 必须人工重登 |
| `11901` | user/conversation identity are required | 会话 id 不对 |
| `11907` | cannot be created in this conversation | 这类会话（主对话）不许建画布，换个会话 |

`userdata/doubao-accounts.json` 里的 `loggedIn:true` **不可信**（cookie 失效时它照样 true）。

### 换号规则

`generateRotating` 按错误分类处理：
- `/额度|quota|limit|次数|用完|exhaust/` → `markExhausted(id, msg, 30)` 冷却 30 分钟
- `/未登录|用户不合法|login/` → `updateAccount(id, {loggedIn:false})`
- 其他 → `markFail`，连错 5 次换号

## 三、画布协议（纯 HTTP，无需任何签名）

### 取画布

```
POST https://www.doubao.com/creativity/canvas_workspace/doc/get?version_code=20800&aid=582478&device_platform=web&doubao_device_platform=desktop&pc_version=2.37.16
body: {"req":{"conversation_id":"<convId>"}}
```

**只要 `conversation_id`**，不需要 `canvas_workspace_id`、不需要 msToken/a_bogus、不依赖页面以前发过 doc/get。这就是「换个账号/新开窗口就打不通」的真正解法。

### 建画布（不需要点 UI）

```
POST .../canvas_workspace/doc/create
body: {"req":{"conversation_id":"0","title":"新画布","initial_assets":[],"create_new_conversation":true}}
→ {"code":0,"data":{"snapshot":{"canvas_workspace_id":"cws_xxx","version":"1",...},
                    "conversation_id":"38456722360377090"}}
```

**`conversation_id` 传 `"0"` + `create_new_conversation:true`** 会连新会话一起建出来，返回里带
`conversation_id` —— 这是给「还没有画布工作区」的号开画布的正确姿势（实测 14 个号里 13 个都能建成功）。
传真实会话 id 反而会报 `11901`（会话 id 不对）或 `11907`（这类会话不许建画布，如主对话）。

不需要 `conversation_init_ext`（那是「本地电脑/云电脑」的 agent 运行参数，画布用不上）。

### 出图

```
POST .../canvas_workspace/tool/exec          （就是 doc/get 的 URL 换路径）
body: {"req":{
  "canvas_workspace_id":"cws_xxx",
  "biding_item":{"id":"<新id>","type":101,"title":"图片",
    "transform":{"x":0,"y":0,"width":2048,"height":2048,"rotation":0,"z_index":60},
    "status":1,"version":1,"created_by":2,"ext":{},
    "asset":{"asset_key":"","type":1,"ext":{},"status":0,"image_info":{}}},
  "execute_request":{
    "request_id":"canvas-image:<itemId>:<uuid>",
    "operation":{"canvas_type":10,"generate_type":1,"use_model":"Seedream 5.0 Flash",
      "prompt":"<英文 tag>",
      "ref_images":[{"uri":"tos-cn-i-a9rns2rl98/xxx.png","width":768,"height":1344,"format":"png"}],
      "attachments":[],
      "image_param":{"ratio":"9:16"}},
    "canvas_context":{"conversation_id":"<convId>","trigger_scene":"infinite_canvas_image_generator"}},
  "callback_args":"<uuid>","workspace_version":"<version>"}}
→ {"code":0,"data":{"item_id":"gmw...","version":"7"}}
```

轮询 `doc/get`（带 `item_ids:[itemId]`）直到 `asset.asset_key` 变成 `rc_gen_image/<hash>.jpeg`；无水印图在 `asset.image_info.image_preview.url`（`cgen_wm0`）。

### 出视频

与出图**只差三处**，其余（`biding_item` 结构、`callback_args`、`workspace_version`）完全一样：

| 字段 | 出图 | 出视频 |
| --- | --- | --- |
| `operation.canvas_type` | `10` | **`50`** |
| `operation.use_model` | `Seedream 5.0 Flash` | **`seedance_v2.0_mini`** |
| 参数 | `image_param:{ratio}` | **`video_param:{duration, ratio}`** |
| `trigger_scene` | `infinite_canvas_image_generator` | **`infinite_canvas_video_generator`** |
| `biding_item.type` | `101` | **`102`** |
| `biding_item.asset` | `{type:1, image_info:{}}` | **`{type:2, video_info:{}}`** |

```
body: {"req":{
  "canvas_workspace_id":"cws_xxx",
  "biding_item":{"id":"<新id>","type":102,"title":"视频",
    "transform":{"x":6000,"y":17000,"width":2048,"height":2048,"rotation":0,"z_index":70},
    "status":1,"version":1,"created_by":2,"ext":{},
    "asset":{"asset_key":"","asset_short_url":"","type":2,"ext":{},"status":0,"video_info":{}}},
  "execute_request":{
    "request_id":"canvas-video:<itemId>:<uuid>",
    "operation":{"canvas_type":50,"generate_type":1,"prompt":"<中文或英文都行>",
      "use_model":"seedance_v2.0_mini","video_param":{"duration":5,"ratio":"9:16"}},
    "canvas_context":{"conversation_id":"<convId>","trigger_scene":"infinite_canvas_video_generator"}},
  "callback_args":"<uuid>","workspace_version":"<version>"}}
```

**完成判据与出图完全不同**：`asset.asset_key` 全程都是 `task:canvas-video:<itemId>:<uuid>` 占位，永远不变。
- 成功：`asset.video_info.download_url` 出现（约 90–120 秒）。宽高在 `JSON.parse(video_info.video_model).video_list.video_1.{vwidth,vheight}`，时长在 `.video_duration`，封面 `video_info.poster_url`。
- 失败：`asset.gen_task_info.code = 3`、`message = "生成失败，请重试"`（约 9–12 秒就回）——**这就是「这个号没有视频额度」**，不是 bug。跨天不重置，只能换号。

### 节点类型

| type | 含义 |
| --- | --- |
| `1` | 用户上传素材 |
| `101` | 画布生成的图（`asset_key` 含 `rc_gen_image`） |
| `102` | 视频任务（`asset_key` = `task:canvas-video:...`，成功时 `video_info.download_url` 有值） |

`listAssets(items, {generated:true})` 只返回 101；不传则只返回 1。

## 四、参考图：本地立绘怎么进去

画布只认 `asset_key`（`tos-cn-i-a9rns2rl98/<hash>.png`）。本地文件必须先上传拿 uri。

```js
const up = await pool.uploadLocalImage(port, '<userdata>/projects/<项目id>/characters/CH01-full-v17.png')
// → {uri:'tos-cn-i-a9rns2rl98/d220...a5.png', width, height, format}
await pool.generate({prompt:'...', refs:[up], ratio:'9:16'})
```

`canvas.uploadCanvasAsset(port, 绝对路径)` 的实现要点（这三条是踩出来的）：

1. **拖拽落点必须是画布中央**（`.react-flow__pane` / `.canvasSurface-ODi9f6` 的矩形中心）。写死 `x:1500` 会落到 1186 宽窗口外面，文件只进右侧「最近文件」，画布 items 里不出现节点。
2. **页面内 fetch/XHR 钩子抓不到上传请求**（由渲染进程 native/worker 发起）——只有 CDP `Network.enable` + `Network.requestWillBeSent` 能拿到请求体。
3. **上传后画布 items 里永远不新增 type:1 节点**，所以不能靠 `readCanvas` 找新素材。uri 要从请求体里挖：
   - `POST /top/v1?Action=CommitImageUpload` 的 body 是 `{"SessionKey":"<base64>"}`，base64 解码后是 JSON，里面有 `"StoreUris":"tos-cn-i-a9rns2rl98/<hash>.png"`
   - `/alice/resource/register`、`/alice/message/get_file_url` 的 body 直接含 uri

`scripts/canvas-gen.mjs` 的 `refOf()` 已经封装好：先按文件名匹配画布已有素材（`CH01-full-v17` 对 `title`），没有就上传。

## 五、分镜出图（项目里）

```bash
node scripts/canvas-gen.mjs shot  --project _eval_006 --shot C01-S17
node scripts/canvas-gen.mjs shot  --project _eval_006 --shot C01-S75 --prev   # 带上上一镜当场景参考
node scripts/canvas-gen.mjs shot  --project _eval_006 --shot C01-S17 --dry    # 只打 prompt，不连画布

# 批量（一镜一路串行，失败的跳过继续，最后统一汇报）
node scripts/canvas-gen.mjs shots --project _eval_006 --shot C01-S17 --shot C01-S18
node scripts/canvas-gen.mjs shots --project _eval_006 --from C01-S17 --to C01-S22
node scripts/canvas-gen.mjs shots --project _eval_006 --from C01-S17 --to C01-S140 --only-missing
```

- `--dry` 不读画布、不上传参考图、不要账号：**没登录也能改文案**（改 `visualEn` 时先用它看 prompt）。
- `--only-missing` 只出还没有任何版本的镜头（续跑断点用）。
- **默认只保留最新一张**：每次出图把 `shot.image.versions` 覆盖成只剩这一版（符合「有多版图片的只保留最新的一张」）；要留历史加 `--keep-old`。
- **近景/特写存 1:1**：`ratio==='1:1'` 时按出图实际尺寸（2048×2048）保存，不再被裁成项目竖幅；其余按项目画幅（如 1536×2688）。
- 自动从 `project.json` 取 `shot.visualEn`、`refCharacters` 的当前立绘、`shot.shotSize`、`p.shotStyle`
- **比例由景别决定**：`近景/特写/大特写` → `1:1`，其余 → `9:16`（不用手写 `--ratio`）
- 自动拼 `exact face of <名字>: <faceEn>` + 性别锚（`1boy` → `male, teenage boy, pronounced Adam's apple, masculine jawline`）
- 近景/特写不拼 `body frame of`（`slim build, long slender limbs` 会诱导画全身）
- 落 `promo/audit/canvas-<shotId>-raw.png`（原图）→ ffmpeg 裁中竖条归一项目画幅 → `images/<shotId>-v<n>.png` → 写回 `image.versions` / `image.current`

## 五之二、登录向导（账号全过期时唯一出路）

```bash
node scripts/doubao-login.mjs                # 体检表：号/端口/进程/接口/额度 + 「可用：…」
node scripts/doubao-login.mjs q13            # 开该号窗口，自动点「登录」并把二维码截到 userdata/doubao-login-qr-q13.png
node scripts/doubao-login.mjs --dead         # 只处理已过期的（逐号开窗等你扫码）
node scripts/doubao-login.mjs q13 --timeout 1800
```

- 二维码是**独立 target**（`doubao://doubao-login/login?...`），主聊天页截图里那个遮罩是空的，必须切 target 截。
- 扫码/手机号登录完成后**停在首页即可**，向导每 5 秒探一次，`probeAccount` 一通过就 `captureSession` + `readQuota` 落库。
- `captureSession` 有保护：新抓的 cookie 里没有 `sessionid/sid_tt/sid_guard/sid_guard` 时不会覆盖账号池里原有的会话（`--force` 才强写）。

## 六、硬规则（踩过的坑，别重犯）

1. **参考图字段是 `ref_images`，不是 `attachments`。** `attachments` 只对带 `prompt_placeholder` 的有效，普通图生图写进去会被服务端忽略（你会得到「任意风格的人」）。
2. **景别由画幅比例决定，prompt 压不住。** `9:16` 永远出全身（写 close-up / headshot 都无效）；`3:4` 半身偏全身；**近景/特写必须 `1:1`**（2048×2048 才是头肩），出图后再 ffmpeg 裁竖条归一目标画幅。
3. **白底立绘会照抄成白底全身。** 即使 `--ratio 1:1` 也会。必须在该镜 `visualEn` 末尾加构图锁，例如：
   `the camera cuts him at the chest, only head neck and shoulders in frame, no legs, no feet, no full body, no standing pose, background is <场景>, absolutely no white studio background, no character sheet, no plain backdrop`
4. **脸会漂。** 立绘只有全身，脸型靠 prompt 猜必跑。要把 `faceEn` 钉进 prompt（`exact face of <名字>: <faceEn>`），并加性别锚（从 `lookEn` 取 `1boy/1girl/1woman/1man`）。
5. **角色一致性**：同一角色跨镜必须用同一张立绘当参考图 + 同一段服装锁定串；跨镜服装不换（除非剧情换衣）；同场景要锁地点与光线，可以用上一镜当参考但**禁止抄构图**（提示词写 `keep architecture identical, do not copy its camera angle/composition/pose`）。
6. **豆包可以多开**（实测两个账号窗口 40 秒并存，端口都在）。早期「单实例互踢」的结论是误判——真因是号本身登录态已死、端口探活失败被误读成被踢。
7. **账号限流**：某账号连续报「生成失败，请重试」，先用**无参考图极简 prompt** 试一次——还失败就是账号级限流，换号。
8. **`doc/create` 要传 `conversation_id:"0"` + `create_new_conversation:true`**（会连新会话一起建，返回里带 `conversation_id`）。传真实会话 id 反而报 `11901`；传主对话 id 报 `11907`。
9. **豆包主窗口被最小化时，CDP 点击全部静默失败。** 症状：点任何按钮都没反应、页面不报错、`bl` 只涨几十字。判据 `document.visibilityState === "hidden"`。修法：Win32 `ShowWindow(hwnd, 9)` + `ShowWindow(hwnd, 5)` + `BringWindowToTop` + `SetForegroundWindow`（`Browser.getWindowForTarget` 对 `doubao://` 自定义协议报 `Browser window not found`，不能用）。**任何桌面版操作前先确认 `visible`。**
10. **画布视频不看 `asset_key`。** 它全程是 `task:canvas-video:...` 占位不变；只看 `video_info.download_url`（成功）与 `gen_task_info.code=3`（无额度）。
11. **换号后必须 `Page.reload`，只 `Page.navigate` 不够。** 只导航的话页面里还留着旧号的 conversation 上下文，`doc/create` 会报 `710012000 用户不合法`。

## 七、人机验证

画布通道基本不弹验证。万一上游触发，用 skill `doubao-captcha`（语义分类拖拽）。
**硬规矩：拖拽前必须先 `read_image` 看拼好的九宫格图，不能凭题目猜格子。**

## 八、模块清单

| 文件 | 作用 |
| --- | --- |
| `core/doubao-canvas.js` | 底层：`connectCanvas/readCanvas/buildDocUrl/execUrlFromDocUrl/fetchCanvasDoc/listAssets/createCanvas/submitCanvasImage/waitCanvasImage/downloadCanvasImage/uploadCanvasAsset/submitCanvasVideo/waitCanvasVideo` |
| `core/doubao-video.js` | 视频编排：`generateDoubaoVideo`（无画布自动建画布）/`ensureCanvasPage`/`switchToCloud`/`pageState` |
| `core/doubao-host.js` | 多号轮换：`hostOverview/switchToNextUsable/switchByUid/markUidOk/markUidFail/markUidExhausted` |
| `core/doubao-canvas-pool.js` | 账号池：`poolView/pickBestAccount/ensureAccount/ensureCanvas/generate/generateRotating/uploadLocalImage/probeAccount/isLoggedIn/portAlive/stopOthers/createCanvasForConversation` |
| `core/doubao-accounts.js` | 账号库：`listAccounts/startAccount/stopAccount/stopAllAccounts/captureSession/restoreSession/readQuota/cdpEval/cdpCommand/markExhausted/markFail/markOk` |
| `scripts/canvas-gen.mjs` | CLI：`assets / list / gen / shot / shots` |
| `scripts/doubao-login.mjs` | 登录向导：`(无参)=体检 / <label>=重登 / --dead=批量修过期的` |

跨项目用：`node <skill>/scripts/canvas.mjs <子命令> [--root <项目目录>]`，会转发到该项目根下的 `scripts/canvas-gen.mjs`。
