/**
 * 插件市场 —— 索引（catalog）+ 已装状态合并 + 搜索。
 *
 * 为什么不做「云端市场」：这个应用没有服务器，也没有账号体系，凭空写一个
 * 远端接口只会得到一个永远 404 的按钮。所以这里的「市场」是**索引驱动**的：
 *
 *   1. 内置一份起步索引（下面 builtinIndex()），条目指向仓库里 market/ 下的
 *      真实示例插件 —— 装得上、装完能在「插件」页看到、能点进去改设置。
 *   2. 用户可以把索引换掉：导入一份 JSON，或者给一个 http(s) 地址去拉。
 *      索引落在 <数据根>/plugins/market.json，卸载软件不会丢。
 *   3. 装的时候只有两种来源：条目里的 `file`（仓库内相对路径，只允许 market/
 *      下）或 `url`（http(s) 直链）。两种都复用 core/plugins.js 已有的
 *      校验 + 原子安装，不另写一套落盘逻辑。
 *
 * 索引条目形状（字段全部可选，除了 id / type / name 和 file|url 二选一）：
 *   {
 *     "id": "hello-tool",            // 唯一键，装的时候用它
 *     "type": "tool",                // node / tool / ext / skill / agent
 *     "name": "hello",               // 装完在磁盘上的名字（跟文件名主干一致）
 *     "displayName": "Hello 工具",
 *     "version": "1.0.0",
 *     "description": "一句话说明",
 *     "author": "manju",
 *     "tags": ["示例"],
 *     "file": "market/hello.tool.js",// 仓库内相对路径（只允许 market/ 下）
 *     "url": ""                      // 或者 http(s) 直链
 *   }
 */
import path from 'node:path'
import fs from 'node:fs'
import { PLUGIN_TYPES, semverOrder } from './plugins.js'

export const MARKET_SCHEMA = 1
export const MARKET_FILE = 'market.json'
/** 内置条目只允许指向这个目录，防止索引里写个 ../../ 就把别的文件装成插件。 */
export const MARKET_ASSET_DIR = 'market'

/** 索引文件位置：<数据根>/plugins/market.json。 */
export function marketPath(dataRoot) {
  return path.join(dataRoot, 'plugins', MARKET_FILE)
}

/** 内置起步索引：两条真能装的示例，用来证明「一键安装」不是画饼。 */
export function builtinIndex() {
  return {
    schema: MARKET_SCHEMA,
    name: '内置起步索引',
    updated: '2026-11-27',
    items: [
      {
        id: 'hello-tool',
        type: 'tool',
        name: 'hello',
        displayName: 'Hello 工具',
        version: '1.0.0',
        description: '示例工具插件：装上就能在「插件」页点开它，改问候语和大写开关。',
        author: 'manju',
        tags: ['示例', '工具'],
        file: 'market/hello.tool.js',
      },
      {
        id: 'counter-node',
        type: 'node',
        name: 'counter',
        displayName: '计数器节点',
        version: '1.0.0',
        description: '示例画布节点：输入一个数，输出它加一。',
        author: 'manju',
        tags: ['示例', '画布节点'],
        file: 'market/counter.umd.js',
      },
    ],
  }
}

/** 单条条目的收敛：认不出的类型、缺字段、非法 id 一律丢掉（不抛错，坏条目不该让整份索引打不开）。 */
export function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const type = String(raw.type ?? '').trim().toLowerCase()
  if (!PLUGIN_TYPES.includes(type)) return null
  const name = String(raw.name ?? '').trim()
  if (!name) return null
  const id = String(raw.id ?? `${type}-${name}`).trim()
  if (!/^[\w\u4e00-\u9fa5.-]{1,64}$/.test(id)) return null
  const file = String(raw.file ?? '').trim().replace(/\\/g, '/')
  const url = String(raw.url ?? '').trim()
  if (!file && !url) return null
  // file 只认 market/ 开头且不含 ..，否则等于允许索引随便指向本机任意文件
  if (file) {
    if (!file.startsWith(`${MARKET_ASSET_DIR}/`) || file.includes('..')) return null
  }
  if (url && !/^https?:\/\//i.test(url)) return null
  return {
    id,
    type,
    name,
    displayName: String(raw.displayName ?? name),
    version: String(raw.version ?? ''),
    description: String(raw.description ?? ''),
    author: String(raw.author ?? ''),
    homepage: String(raw.homepage ?? ''),
    tags: (Array.isArray(raw.tags) ? raw.tags : []).map((t) => String(t)).filter(Boolean).slice(0, 8),
    file,
    url,
  }
}

/** 整份索引的收敛：schema 不对、items 不是数组一律当空索引。 */
export function normalizeIndex(raw) {
  const src = Array.isArray(raw) ? { items: raw } : (raw && typeof raw === 'object' ? raw : {})
  const items = []
  const seen = new Set()
  for (const r of (Array.isArray(src.items) ? src.items : [])) {
    const it = normalizeItem(r)
    if (!it || seen.has(it.id)) continue
    seen.add(it.id)
    items.push(it)
  }
  return {
    schema: MARKET_SCHEMA,
    name: String(src.name ?? '插件索引'),
    updated: String(src.updated ?? ''),
    items,
  }
}

/**
 * 读索引：有 <数据根>/plugins/market.json 就用它，否则回内置。
 * 读坏了也不报错到界面 —— 返回 builtin + 一句 error，让用户知道自己在看什么。
 */
export function readIndex(dataRoot) {
  const file = marketPath(dataRoot)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { index: builtinIndex(), source: 'builtin', file, error: '' }
  }
  try {
    return { index: normalizeIndex(JSON.parse(text)), source: 'local', file, error: '' }
  } catch (e) {
    return { index: builtinIndex(), source: 'builtin', file, error: `market.json 不是合法 JSON（${e?.message || e}），先按内置索引显示` }
  }
}

/** 存索引（用户导入/拉取的那份）。原子写。 */
export function saveIndex(dataRoot, raw) {
  const index = normalizeIndex(raw)
  const file = marketPath(dataRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return { file, index }
}

/** 清掉自定义索引，回到内置。 */
export function resetIndex(dataRoot) {
  const file = marketPath(dataRoot)
  try { fs.unlinkSync(file) } catch { /* 本来就没有 */ }
  return { file, index: builtinIndex() }
}

/**
 * 把已装状态合并进条目：
 *   installed        装了没有
 *   installedVersion 装的哪一版
 *   upgradable       索引里这版比装的新（strict semver，坏版本号当不可比）
 */
/**
 * 文件型插件的 name 与「文件名主干」不是一个东西，两边都要归一到主干再比：
 *   listPlugins 返回的 name 是磁盘上的完整文件名（hello.tool.js）
 *   索引里写的是插件自报的名字（hello，也是首行元数据的 name）
 * 目录型（skill / agent）两边都是目录名，原样用。
 */
function keyOf(type, name) {
  const raw = String(name ?? '').trim()
  if (!raw) return `${type}/`
  if (type === 'node' || type === 'tool' || type === 'ext') {
    return `${type}/${raw.replace(/\..*$/, '')}`
  }
  return `${type}/${raw}`
}

export function mergeInstalled(items, installedList) {
  const byKey = new Map()
  for (const p of (installedList || [])) {
    byKey.set(keyOf(p.type, p.name), p)
  }
  return (items || []).map((it) => {
    const cur = byKey.get(keyOf(it.type, it.name))
    let upgradable = false
    if (cur?.version && it.version) {
      try { upgradable = semverOrder(it.version, cur.version) > 0 } catch { upgradable = false }
    }
    return {
      ...it,
      installed: Boolean(cur),
      installedVersion: cur?.version || '',
      enabled: cur ? cur.enabled !== false : false,
      upgradable,
    }
  })
}

/** 搜索：关键词打 id / name / displayName / description / author / tags。 */
export function searchItems(items, query, type = '') {
  const q = String(query ?? '').trim().toLowerCase()
  let list = Array.isArray(items) ? items : []
  if (type) list = list.filter((it) => it.type === type)
  if (!q) return list
  return list.filter((it) => {
    const hay = [it.id, it.name, it.displayName, it.description, it.author, ...(it.tags || [])]
      .join(' ').toLowerCase()
    return hay.includes(q)
  })
}

/** 按 id 找一条。 */
export function findItem(items, id) {
  const want = String(id ?? '').trim()
  return (items || []).find((it) => it.id === want) || null
}

/** 索引里出现了哪些类型（用来画筛选按钮，只列真有货的）。 */
export function typesIn(items) {
  const seen = new Set()
  for (const it of (items || [])) seen.add(it.type)
  return PLUGIN_TYPES.filter((t) => seen.has(t))
}
