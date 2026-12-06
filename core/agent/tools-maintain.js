/**
 * 「维护者」这一套工具：上网找东西 + 把它装进来。
 *
 * 为什么单独一个文件、单独一组：
 *   制作 Agent 与写作 Agent 的工具表是「干活」的（出图、写正文），
 *   维护者的工具表是「改造这个软件本身」的（装 MCP、装 skill、装插件）。
 *   混在一张表里，模型在写小说时看到 install_skill 就会手痒 —— 这跟当初
 *   cloud_status 混进小说工具表是同一类错误。
 *
 * 三条设计约束：
 *   ① 搜索只用免 key 的公开接口（Bing RSS / npm registry / PyPI / GitHub）。
 *      用户装完软件不该再被要求去注册一个搜索 API。
 *   ② 装到应用自己的目录（<dataRoot>/mcp/node_modules、plugins/、skills/），
 *      不写全局。换机器时整个 userdata 拷走就还在；卸载也不会污染系统。
 *   ③ 装之前必须能说清「装的是什么、从哪来、会落到哪个目录」。装完必须
 *      回读一次确认真的在，不能凭 spawn 成功就宣布装好了。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { dataRoot } from '../store.js'
import { webSearch, npmSearch, npmPackage, pypiPackage, githubSearch, githubList, fetchText } from '../net/search.js'
import { listServersDetailed, normalizeDraft, upsertServer, removeServer } from '../mcp/servers.js'
import { listPlugins, installFile, setEnabled, uninstall as uninstallPlugin, guessType } from '../plugins.js'
import { listInstalledSkills, importSkillPack, uninstallSkill } from '../skills-pack.js'
import { listSkills } from './skills.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n = 240) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 装 npm 包用的私有目录 —— 和 resolve.js 找包时的第一站是同一个地方。 */
function mcpRoot() {
  return path.join(dataRoot(), 'mcp')
}

/**
 * 已知的公开 skill 仓库。
 *
 * 只认这种「一层目录 = 一个 skill，里面一个 SKILL.md」的结构 —— 网页搜索出来的
 * 结果九成是教程、在线工具、Word 网页版，读完才发现不是 skill，白费一轮。
 */
const SKILL_REPOS = [
  ['anthropics/skills', 'skills'],
  ['anthropics/skills', 'skills/.curated'],
]

/**
 * skill 装到哪个目录去。
 *
 * ctx.mode 现在是 'maintain'（维护者那套工具表的名字），不是 skill 目录的名字 ——
 * 直接把它传给 listSkills / importSkillPack 会去找一个叫 skills-maintain 的目录，
 * 装进去的 skill 在技能页里一个都看不见。所以退回项目自己的模式（drama / novel）。
 */
function skillMode(ctx) {
  const m = String(ctx?.projectMode || '').toLowerCase()
  return m === 'novel' ? 'novel' : 'drama'
}

/**
 * 跑一条命令，把输出收全。**不用 execSync**：npm 装包可能跑几十秒，
 * 同步会把这个 Electron 主进程卡住，界面直接假死。
 */
function run(cmd, args, { cwd, timeoutMs = 180000, env } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    let child
    const finish = (code, note) => {
      if (done) return
      done = true
      resolve({ code, out: out.slice(-4000), err: err.slice(-4000), note: note || '' })
    }
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: process.platform === 'win32',
      })
    } catch (e) {
      return finish(-1, `起不来：${e?.message || e}`)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { }
      finish(-1, `超过 ${Math.round(timeoutMs / 1000)} 秒还没结束，已经掐掉`)
    }, timeoutMs)
    child.stdout?.on('data', (b) => { out += b.toString('utf8') })
    child.stderr?.on('data', (b) => { err += b.toString('utf8') })
    child.on('error', (e) => { clearTimeout(timer); finish(-1, `起不来：${e?.message || e}`) })
    child.on('close', (code) => { clearTimeout(timer); finish(code ?? -1, '') })
  })
}

/** 从 npm 包信息里挑出「入口脚本」—— 配 MCP 真正要用的是文件路径，不是 bin 名字。 */
function entryOf(info, pickBin = '') {
  const map = info?.binMap || {}
  const names = Object.keys(map)
  if (!names.length) return info?.main ? { bin: '', rel: info.main } : null
  const want = pickBin && map[pickBin] ? pickBin : names[0]
  return { bin: want, rel: map[want] }
}

/** 判断一个已经装好的 npm 包在哪个 node_modules 下（装完回读用）。 */
function locateInstalled(pkgName) {
  const candidates = [
    path.join(mcpRoot(), 'node_modules', ...pkgName.split('/')),
    path.join(dataRoot(), 'mcp', 'node_modules', ...pkgName.split('/')),
  ]
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    } catch { }
  }
  return ''
}

/**
 * 从一条 MCP 配置里反推它用了哪个 npm 包 —— 卸载时要连包一起删。
 *
 * 只认两种写法，别的一律返回空：
 *   · args 里带 `npm:<包>[@版本][/子路径]` 前缀（新版配置都这么写）；
 *   · args 里有绝对路径穿过 `node_modules/<包名>`（老配置、或手动填的）。
 *
 * 认不出来就返回空数组，调用方只会少删一个目录，不会误删别人的东西 ——
 * 宁可留残留，也不能猜错包名把 node_modules 里别的包删掉。
 */
function pkgsOfServer(s) {
  const out = []
  const push = (name) => {
    const n = String(name || '').replace(/^@/, '@').trim()
    if (!n || !/^(@[\w.-]+\/)?[\w.-]+$/.test(n)) return
    if (!out.includes(n)) out.push(n)
  }
  for (const raw of Array.isArray(s?.args) ? s.args : []) {
    const arg = String(raw ?? '')
    const m = arg.match(/^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[\w.^~<>=|-]+)?(?:\/.*)?$/)
    if (m) { push(m[1]); continue }
    const seg = arg.split(/[\\/]node_modules[\\/]/)
    if (seg.length >= 2) {
      const rest = seg[seg.length - 1].split(/[\\/]/)
      if (rest[0]?.startsWith('@') && rest[1]) push(`${rest[0]}/${rest[1]}`)
      else if (rest[0]) push(rest[0])
    }
  }
  return out
}

export const MAINTAIN_TOOLS = [
  {
    name: 'web_search',
    kind: 'read',
    label: '上网搜',
    desc: '用 Bing 搜网页，返回标题 / 网址 / 摘要。查「有没有现成的 MCP 服务」「这个包叫什么名字」「某个报错怎么解」用它。不花 key，也不要用户配 API。搜完别急着装，先用 find_package 或 read_url 把事实核一遍。',
    params: { query: '要搜的话，越具体越好，别写一句话', limit: '要几条，默认 8' },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('要给 query')
      try {
        const list = await webSearch(q, { limit: Number(a?.limit) || 8, signal: ctx?.signal })
        if (!list.length) return bad(`「${q}」没搜到东西。换个说法，或者直接用 find_package 查包名。`)
        return ok(`搜到 ${list.length} 条`, { results: list })
      } catch (e) {
        return bad(`搜索失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'find_package',
    kind: 'read',
    label: '查一个包（npm / PyPI）',
    desc: '按名字查 npm 包或 PyPI 包的实情：最新版本、简介、bin 入口、仓库地址、有多少版本。给 name 就是精确查；给 query 就是在 registry 里搜。装 MCP 服务前必须先用它把包名和入口核清楚 —— 名字错一个字符装下去就是一堆红字。',
    params: { name: '包名，例如 @modelcontextprotocol/server-memory', query: '不知道确切名字时用它搜，例如 mcp server filesystem', registry: 'npm 或 pypi，默认 npm', limit: '搜几条，默认 10' },
    run: async (ctx, a) => {
      const reg = String(a?.registry ?? 'npm').toLowerCase() === 'pypi' ? 'pypi' : 'npm'
      const name = String(a?.name ?? '').trim()
      const query = String(a?.query ?? '').trim()
      try {
        if (name) {
          const info = reg === 'pypi' ? await pypiPackage(name, { signal: ctx?.signal }) : await npmPackage(name, { signal: ctx?.signal })
          const entry = reg === 'pypi' ? null : entryOf(info)
          return ok(`${info.name}@${info.latest}`, {
            package: {
              name: info.name,
              latest: info.latest,
              about: clip(info.about, 400),
              install: info.install,
              bin: info.bin || [],
              entry: entry ? `${info.name}/${entry.rel}` : '',
              main: info.main || '',
              repository: info.repository || info.projectUrl || '',
              versions: info.versions || 0,
              requiresPython: info.requiresPython || '',
            },
          })
        }
        if (!query) return bad('name 和 query 至少给一个')
        const list = await npmSearch(query, { limit: Number(a?.limit) || 10, signal: ctx?.signal })
        return ok(`搜到 ${list.length} 个包`, { results: list })
      } catch (e) {
        return bad(`查包失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'find_mcp_server',
    kind: 'read',
    label: '找一个 MCP 服务',
    desc: '在 npm 里搜现成的 MCP 服务，按「官方 / 星数 / 最近更新」帮你挑。返回每个候选的包名、最新版本、入口脚本、怎么装。挑中之后用 install_mcp_server 装。想找不在 npm 上的（GitHub 上的 Python 项目）就先 web_search，再用 read_url 看 README。',
    params: { query: '要什么能力，例如 文件系统 / 网页抓取 / 数据库 / 浏览器', limit: '给几个候选，默认 6' },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('要给 query')
      try {
        const list = await npmSearch(`${q} mcp server`, { limit: Number(a?.limit) || 6, signal: ctx?.signal })
        if (!list.length) return bad(`npm 上没搜到「${q}」相关的 MCP 服务。换英文关键词再试一次，或者 web_search。`)
        // 官方那批（@modelcontextprotocol/*）排在前面：它们最稳，不会半夜改名
        const ranked = [...list].sort((x, y) => {
          const o = (n) => (/^@modelcontextprotocol\//.test(n) ? 0 : 1)
          return o(x.name) - o(y.name)
        })
        return ok(`找到 ${ranked.length} 个候选`, {
          candidates: ranked.map((r) => ({
            name: r.name,
            version: r.version,
            about: clip(r.about, 200),
            install: r.install,
            url: r.url,
            monthly: r.monthly || 0,
            updated: r.updated || '',
          })),
        })
      } catch (e) {
        return bad(`搜 MCP 服务失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'install_mcp_server',
    kind: 'write',
    label: '装一个 MCP 服务',
    desc: '把一个 npm 上的 MCP 服务装进本应用（落在 userdata/mcp/node_modules，不写全局），同时登记到 MCP 配置里。给 package（包名）和 name（显示名）就够；command 默认 node，args 默认包里的入口脚本。装完会回读一次确认文件真的在，并把「起得来 / 起不来」报回来。装失败不要重试同一个包，先 find_package 核对名字。',
    params: { package: 'npm 包名', name: '显示名，例如「网页抓取」', modes: '给谁用：drama / novel / both，默认 both', env: '要传给它的环境变量对象，没有就不填' },
    run: async (ctx, a) => {
      const pkg = String(a?.package ?? '').trim()
      if (!pkg) return bad('要给 package（npm 包名）')
      if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(pkg)) return bad(`包名不像 npm 包名：${pkg}`)
      const shown = String(a?.name ?? '').trim() || pkg.split('/').pop()
      const root = mcpRoot()
      try {
        fs.mkdirSync(root, { recursive: true })
      } catch (e) {
        return bad(`建不了目录 ${root}：${e?.message || e}`)
      }
      // 已经有就不重复装：npm 会自己判，但省一次网络往返
      let already = Boolean(locateInstalled(pkg))
      let installNote = ''
      if (!already) {
        const r = await run('npm', ['install', '--prefix', root, '--no-audit', '--no-fund', pkg], { cwd: root })
        if (r.code !== 0) {
          const why = (r.err || r.out || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' / ')
          return bad(`装 ${pkg} 失败（npm 退出码 ${r.code}）：${why || r.note || '没有输出'}`)
        }
        installNote = '已下载'
      } else {
        installNote = '本机已有，直接登记'
      }
      const dir = locateInstalled(pkg)
      if (!dir) {
        return bad(`npm 说装完了，但在 ${root}\\node_modules 下找不到 ${pkg}。不要重试，先 find_package 核对包名。`)
      }
      // 回读 package.json 拿入口，别凭猜
      let info = null
      try {
        info = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      } catch (e) {
        return bad(`读 ${pkg} 的 package.json 失败：${e?.message || e}`)
      }
      const entry = entryOf(info)
      if (!entry) return bad(`${pkg} 没有 bin 也没有 main，它可能不是可执行的服务，是个库。`)
      const entryAbs = path.join(dir, entry.rel)
      if (!fs.existsSync(entryAbs)) {
        return bad(`${pkg} 的入口 ${entry.rel} 在磁盘上不存在（${entryAbs}）。`)
      }
      const want = String(a?.modes ?? 'both').toLowerCase()
      const modes = want === 'drama' ? ['drama'] : want === 'novel' ? ['novel'] : []
      let saved
      try {
        const draft = normalizeDraft({
          name: shown,
          transport: 'stdio',
          command: 'node',
          args: [entryAbs],
          env: a?.env && typeof a.env === 'object' ? a.env : undefined,
          modes,
          enabled: true,
          note: `维护者装的：${pkg}@${info.version || ''}`,
        })
        saved = upsertServer(draft)
      } catch (e) {
        return bad(`登记到 MCP 配置失败：${e?.message || e}`)
      }
      // 回读一次：真的在列表里、解析得出绝对命令，才算成
      let check = ''
      try {
        const one = listServersDetailed().find((s) => s.id === saved.id)
        check = one?.resolved?.ok ? '起得来' : `起不来：${(one?.resolved?.missing || []).join('；') || '未知'}`
      } catch { }
      return ok(`${shown} 已装好（${installNote}，${pkg}@${info.version || '?'}）· ${check}`, {
        id: saved.id,
        entry: entryAbs,
        dir,
        check,
        next: check === '起得来' ? '可以去 设置 → MCP 点「测」看它的工具清单' : '看 check 里的原因，多半是 node 版本或依赖没装全',
      })
    },
  },
  {
    name: 'find_skill',
    kind: 'read',
    label: '找一个 skill',
    desc: '两件事一起做：看本机装了哪些 skill，同时去 GitHub 上找现成的 skill 目录（anthropics/skills 那种仓库结构）。返回的 web 里每条都带 readUrl —— 那就是下一步要 read_url 的地址，直接拿它读，不要再搜第二次。**这个工具最多调两次**：第一次看完结果就挑一条往下走，第二次还没挑到就老实告诉主人「没找到合适的」。反复用不同的词搜同一个东西是浪费时间。',
    params: { query: '想找什么能力的 skill，用英文更准，例如 docx / pdf / excel' },
    run: async (ctx, a) => {
      const raw = String(a?.query ?? '').trim()
      const q = raw.toLowerCase()
      // 模型爱把中文说明一起塞进来（「docx Word 文档处理」），
      // 整串去比目录名永远不中 —— 拆成词，任一词命中就算。
      const tokens = q.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((t) => t.length >= 2)
      const out = {}
      try {
        const mine = (await listSkills(skillMode(ctx))) || []
        const hit = tokens.length
          ? mine.filter((s) => tokens.some((t) => `${s.name} ${s.description || ''}`.toLowerCase().includes(t)))
          : mine
        out.local = hit.slice(0, 40).map((s) => ({ name: s.name, description: clip(s.description, 160), enabled: s.enabled !== false }))
        out.localTotal = mine.length
      } catch (e) {
        out.localError = String(e?.message || e)
      }
      let repoOk = false
      if (q) {
        try {
          const found = []
          const all = []
          for (const [repo, dir] of SKILL_REPOS) {
            let list = []
            try {
              list = await githubList(repo, dir, { signal: ctx?.signal })
              repoOk = true
            } catch {
              continue
            }
            for (const e of list) {
              if (e.type !== 'dir') continue
              const nm = e.name.toLowerCase()
              all.push({ name: e.name, repo, path: e.path })
              if (!tokens.some((t) => nm.includes(t) || t.includes(nm))) continue
              found.push({
                name: e.name,
                repo,
                path: e.path,
                readUrl: `https://api.github.com/repos/${repo}/contents/${e.path}/SKILL.md`,
              })
            }
          }
          out.web = found
          // 没命中就把「这些仓库里到底有什么」摊给它看 —— 比丢一堆网页结果有用得多。
          out.available = all.slice(0, 40)
        } catch (e) {
          out.webError = String(e?.message || e)
        }
        // 只有连仓库都没读到（没网 / 限流）才退到网页搜索；
        // 读到了就不要再搜网页了，那些结果九成是教程和在线工具，不是 skill。
        if (!repoOk) {
          try {
            out.web = (await webSearch(`${raw} SKILL.md github skill`, { limit: 6, signal: ctx?.signal })).map((r) => ({
              name: r.title,
              readUrl: r.url,
              note: '网页结果，URL 不一定是 SKILL.md 本体，读之前先看一眼',
            }))
          } catch (e) {
            out.webError = String(e?.message || e)
          }
        }
      }
      const n = (out.local?.length || 0) + (out.web?.length || 0)
      if (!n) {
        const avail = (out.available || []).map((x) => x.name).join(' / ')
        return bad(
          `本机 ${out.localTotal || 0} 个 skill 里没有对得上「${raw}」的；` +
            (avail
              ? `现成的仓库里也只有这些：${avail}。\n` +
                `要么挑一个名字最接近的（直接用它的 readUrl），要么告诉主人「这个能力没有现成的 skill」。**不要再搜第二次。**`
              : `网上也没读到。别再搜了 —— 告诉主人没找到。`),
        )
      }
      const first = out.web?.[0]
      return ok(
        `本机 ${out.local?.length || 0} 个 / 网上 ${out.web?.length || 0} 条` +
          (first ? `。下一步：read_url {"url":"${first.readUrl}"} 看它长什么样，别重新搜。` : ''),
        { ...out, stopSearching: true },
      )
    },
  },
  {
    name: 'read_url',
    kind: 'read',
    label: '读一个网页或文件',
    desc: '抓一个 http(s) 地址的正文（最多 2MB，超时 30 秒），用来读 README、SKILL.md、registry 的 JSON。只放行 http(s)，不会去读本机文件。装之前用它把「这个仓库到底给的是什么」核一遍。',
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
  {
    name: 'install_skill',
    kind: 'write',
    label: '装一个 skill',
    desc: '两种给法：① url 指向一个 skill 包 JSON（manju-skills-pack 格式）；② name + content 直接给一份 SKILL.md 全文（必须有 --- name/description --- 的 frontmatter）。装到应用自己的 skills 目录，装完回读确认能列出来。',
    params: { url: 'skill 包地址（可选）', name: 'skill 名字（给 content 时用）', content: 'SKILL.md 全文（可选）', overwrite: '同名覆盖，默认 false' },
    run: async (ctx, a) => {
      const url = String(a?.url ?? '').trim()
      const content = String(a?.content ?? '')
      const name = String(a?.name ?? '').trim()
      const overwrite = a?.overwrite === true
      try {
        if (url) {
          if (!/^https?:\/\//i.test(url)) return bad('url 只认 http(s)')
          const r0 = await fetchText(url, { maxBytes: 50 * 1024 * 1024, signal: ctx?.signal })
          const raw = r0.text
          // 两种可能：给的是一份 skill 包 JSON，或者直接就是一份 SKILL.md。
          // 后者很常见（find_skill 给的 readUrl 就是 SKILL.md 本体），
          // 在这里顺手包成包，省掉「先读一遍再抄进 content」那一整轮。
          let packText = raw
          try {
            const j = JSON.parse(raw)
            if (j?.format !== 'manju-skills-pack') throw new Error('not pack')
          } catch {
            if (!/^---\s*\r?\n[\s\S]*?\r?\n---/.test(raw)) {
              return bad('这个地址给的不是 skill 包，也不是带 frontmatter 的 SKILL.md。先用 read_url 看一眼它到底是什么。')
            }
            const nm = name || (raw.match(/^\s*name\s*:\s*(.+)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '')
            packText = JSON.stringify({
              format: 'manju-skills-pack',
              version: 1,
              skills: [{ name: nm || 'imported-skill', files: [{ path: 'SKILL.md', encoding: 'utf8', content: raw }] }],
            })
          }
          const r = importSkillPack(packText, { overwrite, mode: skillMode(ctx) })
          return ok(`装了 ${r?.installed?.length ?? 0} 个 skill`, { ...r, from: url })
        }
        if (!content.trim()) return bad('要么给 url，要么给 name + content')
        if (!/^---\s*\r?\n[\s\S]*?\r?\n---/.test(content)) {
          return bad('SKILL.md 开头要有 frontmatter：--- 换行 name: xxx 换行 description: xxx 换行 ---')
        }
        const pack = {
          format: 'manju-skills-pack',
          version: 1,
          skills: [{ name: name || 'imported-skill', files: [{ path: 'SKILL.md', encoding: 'utf8', content }] }],
        }
        const r = importSkillPack(JSON.stringify(pack), { overwrite, mode: skillMode(ctx) })
        return ok(`装了 ${r?.installed?.length ?? 0} 个 skill`, { ...r })
      } catch (e) {
        return bad(`装 skill 失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'install_plugin',
    kind: 'write',
    label: '装一个插件（node / tool / ext）',
    desc: '给 url 指向一个 .js 文件，或给 name + content 直接给源码。装到应用自己的 plugins 目录。装之前最好先 read_url 看一眼源码 —— 插件是直接在本应用进程里跑的，装错东西的代价比装错 MCP 服务大。',
    params: { url: '插件源码地址（可选）', name: '文件名，例如 my-tool.tool.js', content: '源码全文（可选）', type: 'node / tool / ext，默认按文件名猜', force: '同版本也覆盖，默认 false' },
    run: async (ctx, a) => {
      const url = String(a?.url ?? '').trim()
      const content = String(a?.content ?? '')
      let fileName = String(a?.name ?? '').trim()
      let source = content
      try {
        if (url) {
          if (!/^https?:\/\//i.test(url)) return bad('url 只认 http(s)')
          source = (await fetchText(url, { maxBytes: 10 * 1024 * 1024, signal: ctx?.signal })).text
          if (!fileName) fileName = url.split('?')[0].split('/').pop() || ''
        }
        if (!source.trim()) return bad('要么给 url，要么给 name + content')
        if (!fileName) return bad('要给 name（文件名），否则判断不了它是哪类插件')
        const type = String(a?.type ?? '').trim() || guessType(fileName)
        const r = installFile(dataRoot(), type, fileName, source, { force: a?.force === true })
        return ok(`${r.name}@${r.version || '?'} 已装（${type}）`, { ...r })
      } catch (e) {
        return bad(`装插件失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'list_installed',
    kind: 'read',
    label: '看本机都装了什么',
    desc: '一次列出：MCP 服务（含起不起得来）、插件、skill。装完东西想确认、或者用户问「我现在有什么」时用它。别分别调三个工具。',
    params: { only: '只看某一类：mcp / plugin / skill，默认全看' },
    run: async (ctx, a) => {
      const only = String(a?.only ?? '').toLowerCase()
      const out = {}
      if (!only || only === 'mcp') {
        try {
          const list = listServersDetailed()
          out.mcp = list.map((s) => ({
            id: s.id, name: s.name, enabled: s.enabled !== false,
            transport: s.transport, modes: s.modes || [],
            ok: Boolean(s.resolved?.ok), why: (s.resolved?.missing || []).join('；'),
          }))
        } catch (e) { out.mcpError = String(e?.message || e) }
      }
      if (!only || only === 'plugin') {
        try {
          out.plugin = listPlugins(dataRoot()).map((p) => ({
            type: p.type, name: p.name, version: p.version, enabled: p.enabled !== false,
          }))
        } catch (e) { out.pluginError = String(e?.message || e) }
      }
      if (!only || only === 'skill') {
        try {
          const list = await listInstalledSkills(skillMode(ctx))
          out.skill = (list || []).map((s) => ({ name: s.name, enabled: s.enabled !== false }))
        } catch (e) { out.skillError = String(e?.message || e) }
      }
      const n = (out.mcp?.length || 0) + (out.plugin?.length || 0) + (out.skill?.length || 0)
      return ok(`MCP ${out.mcp?.length || 0} · 插件 ${out.plugin?.length || 0} · skill ${out.skill?.length || 0}`, out)
    },
  },
  {
    name: 'uninstall_thing',
    kind: 'write',
    label: '卸掉一个东西',
    desc: '按 kind 真删：mcp（删配置 + 删 userdata\\mcp 下装的那个包）/ plugin（删目录）/ skill（删目录）。删了就没了，卸之前必须跟用户确认过是哪一个。',
    params: { kind: 'mcp / plugin / skill', id: 'mcp 用 id；plugin 用 类型/名字；skill 用目录名' },
    run: async (ctx, a) => {
      const kind = String(a?.kind ?? '').toLowerCase()
      const id = String(a?.id ?? '').trim()
      if (!kind || !id) return bad('要给 kind 和 id')
      try {
        if (kind === 'mcp') {
          // 先把「这个 id 装的是哪个包」问出来，再删配置 —— 配置删了之后
          // 就查不到 args 里的包名了，顺序反了会留下永远删不掉的残留目录。
          const before = listServersDetailed().find((s) => s.id === id)
          const r = removeServer(id)
          const removed = []
          for (const pkg of pkgsOfServer(before)) {
            const dir = locateInstalled(pkg)
            if (!dir) continue
            try {
              fs.rmSync(dir, { recursive: true, force: true })
              removed.push(`${pkg}（${dir}）`)
            } catch (e) {
              removed.push(`${pkg} 删不掉：${e?.message || e}`)
            }
          }
          const tail = removed.length ? `，连包一起删了：${removed.join('；')}` : '，没有找到它装下来的包目录'
          return ok(`已真删 MCP 服务 ${id}${tail}`, { ...r, removed })
        }
        if (kind === 'plugin') {
          const [type, name] = id.includes('/') ? id.split('/') : ['', id]
          if (!type) return bad('plugin 的 id 要写成 类型/名字，例如 tool/hello')
          const r = uninstallPlugin(dataRoot(), type, name)
          return ok(`已真删插件 ${id}`, { ...r })
        }
        if (kind === 'skill') {
          const r = await uninstallSkill(id, skillMode(ctx))
          return ok(`已真删 skill ${id}`, { ...r })
        }
        return bad(`不认识的 kind：${kind}（只能 mcp / plugin / skill）`)
      } catch (e) {
        return bad(`卸载失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'toggle_thing',
    kind: 'write',
    label: '启用 / 停用一个东西',
    desc: '按 kind 开关：mcp（改配置里的 enabled，不删）/ plugin（加 .disabled 后缀）/ skill（挪进/挪出 disabled 目录）。停用比卸载温和，用户只是想「先别让它出现」时用它。',
    params: { kind: 'mcp / plugin / skill', id: '同上', enabled: 'true 启用 / false 停用' },
    run: async (ctx, a) => {
      const kind = String(a?.kind ?? '').toLowerCase()
      const id = String(a?.id ?? '').trim()
      const enabled = a?.enabled !== false
      if (!kind || !id) return bad('要给 kind 和 id')
      try {
        if (kind === 'mcp') {
          upsertServer({ id, enabled })
          return ok(`MCP ${id} 已${enabled ? '启用' : '停用'}`, { id, enabled })
        }
        if (kind === 'plugin') {
          const [type, name] = id.includes('/') ? id.split('/') : ['', id]
          if (!type) return bad('plugin 的 id 要写成 类型/名字')
          const r = setEnabled(dataRoot(), type, name, enabled)
          return ok(`插件 ${id} 已${enabled ? '启用' : '停用'}`, { ...r })
        }
        if (kind === 'skill') {
          const { setSkillEnabled } = await import('../skills-pack.js')
          const r = setSkillEnabled(id, enabled, skillMode(ctx))
          return ok(`skill ${id} 已${enabled ? '启用' : '停用'}`, { ...r })
        }
        return bad(`不认识的 kind：${kind}`)
      } catch (e) {
        return bad(`切换失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'github_find',
    kind: 'read',
    label: '在 GitHub 上找项目',
    desc: '按关键词搜 GitHub 仓库，按星数排。返回名字、简介、星数、语言、最后更新、clone 地址。找「现成的 MCP 服务 / skill 集合 / 工具」时它比网页搜索准。看到合适的再用 read_url 读 README。',
    params: { query: '关键词，例如 mcp servers', limit: '要几条，默认 8' },
    run: async (ctx, a) => {
      const q = String(a?.query ?? '').trim()
      if (!q) return bad('要给 query')
      try {
        const list = await githubSearch(q, { limit: Number(a?.limit) || 8, signal: ctx?.signal })
        if (!list.length) return bad(`GitHub 上没搜到「${q}」`)
        return ok(`找到 ${list.length} 个仓库`, { repos: list })
      } catch (e) {
        return bad(`GitHub 搜索失败：${e?.message || e}`)
      }
    },
  },
]
