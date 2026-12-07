/**
 * 外部 MCP 服务器能力层 —— 把参考实现（以及任何说 MCP 的服务）接进软件。
 *
 * ## 为什么是这一层，而不是把 packages/mcp 的 TS 源码搬过来
 *
 * 参考实现的 packages/mcp 是给**宿主当服务端**用的（Express Router + Bearer + sessions），
 * 依赖 Bun workspace 包（@toonflow/file / @modelcontextprotocol/sdk v2 / zod）和一整套
 * monorepo 构建。我们是 Electron + 原生 ESM，没有 Bun、没有那些 workspace 包。
 * 整包搬进来只会多一堆跑不起来的依赖。
 *
 * 但它对外说的那套**契约**是标准的 MCP（JSON-RPC：initialize / tools/list /
 * tools/call / resources/list / resources/read），而且我们 `core/mcp/client.js` 已经
 * 把 stdio + HTTP Streamable 两种传输都实现了。所以这边只落「配置 + 预设 + 脱敏 +
 * 连接测试 + 调用」，一行第三方依赖都不加。
 *
 * ## 参考实现的两条连接形态（见 vendor/toonflow/mcp/README.md）
 *
 *  ① HTTP Streamable：`http://127.0.0.1:10588/mcp`，仅回环，设置→MCP 里复制 Bearer 凭证。
 *     默认开关是关的，用户要在参考实现里先打开。
 *  ② stdio 桥：`node build/mcp/stdio.js --runtime <运行信息文件绝对路径>`，
 *     运行信息文件在参考实现的 data/mcpRuntime*.json，内容 {pid,url,token}。
 *
 * 两种都用同一份配置形状，transport 决定怎么连。
 *
 * ## 一条硬规矩：凭证绝不回到渲染层 / 模型上下文
 *
 * token 只进主进程、只用于握手请求头。listServers() 给界面/模型看的是脱敏视图
 * （hasToken 布尔，不给明文）。报错里的 url / token 也要抹掉（照参考实现
 * getMcpError 的 [REDACTED] 思路），免得一次连接失败把凭证写进日志或对话。
 *
 * ## 短连接
 *
 * 每次操作「连 → 用 → 关」，不常驻。MCP 的 HTTP 是无状态 POST，stdio 桥也只是
 * 转发到本地服务，短连接够用且不会在 Electron 主进程里攒一堆僵尸连接。
 */

import path from 'node:path'
import { loadConfig, patchConfig } from '../store.js'
import { McpClient } from './client.js'
import { resolveServer, probeRuntime } from './resolve.js'

/** 参考实现本地画布服务的一键预设。token 留空 = 等用户去参考实现设置里复制。 */
export const TOONFLOW_PRESET = {
  // id/kind 会显示在设置页（形如「external-canvas · 远程 http」），
  // 2026-12-06 起不再用别人的产品名；旧配置里的老 id 由 servers() 迁移。
  id: 'external-canvas',
  name: '外部画布服务',
  kind: 'external-canvas',
  transport: 'http',
  url: 'http://127.0.0.1:10588/mcp',
  token: '',
  enabled: true,
  note: '在对方软件里：设置 → MCP → 打开开关，把访问凭证复制到本页 Token 栏。端口通常是 10588。',
}

/** 允许的配置字段白名单 —— 别让界面把奇怪的键塞进配置。 */
/**
 * 允许的配置字段白名单 —— 别让界面把奇怪的键塞进配置。
 *
 * modes（2026-12-01 加）：这台服务归哪个模式用。省略 = 两个模式都能看见，
 * 所以老配置一个字都不用改。写 ['drama'] 的服务，小说模式的 Agent
 * 在 mcp_servers 里看不到它、mcp_tools 也连不上 —— 跟 skill 目录隔离
 * 是同一个道理：只靠人设里写「别调出图工具」拦不住模型，得在取数据那一层拦。
 */
const FIELDS = ['id', 'name', 'kind', 'transport', 'url', 'token', 'command', 'args', 'env', 'enabled', 'note', 'modes']

/** env 里这些键名一看就是凭证，给界面/模型看的时候只报键名不给值。 */
const SECRET_KEY = /key|token|secret|pass|auth/i

/** stdio 型服务器常常靠环境变量拿配置（COMFY_BIN、MINIMAX_API_KEY…），得原样传下去。 */
function cleanEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (!k || v === undefined || v === null) continue
    out[String(k)] = String(v)
  }
  return Object.keys(out).length ? out : undefined
}

function servers() {
  const cfg = loadConfig()
  return Array.isArray(cfg?.mcp?.servers) ? cfg.mcp.servers : []
}

function pick(s) {
  const out = {}
  for (const k of FIELDS) if (s[k] !== undefined) out[k] = s[k]
  return out
}

/** 给界面 / 模型看的视图：token 换成 hasToken，env 里的凭证键只留键名，绝不回明文。 */
export function redacted(s) {
  const { token, env, ...rest } = pick(s)
  const out = { ...rest, hasToken: Boolean(token) }
  if (env && typeof env === 'object') {
    const shown = {}
    for (const [k, v] of Object.entries(env)) shown[k] = SECRET_KEY.test(k) ? '***' : String(v)
    out.env = shown
  }
  return out
}

/** 报错脱敏：把配置里的 url / token 从异常信息里抹掉。 */
function safeErr(e, s) {
  let msg = String(e?.message || e)
  for (const secret of [s?.token, s?.url]) {
    if (secret && secret.length >= 4) msg = msg.split(secret).join('[REDACTED]')
  }
  return msg
}

function find(id, mode = '') {
  const s = servers().find((x) => x.id === String(id))
  if (!s) throw new Error(`没有这个 MCP 服务器：${id}。先 mcp:list 看有哪些。`)
  // 归属别的模式的服务，对当前模式来说等于不存在。
  // 报错文案要说清是「归别的模式」，不是「没配」—— 否则模型会去反复重试、
  // 或者跑去让用户「再加一个」，而它其实一直在那儿。
  if (mode && !visibleIn(s, mode)) {
    throw new Error(`${id} 属于${(s.modes || []).join('/')}模式，当前模式用不了它`)
  }
  // 停用 ≠ 卸载：配置还在，只是现在不连。文案要写「停用」而不是「没有」，
  // 否则模型会以为服务没了、跑去让用户重装一个。
  if (s.enabled === false) {
    throw new Error(`${id} 现在被停用了（配置还在）。要让它干活，请用户在 设置 → MCP 里点「启用」。`)
  }
  return s
}

/**
 * 配置形状 → McpClient.open 的参数。
 *
 * stdio 的 command / args 在这里过一次 `resolveServer()`：配置里可以只写
 * `node` / `python` / `uvx` 这种相对名，也可以写 `npm:<包名>`、`py:<模块名>`，
 * 真跑的时候才翻成本机绝对路径。这样换台机器、挪个盘都不会整体失效。
 * 解析不出来的项拼进报错里 —— 只说 ENOENT 等于什么都没说。
 */
function clientOpts(s) {
  const name = s.name || s.id || 'MCP'
  if (s.transport === 'stdio') {
    if (!s.command) throw new Error(`${name} 是 stdio 型但没填 command（可执行文件或 node 脚本路径）`)
    const r = resolveServer(s)
    if (r.missing.length) {
      throw new Error(`${name} 起不来：${r.missing.join('；')}`)
    }
    return {
      command: r.command,
      args: r.args,
      env: cleanEnv(s.env),
      name,
      timeoutMs: 20000,
    }
  }
  if (!s.url) throw new Error(`${name} 没填 url`)
  return { url: s.url, token: s.token || '', name, timeoutMs: 20000 }
}

function validate(s) {
  if (!s || typeof s !== 'object') throw new Error('服务器配置得是个对象')
  if (s.transport === 'stdio') {
    if (!String(s.command || '').trim()) throw new Error('stdio 型要填 command')
  } else {
    const u = String(s.url || '').trim()
    if (!/^https?:\/\//i.test(u)) throw new Error('url 得是 http(s):// 开头')
  }
  if (s.args !== undefined && !Array.isArray(s.args)) throw new Error('args 得是数组')
  if (s.env !== undefined && (typeof s.env !== 'object' || s.env === null || Array.isArray(s.env))) {
    throw new Error('env 得是对象（键值都是字符串）')
  }
}

// ------------------------------------------------------------------ 配置 CRUD

/**
 * 这台服务在某个模式下可不可见。
 *
 * 没写 modes 的按「两个模式都能用」算 —— 新增一个通用服务（文件、记忆、思考）
 * 不该逼着每个老配置去补字段。写了就只认列表里的那些。
 */
export function visibleIn(s, mode) {
  const list = Array.isArray(s?.modes) ? s.modes : null
  if (!list || !list.length) return true
  return list.includes(String(mode || 'drama'))
}

/**
 * 列出所有服务器（脱敏）。
 *
 * 传 mode 就只返回该模式可见的那些。不传保持老行为（全部）——
 * 设置页要显示全部并标出归属，Agent 则按模式取。
 *
 * 停用的（enabled === false）留在列表里并带 enabled:false：
 * 界面上要能看见它、再点回来；只有 `listEnabledServers` 才把它剔掉。
 */
export function listServers(mode = '') {
  const all = servers().map(redacted)
  if (!mode) return all
  return all.filter((s) => visibleIn(s, mode))
}

/**
 * 只给 Agent 看的那一份：该模式可见、且没被停用。
 *
 * 为什么要单独一个函数：`mcp_servers` 是模型决定「要不要用外部工具」的依据。
 * 把停用的也列给它，它会去调，然后拿到一句「被停用了」——白跑一轮。
 * 更糟的是它可能转头跟用户说「这个服务坏了」，而其实只是人自己关掉的。
 */
export function listEnabledServers(mode = '') {
  return listServers(mode).filter((s) => s.enabled !== false)
}

/**
 * 带「能不能起来」的列表 —— 给设置界面用。
 *
 * 跟 listServers 的区别只有一点：每条多一个 `resolved`，说明这台服务的
 * command 现在会翻成哪个真实路径、缺什么。纯本地 stat，不连服务、不发请求。
 *
 * 单独开一个函数而不是塞进 redacted()：那个视图也会喂给模型，
 * 往里加一坨绝对路径只会占上下文，对模型判断没帮助。
 */
export function listServersDetailed(mode = '') {
  const raw = servers()
  const list = raw.map((s) => {
    const view = redacted(s)
    if (s.transport === 'stdio') {
      try {
        const r = resolveServer(s)
        view.resolved = {
          ok: r.missing.length === 0,
          command: r.command,
          args: r.args,
          notes: r.notes,
          missing: r.missing,
        }
      } catch (e) {
        view.resolved = { ok: false, command: '', args: [], notes: [], missing: [String(e?.message || e)] }
      }
    } else {
      view.resolved = { ok: true, command: '', args: [], notes: [], missing: [] }
    }
    return view
  })
  if (!mode) return list
  return list.filter((s) => visibleIn(s, mode))
}


/** 新增或覆盖一台（按 id）。返回脱敏后的列表。 */
export function upsertServer(input) {
  const s = pick(input)
  s.id = String(s.id || '').trim() || `mcp-${Date.now().toString(36)}`
  const all = servers()
  const i = all.findIndex((x) => x.id === s.id)
  // 先跟已存配置合并，再校验合并结果 —— 否则只传 {id, token} 这种增量更新
  // 会因为 s 里没有 url 被误判成「没填 url」。合并也顺带保留没传的敏感字段。
  const merged = i >= 0 ? { ...all[i], ...s } : s
  merged.name = String(merged.name || '').trim() || merged.id
  merged.kind = merged.kind || 'custom'
  merged.transport = merged.transport === 'stdio' ? 'stdio' : 'http'
  merged.enabled = merged.enabled !== false
  validate(merged)
  if (i >= 0) all[i] = merged
  else all.push(merged)
  patchConfig({ mcp: { servers: all } })
  return listServers()
}

/** 一键加参考实现预设（已存在就更新为预设的默认 url / note，不动用户填的 token）。 */
export function addToonflow() {
  const all = servers()
  const i = all.findIndex((x) => x.id === TOONFLOW_PRESET.id)
  if (i >= 0) {
    all[i] = { ...all[i], ...TOONFLOW_PRESET, token: all[i].token || '' }
  } else {
    all.push({ ...TOONFLOW_PRESET })
  }
  patchConfig({ mcp: { servers: all } })
  return listServers()
}

export function removeServer(id) {
  const all = servers().filter((x) => x.id !== String(id))
  patchConfig({ mcp: { servers: all } })
  return listServers()
}

// ------------------------------------------------------------------ 可移植解析

/**
 * 一台服务「现在能不能起来」——不真连，只看命令能不能翻成本机路径。
 *
 * 界面上每张服务卡都调这个：能解析就显示它实际会用哪个 node / 哪个 js，
 * 解析不出来就把「缺什么」直接写在卡片上。以前这种情况只会在点「测试」时
 * 变成一个 spawn ENOENT，人根本不知道该去装什么。
 */
export function resolveInfo(id) {
  const s = servers().find((x) => x.id === String(id))
  if (!s) return { ok: false, error: `没有这个 MCP 服务器：${id}` }
  if (s.transport !== 'stdio') return { ok: true, transport: 'http', command: '', args: [], notes: [], missing: [] }
  const r = resolveServer(s)
  return {
    ok: r.missing.length === 0,
    transport: 'stdio',
    command: r.command,
    args: r.args,
    notes: r.notes,
    missing: r.missing,
  }
}

/** 这台机器当前的解析环境（设置页给一段「环境」提示用）。 */
export function runtimeInfo() {
  return probeRuntime()
}

/**
 * 把「用户手填/手选的一条」整理成能存进配置的形状。
 *
 * 界面上的「添加 MCP 服务」只需要交这几样：名字、传输方式、命令或 URL。
 * 剩下的（id 生成、modes 默认、去掉空字段）都在这里收口，
 * 免得两个页面各写一份、各漏一处。
 */
export function normalizeDraft(draft = {}) {
  const transport = draft.transport === 'stdio' ? 'stdio' : 'http'
  const out = {
    name: String(draft.name || '').trim(),
    transport,
    kind: 'custom',
    enabled: draft.enabled !== false,
    note: String(draft.note || '').trim(),
  }
  if (draft.modes !== undefined) {
    out.modes = Array.isArray(draft.modes) ? draft.modes.filter((m) => m === 'drama' || m === 'novel') : []
  }
  if (transport === 'stdio') {
    out.command = String(draft.command || '').trim()
    const args = Array.isArray(draft.args) ? draft.args : String(draft.args || '').split('\n')
    out.args = args.map((a) => String(a).trim()).filter((a) => a.length > 0)
    const env = cleanEnv(draft.env)
    if (env) out.env = env
  } else {
    out.url = String(draft.url || '').trim()
    if (draft.token) out.token = String(draft.token)
  }
  if (!out.name) throw new Error('给这个服务起个名字（随便叫什么都行，界面和模型都靠它认人）')
  if (transport === 'stdio' && !out.command) {
    throw new Error('stdio 型要填命令：可以是 node / python / uvx 这种相对名，也可以直接选一个可执行文件')
  }
  if (transport === 'http' && !/^https?:\/\//i.test(out.url)) {
    throw new Error('远程 http 的地址得是 http(s):// 开头')
  }
  return out
}

// ------------------------------------------------------------------ 真连接操作

/** 握手 + 列工具 + 列资源。界面「测试」按钮走这条 —— 不真连一次不算数。 */
export async function testServer(id, mode = '') {
  const s = find(id, mode)
  let c
  try {
    c = await McpClient.open(clientOpts(s))
    const tools = await c.listTools()
    const resources = await c.listResources()
    return {
      ok: true,
      id: s.id,
      name: s.name,
      transport: c.transport,
      protocolVersion: c.protocolVersion,
      serverInfo: c.serverInfo,
      tools: tools.map((t) => ({ name: String(t?.name || ''), description: clip(t?.description) })),
      resources: resources.map((r) => ({ uri: String(r?.uri || ''), name: String(r?.name || '') })),
    }
  } catch (e) {
    return { ok: false, id: s.id, name: s.name, error: safeErr(e, s) }
  } finally {
    c?.close()
  }
}

/** 列某台服务器的工具（脱敏、带描述）。 */
export async function serverTools(id, mode = "") {
  const s = find(id, mode)
  let c
  try {
    c = await McpClient.open(clientOpts(s))
    const tools = await c.listTools()
    return tools.map((t) => ({ name: String(t?.name || ''), description: clip(t?.description) }))
  } catch (e) {
    throw new Error(safeErr(e, s))
  } finally {
    c?.close()
  }
}

/**
 * 调一个工具。args 原样透传 —— 参考实现的业务工具形如
 * `{ target:{connectionId,directory,canvasId}, args:{...} }`，那是调用方按
 * 工具说明自己拼的，这里不替它猜形状。
 */
export async function serverCall(id, tool, args = {}, mode = "") {
  const s = find(id, mode)
  const name = String(tool || '').trim()
  if (!name) throw new Error('要调的工具名没给')
  let c
  try {
    c = await McpClient.open(clientOpts(s))
    const r = await c.callTool(name, args && typeof args === 'object' ? args : {})
    return clipResult(r)
  } catch (e) {
    throw new Error(safeErr(e, s))
  } finally {
    c?.close()
  }
}

/** 列资源。 */
export async function serverResources(id, mode = "") {
  const s = find(id, mode)
  let c
  try {
    c = await McpClient.open(clientOpts(s))
    const list = await c.listResources()
    return list.map((r) => ({ uri: String(r?.uri || ''), name: String(r?.name || ''), mimeType: r?.mimeType || '' }))
  } catch (e) {
    throw new Error(safeErr(e, s))
  } finally {
    c?.close()
  }
}

/** 按 URI 读一个资源。 */
export async function serverRead(id, uri, mode = "") {
  const s = find(id, mode)
  const u = String(uri || '').trim()
  if (!u) throw new Error('资源 URI 没给')
  let c
  try {
    c = await McpClient.open(clientOpts(s))
    return await c.readResource(u)
  } catch (e) {
    throw new Error(safeErr(e, s))
  } finally {
    c?.close()
  }
}

// ------------------------------------------------------------------ 小工具

const clip = (s, n = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** MCP 返回值可能是对象/数组/字符串，压成给模型看的短文本，别把整段灌进上下文。 */
function clipResult(r, n = 12000) {
  const text = typeof r === 'string' ? r : JSON.stringify(r, null, 2)
  return text.length > n ? `${text.slice(0, n)}…（共 ${text.length} 字）` : text
}
