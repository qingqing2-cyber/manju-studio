/**
 * 能力注册表 —— 把 15 个内置能力包 + 老的五类插件，统一成一张「bundle → row」表。
 *
 * 为什么要这一层：
 *   老的五类插件（node/tool/ext/skill/agent）是「一个文件一个功能」，
 *   而能力包是「一组相关的行」（比如 dsh-base 里就同时有 agent、goal、plan-mode
 *   十几个东西）。用户要的是「设置里能看到这十几项、能启停」，那就得有一个
 *   统一的表把两种东西摆在一起 —— 这就是 bundle/row。
 *
 * 一次启动只加载一次：bundles/*.js 是静态 import，不扫描目录、不读磁盘。
 * 启停状态来自 state.js，读一次缓存住，state 文件变了（mtime 变化）自动重读。
 *
 * 依赖方向：registry 依赖 state 与 log，bundles 依赖 registry 提供的注册函数 —— 
 * 所以 bundles 里只能 import registry 的 registerBundle，不能反过来调 listBundles，
 * 否则循环。真正的实现（工具、钩子）在各 bundle 里，registry 只认它们的声明。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as state from './state.js'
import * as log from './log.js'

/**
 * 注册顺序 = 设置页里的分组顺序，所以要稳定。
 *
 * 前三档是真正的能力包分组（registerBundle 的 group 只能落在这里面）。
 * 最后一档「老插件」不是能力包，是五类老插件（node/tool/ext/skill/agent）的镜像，
 * 由 listBundles 在末尾虚拟拼出来（见 §3.3 融合映射：老目录不动，只在同一张表里出现）。
 * 它单独一个常量，是为了「一个老插件都没有时不要凭空多出一档空分组」。
 */
const GROUPS = ['基础能力', 'Agent 核心', '界面与推荐']
const LEGACY_GROUP = '老插件'

const registry = new Map() // id → bundle
const toolOwner = new Map() // toolName → bundleId

/**
 * 注册一个能力包。每个 bundles/*.js 在自己模块顶层调用一次。
 *
 * @param {object} def
 * @param {string} def.id       稳定 id，也是状态文件里的键（改了会丢用户设置）
 * @param {string} def.name     设置页显示名（中文）
 * @param {string} def.group    分组，必须是 GROUPS 里的一档
 * @param {string} [def.note]   一句话说明，设置页副标题
 * @param {string} [def.version]
 * @param {boolean} [def.removable=true] 能不能卸载
 * @param {boolean} [def.defaultEnabled=true] 首次安装是否默认开（方案 §9.2-1）
 * @param {Array}  [def.rows]   行声明：[{id,kind,label,callable,panel,module}]
 * @param {Array}  [def.tools]  工具声明：真实工具对象数组（tools.js 会拼进 TOOLS）
 * @param {object} [def.hooks]  {preRound,preTool,postTool,postRound,onDone}
 * @param {object} [def.api]    对外方法（main.js 的 IPC 直接调，比如 startRalph）
 */
export function registerBundle(def) {
  if (!def || !def.id) throw new Error('registerBundle 缺 id')
  if (registry.has(def.id)) throw new Error(`能力包 id 重复：${def.id}`)
  const bundle = {
    id: String(def.id),
    name: String(def.name || def.id),
    group: GROUPS.includes(def.group) ? def.group : GROUPS[0],
    note: String(def.note || ''),
    version: String(def.version || '1.0.0'),
    removable: def.removable !== false,
    defaultEnabled: def.defaultEnabled !== false,
    rows: Array.isArray(def.rows) ? def.rows : [],
    tools: Array.isArray(def.tools) ? def.tools : [],
    hooks: def.hooks && typeof def.hooks === 'object' ? def.hooks : {},
    api: def.api && typeof def.api === 'object' ? def.api : {},
    // 参数声明：api 方法名 → 参数 schema（形状同 core/agent/protocol.js 的 paramSchema）。
    // callApi 用它校验界面传来的参数（2026-12-08 审计）；没声明的放行。
    paramSchema: def.paramSchema && typeof def.paramSchema === 'object' ? def.paramSchema : {},
    // 工具名 → 本包，供 capEnabled 快速判归属
    _toolNames: (Array.isArray(def.tools) ? def.tools : []).map((t) => t.name).filter(Boolean),
  }
  registry.set(bundle.id, bundle)
  for (const n of bundle._toolNames) {
    if (toolOwner.has(n)) {
      // 撞名会让「这个工具到底归谁」变得不确定 —— 直接抛，逼开发者改名
      throw new Error(`能力工具名重复：${n}（已被 ${toolOwner.get(n)} 占用，${bundle.id} 又想注册）`)
    }
    toolOwner.set(n, bundle.id)
  }
  return bundle
}

export function allBundles() {
  return [...registry.values()]
}

export function getBundle(id) {
  return registry.get(String(id)) || null
}

export function groupOrder() {
  // 2026-12-04 用户实测：能力页里的「老插件」那一档要去掉。
  // 理由不是「不好看」，是它在这一页上没法做任何事 —— 启停和卸载都在「插件」页，
  // 这一档只能列个名字，用户点进去发现没有开关，只会以为软件坏了。
  // 老插件的生命周期仍然归「插件」页，与这里无关。
  return [...GROUPS]
}

// ------------------------------------------------------------------ 状态缓存
/**
 * 状态缓存：capEnabled 在 toolByName / toolsForMode / toolCatalog 里被频繁调用，
 * 每次都读 JSON 会把界面拖死。所以缓存住，靠 state 文件的 mtime 判失效。
 *
 * 为什么用 mtime 而不是「改的时候手动 reload」：
 *   同一个进程里 main.js 改状态、agent 读状态，中间隔着 IPC，手动 reload 很容易漏。
 *   mtime 是唯一不需要协作的信号。
 */
let cache = { key: '', at: 0, state: null }

function stateOf(dataRoot) {
  const file = state.statePath(dataRoot)
  let mtime = 0
  try {
    mtime = fs.statSync(file).mtimeMs
  } catch {
    mtime = 0 // 文件不存在 = 全默认
  }
  const key = `${dataRoot}|${mtime}`
  if (cache.key === key && cache.state) return cache.state
  cache = { key, at: Date.now(), state: state.readState(dataRoot) }
  return cache.state
}

/** 手动失效（测试用；正常靠 mtime）。 */
export function invalidate() {
  cache = { key: '', at: 0, state: null }
}

/** 某个 bundle 现在是否「开着」：没被卸、且 enabled。 */
export function isOn(dataRoot, id) {
  const st = stateOf(dataRoot)
  const b = registry.get(String(id))
  const s = st.bundles[String(id)]
  if (!b) return false
  if (s?.removed) return false
  if (s?.enabled != null) return !!s.enabled
  return b.defaultEnabled
}

/** 工具能不能用：它所属的 bundle 必须开着。没归属的工具（老工具）一律放行。 */
export function capEnabled(dataRoot, toolName) {
  const owner = toolOwner.get(String(toolName))
  if (!owner) return true
  return isOn(dataRoot, owner)
}

/** 一次算好整张「禁用集合」，给 tools.js 过滤用（比逐个 capEnabled 快）。 */
export function disabledToolNames(dataRoot) {
  const st = stateOf(dataRoot)
  const out = new Set()
  for (const b of registry.values()) {
    const s = st.bundles[b.id]
    const on = !s?.removed && (s?.enabled != null ? !!s.enabled : b.defaultEnabled)
    if (!on) for (const n of b._toolNames) out.add(n)
  }
  return out
}

/** 取某个 bundle 的配置（各 bundle 自己定 schema）。 */
export function bundleConfig(dataRoot, id) {
  const st = stateOf(dataRoot)
  return st.bundles[String(id)]?.config ?? {}
}

// ------------------------------------------------------------------ 对外视图
/**
 * 设置页要的那份清单：分组 → bundle → row。
 * 已卸载的 bundle 也返回（带 removed:true），只是 UI 默认折叠到「已卸载」里 ——
 * 否则用户点错了卸载就再也找不回来。
 */
export function listBundles(dataRoot, { includeRemoved = true } = {}) {
  const st = stateOf(dataRoot)
  const out = []
  for (const b of registry.values()) {
    const s = st.bundles[b.id]
    const removed = !!s?.removed
    if (removed && !includeRemoved) continue
    const enabled = removed ? false : s?.enabled != null ? !!s.enabled : b.defaultEnabled
    out.push({
      id: b.id,
      name: b.name,
      group: b.group,
      note: b.note,
      version: b.version,
      removable: b.removable,
      enabled,
      removed,
      rowCount: b.rows.length,
      toolNames: b._toolNames,
      rows: b.rows.map((r) => ({
        id: r.id,
        kind: r.kind || 'tool',
        label: r.label || r.id,
        callable: r.callable !== false,
        panel: r.panel || '',
        module: r.module || '',
        // row 自己声明的一个按钮（现在只有 web-app 的「开/关观察窗」用）。
        // 这里必须透传：不透传的话 bundle 写了 action，界面上永远没有那个按钮，
        // 而写它的人会以为已经接上了 —— 这种「声明了但没人消费」的漏最难发现。
        action: r.action && r.action.ipc ? { ipc: String(r.action.ipc), label: String(r.action.label || '执行') } : null,
        enabled, // row 跟随 bundle；将来要单行开关时这里改
      })),
      config: s?.config ?? {},
    })
  }
  // 2026-12-04 用户实测：能力页不再拼「老插件」这一档（见 groupOrder 的注释）。
  // legacyRows / legacyBundle 仍然保留并导出 —— 迁移日志和诊断还会用到它们，
  // 只是不再进这张给界面看的清单。
  // 分组排序：按 GROUPS 顺序，组内按注册顺序（Map 保序）
  out.sort((a, b) => groupOrder().indexOf(a.group) - groupOrder().indexOf(b.group))
  return out
}

/** 统计：设置页「已启用 N/M」用（M 是 registry 里的包数，加包自动变）。 */
export function summary(dataRoot) {
  const st = stateOf(dataRoot)
  let total = 0
  let on = 0
  let removed = 0
  for (const b of registry.values()) {
    total++
    const s = st.bundles[b.id]
    if (s?.removed) {
      removed++
      continue
    }
    if (s?.enabled != null ? !!s.enabled : b.defaultEnabled) on++
  }
  return { total, on, removed }
}

// ------------------------------------------------------------------ 老插件迁移
/**
 * 把老的五类插件读成 row，挂在一个虚拟 bundle 上（id: `legacy`）。
 *
 * 为什么是「虚拟」：老插件的文件还在 userdata/plugins/<type>/ 下，启停走
 * 它们自己的 `.disabled`；能力层不该接管它们的生命周期，只负责「让它们在
 * 同一个列表里出现」。所以这个 bundle 不可卸载、永远 enabled。
 *
 * 迁移只在第一次（state.meta.migratedAt 为空）跑，写一条日志 + 一个快照。
 */
export const LEGACY_ID = 'legacy'

const LEGACY_KIND = {
  node: 'ui.node',
  tool: 'tool',
  ext: 'ui.ext',
  skill: 'skill',
  agent: 'team',
}

/** 由 main.js 注入（避免 registry 直接依赖 plugins.js，方便单测）。 */
let legacyLister = null
export function setLegacyLister(fn) {
  legacyLister = typeof fn === 'function' ? fn : null
}

export function legacyRows(dataRoot) {
  if (!legacyLister) return []
  let items = []
  try {
    items = legacyLister(dataRoot) || []
  } catch (e) {
    log.append(dataRoot, 'error', { where: 'legacyRows', message: String(e?.message || e) })
    return []
  }
  return items.map((p) => ({
    id: `legacy:${p.type}:${p.name}`,
    kind: LEGACY_KIND[p.type] || 'tool',
    label: p.displayName || p.name,
    callable: p.type === 'tool' && p.enabled,
    panel: '',
    module: '',
    enabled: !!p.enabled,
    legacy: { type: p.type, name: p.name, version: p.version || '', loadError: p.loadError || '' },
  }))
}

/**
 * 老插件那一档的虚拟 bundle。
 *
 * 为什么不能直接 registerBundle：
 *   registerBundle 是「能力包」的注册口，进去就会进 summary 统计（总数直接 +1）、
 *   进钩子分发、进工具归属表。老插件是另一套生命周期（`.disabled` 文件），
 *   硬塞进去会让「已启用 N/M」这个数字变成假话。
 * 所以这里只在 listBundles 的出口拼一个只读视图。
 *
 * 一个老插件都没有时返回 null，由调用方过滤 —— 空着一档「老插件 · 0 个」
 * 比不显示更让人困惑（用户会以为功能丢了）。
 */
function legacyBundle(dataRoot) {
  const rows = legacyRows(dataRoot)
  if (!rows.length) return null
  const on = rows.filter((r) => r.enabled).length
  return {
    id: LEGACY_ID,
    name: '老插件',
    group: LEGACY_GROUP,
    note: `userdata/plugins/ 下的五类老插件（${rows.length} 个，${on} 个启用）。启停和卸载在「插件」页，这里只做汇总。`,
    version: '',
    removable: false, // 不能从这里卸载：文件在 plugins/ 下，卸载走插件页
    legacy: true,
    enabled: true,
    removed: false,
    rowCount: rows.length,
    toolNames: rows.filter((r) => r.kind === 'tool').map((r) => r.legacy?.name).filter(Boolean),
    rows,
    config: {},
  }
}

/** 首次迁移：留一份快照 + 记一笔，之后不再重复。 */export function migrateOnce(dataRoot) {
  const st = state.readState(dataRoot)
  if (st.meta.migratedAt) return { migrated: false }
  const snap = state.backup(dataRoot, 'pre-migrate')
  st.meta.migratedAt = new Date().toISOString()
  st.meta.schemaVersion = state.SCHEMA_VERSION
  state.writeState(dataRoot, st)
  log.append(dataRoot, 'migrate', { snapshot: snap })
  invalidate()
  return { migrated: true, snapshot: snap }
}

// ------------------------------------------------------------------ 钩子分发
/**
 * 跑一组钩子。任何一个抛错都只记日志、放行 —— 
 * 一个能力坏了不该把整个 Agent 主循环带崩（方案 §9.2-12）。
 */
export async function runHook(dataRoot, name, payload, ctx = {}) {
  const out = []
  for (const b of registry.values()) {
    if (!isOn(dataRoot, b.id)) continue
    const fn = b.hooks[name]
    if (typeof fn !== 'function') continue
    try {
      const r = await fn(payload, ctx)
      if (r !== undefined) out.push({ bundle: b.id, value: r })
    } catch (e) {
      log.append(dataRoot, 'error', { where: `hook:${name}`, bundle: b.id, message: String(e?.message || e) })
    }
  }
  return out
}

/** 同步版（preTool 用在主循环里，不能 await 就打乱节奏；preTool 只做同步判断）。 */
export function runHookSync(dataRoot, name, payload, ctx = {}) {
  const out = []
  for (const b of registry.values()) {
    if (!isOn(dataRoot, b.id)) continue
    const fn = b.hooks[name]
    if (typeof fn !== 'function') continue
    try {
      const r = fn(payload, ctx)
      if (r !== undefined) out.push({ bundle: b.id, value: r })
    } catch (e) {
      log.append(dataRoot, 'error', { where: `hook:${name}`, bundle: b.id, message: String(e?.message || e) })
    }
  }
  return out
}

/**
 * 调某个 bundle 的 api 方法（main.js 的 IPC 用）。
 *
 * 为什么**不**把 dataRoot 当第一个实参塞进去：
 *   api 方法签名是给界面用的（`read(projectId)` / `record(usage, meta)` /
 *   `analyse(project)`），它们各自内部 `import { dataRoot }` 自己取根。
 *   早先这里写的是 `fn(dataRoot, ...args)`，于是：
 *     readTodo(dataRoot, projectId)      → 按「项目 id = 根目录路径」查不到，返回 null
 *     record(dataRoot, usage, meta)      → usage 变成字符串，整份用量记账静默归零
 *     analyse(dataRoot, project)         → project 变成 undefined，永远没有建议
 *   而且三个失败都是「返回 null / 0」而不是抛错，界面上只表现为「卡片不出现」。
 *   参数约定：**args 原样转交，根路径由方法自己取**。要传根的（attachRunner 之类）
 *   也从这里走不通 —— 那是注入，由 index.js 直接拿 bundle 调，不经过本函数。
 */
export async function callApi(dataRoot, bundleId, method, ...args) {
  const b = registry.get(String(bundleId))
  if (!b) throw new Error(`没有这个能力包：${bundleId}`)
  if (!isOn(dataRoot, b.id)) throw new Error(`能力包没开：${b.name}`)
  const fn = b.api[method]
  if (typeof fn !== 'function') throw new Error(`${b.name} 没有这个方法：${method}`)
  // 2026-12-08 审计（外部审查报告「动态能力调用缺少主进程方法级授权」）：
  // 上面三道只保证「这个方法确实属于这个包」，不保证**参数**是它收得住的。
  // 界面是从 preload 的 capCall 过来的，一旦渲染层被注入脚本，等于能带任意参数调任意
  // 已注册方法（比如给 record() 塞一个巨对象，或给 attachRunner() 传错 projectId）。
  // 声明了 paramSchema 就校验，没声明就放行 —— 不替包作者猜一份 schema。
  const spec = b.paramSchema?.[method]
  // 没传参数就不校验：有些方法「不传 = 切换/返回当前值」（比如 approval.setLevel()），
  // 把 undefined 当 {} 去校验会把合法的无参调用拦死。
  if (spec && args[0] !== undefined) {
    checkArgs(spec, args[0])
  }
  return fn(...args)
}

/**
 * 按声明式 schema 校验参数（与 core/agent/protocol.js 的 schema 形状一致，
 * 但这里是**校验**而不是「转成给模型看的 JSON Schema」）。
 *
 * 只认 protocol.js 里那几种：type / enum / default / items。没写的不校验 ——
 * 一个 schema 写不全不等于方法不安全，但猜出来校验反而可能把合法调用拦死。
 */
function checkArgs(spec, value) {
  const type = ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(spec.type) ? spec.type : 'string'
  const want = type === 'integer' ? Number.isInteger(value) : type === 'number' ? typeof value === 'number' : Array.isArray(value) ? type === 'array' : type === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value) : type === 'boolean' ? typeof value === 'boolean' : typeof value === 'string'
  if (!want) throw new Error(`类型应为 ${type}`)
  if (Array.isArray(spec.enum) && spec.enum.length && !spec.enum.map(String).includes(String(value))) {
    throw new Error(`必须是其中之一：${spec.enum.join(' / ')}`)
  }
  if (type === 'array' && spec.items && typeof spec.items === 'object' && Array.isArray(value)) {
    for (const v of value) checkArgs(spec.items, v)
  }
}

export function bundleOfTool(toolName) {
  const id = toolOwner.get(String(toolName))
  return id ? registry.get(id) || null : null
}
