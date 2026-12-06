/**
 * 能力层入口 —— 外面只跟这个文件打交道。
 *
 * 分层理由：
 *   main.js（IPC）、renderer（界面）、agent（主循环）各自只该知道自己要什么，
 *   不该知道 15 个 bundle 怎么注册、状态文件长什么样。所以对外只暴露这一层。
 *
 * 加载时机：import 这个模块就完成注册（bundles/*.js 在下面静态 import）。
 *   为什么不用动态扫描目录：15 个 bundle 是随软件发布的固定能力，不是用户装的插件。
 *   静态 import 的好处是打包器能看见、少一次 IO、坏了在启动时就炸而不是运行时才炸。
 */
import * as state from './state.js'
import * as registry from './registry.js'
import * as log from './log.js'
import * as hooks from './hooks.js'
import { CAP_TOOLS } from './tools.js'

// 顺序 = 注册顺序 = 设置页组内顺序。别改顺序，用户会找不到东西。
//
// 每个 bundles/*.js 在自己模块顶层调一次 registerBundle，所以「import 到 = 注册到」。
// 这里必须**全部**列出来：漏一个不会报错，只会让那个能力在设置页里凭空消失，
// 而且它的工具也跟着不见 —— 这种漏在 15 个文件里很容易发生一次，所以下面按
// GROUPS 的三大类分段写，加新包时对着分组数数。
//
// 基础能力
import './bundles/base.js'
import './bundles/inspector-profile.js'
import './bundles/mcp-catalog.js'
import './bundles/session-search.js'
import './bundles/skill-catalog.js'
import './bundles/token-meter.js'
// Agent 核心
import './bundles/approval.js'
import './bundles/auto-review.js'
import './bundles/goal.js'
import './bundles/plan-mode.js'
import './bundles/ralph.js'
import './bundles/subagent.js'
import './bundles/tool-todo.js'
// 界面与推荐
import './bundles/recommendations.js'
import './bundles/web-app.js'

export { CAP_TOOLS }
export { hooks }

/** 首次启动：迁移老插件、写一笔初始化日志。幂等。 */
export function init(dataRoot) {
  const r = registry.migrateOnce(dataRoot)
  if (r.migrated) log.append(dataRoot, 'init', { schemaVersion: state.SCHEMA_VERSION, snapshot: r.snapshot })
  return r
}

/**
 * 让五类老插件（node/tool/ext/skill/agent）出现在能力清单里（方案 §3.3）。
 *
 * 为什么由 main.js 注入而不是这里直接 import plugins.js：
 *   dsh-lite 要能被单独测、单独搬走；plugins.js 依赖 userdata 目录布局与
 *   插件元数据解析，把它拉进来会让能力层单测必须准备一整套插件目录。
 *   注入之后，没注入（单测/没调）就只是「老插件那档不出现」，不会报错。
 *
 * 传进来的函数签名：(dataRoot) => plugins.listPlugins(dataRoot, '')
 */
export function setLegacyLister(fn) {
  registry.setLegacyLister(fn)
}

/** 设置页要的清单。 */
export function list(dataRoot) {
  return {
    groups: registry.groupOrder(dataRoot),
    bundles: registry.listBundles(dataRoot),
    summary: registry.summary(dataRoot),
  }
}

/** 单个 bundle 的详情（点开看行、看工具、看配置）。 */
export function detail(dataRoot, id) {
  const b = registry.getBundle(id)
  if (!b) return null
  return {
    ...registry.listBundles(dataRoot).find((x) => x.id === b.id),
    toolNames: b._toolNames,
    hooks: Object.keys(b.hooks),
    api: Object.keys(b.api),
    logPath: log.logPath(dataRoot),
  }
}

/** 开/关。关掉后它的工具立刻从工具表消失（tools.js 每次取表都问 disabledToolNames）。 */
export function setEnabled(dataRoot, id, enabled) {
  const b = registry.getBundle(id)
  if (!b) throw new Error(`没有这个能力包：${id}`)
  if (b.removable === false && !enabled) throw new Error(`${b.name} 是基础能力，不能关`)
  const next = state.setEnabled(dataRoot, id, !!enabled)
  registry.invalidate()
  log.append(dataRoot, enabled ? 'bundle-on' : 'bundle-off', { bundle: id })
  return next
}

/** 卸载 / 恢复。卸载只是标记 + 关掉，不删源码（方案 §6 第 8 条）。 */
export function setRemoved(dataRoot, id, removed) {
  const b = registry.getBundle(id)
  if (!b) throw new Error(`没有这个能力包：${id}`)
  if (b.removable === false && removed) throw new Error(`${b.name} 是基础能力，不能卸载`)
  if (removed) state.backup(dataRoot, `uninstall-${id}`)
  const next = state.setRemoved(dataRoot, id, !!removed)
  registry.invalidate()
  log.append(dataRoot, removed ? 'bundle-uninstall' : 'bundle-restore', { bundle: id })
  return next
}

/** 读写某个 bundle 的配置（各 bundle 自己定义字段，这里只做透传 + 校验是对象）。 */
export function getConfig(dataRoot, id) {
  return registry.bundleConfig(dataRoot, id)
}

export function setConfig(dataRoot, id, patch) {
  const b = registry.getBundle(id)
  if (!b) throw new Error(`没有这个能力包：${id}`)
  const cur = registry.bundleConfig(dataRoot, id)
  const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) }
  state.setBundleConfig(dataRoot, id, next)
  registry.invalidate()
  log.append(dataRoot, 'config', { bundle: id, keys: Object.keys(patch || {}) })
  return next
}

/** 调 bundle 暴露的方法（ralph 的 start/cancel、auto-review 的开关等）。 */
export function call(dataRoot, id, method, ...args) {
  return registry.callApi(dataRoot, id, method, ...args)
}

/** 诊断：设置页「能力诊断」用，一次给全。 */
export function diagnose(dataRoot) {
  const s = registry.summary(dataRoot)
  return {
    schemaVersion: state.SCHEMA_VERSION,
    statePath: state.statePath(dataRoot),
    logPath: log.logPath(dataRoot),
    ...s,
    bundles: registry.listBundles(dataRoot).map((b) => ({
      id: b.id,
      name: b.name,
      enabled: b.enabled,
      removed: b.removed,
      tools: b.toolNames.length,
      rows: b.rowCount,
    })),
    recent: log.tail(dataRoot, 30),
  }
}

/** 清空流水（设置页按钮）。 */
export function clearLog(dataRoot) {
  log.clear(dataRoot)
}

/** 重置全部能力状态（回到默认 7 开 6 关）。 */
export function resetAll(dataRoot) {
  state.backup(dataRoot, 'reset-all')
  state.resetState(dataRoot)
  registry.invalidate()
  log.append(dataRoot, 'reset-all', {})
  return registry.summary(dataRoot)
}

export { log }
