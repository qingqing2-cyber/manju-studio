/**
 * 外部插件兼容层（2026-12-06）。
 *
 * 背景：插件市场里有 13 个「外部宿主格式」的工具插件，它们的产物是：
 *   1) 第一行元数据用 `/*! toonflowTool:{...} *\/`，不是本宿主的 `manjuTool:`
 *   2) 从 `toonflow:tool-zod` 取 zod（自定义协议，Node 不认）
 *   3) `export default { validateConfig, createTools(ctx) }`，不是本宿主的 `run(input)`
 *
 * 这里把三件事接起来，让它们不用改一个字节就能装进来跑：
 *   - `prepareExternalModule(file)`：把自定义协议改写成指向本仓库的垫片，落到缓存目录
 *     再 import（不修改插件文件本身，卸载后缓存自然失效）
 *   - `makeToolContext(workspaceRoot)`：它们要的 `ctx.files.*`，限制在工作区内
 *   - `adaptExternalTool(mod, ctx)`：把 `createTools()` 的产物包成本宿主的 `run(input)`
 *
 * 为什么要限制工作区：这些工具从网上下载，代码里 `readFile(path)` 的 path 直接来自
 * 模型给的参数。不设边界的话，一个插件就能读整块硬盘。它们的用途都是「处理当前项目
 * 的素材」，限制在项目目录里不会挡掉正常用法。
 */
import fs from 'node:fs/promises'
import fss from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 自定义协议 → 本仓库垫片的映射。没列出的 `toonflow:*` 一律指到「没有实现」的替身。 */
const SHIMS = {
  'toonflow:tool-zod': path.join(HERE, 'tool-zod.mjs'),
  'toonflow:unknown': path.join(HERE, 'unsupported.mjs'),
}

function specifierOf(spec) {
  const shim = SHIMS[String(spec).trim()]
  return pathToFileURL(shim || SHIMS['toonflow:unknown']).href
}

/**
 * 把源码里的 `toonflow:*` 说明符换成绝对 file:// 地址。
 * 只认静态 import / export-from —— 这些产物都是打包后的 ESM，没有动态 import。
 */
export function rewriteExternalSpecifiers(source) {
  const src = String(source ?? '')
  let hits = 0
  const out = src.replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])(toonflow:[^"']+)\2/g, (_m, lead, q, spec) => {
    hits++
    return `${lead}${q}${specifierOf(spec)}${q}`
  })
  return { code: out, hits }
}

/**
 * 需要改写时，把改写后的副本写到缓存目录并返回可 import 的地址；不需要改写就返回原文件。
 *
 * 缓存按「原文件绝对路径 + 内容哈希」命名：插件升级后哈希变了自然用新文件，
 * 不会出现「装了新版还在跑旧代码」。
 */
export async function prepareExternalModule(absFile, cacheRoot, stamp = '') {
  const src = await fs.readFile(absFile, 'utf8')
  const { code, hits } = rewriteExternalSpecifiers(src)
  if (!hits) return { url: `${pathToFileURL(absFile).href}${stamp}`, compat: false }
  const hash = crypto.createHash('sha1').update(absFile).update('\0').update(code).digest('hex').slice(0, 16)
  const dir = path.join(cacheRoot, 'plugin-compat')
  await fs.mkdir(dir, { recursive: true })
  const target = path.join(dir, `${hash}.mjs`)
  if (!fss.existsSync(target)) {
    // 头注释写清「这是缓存副本，别改」——排查时最容易被误当成插件源码。
    await fs.writeFile(
      target,
      `/* 由 core/compat/external-plugin.js 生成：把 toonflow:* 协议改成本机垫片。源文件：${absFile} */\n${code}`,
      'utf8',
    )
  }
  return { url: `${pathToFileURL(target).href}${stamp}`, compat: true }
}

/** 工作区内的路径解析：越界就抛错，错误文案直接给用户看。 */
export function resolveInWorkspace(root, rel) {
  const base = path.resolve(root || process.cwd())
  const raw = String(rel ?? '').replaceAll('\\', '/').trim()
  if (!raw) throw new Error('路径不能为空')
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.startsWith('//')) {
    throw new Error('只接受工作区内的相对路径（不要传绝对路径）')
  }
  const abs = path.resolve(base, raw)
  const relCheck = path.relative(base, abs)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('路径跑到工作区外面去了')
  return abs
}

const IMAGE_MAGIC = [
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46] },
  { mime: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46] },
  { mime: 'image/bmp', bytes: [0x42, 0x4d] },
]

async function detectImageMimeType(root, rel) {
  const abs = resolveInWorkspace(root, rel)
  const fh = await fs.open(abs, 'r')
  try {
    const buf = Buffer.alloc(16)
    await fh.read(buf, 0, 16, 0)
    for (const it of IMAGE_MAGIC) {
      if (it.bytes.every((b, i) => buf[i] === b)) {
        if (it.mime === 'image/webp' && buf.toString('latin1', 8, 12) !== 'WEBP') continue
        return it.mime
      }
    }
    if (buf.toString('latin1', 4, 8) === 'ftyp') return 'image/avif'
    return ''
  } finally {
    await fh.close()
  }
}

/**
 * 外部工具插件要的上下文。只实现它们真的会用的那几个：files.* / workspace / fetch。
 * 多给几个别名不会造成误用（它们只用自己认识的），少给一个就整条链跑不起来。
 */
export function makeToolContext(workspaceRoot, config = {}) {
  const root = path.resolve(workspaceRoot || process.cwd())
  fss.mkdirSync(root, { recursive: true })

  const files = {
    root,
    resolve: (p) => resolveInWorkspace(root, p),
    async stat(rel) {
      const st = await fs.stat(resolveInWorkspace(root, rel))
      // 外部插件把返回值当 fs.Stats 用（`st.isDirectory()`），所以这里给方法、不给布尔字段。
      return {
        size: st.size,
        mtimeMs: st.mtimeMs,
        mode: st.mode,
        isFile: () => st.isFile(),
        isDirectory: () => st.isDirectory(),
        isSymbolicLink: () => st.isSymbolicLink(),
      }
    },
    async exists(rel) {
      try {
        await fs.access(resolveInWorkspace(root, rel))
        return true
      } catch {
        return false
      }
    },
    async readFile(rel, asText = false, opts = {}) {
      const abs = resolveInWorkspace(root, rel)
      const max = Number(opts?.maxBytes) || 0
      if (max > 0) {
        const st = await fs.stat(abs)
        if (st.size > max) throw new Error(`文件超过上限：${st.size} > ${max}`)
      }
      const buf = await fs.readFile(abs)
      return asText ? buf.toString('utf8') : new Uint8Array(buf)
    },
    async writeFile(rel, data) {
      const abs = resolveInWorkspace(root, rel)
      await fs.mkdir(path.dirname(abs), { recursive: true })
      await fs.writeFile(abs, data)
      return { path: rel, bytes: data?.byteLength ?? data?.length ?? 0 }
    },
    async readdir(rel = '.') {
      const rows = await fs.readdir(resolveInWorkspace(root, rel), { withFileTypes: true })
      return rows.map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() }))
    },
    async mkdir(rel) {
      await fs.mkdir(resolveInWorkspace(root, rel), { recursive: true })
      return true
    },
    async unlink(rel) {
      await fs.unlink(resolveInWorkspace(root, rel))
      return true
    },
    async rename(from, to) {
      await fs.rename(resolveInWorkspace(root, from), resolveInWorkspace(root, to))
      return true
    },
    detectImageMimeType: (rel) => detectImageMimeType(root, rel),
  }

  return {
    // 外部插件的 createTools(ctx) 普遍从 ctx.config 里取配置并用 zod 解析（不是第二参数）。
    config,
    workspace: root,
    workspaceRoot: root,
    files,
    fs: files,
    fetch: (...a) => fetch(...a),
    log: (...a) => console.log('[plugin]', ...a),
    env: process.env,
    paths: { join: (...a) => a.join('/'), sep: '/' },
  }
}

/** 外部插件的默认配置：元数据里 configRules 每项的 field + value（隐藏项也算，它们是运行状态）。 */
export function configDefaults(meta) {
  const out = {}
  const rules = Array.isArray(meta?.configRules) ? meta.configRules : []
  for (const r of rules) {
    if (!r || typeof r !== 'object' || !r.field) continue
    if (r.value !== undefined) out[r.field] = r.value
  }
  return out
}

/**
 * 把一个 `export default { createTools }` 的外部工具插件包成本宿主的 run(input, config)。
 *
 * 返回的 `run` 语义：
 *   - 插件只产出一个子工具：input 就是它的参数对象
 *   - 插件产出多个：input 里用 `tool` 选，`args` 传参数；不写 `tool` 用第一个
 * 结果统一压成文本（Agent 侧只吃文本；execute 返回的 content 数组也照 MCP 的惯例拼起来）。
 *
 * 配置校验推迟到调用时：外部插件普遍是「配置不填就不让用」，而本宿主允许
 * 「先装上看清楚它要什么，再回设置页填」。装载就校验会把它们变成永远装不上。
 */
export function adaptExternalTool(mod, { workspaceRoot, config = {}, meta = null } = {}) {
  const def = mod?.default && typeof mod.default === 'object' ? mod.default : null
  if (!def || typeof def.createTools !== 'function') return null
  const fullConfig = { ...configDefaults(meta), ...(config || {}) }
  const ctx = makeToolContext(workspaceRoot, fullConfig)
  const tools = def.createTools(ctx) || []
  if (!Array.isArray(tools) || !tools.length) throw new Error('这个插件没有产出任何工具（createTools 返回空）')

  const textOf = (r) => {
    if (r == null) return ''
    if (typeof r === 'string') return r
    if (Array.isArray(r?.content)) {
      return r.content
        .map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : c?.type ? `[${c.type}]` : ''))
        .filter(Boolean)
        .join('\n')
    }
    try {
      return JSON.stringify(r, null, 2)
    } catch {
      return String(r)
    }
  }

  async function run(input = {}) {
    const a = input && typeof input === 'object' ? input : { input }
    const picked = tools.length > 1 && a.tool ? tools.find((t) => t.name === a.tool) : tools[0]
    if (!picked) throw new Error(`这个插件没有叫「${a.tool}」的工具。它有：${tools.map((t) => t.name).join('、')}`)
    // 配置错误只在真的要跑的时候抛：先让人把它装进来看清要填什么。
    if (typeof def.validateConfig === 'function') def.validateConfig(fullConfig)
    const args = tools.length > 1 && a.args && typeof a.args === 'object' ? a.args : tools.length > 1 ? a : a
    const signal = AbortSignal.timeout(120000)
    const r = await picked.execute(ctx, args, signal)
    return textOf(r)
  }

  return {
    run,
    tools,
    list: () => tools.map((t) => ({ name: t.name, label: t.label, description: t.description, parameters: t.parameters })),
  }
}
