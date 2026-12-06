/**
 * 能力包的工具汇总表。
 *
 * 为什么要单独一个文件而不是各 bundle 自己 export：
 *   `core/agent/tools.js` 里 `BY_NAME = new Map(TOOLS.map(...))` 是模块加载时就定型的，
 *   运行时往数组里 push 没用（见方案 §9.1-2）。所以必须有一个**静态**数组，
 *   在 tools.js 的顶层就把 CAP_TOOLS 拼进去。
 *
 *   这里的做法：静态 import 全部 bundle 文件（它们在自己模块顶层 registerBundle），
 *   然后从 registry 把 tools 取出来摊平。import 顺序 = 注册顺序，所以这文件被
 *   `core/agent/tools.js` import 的时候，bundle 已经全部注册完了。
 *
 * 启停怎么生效：
 *   这里返回的是**全部**工具（不管开没开）。真正的过滤在 `toolsForMode` /
 *   `toolByName` 里用 `capEnabled()` 做 —— 因为工具表是静态的，但「谁能用」
 *   是每次调用时按状态文件算的。这样用户关了某个能力，模型下一轮就调不到，
 *   不需要重启。
 */
import { allBundles } from './registry.js'

// 静态 import 触发注册。顺序决定设置页里的先后，保持和方案 §4 分期一致。
import './bundles/base.js'
import './bundles/inspector-profile.js'
import './bundles/mcp-catalog.js'
import './bundles/session-search.js'
import './bundles/skill-catalog.js'
import './bundles/token-meter.js'
import './bundles/subagent.js'
import './bundles/goal.js'
import './bundles/plan-mode.js'
import './bundles/tool-todo.js'
import './bundles/approval.js'
import './bundles/ralph.js'
import './bundles/web-app.js'
import './bundles/recommendations.js'
import './bundles/auto-review.js'

/** 全部能力包的工具，摊平成一个数组。 */
export const CAP_TOOLS = allBundles().flatMap((b) => b.tools)

/** 能力工具名集合，供别处快速判断「这是不是能力工具」。 */
export const CAP_TOOL_NAMES = new Set(CAP_TOOLS.map((t) => t.name))

/** 某个工具名是否来自能力包。 */
export function isCapTool(name) {
  return CAP_TOOL_NAMES.has(String(name))
}
