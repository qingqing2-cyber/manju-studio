/**
 * Agent 的「插件」工具组 —— 与 MCP 是两套完全不同的东西，故意分开写、分开命名。
 *
 * 区别（这决定了它们该不该出现在同一页、能不能混着讲）：
 *
 *   | | 插件 (plugin) | MCP 服务 (mcp) |
 *   |---|---|---|
 *   | 是什么 | 装进 `userdata/plugins/` 的文件/目录 | 一条要 spawn 或要连的命令 |
 *   | 谁提供 | 插件市场 / 用户自己的文件 | 外部进程（ComfyUI、可灵、filesystem…） |
 *   | 怎么用 | 宿主 import() 进来直接调函数 | 走 JSON-RPC 问对方要工具清单再调 |
 *   | 在哪看 | 设置 → 插件 | 设置 → MCP |
 *
 * 工具名一律 `plugin_*`，label 里写「插件」，desc 里明说「不是 MCP」——
 * 模型对 mcp_* 那一套已经有印象，不给它明确的反面，它会两边混着编。
 */
import { listToolPlugins, callToolPlugin, loadToolPlugin, forgetToolPlugin } from '../plugin-runtime.js'
import { dataRoot } from '../store.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

/** 插件返回的正文整段进上下文前要压一压：这里只给前 4000 字。 */
const clip = (s, n = 4000) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}\n…（共 ${t.length} 字，已截断）` : t
}

export const PLUGIN_TOOLS = [
  {
    name: 'list_plugins',
    kind: 'read',
    label: '看装了哪些插件',
    desc:
      '列出**装进这个软件的插件**（`userdata/plugins/` 下的文件型插件），含名字、版本、说明、它需要什么参数。\n' +
      '**这不是 MCP**：MCP 是外部进程，用 mcp_servers 看。插件是装进软件里、宿主直接调用的一段代码，用 call_plugin 调。\n' +
      '用户问「我装的插件能不能用」「有没有装某个插件」时先看这里。',
    params: {},
    run: async () => {
      const list = listToolPlugins(dataRoot())
      if (!list.length) {
        return bad(
          '还没装任何可调用的工具插件（`plugins/tool/*.tool.js`）。让用户去 设置 → 插件市场 装一个，或者 设置 → 插件 → 从文件安装。',
        )
      }
      return ok(`装了 ${list.length} 个工具插件`, {
        plugins: list.map((p) => ({
          name: p.name,
          file: p.fileName,
          version: p.version,
          description: p.description,
          params: p.params,
          hasSettings: p.hasForm,
        })),
      })
    },
  },
  {
    name: 'read_plugin',
    kind: 'read',
    label: '看一个插件怎么用',
    desc:
      '看某个插件声明的参数、它当前的设置值、以及它到底导出了什么函数。**调之前不确定怎么传参就先看这个** —— ' +
      '插件作者写的 params 是他自己的约定，瞎猜参数名它可能直接抛错。\n' +
      '这是**软件里装的插件**，不是 MCP 服务：MCP 那边看工具用 mcp_tools。',
    params: { name: '插件名，例如 hello（也可以写 hello.tool.js）' },
    run: async (_ctx, a) => {
      const name = String(a?.name ?? a?.plugin ?? '').trim()
      if (!name) return bad('要给插件名，先 list_plugins 看有哪些')
      try {
        const p = await loadToolPlugin(dataRoot(), name)
        return ok(`插件「${p.meta.name || p.fileName}」`, {
          file: p.fileName,
          version: p.meta.version || '',
          description: p.meta.description || '',
          params: p.meta.params || {},
          settings: p.config,
          exports: Object.keys(p.mod || {}).filter((k) => k !== 'default'),
          hasDefault: Boolean(p.mod?.default),
        })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'call_plugin',
    kind: 'text',
    label: '调一个插件',
    desc:
      '**真正执行插件**：把参数交给插件自己的函数，拿它的返回值。这是「插件」这一类唯一能干活的口子 —— ' +
      'list_plugins 只是清单，read_plugin 只是说明书。\n' +
      '参数怎么传：插件声明了 params 就按它的键名传（一个对象）；没声明就传 {input:"一段文字"}。\n' +
      '**这不是 MCP 的 mcp_call**：那个是去问外部服务，这个是调软件里装好的插件。',
    params: {
      name: '插件名，例如 hello',
      args: '传给插件的参数对象，例如 {"input":"你好"}；插件有 params 时按它的键名写',
    },
    run: async (_ctx, a) => {
      const name = String(a?.name ?? a?.plugin ?? '').trim()
      if (!name) return bad('要给插件名，先 list_plugins')
      let args = a?.args
      if (typeof args === 'string') {
        // 模型经常把 args 写成 JSON 字符串（尤其参数多的时候），这里认一下
        try {
          args = JSON.parse(args)
        } catch {
          args = { input: args }
        }
      }
      if (!args || typeof args !== 'object') args = {}
      try {
        const r = await callToolPlugin(dataRoot(), name, args)
        return ok(`插件「${r.fileName}」返回了 ${r.chars} 字`, {
          plugin: r.fileName,
          output: clip(r.text),
          settings: r.config,
        })
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
  {
    name: 'reload_plugin',
    kind: 'read',
    label: '重载一个插件',
    desc:
      '把插件的模块缓存丢掉，下次调用时重新从磁盘读。**用户刚改了插件文件、或者刚装了一个新版本**，' +
      '用这个让改动立刻生效，不用重启软件。\n' +
      '管的是**装进软件的插件**，与 MCP 服务无关（MCP 那边改配置直接生效，不需要重载）。',
    params: { name: '插件名，例如 hello' },
    run: async (_ctx, a) => {
      const name = String(a?.name ?? a?.plugin ?? '').trim()
      if (!name) return bad('要给插件名')
      try {
        const gone = forgetToolPlugin(dataRoot(), name)
        if (!gone) return bad(`没有这个插件在缓存里：${name}（可能本来就没加载过，直接 call_plugin 也行）`)
        return ok(`已清掉「${name}」的缓存，下次调用会重新读盘`)
      } catch (e) {
        return bad(String(e?.message || e))
      }
    },
  },
]
