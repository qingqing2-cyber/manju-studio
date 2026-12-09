/**
 * 联网工具 —— **所有 Agent 共用**（制作、写作、剪辑、通用/维护）。
 *
 * 为什么单独一个文件：原来 web_search / read_url 只写在 MAINTAIN_TOOLS 里，
 * 于是制作 Agent、写作 Agent、剪辑师都没有联网搜索能力（用户 m37514：
 * 「所有 agent 是不是都可以联网搜索，不能的话要加上」）。
 * 从一个地方导出，四张表各自拼进去，行为只有一份，不会漂。
 *
 * 不花 key、不要用户配 API：走的是 core/net/search.js 里的公开接口。
 */

import { webSearch, fetchText } from '../net/search.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n = 400) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…（共 ${t.length} 字）` : t
}

export const NET_TOOLS = [
  {
    name: 'web_search',
    kind: 'read',
    label: '上网搜',
    desc:
      '用公开搜索接口搜网页，返回标题 / 网址 / 摘要。查「这个说法对不对」「这个工具叫什么」「这个报错怎么解」用它。' +
      '不花 key，也不要用户配 API。搜完别把摘要当结论 —— 要用事实就用 read_url 打开原文核一遍。',
    params: { query: '要搜的话，越具体越好，别写一句话', limit: '要几条，默认 8' },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('要给 query')
      try {
        const list = await webSearch(q, { limit: Number(a?.limit) || 8, signal: ctx?.signal })
        if (!list.length) return bad(`「${q}」没搜到东西。换个说法，或者直接把要点说清楚。`)
        return ok(`搜到 ${list.length} 条`, { results: list })
      } catch (e) {
        return bad(`搜索失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_url',
    kind: 'read',
    label: '读一个网页',
    desc: '抓一个 http(s) 地址的正文（最多 2MB，超时 30 秒），用来读文档、README、说明页。只放行 http(s)，不读本机文件（本机文件用 read_file）。',
    params: { url: '要读的地址' },
    run: async (ctx, a) => {
      const url = String(a?.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) return bad('只认 http(s) 地址')
      try {
        const r = await fetchText(url, { signal: ctx?.signal })
        const head = r.note ? `（${r.note}）` : ''
        return ok(`读到 ${r.text.length} 字${head}`, { text: clip(r.text, 12000), url, finalUrl: r.finalUrl || url })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
]
