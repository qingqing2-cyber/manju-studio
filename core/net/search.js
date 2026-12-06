/**
 * 联网检索 —— 给「维护者」这个 Agent 用的眼睛。
 *
 * 为什么不用现成的搜索 API：那些都要 key，用户装完软件不该再被要求去注册一家。
 * 所以这里只用**不需要 key、也不会因为改版就整片空白**的几条公开接口：
 *
 *   · Bing 的 RSS 输出（`?format=rss`）—— 返回的是规规矩矩的 XML，比抓 HTML 稳得多。
 *     HTML 版一改类名就全瞎，RSS 的结构十年没变过。
 *   · npm registry 的 `/-/v1/search` —— 查「有没有现成的 MCP 服务 / 插件」最准，
 *     因为它就是包本身，不是别人写的介绍页。
 *   · PyPI 的 `pypi/<name>/json` —— 只能按名字查，但确认「这个包到底存不存在、
 *     最新版是多少、装完命令叫什么」够用了。
 *   · GitHub 的 `search/repositories` —— 补 npm 与 PyPI 都没收录的东西（单文件脚本、
 *     还没发包的项目）。不带 token 时限速 10 次/分钟，够一个人用。
 *
 * 全部走 `fetchRetry`：网络抖一下不该让 Agent 得出「搜不到 = 不存在」的结论，
 * 那个结论会让它转而去编一个不存在的包名。
 *
 * 这里只负责「查到什么」，不负责「装」。装是 tools-maintain.js 的事 —— 查与改分开，
 * 才能在让人确认之前先把候选摆出来。
 */
import { fetchRetry } from '../http.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** XML/HTML 实体还原。搜索结果里 `&amp;` `&#39;` 满地都是，不还原会污染包名。 */
export function unescapeEntities(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&')
}

/** 从 XML 里按标签抠出所有 item。只认平铺结构，够用且不会误伤嵌套。 */
function tags(xml, name) {
  const out = []
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'gi')
  let m
  while ((m = re.exec(xml))) out.push(m[1])
  return out
}

function inner(block, name) {
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i')
  const m = re.exec(block)
  return m ? unescapeEntities(m[1]).trim() : ''
}

/**
 * 网页搜索（Bing RSS）。
 *
 * 返回 [{title, url, snippet}]。**不保证有结果**：关键词太窄、或者被限流，
 * 都会得到空数组 —— 调用方要能接受空，而不是把空当成「世界上没有这东西」。
 */
export async function webSearch(query, { limit = 8, signal } = {}) {
  const q = String(query ?? '').trim()
  if (!q) throw new Error('要给搜索词')
  const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss&count=${Math.min(20, Math.max(1, limit))}`
  const res = await fetchRetry(
    url,
    { headers: { 'user-agent': UA, accept: 'application/rss+xml, application/xml, text/xml' } },
    { attempts: 3, label: '网页搜索', signal },
  )
  const xml = await res.text()
  const items = tags(xml, 'item').slice(0, limit)
  return items.map((it) => ({
    title: clip(inner(it, 'title'), 160),
    url: inner(it, 'link'),
    snippet: clip(inner(it, 'description'), 320),
  }))
}

/**
 * 在 npm 上搜包 —— 找现成 MCP 服务的主路径。
 *
 * `keywords` 拼进查询串（npm 的搜索是全文匹配，`mcp server` 就够了）。
 * 每条都给出**能不能直接当命令用**：MCP 服务的 stdio 启动方式通常是
 * `npx -y <包名>`，但有些包有 bin 名字，所以把 bin 一起带出来。
 */
export async function npmSearch(query, { limit = 10, signal } = {}) {
  const q = String(query ?? '').trim()
  if (!q) throw new Error('要给搜索词')
  const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${Math.min(25, Math.max(1, limit))}`
  const res = await fetchRetry(url, { headers: { 'user-agent': UA } }, { attempts: 3, label: 'npm 搜索', signal })
  const data = await res.json()
  const list = Array.isArray(data?.objects) ? data.objects : []
  return list.slice(0, limit).map((o) => {
    const p = o?.package || {}
    return {
      name: String(p.name || ''),
      version: String(p.version || ''),
      about: clip(p.description, 240),
      keywords: (Array.isArray(p.keywords) ? p.keywords : []).slice(0, 8).map(String),
      // 装它要敲什么：MCP 配置里写 npm:<包名>，这里给的是同一件事的可读版本
      install: `npm i -g ${p.name}`,
      // 直接写进 MCP 命令行的样子（用户手填时抄这个）
      command: 'npx',
      args: `-y ${p.name}`,
      url: String(p.links?.npm || `https://www.npmjs.com/package/${p.name}`),
      monthly: Number(o?.downloads?.monthly || 0),
      updated: String(p.date || ''),
    }
  })
}

/** 确认一个 npm 包存在，并给出它的 bin 与入口。装之前先问一次，比装完报错强。 */
export async function npmPackage(name, { signal } = {}) {
  const n = String(name ?? '').trim()
  if (!n) throw new Error('要给包名')
  const res = await fetchRetry(
    `https://registry.npmjs.org/${encodeURIComponent(n).replace(/^%40/, '@')}`,
    { headers: { 'user-agent': UA, accept: 'application/json' } },
    { attempts: 2, label: 'npm 包信息', signal },
  )
  const d = await res.json()
  const latest = String(d?.['dist-tags']?.latest || '')
  const v = d?.versions?.[latest] || {}
  // bin 有两种写法：{"名字":"相对路径"} 或 "相对路径"（只有一个命令时）。
  // 统一成 {名字: 相对路径} —— 配 MCP 时真正要用的是**路径**，不是名字。
  const binMap =
    v?.bin && typeof v.bin === 'object'
      ? Object.fromEntries(Object.entries(v.bin).map(([k, val]) => [k, String(val)]))
      : v?.bin
        ? { [String(d?.name || n).split('/').pop()]: String(v.bin) }
        : {}
  return {
    name: String(d?.name || n),
    latest,
    about: clip(d?.description, 300),
    bin: Object.keys(binMap),
    binMap,
    main: String(v?.main || ''),
    // MCP 服务的入口经常不在 main 上（在 dist/index.js），所以两个都给
    files: Array.isArray(v?.files) ? v.files.slice(0, 12).map(String) : [],
    repository: String(v?.repository?.url || d?.repository?.url || ''),
    keywords: (Array.isArray(v?.keywords) ? v.keywords : []).slice(0, 10).map(String),
    versions: Object.keys(d?.versions || {}).length,
  }
}

/**
 * 在 PyPI 上确认一个包。只能按名字查 —— PyPI 没有公开的搜索 API，
 * 所以「不知道名字」的场景交给 webSearch / npmSearch。
 */
export async function pypiPackage(name, { signal } = {}) {
  const n = String(name ?? '').trim()
  if (!n) throw new Error('要给包名')
  const res = await fetchRetry(
    `https://pypi.org/pypi/${encodeURIComponent(n)}/json`,
    { headers: { 'user-agent': UA, accept: 'application/json' } },
    { attempts: 2, label: 'PyPI 包信息', signal },
  )
  const d = await res.json()
  const info = d?.info || {}
  return {
    name: String(info.name || n),
    latest: String(info.version || ''),
    about: clip(info.summary, 300),
    // MCP 服务在 PyPI 上的入口几乎都是 console_scripts，也就是「装完多一个 exe」
    requiresPython: String(info.requires_python || ''),
    projectUrl: String(info.project_url || info.home_page || `https://pypi.org/project/${n}/`),
    install: `pip install ${info.name || n}`,
    keywords: (Array.isArray(info.keywords) ? info.keywords : []).slice(0, 10).map(String),
  }
}

/** GitHub 仓库搜索 —— 补 npm/PyPI 都还没收录的（单文件脚本、刚起步的项目）。 */
export async function githubSearch(query, { limit = 8, signal } = {}) {
  const q = String(query ?? '').trim()
  if (!q) throw new Error('要给搜索词')
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${Math.min(20, Math.max(1, limit))}`
  const headers = { 'user-agent': UA, accept: 'application/vnd.github+json' }
  const token = String(process.env.GITHUB_TOKEN || '').trim()
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetchRetry(url, { headers }, { attempts: 2, label: 'GitHub 搜索', signal })
  const d = await res.json()
  const list = Array.isArray(d?.items) ? d.items : []
  return list.slice(0, limit).map((r) => ({
    name: String(r.full_name || ''),
    about: clip(r.description, 240),
    stars: Number(r.stargazers_count || 0),
    language: String(r.language || ''),
    updated: String(r.pushed_at || ''),
    url: String(r.html_url || ''),
    // 装它的最短路径：clone 下来直接跑，或者看它的 README 里给的 npx 命令
    clone: `git clone ${r.clone_url || ''}`,
  }))
}

/**
 * 列一个 GitHub 仓库目录里的条目（api.github.com/repos/{owner}/{repo}/contents/{dir}）。
 *
 * 不走 fetchText：那个函数会把目录结果直接翻成一段人看的文字，
 * 调用方要的是结构化的 name/type/path，所以这里单独出一条。
 */
export async function githubList(repo, dir = '', { signal } = {}) {
  const path = String(dir || '').replace(/^\/+|\/+$/g, '')
  const url = `https://api.github.com/repos/${repo}/contents${path ? '/' + path : ''}`
  const r = await fetchRawText(url, { maxBytes: 4 * 1024 * 1024, signal })
  // GitHub 在限流 / 仓库不存在 / 路径写错时回的是对象（甚至 HTML），
  // 直接 JSON.parse 会甩一句英文 "Unexpected token < in JSON" 给用户看。
  let json
  try {
    json = JSON.parse(r.text)
  } catch {
    const hint = /rate limit/i.test(r.text)
      ? 'GitHub 限流了，过几分钟再试（没登录时每小时只有 60 次）'
      : '这个地址不是目录，或者仓库 / 分支名写错了'
    throw new Error(hint)
  }
  if (!Array.isArray(json)) {
    // 对象里带 message 就是 GitHub 的正式报错，原样翻出来比「不是目录」有用
    const msg = String(json?.message || '')
    if (/rate limit/i.test(msg)) throw new Error('GitHub 限流了，过几分钟再试（没登录时每小时只有 60 次）')
    if (msg) throw new Error(`GitHub 说：${msg}`)
    throw new Error('这个地址不是目录')
  }
  return json.map((e) => ({
    name: String(e.name || ''),
    type: String(e.type || ''),
    path: String(e.path || ''),
    size: Number(e.size || 0),
    url: String(e.html_url || ''),
  }))
}

/**
 * 拉一个纯文本文件（README / SKILL.md / 单个 .js）。
 *
 * 只放行 http(s)，手动跟重定向（每跳都重新校验协议 —— 否则一个 302 就能把
 * https 降成 file:// 或者内网地址），30 秒超时，超限立刻中断。
 * 这几条与 main.js 里下载插件的 downloadPlugin 是同一套约束，抄过来是因为
 * 那个函数依赖 electron 的 net，在 core 里用不了。
 */
export async function fetchText(url, { maxBytes = 2 * 1024 * 1024, signal } = {}) {
  const asked = String(url ?? '').trim()
  // raw.githubusercontent 本机被 reset，先换成 api.github.com 的等价地址。
  const apiUrl = githubRawToApi(asked)
  const r = await fetchRawText(apiUrl || asked, { maxBytes, signal })
  const isGithubApi = /^https?:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/contents\//i.test(apiUrl || asked)
  if (!apiUrl && !isGithubApi) return r
  // 这类地址拿到的是 JSON，得把 base64 解出来才是文件本身。
  try {
    const json = JSON.parse(r.text)
    const dec = decodeGithubContents(json)
    if (dec.isDir) {
      const lines = dec.entries.map((e) => `${e.type === 'dir' ? '[目录]' : '      '} ${e.path}${e.size ? ` (${e.size}B)` : ''}`)
      return {
        text: `（这是一个目录，不是文件）\n${lines.join('\n')}`,
        finalUrl: r.finalUrl,
        bytes: r.bytes,
        note: '这个地址指向目录，已换成目录清单',
      }
    }
    return { text: dec.text, finalUrl: r.finalUrl, bytes: r.bytes, note: '经 api.github.com 读取' }
  } catch (e) {
    return { ...r, note: `github 接口返回的不是可解析的 JSON：${e?.message || e}` }
  }
}

async function fetchRawText(url, { maxBytes = 2 * 1024 * 1024, signal } = {}) {
  const start = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(start)) throw new Error('地址必须是 http(s)')
  let current = start
  for (let hop = 0; hop <= 5; hop++) {
    if (!/^https?:\/\//i.test(current)) throw new Error(`重定向到了不允许的协议：${current.slice(0, 60)}`)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true })
    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': UA },
        signal: ctrl.signal,
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`HTTP ${res.status} 但没给 Location`)
        current = new URL(loc, current).toString()
        continue
      }
      if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared > maxBytes) throw new Error(`文件太大（${(declared / 1048576).toFixed(1)}MB，上限 ${(maxBytes / 1048576).toFixed(0)}MB）`)
      const chunks = []
      let total = 0
      for await (const chunk of res.body) {
        total += chunk.length
        if (total > maxBytes) throw new Error(`文件超过 ${(maxBytes / 1048576).toFixed(0)}MB 上限，已中断`)
        chunks.push(Buffer.from(chunk))
      }
      return { text: Buffer.concat(chunks).toString('utf8'), finalUrl: current, bytes: total }
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('重定向次数太多（超过 5 跳）')
}

/**
 * 把 raw.githubusercontent.com 的地址换成 api.github.com 的等价地址。
 *
 * 为什么要有这一步：本机（以及很多国内网络）访问 raw.githubusercontent.com
 * 会被直接 reset（实测 ECONNRESET），而 api.github.com 是通的。同一个文件
 * 在两边都有，只是 API 版把内容放在 base64 的 content 字段里。
 * 不换的话，「读一个 GitHub 上的 SKILL.md」这个最常见的动作永远失败，
 * 模型会以为是自己搜错了，然后一直重搜 —— 这正是维护者死循环的根因之一。
 */
function githubRawToApi(url) {
  const m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i.exec(url)
  if (!m) return ''
  const [, owner, repo, ref, rest] = m
  return `https://api.github.com/repos/${owner}/${repo}/contents/${rest}?ref=${encodeURIComponent(ref)}`
}

/** 解 api.github.com 的 contents 响应：单个文件 → 文本；目录 → 条目清单。 */
function decodeGithubContents(json) {
  if (Array.isArray(json)) {
    return {
      isDir: true,
      entries: json.map((x) => ({ name: x.name, type: x.type, size: x.size || 0, path: x.path })),
    }
  }
  const enc = String(json?.encoding || 'base64')
  const raw = String(json?.content || '')
  const text = enc === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw
  return { isDir: false, text, name: json?.name || '', size: json?.size || text.length }
}

/** 下载成二进制（装插件/技能包要用）。约束同 fetchText。 */
export async function fetchBytes(url, { maxBytes = 20 * 1024 * 1024, signal } = {}) {
  const start = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(start)) throw new Error('地址必须是 http(s)')
  let current = start
  for (let hop = 0; hop <= 5; hop++) {
    if (!/^https?:\/\//i.test(current)) throw new Error(`重定向到了不允许的协议：${current.slice(0, 60)}`)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true })
    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': UA },
        signal: ctrl.signal,
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        if (!loc) throw new Error(`HTTP ${res.status} 但没给 Location`)
        current = new URL(loc, current).toString()
        continue
      }
      if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
      const declared = Number(res.headers.get('content-length') || 0)
      if (declared > maxBytes) throw new Error(`文件太大（${(declared / 1048576).toFixed(1)}MB，上限 ${(maxBytes / 1048576).toFixed(0)}MB）`)
      const chunks = []
      let total = 0
      for await (const chunk of res.body) {
        total += chunk.length
        if (total > maxBytes) throw new Error(`文件超过 ${(maxBytes / 1048576).toFixed(0)}MB 上限，已中断`)
        chunks.push(Buffer.from(chunk))
      }
      return { buf: Buffer.concat(chunks), finalUrl: current, bytes: total }
    } finally {
      clearTimeout(timer)
    }
  }
  throw new Error('重定向次数太多（超过 5 跳）')
}
