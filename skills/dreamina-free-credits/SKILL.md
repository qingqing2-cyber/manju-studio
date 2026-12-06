---
name: dreamina-free-credits
description: 国际版即梦 Dreamina（dreamina.capcut.com）账号工具与结案记录：mail.tm 临时邮箱全自动注册、账号库存 cookie、cookie 恢复登录、文生图、多账号轮换。**2026-11-26 已结案：免费积分路线不可用**（25+ 个新号全部 0 积分）。要真正出图请改用 kling-accounts skill（可灵网页通道，已端到端验证）。当用户问「即梦多账号」「Dreamina 出图」「注册即梦号」「即梦无限注册」「用即梦免费出图」时使用，先给结论再给工具。关键词：Dreamina、即梦国际版、capcut、临时邮箱、mail.tm、Seedream、多账号、换号、文生图、结案、不可用。
---

# Dreamina（国际版即梦）账号工具 —— 已结案：免费额度路线不可用

来源：随仓库的 `即梦无限/` 教程目录。教程声称「国际版即梦用临时邮箱可无限注册、每号每天刷新免费积分，多号囤着轮换用；判定成功 = 生成时扣 0 积分」。

## 结论（先说，别让用户白等）

**这条路线 2026-11-24 与 2026-11-26 两次实测都不可用。** 教程描述的「每号每天免费积分」在当前站点已不存在。

| 复验日期 | 样本 | 结果 |
| --- | --- | --- |
| 2026-11-24 | 25 个新号（HK 节点注册 / 国内直连注册 / 做了「生日后关节点」/ 没做，四组） | **全部 0 积分**，出图一律 `Not enough credits` |
| 2026-11-26 | 池内唯一存量号 `jmmww5irjndtm@euploading.com`（uid 7712099079471973428） | 出图直接报「今天都用完了」，`usedDate=2026-11-26 usedCount=1`（QUOTA 被记为已用）→ **仍然 0 额度** |

接口侧证据（CDP 抓包，2026-11-24）：

- `GET /commerce/v1/benefits/user_credit` → `{"credit":{"vip_credit":0,"gift_credit":0,"purchase_credit":0},"credits_detail":{}}`
- `GET /commerce/v1/benefits/user_credit_history` → `{"records":[],"total_credit":0}`（**没有任何赠送/每日发放记录**）
- `GET /commerce/v1/benefits/credit_receive` → `{"is_first_receive":false,"receive_quota":0}`
- `GET /mweb/v1/get_user_info` → 只有昵称/uid/作品数，**没有 credits 字段**
- `GET /mweb/v1/onboarding/task_panel` → `{"panels":[]}`（没有新手任务送额度）
- `/mweb/v1/feature_permission`：`dreamina_image_generate` = `status:3`（需问卷申请，`is_apply:false`）
- 充值页 `cc_price_list`：最便宜标准会员 HK$57.12/月 送 725 积分

→ **注册、存号、恢复登录、走真实页面出图这些能力都在且能跑；能不能白拿到积分取决于平台活动，不由脚本决定。别对外承诺「无限免费」。**

## 要出图请改用可灵（已验证可用）

即梦路线结案后，本机真正能跑通的多账号免费出图通道是**可灵网页**。详见 `kling-accounts` skill，要点：

- 账号库落在 `userdata/kling-accounts.json`（由软件设置页「账号」面板管理，或 `scripts/kling.mjs accounts` 增删）。**账号密码不进仓库**：仓库里不保存任何明文口令，账号请在你自己的机器上用设置页录入。
- 出图走 `core/kling-web.js` 的 `submitImageViaWeb(account, opts)`，端到端已验证（wgen18/wgen19/wgen20），单次约 95~105 秒出 4 张 2496×1664 PNG。
- **可灵注册也被风控封死**（`POST https://id.kling.ai/pass/klingai/web/register/ip/check` 恒返回 `{"result":1,"countryCode":"","countryStatus":"UNKNOWN"}`，住宅 IP + maildrop / mail.tm 均收不到码），所以号数是硬上限 17，扩不到 50。

## 组件

| 文件 | 作用 |
| --- | --- |
| `scripts/dv.mjs` | 零依赖 CLI，全靠 CDP 驱动一个开着 `--remote-debugging-port` 的 Edge/Chrome |
| `core/dreamina-accounts.js` | 软件侧账号池封装（把 dv.mjs 当 CLI 用），供图片通道与 MCP 调 |
| `scripts/dreamina.mjs` | 命令行入口（accounts/status/add/register/refresh/remove/image） |
| `scripts/dreamina-mcp.mjs` | stdio MCP server（6 工具），已挂进软件 `mcp.servers` 与 DSH `cordis.patch.yml` |

## 前置条件

1. 一个开着 CDP 的浏览器。dv.mjs 自己会**起独立的无痕上下文**（`Target.createBrowserContext`），所以既可以用主 profile，也可以完全隔离：
   ```powershell
   msedge.exe --remote-debugging-port=9222 --user-data-dir=.\_dvprofile --no-first-run about:blank
   ```
2. 代理：`--proxy <url>` 指定（默认 `http://127.0.0.1:7897`），`--proxy none` 走直连。
   - **国内 IP 直连能打开首页**（实测），不需要代理。只有在「注册时被弹 Join the waitlist / 被踢回 `/?from_page=dreamina_workbench`」时才需要换节点。
3. 注册需要收验证码 → 用 mail.tm（`box` 子命令自动建箱）。

## 命令（`node scripts/dv.mjs <cmd> [--opts]`）

| 命令 | 说明 |
| --- | --- |
| `box` | 建一个 mail.tm 临时邮箱，打印 `{address,password}` |
| `code --address A --password P` | 轮询该邮箱等 6 位验证码 |
| `accounts` | 列出账号库 |
| `whoami [--account A]` | 用账号 cookie 恢复登录，打印 uid/是否登录成功 |
| `cookies [--account A]` | dump 该号的 cookie（写回账号库） |
| `register [--timeout ms] [--closenode] [--proxy X]` | 全自动注册一个号（建箱→打开注册→填邮箱密码→收码→填生日→设资料），成功写库 |
| `login --address A --password P` | 已有号重新登录（清 session 后走 Sign in） |
| `gen --account A --prompt "..." [--out x.png] [--proxy none] [--timeout ms] [--dump] [--wait ms]` | 用该号出图。成功打印 `{ok:true,images:[url]}`；失败打印 `{ok:false,code,message}` |
| `clash --set "香港 aws  优化线路"` | 直接切 Clash 的 GLOBAL 分组（走命名管道 `\\.\pipe\verge-mihomo`，Node 可以，PowerShell 不行） |

**`gen` 的失败 code**（上层 `core/dreamina-accounts.js` 靠它分类，不再靠中文正则）：

| code | 含义 | 上层动作 |
| --- | --- | --- |
| `QUOTA` | 没额度（页面写 `Not enough credits` / `Unlimited 0` / 「Couldn't generate」且积分栏全是 0） | 记「今天已用」，换下一个号 |
| `AUTH` | cookie 失效 / 未登录 | 标登录失效，换号 |
| `FAILED` | 内容或网络失败（积分不为 0 时的 `Couldn't generate`、violation、Try again later） | 记 fail，换号 |
| `SUBMIT` | 提交后 25s 仍停在首页（页面结构变了/被拦） | **停止轮换**，报错给人看 |
| `TIMEOUT` | 等到超时没出图 | 换号 |

## 出图时怎么判断「真的出了图」和「失败了」

- **只认** `https://p1X-dreamina-sign.capcutcdn-us.com/...~tplv-wopfjsm1ax` 这类**真实结果图**，且 `naturalWidth>=512` 且**渲染尺寸 ≥256×256**（预加载的推荐图 `w=0`，必须排除）。
- 排除：`dreamina-component-avatar`（头像）、`cover-image-hbhgNi` / `cover-ClDolf`（推荐位封面）、`img-oqxeG9`（顶部广告 banner）、任何 class 含 `logo|icon|banner`。
- 失败文案：`Couldn't generate N item`、`Try again later`、`violat`、`Not enough credits`。
- 额度判断的可靠来源是**积分栏** `[class*=credit-container]` 里的数字：全是 0 就是没额度。

## 多账号轮换规则（软件侧已实现）

1. 判据：**生成成功一次 = 该号今天已用 → 换下一个号**。不看 `availableRemainCredits`（新号本来就是 0）。
2. `QUOTA` 也算「今天已用」（同一个号今天再试也不会好，别反复烧时间）。
3. 连续 N 个号都 `QUOTA`（默认 4）就提前停，避免 20 个号挨个跑 4 分钟。
4. `SUBMIT` 一次就停 —— 那是系统性问题，换号没用。

## 已知坑

- **路径编码**：MCP/ESM 里读模块必须用 `fileURLToPath(import.meta.url)`，用 `new URL(...).pathname` 在中文路径下会变成 `E:\AI%25E7%259F%25AD...` → `ERR_MODULE_NOT_FOUND`。
- **Electron 里不能 `process.execPath` 跑 .js**（那是 electron.exe），必须显式找 node.exe。
- **存下来的 `.png` 可能是 webp 字节** → `read_image` 会报格式不符，用 `ffmpeg -y -i x.png -frames:v 1 x_fix.png` 转一次。
- **Clash 命名管道**：`net.connect('\\\\.\\pipe\\verge-mihomo')`，`PUT /proxies/GLOBAL` body `{"name":"..."}`，头带 `Connection: close`，**收到第一个数据块就判成功**（204 是 keep-alive，等 `end` 会挂死）。
- **弹窗**：营销弹窗的关闭按钮 `.lv-modal-close-icon` 用 CDP 真实鼠标点不掉，必须 DOM `el.click()`。
- **登录弹窗变体**：新版只有「邮箱一框 + Continue」，没有 Continue with email，也没有密码框 —— 填完邮箱点 Continue 会发验证码/直接登录。
- **PowerShell 重定向会写坏输出**：`node ... > out.txt 2>&1` 在 PowerShell 下可能写出 UTF-16/乱码，`read` 工具会判 binary。要落盘用 Node 脚本 `fs.writeFileSync`，或直接看 stdout。

## 软件里怎么用

- **图片通道**：`即梦 Dreamina（账号型 · 免费额度）`（providerId `dreamina`，kind `dreamina-image`）。当前只支持**纯文生图**，参考图会被忽略并给 warning。
- **账号区**：设置/账号面板里「即梦 Dreamina（免费额度）」一块 —— 添加账号（邮箱+密码）/ 自动注册一个 / 刷新 / 标记今天可用 / 删除。
- **agent 调**：MCP 工具 `dreamina_accounts` / `dreamina_generate_image` / `dreamina_add_account` / `dreamina_register` / `dreamina_refresh` / `dreamina_remove`。

## 维护记录

- 2026-11-24：首次实测，25 号全 0 积分，判定「免费积分已不存在」。
- 2026-11-26：复验存量号 1 个，仍 0 额度；本 skill 改为**结案 + 指向可灵**，并补上 PowerShell 重定向坑。
