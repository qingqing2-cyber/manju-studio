/**
 * ③ session-search —— 跨项目的「我以前写过/问过这句吗」。
 *
 * 为什么不用 sqlite：
 *   core/ 下现在零 sqlite 依赖（Node 自带的 node:sqlite 要 22.5+，而打包的
 *   Electron 33 里那个版本不稳）。为一个搜索功能引一个原生模块，打包和
 *   ABI 都会多一层风险。这里的内容量（几百个项目 × 每项几千字）用
 *   倒排索引 + 一个 JSON 文件完全够，重建也就几百毫秒。
 *
 * 索引长什么样（userdata/session-index.json）：
 *   { version:1, builtAt, docs:[{p,k,t,x}], postings:{ "<token>":[docIdx,...] } }
 *   p=项目id k=来源(novel/chapter/history/shot) t=标题 x=正文切片
 *
 * 中文怎么切：没有分词器，用 2-gram。查询「录取通知书」→ 切出
 * 「录取/取通/通知/知书」，取交集再按命中数排序。够用，且不会因为
 * 分词词典缺词而搜不到 —— 这是搜索能不能信的分界线。
 *
 * 索引坏了怎么办：不报错、不静默返回空。JSON 解析失败就当场降级成
 * 顺序扫描（把每个项目的正文读出来做 includes），同时把坏的索引改名
 * 留证，界面上的「重建索引」按钮修好它。
 */
import fs from 'node:fs'
import path from 'node:path'
import { registerBundle } from '../registry.js'
import { dataRoot, listProjects, readProject, projectPath, projectFile, readNovelText } from '../../store.js'
import { modeOfProject } from '../../modes.js'
import { append } from '../log.js'
import { ok, bad, clip } from '../util.js'

// v2（2026-12-05）：每个文档多了 m（所属模式）。v1 的索引没有这个字段，
// 按模式过滤会把它们全筛掉，所以版本号一改，老索引自动判为「版本不符」→ 重建。
const VERSION = 2
const MAX_DOC_CHARS = 6000 // 单个文档只索引前 6000 字：够搜到，不至于把索引撑到几十 MB
const MAX_DOCS = 6000

function indexPath(root) {
  return path.join(root, 'session-index.json')
}

/** 中文按 2-gram，英文/数字按词。返回去重后的 token 数组。 */
export function tokenize(text) {
  const s = String(text ?? '').toLowerCase()
  const out = new Set()
  // 拉丁词 + 数字
  for (const w of s.match(/[a-z0-9_]{2,}/g) ?? []) out.add(w)
  // 连续 CJK 段取 2-gram（单字段也留一份，便于搜单字）
  for (const seg of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (seg.length === 1) out.add(seg)
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2))
  }
  return [...out]
}

/** 从项目里抽可搜的文档。同步、只读、单项目失败不影响其它。 */
function docsOfProject(id) {
  const docs = []
  let p
  try {
    p = readProject(id)
  } catch {
    return docs
  }
  const title = String(p?.title || p?.name || id)
  // 每个文档都带模式：搜的时候按模式筛，短剧的会话里不会冒出小说的章节。
  // 老项目没有 mode 字段 → modeOfProject 一律当短剧（core/modes.js:86）。
  const m = modeOfProject(p)
  // 小说：原文 + 每章正文
  let novel = ''
  try {
    novel = readNovelText(id) || ''
  } catch {
    novel = ''
  }
  if (novel) {
    docs.push({ p: id, m, k: 'novel', t: `${title} · 原文`, x: novel.slice(0, MAX_DOC_CHARS) })
  }
  for (const c of Array.isArray(p?.chapters) ? p.chapters : []) {
    const text = String(c?.text || c?.content || '')
    if (!text) continue
    docs.push({
      p: id,
      m,
      k: 'chapter',
      t: `${title} · ${c?.title || c?.name || c?.id || '未命名章'}`,
      x: text.slice(0, MAX_DOC_CHARS),
    })
  }
  // 短剧：每镜的画面与台词
  for (const s of Array.isArray(p?.shots) ? p.shots : []) {
    const text = [s?.visual, s?.line, s?.sfx].filter(Boolean).join(' ')
    if (!text) continue
    docs.push({ p: id, m, k: 'shot', t: `${title} · ${s?.id || '镜头'}`, x: text.slice(0, MAX_DOC_CHARS) })
  }
  // Agent 对话：只收用户与模型的正文，工具回执不收（噪声大、没检索价值）
  for (const msg of Array.isArray(p?.agent?.history) ? p.agent.history : []) {
    if (msg?.tool) continue
    const text = String(msg?.text || '')
    if (text.length < 8) continue
    docs.push({ p: id, m, k: 'history', t: `${title} · 对话`, x: text.slice(0, MAX_DOC_CHARS) })
  }
  return docs
}

/** 建索引。返回统计；失败抛错由调用方转成 bad()。 */
/**
 * 一个项目的「内容指纹」：项目文件与原文的 mtime+size。
 *
 * 为什么用 stat 而不是把正文读出来比：
 *   增量重建的全部意义就是**不读**没变的项目 —— 几百个项目、每个几千字，
 *   读一遍要几百毫秒到几秒，而 stat 一个文件是微秒级。
 *   代价是「mtime 没变但内容变了」这种极端情况会漏判 —— 那只可能来自手动改文件，
 *   真遇上，用户点详情里的「全量重建」就回来了。
 */
function sigOf(id) {
  const parts = []
  for (const f of [projectFile(id), path.join(projectPath(id), 'novel.txt')]) {
    try {
      const s = fs.statSync(f)
      parts.push(`${s.mtimeMs}:${s.size}`)
    } catch {
      parts.push('-')
    }
  }
  return parts.join('|')
}

/**
 * 建索引。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.full] 连没变的项目也重读一遍。
 *   默认是增量的（方案 §9.2-6）：项目文件没动就沿用上次索引里的文档，
 *   只对动过的项目重新抽正文。日常点「重建索引」走的都是这条。
 */
export function rebuild(root = dataRoot(), { full = false } = {}) {
  const prev = full ? null : loadIndex(root).index
  const prevStamp = prev?.stamp || {}
  /** 上次索引里的文档，按项目分组 —— 复用时按项目整块搬。 */
  const prevByProject = new Map()
  for (const d of prev?.docs || []) {
    const arr = prevByProject.get(d.p)
    if (arr) arr.push(d)
    else prevByProject.set(d.p, [d])
  }

  const docs = []
  const stamp = {}
  let reused = 0
  for (const it of listProjects() || []) {
    if (docs.length >= MAX_DOCS) break
    const id = it?.id
    if (!id) continue
    const sig = sigOf(id)
    stamp[id] = sig
    const old = prevByProject.get(id)
    if (old && prevStamp[id] === sig) {
      const take = old.slice(0, MAX_DOCS - docs.length)
      docs.push(...take)
      reused += take.length
      continue
    }
    for (const d of docsOfProject(id)) {
      if (docs.length >= MAX_DOCS) break
      docs.push(d)
    }
  }
  const postings = {}
  docs.forEach((d, i) => {
    for (const tk of tokenize(`${d.t} ${d.x}`)) {
      ;(postings[tk] ??= []).push(i)
    }
  })
  const payload = { version: VERSION, builtAt: new Date().toISOString(), docs, postings, stamp }
  const file = indexPath(root)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
  fs.renameSync(tmp, file)
  return { docs: docs.length, terms: Object.keys(postings).length, builtAt: payload.builtAt, reused, full: Boolean(full) }
}

function loadIndex(root) {
  const file = indexPath(root)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { index: null, why: '还没有索引' }
  }
  try {
    const j = JSON.parse(raw)
    if (!j || !Array.isArray(j.docs) || !j.postings) {
      throw new Error('结构不对')
    }
    // 版本升级不算「坏」：老索引是好的，只是缺新字段（v2 才有 m）。
    // 这种情况不改名、不留证，直接说「该重建了」，下次 rebuild 会覆盖它。
    if (j.version !== VERSION) {
      return { index: null, why: `索引是 v${j.version}，当前需要 v${VERSION}，重建一次就好` }
    }
    return { index: j, why: '' }
  } catch (e) {
    // 坏索引改名留证，别覆盖 —— 下次重建会写新的，旧的留着查为什么坏
    try {
      fs.renameSync(file, `${file}.broken-${Date.now()}`)
    } catch {
      /* 改名失败也不该拦住搜索 */
    }
    return { index: null, why: `索引损坏（${e.message}），已改名留证` }
  }
}

/** 没有索引时的兜底：直接把项目正文读出来做子串匹配。 */
function scanFallback(query, limit, mode = '') {
  const q = String(query ?? '').trim().toLowerCase()
  const hits = []
  if (!q) return hits
  for (const it of listProjects() || []) {
    const id = it?.id
    if (!id) continue
    for (const d of docsOfProject(id)) {
      if (mode && d.m !== mode) continue
      const at = `${d.t} ${d.x}`.toLowerCase().indexOf(q)
      if (at < 0) continue
      hits.push({
        project: d.p,
        m: d.m,
        kind: d.k,
        title: d.t,
        at,
        snippet: d.x.slice(Math.max(0, at - 40), at + 120),
      })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}

function search(root, query, { project = '', limit = 10, mode = '' } = {}) {
  const q = String(query ?? '').trim()
  if (!q) return { hits: [], mode: 'none', why: '查询是空的' }
  const { index, why } = loadIndex(root)
  if (!index) {
    const hits = scanFallback(q, limit, mode)
    return { hits, mode: 'scan', why }
  }
  const qs = tokenize(q)
  if (!qs.length) return { hits: [], mode: 'index', why: '这段查询切不出词（可能是纯符号）' }
  const score = new Map()
  for (const tk of qs) {
    for (const i of index.postings[tk] ?? []) score.set(i, (score.get(i) ?? 0) + 1)
  }
  // 只命中一部分 token 的也留（长句查询里少一个词不该整条消失），但排在后面
  const need = Math.max(1, Math.ceil(qs.length * 0.5))
  const hits = [...score.entries()]
    .filter(([, n]) => n >= need)
    .sort((a, b) => b[1] - a[1])
    .map(([i, n]) => {
      const d = index.docs[i]
      return { project: d.p, m: d.m || 'drama', kind: d.k, title: d.t, score: n, snippet: clip(d.x, 160) }
    })
    .filter((h) => !project || h.project === project)
    .filter((h) => !mode || h.m === mode)
    .slice(0, Math.max(1, Math.min(50, Number(limit) || 10)))
  const total = mode ? index.docs.filter((d) => (d.m || 'drama') === mode).length : index.docs.length
  return { hits, mode: 'index', why, builtAt: index.builtAt, total }
}

registerBundle({
  id: 'session-search',
  name: '会话检索',
  group: '基础能力',
  note: '在本模式的项目里搜原文、章节、镜头与历史对话',
  version: '1.0.0',
  defaultEnabled: true,
  rows: [
    {
      id: 'search',
      kind: 'read',
      label: '全文搜索',
      callable: 'dsh_session_search',
      panel: 'capability-detail',
      action: { ipc: 'cap:rebuild-index', label: '重建索引' },
    },
  ],
  tools: [
    {
      name: 'dsh_session_search',
      kind: 'read',
      label: '搜索历史与正文',
      desc:
        '在本软件**当前模式**的项目里搜文字：小说原文、章节正文、短剧镜头的画面与台词、以及以前的对话。' +
        '想知道「我之前是不是写过这段」「那个角色的设定在哪本书里」时用它，' +
        '别一个个项目翻。搜不到不等于没有 —— 索引可能是旧的，让用户点「重建索引」。' +
        '默认只搜本模式（短剧会话不会搜出小说章节，反之亦然）；确实要跨模式才传 mode:"all"。',
      params: {
        query: '必填。要搜的文字，中英文都行',
        project: '可选。只在这一个项目里搜',
        mode: '可选。"drama" / "novel" / "all"。不传就搜当前项目模式，传 "all" 才跨模式',
        limit: '可选。返回几条，默认 10，最多 50',
      },
      run: async (ctx, a) => {
        const q = String(a?.query ?? a?.q ?? '').trim()
        if (!q) return bad('要搜什么？传 query，比如 dsh_session_search({query:"录取通知书"})')
        const asked = String(a?.mode ?? '').trim().toLowerCase()
        // 不传就用当前项目模式；ctx.mode 可能是 'maintain'，只看 projectMode
        const pm = String(ctx?.projectMode || '').toLowerCase() === 'novel' ? 'novel' : 'drama'
        const mode = asked === 'all' ? '' : asked === 'novel' || asked === 'drama' ? asked : pm
        const r = search(dataRoot(), q, {
          project: String(a?.project ?? '').trim(),
          limit: a?.limit,
          mode,
        })
        const scope = mode ? `${mode === 'novel' ? '小说' : '短剧'}模式` : '全部模式'
        if (!r.hits.length) {
          return ok(
            `${scope}里没搜到「${clip(q, 30)}」${r.mode === 'scan' ? '（索引不可用，已降级为逐个项目扫描）' : ''}`,
            {
              hits: [],
              mode: r.mode,
              scope: mode || 'all',
              why: r.why || '',
              hint:
                r.why && r.why !== '还没有索引'
                  ? r.why
                  : '可能是索引旧了：设置 → 插件 → 会话检索 → 重建索引。也可能这段内容在另一个模式里，确认要跨模式就传 mode:"all"',
            },
          )
        }
        return ok(
          `${scope}里找到 ${r.hits.length} 条${r.mode === 'scan' ? '（顺序扫描）' : ''}`,
          {
            hits: r.hits,
            mode: r.mode,
            scope: mode || 'all',
            builtAt: r.builtAt ?? '',
            hint: r.mode === 'scan' ? `索引不可用：${r.why}` : '',
          },
        )
      },
    },
  ],
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  paramSchema: { rebuild: { type: 'object' } },
  api: {
    /**
     * rebuild({full:true}) 走全量。
     *
     * 为什么默认增量：这个按钮用户会在「搜不到」的时候点，此时他要的是
     * 「赶紧能搜到」，不是「从头再算一遍」。增量的输出里带 reused，
     * 回执能说清「N 条文档，其中 M 条是沿用的」—— 数字对不上时才知道要去全量。
     */
    rebuild(opts) {
      const root = dataRoot()
      const stat = rebuild(root, { full: Boolean(opts?.full) })
      append(root, 'index', { event: 'rebuild', ...stat })
      return stat
    },
    status() {
      const { index, why } = loadIndex(dataRoot())
      return index
        ? { ok: true, docs: index.docs.length, builtAt: index.builtAt }
        : { ok: false, why }
    },
  },
})
