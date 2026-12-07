/**
 * 插件运行时 —— 真正把 `plugins/tool/*.tool.js` 加载起来并调用。
 *
 * 为什么之前没有：`core/plugins.js` 只做到「装得上、列得出、能启停、能填设置」，
 * 全仓库没有一处 import() 去读 `plugins/` 下的产物（见 docs/插件开发指南.md §0）。
 * 结果就是用户装了插件，界面上看得见，Agent 却完全不知道它存在 —— 那和没装没区别。
 *
 * 这里只做 **tool** 一类。理由：
 *   - `node` 是画布节点，要被渲染层注册进节点表，不是 Agent 的手脚；
 *   - `ext` 是界面扩展，必须在渲染进程里跑（这里 import 只会拿到一堆 DOM 引用报错）；
 *   - `skill` 走的是另一条路（core/agent/skills.js 直接读 SKILL.md）；
 *   - `agent` 是团队配置，也不是可调用函数。
 * 所以「Agent 能调插件」在当前架构下就等于「tool 插件能被加载并调用」。
 *
 * 缓存策略：按 (绝对路径, mtimeMs, size) 判新鲜度。用户改完插件文件不需要重启软件 ——
 * 但也不能每次调用都重新 import（ESM 有模块缓存，加了 ?v= 会越积越多）。
 * 所以只在文件真的变了时换 URL，其余时候复用同一个模块对象。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { pluginsRoot, listPlugins, readMetaAny, readPluginConfig } from './plugins.js'
import { prepareExternalModule, adaptExternalTool } from './compat/external-plugin.js'

/** 单次调用上限。插件里写了死循环不该把整个 Agent 拖住。 */
const CALL_TIMEOUT_MS = 15000

/** abs -> { stamp, url, mod } */
const CACHE = new Map()

function stampOf(abs) {
  try {
    const st = fs.statSync(abs)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

/**
 * 列出当前能用的 tool 插件。
 * 返回里带 `params`（插件自己声明的参数表），Agent 靠它知道该传什么。
 */
export function listToolPlugins(dataRoot) {
  const rows = listPlugins(dataRoot, 'tool')
  const out = []
  for (const row of rows) {
    if (row.isDir) continue
    // 停用的不列 —— 与 skill 的处理不同：skill 停用后仍要看得见（人可能只是想暂时不用），
    // 而插件停用通常意味着「它有问题」，让 Agent 看见它再调一次只会浪费一轮。
    if (row.enabled === false) continue
    let params = {}
    try {
      const src = fs.readFileSync(row.dir, 'utf8')
      const meta = readMeta(src, META_TAG.tool)
      params = meta.params && typeof meta.params === 'object' ? meta.params : {}
    } catch {
      // 元数据坏了：listPlugins 已经把 loadError 记下来，这里当作没有参数表，
      // 仍然列出来（能装能看见，只是调不动，报错会说明原因）
      params = {}
    }
    out.push({
      fileName: row.name,
      name: row.displayName || row.name.replace(/\.tool\.js$/, ''),
      version: row.version || '',
      description: row.description || '',
      params,
      hasForm: Array.isArray(row.configRules) && row.configRules.length > 0,
      loadError: row.loadError || '',
    })
  }
  return out
}

/** 把 `hello` / `hello.tool.js` 都收敛成磁盘上的完整文件名。 */
function resolveFileName(dataRoot, name) {
  const raw = String(name ?? '').trim()
  if (!raw) return ''
  const rows = listPlugins(dataRoot, 'tool').filter((r) => !r.isDir)
  const withExt = /\.tool\.js$/i.test(raw) ? raw : `${raw}.tool.js`
  const hit =
    rows.find((r) => r.name === raw) ||
    rows.find((r) => r.name === withExt) ||
    rows.find((r) => r.name.toLowerCase() === withExt.toLowerCase()) ||
    null
  return hit?.name || ''
}

/**
 * 加载一个 tool 插件。返回 { fileName, meta, mod, config }。
 * 抛错时错误文案要能直接给用户看（Agent 会把它读给模型，模型再转述给人）。
 */
export async function loadToolPlugin(dataRoot, name) {
  const fileName = resolveFileName(dataRoot, name)
  if (!fileName) {
    const all = listPlugins(dataRoot, 'tool').filter((r) => !r.isDir && r.enabled !== false)
    const names = all.map((r) => r.name.replace(/\.tool\.js$/, '')).join('、') || '（一个都没装）'
    throw new Error(`没有这个插件：${name}。已装且启用的工具插件：${names}`)
  }
  const abs = path.join(pluginsRoot(dataRoot), 'tool', fileName)
  const row = listPlugins(dataRoot, 'tool').find((r) => r.name === fileName)
  if (row && row.enabled === false) {
    throw new Error(`插件「${fileName}」被停用了，现在调不动。要让它可用：设置 → 插件 → 打开它。`)
  }

  const stamp = stampOf(abs)
  let entry = CACHE.get(abs)
  if (!entry || entry.stamp !== stamp) {
    const src = fs.readFileSync(abs, 'utf8')
    const { meta, external } = readMetaAny(src, 'tool')
    // ?v= 让 ESM 缓存失效。只用时间戳，不用随机数 —— 否则同一个文件改一次就多一份模块常驻。
    const suffix = `?v=${encodeURIComponent(stamp)}`
    let mod
    let url = `${pathToFileURL(abs).href}${suffix}`
    try {
      // 外部格式的产物里有 `from "toonflow:tool-zod"` 这种自定义协议，Node 不认。
      // 改成指向本仓库垫片的缓存副本再 import（原文件不动，卸载后缓存自然失效）。
      if (external) {
        const prepared = await prepareExternalModule(abs, path.join(String(dataRoot || ''), 'cache'), suffix)
        url = prepared.url
      }
      mod = await import(url)
    } catch (e) {
      throw new Error(`插件「${fileName}」加载失败：${e?.message || e}`)
    }
    entry = { stamp, url, mod, meta, external }
    CACHE.set(abs, entry)
  }

  const mod = entry.mod
  let config = {}
  try {
    config = readPluginConfig(dataRoot, 'tool', fileName).values || {}
  } catch {
    config = {}
  }
  let fn =
    (typeof mod?.default === 'function' && mod.default) ||
    (typeof mod?.run === 'function' && mod.run) ||
    (typeof mod?.default?.run === 'function' && mod.default.run) ||
    null
  let compatTools = null
  if (!fn && mod?.default?.createTools) {
    // 外部宿主格式：{ validateConfig, createTools(ctx) } → 包成本宿主的 run(input, config)。
    // 配置用元数据里的 configRules 默认值打底，再叠加用户填过的 —— 否则
    // validateConfig 会因为「必填项是 undefined」在装载阶段就抛错，插件永远装不上。
    const adapter = adaptExternalTool(mod, {
      workspaceRoot: path.join(String(dataRoot || ''), 'workspace'),
      config,
      meta: entry.meta,
    })
    if (adapter) {
      fn = adapter.run
      compatTools = adapter.list()
    }
  }
  if (!fn) throw new Error(`插件「${fileName}」没有可调用的入口（要 export default { run } 或 export function run）`)

  return { fileName, meta: entry.meta, mod, run: fn, config, external: Boolean(entry.external), tools: compatTools }
}

/**
 * 调用一个 tool 插件。
 *
 * 参数怎么传：插件在元数据里声明了 `params`（对象）就原样传这个对象，
 * 没声明就把 `input` / `text` 字段当字符串传 —— 兼容最早那个 hello 示例
 * （它的签名是 run(input, config)）。
 *
 * 返回值统一收敛成字符串：Agent 的上下文里只放得下文本，插件返回对象时
 * 序列化一下；序列化不了就 String()。超长要截断，否则一个返回整本书的插件
 * 会直接把下一轮对话撑爆。
 */
export async function callToolPlugin(dataRoot, name, args = {}) {
  const p = await loadToolPlugin(dataRoot, name)
  const declared = p.meta?.params && typeof p.meta.params === 'object' ? Object.keys(p.meta.params) : []
  const a = args && typeof args === 'object' ? args : {}
  // 外部格式一律收对象参数（它们的 execute 第二参数就是那个对象，没有「字符串入参」这回事）
  const input = p.external ? a : declared.length ? a : String(a.input ?? a.text ?? a.value ?? '')

  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`插件「${p.fileName}」超过 ${CALL_TIMEOUT_MS / 1000} 秒没有返回`)), CALL_TIMEOUT_MS)
  })
  let raw
  try {
    raw = await Promise.race([Promise.resolve().then(() => p.run(input, p.config)), timeout])
  } catch (e) {
    throw new Error(`插件「${p.fileName}」执行出错：${e?.message || e}`)
  } finally {
    if (timer) clearTimeout(timer)
  }

  let text
  if (raw === undefined || raw === null) text = ''
  else if (typeof raw === 'string') text = raw
  else if (typeof raw === 'number' || typeof raw === 'boolean') text = String(raw)
  else {
    try {
      text = JSON.stringify(raw, null, 2)
    } catch {
      text = String(raw)
    }
  }
  const clipped = text.length > 8000 ? `${text.slice(0, 8000)}\n…（共 ${text.length} 字，已截断）` : text
  return { fileName: p.fileName, text: clipped, chars: text.length, config: p.config }
}

/** 清掉某个插件的模块缓存（用户点「重新加载」时用）。 */
export function forgetToolPlugin(dataRoot, name) {
  const fileName = resolveFileName(dataRoot, name)
  if (!fileName) return false
  const abs = path.join(pluginsRoot(dataRoot), 'tool', fileName)
  return CACHE.delete(abs)
}
