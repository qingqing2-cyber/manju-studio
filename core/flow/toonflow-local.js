/**
 * 内置 Toonflow 能力（本地离线版）—— 不再「借用」外部应用。
 *
 * 用户 m04169：「不能直接把 Toonflow 的工具读画布、跑节点工作流、取方法论资源
 * 都直接融合到我的软件里吗，还要借用」。Toonflow 是**另一款应用**，要连它得先
 * 在它自己的「设置 → MCP」打开开关、复制 Bearer 凭证，默认还没开。用户要的是
 * 「我这套软件自己就有」，所以这里把三件事做成漫剧工坊的本地能力：
 *
 *   ① readCanvas()      —— 读**本软件**的项目画布：章节 / 分镜 / 角色 → 节点 + 边，
 *                          带分页（对齐 Toonflow getCanvas 的 hasMore/nextCursor 约定）。
 *   ② runWorkflow()     —— 跑**本地**节点工作流：DAG 每步基于项目算出结果，
 *                          不调模型、不写项目、不落磁盘。
 *   ③ listMethods() / readMethod() —— 读随软件分发的 vendor/toonflow/skills/**
 *                          方法论资源（30+ 篇 md），防路径穿越。
 *
 * 硬约束：**零模型、零网络、零余额、零外部进程**。每个对外返回都带
 *   offline:true / external:false / modelCalled:false / networkCalled:false /
 *   balanceUsed:false。不 import core/mcp/*、不 import core/llm.js、
 *   不 import core/image.js；只读 fs 与 store.readProject。
 *
 * 外部 Toonflow MCP 连接仍保留在设置页，但降级成「高级选项」：只有用户真的
 * 想连另一个正在运行的 Toonflow 实例才用，内置能力不需要 Token、不需要它开着。
 *
 * 刻意不塞进 core/flow/bridge.js 的 38 项 FLOW_ACTIONS：那条是反向 MCP 的
 * 只读 allow-list 契约，bridge.test.mjs 钉死了数量。这里走独立 flow:toonflow IPC。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readProject } from '../store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..', '..')
const VENDOR_SKILLS = path.resolve(PROJECT_ROOT, 'vendor', 'toonflow', 'skills')
const MAX_METHOD_CHARS = 24000

const offline = (extra = {}) => ({
  offline: true,
  external: false,
  modelCalled: false,
  networkCalled: false,
  balanceUsed: false,
  ...extra,
})

const arr = (v) => (Array.isArray(v) ? v : [])
const s = (v) => (v == null ? '' : String(v))
const posix = (v) => s(v).replace(/\\/g, '/')

// ------------------------------------------------------------------ 能力清单

const CAPABILITIES = [
  { name: 'describe', label: '能力清单', readOnly: true, description: '列出内置能力，不碰项目' },
  { name: 'readCanvas', label: '读项目画布', readOnly: true, description: '章节 / 分镜 / 角色 → 节点 + 边，带分页' },
  { name: 'runWorkflow', label: '跑本地节点工作流', readOnly: true, description: '本地 DAG 逐步算结果，不写项目' },
  { name: 'listMethods', label: '列方法论资源', readOnly: true, description: '列出随软件分发的 Toonflow 方法论 md' },
  { name: 'readMethod', label: '读方法论资源', readOnly: true, description: '按相对路径读一篇 md，防路径穿越' },
]

export function describe() {
  return offline({
    ok: true,
    capability: 'describe',
    capabilities: CAPABILITIES.map((c) => ({ ...c })),
    vendorRoot: 'vendor/toonflow/skills',
    note: '内置能力，不连外部 Toonflow、不需要 Token、不需要它正在运行；全程离线，零余额。',
  })
}

// ------------------------------------------------------------------ 方法论资源

function walkMd(dir, base = '', out = []) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const rel = base ? `${base}/${e.name}` : e.name
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) walkMd(abs, rel, out)
    else if (e.isFile() && /\.md$/i.test(e.name)) {
      let chars = 0
      try { chars = fs.statSync(abs).size } catch { /* 忽略 */ }
      out.push({ path: rel, chars })
    }
  }
  return out
}

export function listMethods() {
  const methods = walkMd(VENDOR_SKILLS).sort((a, b) => a.path.localeCompare(b.path))
  return offline({
    ok: true,
    capability: 'methods',
    total: methods.length,
    methods,
    root: 'vendor/toonflow/skills',
  })
}

/** 只认 vendor 目录内的相对 .md 路径；绝对路径 / 盘符 / .. 一律拦下。 */
function safeMethodPath(input) {
  const clean = posix(input).trim().replace(/^\/+/, '')
  if (!clean) return { ok: false, error: '路径是空的' }
  if (/^[A-Za-z]:/.test(clean)) return { ok: false, error: '不认绝对路径（越界已拦下）' }
  if (posix(input).trim().startsWith('/')) return { ok: false, error: '不认绝对路径（越界已拦下）' }
  if (clean.split('/').includes('..')) return { ok: false, error: '路径越界（.. 已拦下）' }
  if (!/\.md$/i.test(clean)) return { ok: false, error: '只读 .md 方法论文件' }
  const abs = path.resolve(VENDOR_SKILLS, clean)
  if (abs !== VENDOR_SKILLS && !abs.startsWith(VENDOR_SKILLS + path.sep)) {
    return { ok: false, error: '路径越界（不在方法论库内）' }
  }
  return { ok: true, clean, abs }
}

export function readMethod(input) {
  const guard = safeMethodPath(input)
  if (!guard.ok) return offline({ ok: false, capability: 'method', path: posix(input), error: guard.error, text: '', chars: 0 })
  let text = ''
  try { text = fs.readFileSync(guard.abs, 'utf8') } catch (e) {
    return offline({ ok: false, capability: 'method', path: guard.clean, error: `读不到这篇：${s(e.message)}`, text: '', chars: 0 })
  }
  const chars = text.length
  if (text.length > MAX_METHOD_CHARS) text = text.slice(0, MAX_METHOD_CHARS) + '\n…（已截断）'
  return offline({ ok: true, capability: 'method', path: guard.clean, text, chars })
}

// ------------------------------------------------------------------ 读项目画布

/**
 * 本软件的「画布」就是项目结构：chapter → shot → character。
 * 只读 p，全部新建对象，不改入参一个字段。
 */
export function readCanvas(project, opts = {}) {
  const p = project && typeof project === 'object' ? project : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(200, Number(o.limit) || 64))
  const cursor = Math.max(0, Number(o.cursor) || 0)

  const nodes = []
  const edges = []

  nodes.push({
    id: `project:${s(p.id)}`,
    type: 'project',
    label: s(p.title) || s(p.id) || '项目',
    data: { stage: s(p.stage) },
  })
  for (const c of arr(p.chapters)) {
    const cid = `chapter:${s(c.id)}`
    nodes.push({ id: cid, type: 'chapter', label: s(c.name) || s(c.id), data: { chapterId: s(c.id) } })
    edges.push({ id: `e:${s(p.id)}->${s(c.id)}`, type: 'contains', source: `project:${s(p.id)}`, target: cid })
  }
  for (const sh of arr(p.shots)) {
    const sid = `shot:${s(sh.id)}`
    nodes.push({
      id: sid,
      type: 'shot',
      label: s(sh.id),
      data: {
        chapterId: s(sh.chapterId),
        duration: sh.duration ?? null,
        shotSize: s(sh.shotSize),
        hasVisual: !!(s(sh.visualEn) || s(sh.visual)),
      },
    })
    edges.push({ id: `e:${s(sh.chapterId)}->${s(sh.id)}`, type: 'contains', source: `chapter:${s(sh.chapterId)}`, target: sid })
    for (const name of arr(sh.refCharacters).length ? arr(sh.refCharacters) : arr(sh.people)) {
      edges.push({ id: `e:${s(sh.id)}->${posix(name)}`, type: 'casts', source: sid, target: `character:${s(name)}` })
    }
  }
  for (const ch of arr(p.characters)) {
    nodes.push({
      id: `character:${s(ch.name)}`,
      type: 'character',
      label: s(ch.name) || s(ch.id),
      data: { characterId: s(ch.id), hasRefs: arr(ch.refs).length > 0, seed: ch.seed ?? null },
    })
  }

  const page = nodes.slice(cursor, cursor + limit)
  const nextCursor = cursor + page.length
  return offline({
    ok: true,
    capability: 'canvas',
    projectId: s(p.id),
    counts: {
      chapters: arr(p.chapters).length,
      shots: arr(p.shots).length,
      characters: arr(p.characters).length,
      nodes: nodes.length,
      edges: edges.length,
    },
    // 节点按 cursor/limit 分页；边随全图返回，方便一页里就看清上下游关系。
    nodes: page,
    edges,
    cursor,
    limit,
    hasMore: nextCursor < nodes.length,
    nextCursor: nextCursor < nodes.length ? nextCursor : null,
    wroteProject: false,
  })
}

// ------------------------------------------------------------------ 本地节点工作流

/**
 * 工作流是「本地 DAG」：每一步基于项目算一个纯数据结果，串成 nodes/edges/steps。
 * 不调模型、不联网、不 writeProject —— 这是给 Agent 演示/自检节点链用的，
 * 不是真去生成图或视频。
 */
const WORKFLOWS = {
  'canvas-audit': [
    { id: 'collect-chapters', label: '收章节', run: (p) => ({ chapters: arr(p.chapters).map((c) => s(c.id)) }) },
    { id: 'collect-shots', label: '收分镜', run: (p) => ({ shots: arr(p.shots).length, withVisual: arr(p.shots).filter((x) => s(x.visualEn) || s(x.visual)).length }) },
    { id: 'collect-characters', label: '收角色', run: (p) => ({ characters: arr(p.characters).map((c) => s(c.name)), withRefs: arr(p.characters).filter((c) => arr(c.refs).length).length }) },
    { id: 'find-empty-visual', label: '找空画面', run: (p) => ({ emptyVisualShots: arr(p.shots).filter((x) => !(s(x.visualEn) || s(x.visual))).map((x) => s(x.id)) }) },
    { id: 'summary', label: '出结论', run: (p) => ({ ok: true, note: `本地体检完成：${arr(p.chapters).length} 章 / ${arr(p.shots).length} 镜 / ${arr(p.characters).length} 角色，全程没写项目。` }) },
  ],
  'identity-audit': [
    { id: 'list-cards', label: '列身份卡', run: (p) => ({ cards: arr(p.characters).map((c) => ({ name: s(c.name), refs: arr(c.refs).length })) }) },
    { id: 'list-cast', label: '列上镜角色', run: (p) => ({ cast: [...new Set(arr(p.shots).flatMap((x) => arr(x.refCharacters).length ? arr(x.refCharacters) : arr(x.people)))] }) },
    { id: 'missing-cards', label: '找没建卡的', run: (p) => {
      const cards = new Set(arr(p.characters).map((c) => s(c.name)))
      const cast = [...new Set(arr(p.shots).flatMap((x) => arr(x.refCharacters).length ? arr(x.refCharacters) : arr(x.people)))]
      return { missing: cast.filter((n) => !cards.has(s(n))) }
    } },
  ],
}

export function runWorkflow(project, opts = {}) {
  const p = project && typeof project === 'object' ? project : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const id = s(o.workflowId || 'canvas-audit').trim() || 'canvas-audit'
  const def = WORKFLOWS[id]
  if (!def) {
    return offline({ ok: false, capability: 'workflow', workflowId: id, error: `没有这个本地工作流：${id}`, available: Object.keys(WORKFLOWS), steps: [], nodes: [], edges: [] })
  }

  const nodes = def.map((n, i) => ({ id: n.id, type: 'step', label: n.label, index: i }))
  const edges = def.slice(1).map((n, i) => ({ id: `e:${def[i].id}->${n.id}`, type: 'next', source: def[i].id, target: n.id }))
  const steps = def.map((n, i) => {
    let result
    try { result = n.run(p) } catch (e) { result = { ok: false, error: s(e.message) } }
    return { id: n.id, label: n.label, index: i, result }
  })

  return offline({
    ok: true,
    capability: 'workflow',
    workflowId: id,
    nodes,
    edges,
    steps,
    available: Object.keys(WORKFLOWS),
    wroteProject: false,
  })
}

// ------------------------------------------------------------------ 统一分发口

/**
 * toonflowLocal(projectId, { action, ...payload }) —— 给 main.js 的 flow:toonflow 用。
 * describe / listMethods / readMethod 不需要项目；readCanvas / runWorkflow 真读项目。
 * 任何返回（含未知 action）都带离线标记，界面可以据此明说「零余额」。
 */
export async function toonflowLocal(projectId, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const action = s(o.action || 'describe').trim() || 'describe'
  switch (action) {
    case 'describe': return describe()
    case 'listMethods': return listMethods()
    case 'readMethod': return readMethod(o.path ?? o.file ?? '')
    case 'readCanvas': {
      const p = await readProject(projectId)
      return readCanvas(p, { limit: o.limit, cursor: o.cursor })
    }
    case 'runWorkflow': {
      const p = await readProject(projectId)
      const r = runWorkflow(p, { workflowId: o.workflowId })
      return { ...r, projectId: s(p.id) }
    }
    default:
      return offline({ ok: false, capability: action, error: `不认的内置能力：${action}`, available: CAPABILITIES.map((c) => c.name) })
  }
}

export default toonflowLocal
