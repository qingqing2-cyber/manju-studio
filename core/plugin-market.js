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

/**
 * 内置起步索引。
 *
 * 2026-12-06 按用户要求清空：原来挂着两个示例（hello 工具 / counter 画布节点），
 * 用户说「把那个两个示例插件删掉」。索引机制本身不变 —— 粘一份自己的索引地址
 * 或 JSON 进来就有货；空索引时界面会提示去拉索引，不再提「内置那两条」。
 */
export function builtinIndex() {
  return {
    schema: MARKET_SCHEMA,
    name: '内置索引（空）',
    updated: '2026-12-06',
    items: [],
  }
}

/** 单条条目的收敛：认不出的类型、缺字段、非法 id 一律丢掉（不抛错，坏条目不该让整份索引打不开）。 */
/**
 * 发布方在索引里能给出的额外承诺：
 * - `sha256`：文件内容的哈希。给了就**必须**对上，对不上拒绝安装 ——
 *   这是「索引被半路改掉 / 下载到半截 / CDN 回错源」唯一的硬保证。
 * - `minApp`：能装这个插件的最低应用版本（严格 x.y.z）。低于它直接不列出来，
 *   省得装上一个依赖新接口的插件后整页白屏。
 * 两个都是可选的（老索引照样能用），但自己的市场应该一律写 sha256。
 */
function normSha(v) {
  const s = String(v ?? '').trim().toLowerCase()
  return /^[0-9a-f]{64}$/.test(s) ? s : ''
}

function normMinApp(v) {
  const s = String(v ?? '').trim()
  return /^\d+\.\d+\.\d+$/.test(s) ? s : ''
}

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
    sha256: normSha(raw.sha256),
    minApp: normMinApp(raw.minApp),
    // 展示用字段（DSH 那套市场里都有，我们照抄形状；缺了不影响安装）
    icon: String(raw.icon ?? ''),
    screenshots: (Array.isArray(raw.screenshots) ? raw.screenshots : []).map((s) => String(s)).filter(Boolean).slice(0, 6),
    descriptionZh: String(raw.descriptionZh ?? ''),
    updatedAt: String(raw.updatedAt ?? raw.pushedAt ?? ''),
    curated: Boolean(raw.curated),
    stars: Number.isFinite(Number(raw.stars)) ? Number(raw.stars) : 0,
    score: raw.score && typeof raw.score === 'object'
      ? { total: Number(raw.score.total) || 0, confidence: Number(raw.score.confidence) || 0 }
      : { total: 0, confidence: 0 },
    source: String(raw.source ?? ''),
    // 产物是按谁家的契约写的。空 = 本宿主（manju）；`toonflow` 这类只当目录看，
    // 装进来也跑不起来，客户端会把安装按钮换成「仅目录」。
    engine: String(raw.engine ?? '').trim().toLowerCase(),
    file,
    url,
  }
}

/**
 * 多份索引合成一份：按 id 去重，版本高的留下（同版本先到先得）。
 * 每条带上 `sourceUrl`，界面据此显示「来自哪个源」，也方便排查「为什么这条装不上」。
 */
export function mergeIndexes(parts) {
  const byId = new Map()
  for (const part of (Array.isArray(parts) ? parts : [])) {
    for (const it of (part?.items || [])) {
      const cur = byId.get(it.id)
      if (!cur) {
        byId.set(it.id, { ...it, sourceUrl: part.sourceUrl || '' })
        continue
      }
      try {
        if (semverOrder(it.version, cur.version) > 0) byId.set(it.id, { ...it, sourceUrl: part.sourceUrl || '' })
      } catch {
        /* 版本号比不了就保留先到的那条 */
      }
    }
  }
  return [...byId.values()]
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
