/**
 * 能力 · MCP 清单
 *
 * 为什么要有这一项：MCP 管理器（core/mcp/servers.js）早就是完整实现，
 * 设置页也能配、能测、能列工具，但 Agent 自己在「我有哪些外部工具」这件事上
 * 一直是瞎的 —— 它只能凭印象猜服务器 id，猜错就白跑一轮。
 *
 * 只列**本软件配置里**的那些（<数据根>/config.json 的 mcp.servers），
 * 不碰宿主 DSH 的 MCP 连接池：那是另一套进程、另一份配置，
 * 混进来会让「我自己的软件装了什么」变得说不清。
 *
 * 模式隔离直接复用 servers.js 的 visibleIn：
 *   没写 modes 的服务器 = 两个模式都能用；
 *   写了 modes 的只认列表里的那些。
 */
import { registerBundle } from '../registry.js'
import { listServersDetailed } from '../../mcp/servers.js'
import { ok, bad, clip } from '../util.js'

/** 取当前模式。理由同 skill-catalog.js：ctx.mode 可能是 'maintain'。 */
function realMode(ctx) {
  const m = String(ctx?.projectMode || '').toLowerCase()
  return m === 'novel' ? 'novel' : 'drama'
}

const MODE_LABEL = { drama: '短剧', novel: '小说' }

/** args/env 可能很长，列清单时只报「有几个」，细节留给设置页。 */
function brief(s) {
  const envKeys = s.env && typeof s.env === 'object' ? Object.keys(s.env) : []
  return {
    id: s.id,
    name: s.name || s.id,
    kind: s.kind || '',
    transport: s.transport || '',
    // 有 token 的只报「有」，不报值（redacted 已经换成 hasToken）
    hasToken: !!s.hasToken,
    enabled: s.enabled !== false,
    modes: Array.isArray(s.modes) ? s.modes : [],
    note: clip(s.note || '', 120),
    url: s.url ? clip(s.url, 120) : '',
    // 能不能起来：stdio 型的 command 现在翻不翻得到真实路径
    ready: !!(s.resolved && s.resolved.ok),
    missing: (s.resolved && s.resolved.missing) || [],
    argCount: Array.isArray(s.args) ? s.args.length : 0,
    envKeys,
  }
}

/** 按模式列一遍，给工具和详情页共用。 */
function collect(ctx, a) {
  const asked = String(a?.mode ?? '').trim().toLowerCase()
  const mode = asked === 'novel' || asked === 'drama' ? asked : realMode(ctx)
  const kw = String(a?.keyword ?? '').trim().toLowerCase()
  let all = []
  try {
    all = listServersDetailed(mode)
  } catch (e) {
    return { error: `读 MCP 配置失败：${clip(e?.message || e, 160)}` }
  }
  const hit = kw
    ? all.filter((s) => `${s.id} ${s.name} ${s.note}`.toLowerCase().includes(kw))
    : all
  return { mode, kw, hit }
}

registerBundle({
  id: 'mcp-catalog',
  name: 'MCP 清单',
  group: '基础能力',
  note: '本软件配了哪些 MCP 服务器，按当前模式列',
  version: '1.0.0',
  removable: true,
  defaultEnabled: true,
  // 详情页的「看当前清单」按钮走这里。只读：读配置，不动任何连接。
  api: {
    detail: (ctx) => collect(ctx, {}),
  },
  rows: [
    {
      id: 'mcp-list',
      kind: 'read',
      label: 'MCP 清单',
      callable: 'dsh_mcp_list',
      panel: 'capability-list',
      module: null,
    },
  ],
  tools: [
    {
      name: 'dsh_mcp_list',
      kind: 'read',
      label: '列出本模式的 MCP 服务器',
      desc:
        '列出本软件里当前模式能用的 MCP 服务器：id、名字、传输方式、开没开、能不能起来、缺什么。' +
        '不确定「有没有某个外部工具」时先调它，别凭印象猜 id —— 猜错会白跑一轮。' +
        '只列本软件配置里的服务器，不含宿主环境里的任何 MCP 连接。' +
        '传 mode 可以跨模式看一眼（"drama" / "novel"），不传就用当前项目模式。',
      params: {
        mode: '可选。"drama" 或 "novel"，不传就用当前项目模式',
        keyword: '可选。按 id/名字/备注里的词筛',
      },
      run: async (ctx, a) => {
        const got = collect(ctx, a)
        if (got.error) return bad(got.error)
        const { mode, kw, hit } = got
        if (!hit.length) {
          return ok(
            `${MODE_LABEL[mode]}模式下一个 MCP 服务器都没有${kw ? `（关键词「${kw}」没筛到）` : ''}`,
            {
              mode,
              count: 0,
              keyword: kw || null,
              hint: kw
                ? '换个词试试，或者不传 keyword 看全部'
                : '在 设置 → MCP 里加一台，填 command（本地）或 url（远程）',
            }
          )
        }
        const on = hit.filter((s) => s.enabled !== false).length
        const broken = hit.filter((s) => s.enabled !== false && s.resolved && !s.resolved.ok)
        const rows = hit.map(brief)
        const head =
          `${MODE_LABEL[mode]}模式 ${hit.length} 台 MCP（${on} 台开着` +
          `${broken.length ? `，${broken.length} 台起不来` : ''}）`
        return ok(head, {
          mode,
          count: hit.length,
          keyword: kw || null,
          servers: rows,
          hint: broken.length
            ? `起不来的那几台看 missing：${broken.map((s) => `${s.id}（${(s.resolved.missing || []).join('、') || '原因不明'}）`).join('；')}`
            : '要看某台给了哪些工具，用 mcp_tools(id)；要真调一次用 mcp_call',
        })
      },
    },
  ],
})
