/**
 * ⑦ subagent / agent-team —— 把一件事丢给「另一个自己」去跑。
 *
 * 这个能力最容易被写成假的：包一层函数、把 prompt 拼回去、自己再调一次模型，
 * 看上去有「子任务」，实际上还是同一条上下文 —— 主对话的 200 步预算照样被吃掉，
 * 压缩照样把细节吃掉，最后什么都没省。
 *
 * 所以这里的实现是真的隔离：
 *   · 子任务有自己的 history（存 `userdata/subagents/<id>.json`），不进主对话；
 *   · 子任务有自己的步数预算（默认 40），跑完只回一段结论；
 *   · 子任务不能再开子任务（深度上限），也不能调 subagent 工具 —— 否则一个人
 *     递归开十个，token 会以指数烧掉，而且没人看得见烧在哪。
 *
 * 谁来真正跑：core/agent/index.js 的 runLoop 是主循环，子任务复用它。
 * 但 dsh-lite 不能 import agent/index.js（那是上层，会成环），所以这里
 * 只暴露 api.attachRunner(fn)：由 index.js 在启动时把自己的 runner 注入进来。
 * 没注入 = 子任务跑不了，工具会明确说「没接上」，不会假装跑完。
 *
 * 并发上限：默认同时 5 个。超了就排队 —— 不是拒绝，是排队，因为拒绝会让
 * 模型以为这条路走不通，然后自己硬写，反而更慢。
 */
import fs from 'node:fs'
import path from 'node:path'
import { registerBundle } from '../registry.js'
import { dataRoot, readProject } from '../../store.js'
import { readState, patchBundle } from '../state.js'
import { ok, bad, clip, ago } from '../util.js'
import { append } from '../log.js'

const MAX_DEPTH = 3
const MAX_ACTIVE = 5
const DEFAULT_STEPS = 40

let runner = null // (task, {onEvent, signal}) => Promise<{summary, ok}>
let running = 0
const queue = []

function dir(root) {
  return path.join(root, 'subagents')
}

function fileOf(root, id) {
  return path.join(dir(root), `${id}.json`)
}

function readTask(root, id) {
  try {
    return JSON.parse(fs.readFileSync(fileOf(root, id), 'utf8'))
  } catch {
    return null
  }
}

function writeTask(root, task) {
  fs.mkdirSync(dir(root), { recursive: true })
  const f = fileOf(root, task.id)
  const tmp = `${f}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(task), 'utf8')
  fs.renameSync(tmp, f)
}

/** 全部子任务记录。api.list / trace 共用一份，别再各读一遍目录。 */
function listTasks(root) {
  try {
    return fs
      .readdirSync(dir(root))
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dir(root), f), 'utf8'))
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 派生时要带过去的那段「过程」。
 *
 * 只取最近的工具结果与它自己的回话，不取它的结论 —— 结论是它那一支的答案，
 * 新一支要自己得结论。行数封顶 20，否则派生三次就把上下文撑满了。
 */
function carryText(rec) {
  const h = Array.isArray(rec?.history) ? rec.history : []
  const lines = []
  for (const m of h.slice(-20)) {
    const text = String(m?.text ?? m?.feed ?? '').trim()
    if (!text) continue
    const tag = m.role === 'tool' ? (m.ok === false ? '失败' : '做完') : m.role === 'assistant' ? '它说' : '要求'
    lines.push(`- ${tag}：${clip(text, 120)}`)
  }
  if (!lines.length && rec?.summary) lines.push(`- 结论：${clip(rec.summary, 300)}`)
  return lines.join('\n')
}

function cfg() {
  const c = readState(dataRoot()).bundles?.subagent?.config ?? {}
  return {
    maxSteps: Math.max(5, Math.min(120, Number(c?.maxSteps ?? DEFAULT_STEPS) || DEFAULT_STEPS)),
    maxActive: Math.max(1, Math.min(20, Number(c?.maxActive ?? MAX_ACTIVE) || MAX_ACTIVE)),
    maxDepth: Math.max(1, Math.min(MAX_DEPTH, Number(c?.maxDepth ?? MAX_DEPTH) || MAX_DEPTH)),
  }
}

function newId() {
  const t = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `sub-${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
}

/** 真正跑一个子任务。失败也写回，不能留一个永远 running 的幽灵。 */
async function runTask(root, task, { onEvent } = {}) {
  if (typeof runner !== 'function') {
    task.state = 'failed'
    task.error = '子任务执行器没接上（index.js 没有注入 runner）'
    task.doneAt = new Date().toISOString()
    writeTask(root, task)
    return task
  }
  task.state = 'running'
  task.startedAt = new Date().toISOString()
  writeTask(root, task)
  append(root, 'subagent', { event: 'start', id: task.id, depth: task.depth })
  try {
    const r = await runner(task, { onEvent })
    task.state = r?.ok === false ? 'failed' : 'done'
    task.summary = clip(String(r?.summary ?? ''), 4000)
    task.detail = r?.detail ?? null
  } catch (e) {
    task.state = 'failed'
    task.error = clip(String(e?.message || e), 500)
  }
  task.doneAt = new Date().toISOString()
  writeTask(root, task)
  append(root, 'subagent', { event: 'end', id: task.id, state: task.state })
  return task
}

/** 排队执行，最多 maxActive 个并发。 */
function schedule(root, task, opts) {
  const c = cfg()
  const pump = () => {
    while (running < c.maxActive && queue.length) {
      const job = queue.shift()
      running += 1
      runTask(root, job.task, job.opts)
        .catch(() => {})
        .finally(() => {
          running -= 1
          job.resolve?.()
          pump()
        })
    }
  }
  return new Promise((resolve) => {
    queue.push({ task, opts, resolve })
    pump()
    // 不 await 完成：工具要立刻把 id 还给主对话，主对话可以先去干别的
    resolve()
  })
}

registerBundle({
  id: 'subagent',
  name: '子任务',
  group: 'Agent 核心',
  note: '把独立的一摊活丢给隔离子任务跑，结论才回主对话',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：它会让模型自己决定开子任务，得人先想清楚
  rows: [
    {
      id: 'subagent',
      kind: 'read',
      label: '子任务列表',
      callable: 'dsh_subagent_status',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_subagent_spawn',
      kind: 'gen',
      label: '开一个子任务',
      desc:
        '把一件「能独立完成、只要一个结论」的活交给子任务去跑。' +
        '适合：读一大堆文件只为了一个判断、试三种写法看哪个能过、并行查几件事。' +
        '不适合：需要和用户来回确认的活、需要主对话已有上下文的活（子任务看不到主对话）。' +
        'task 要写完整 —— 它没有你现在的上下文，写成能独立看懂的一段话。',
      params: {
        task: '必填。要它做什么，写成能独立看懂的一段话',
        goal: '可选。什么算做完，一句话',
        steps: '可选。给它几步预算，默认 40，上限 120',
      },
      run: async (ctx, a) => {
        const root = dataRoot()
        const c = cfg()
        const task = clip(String(a?.task ?? '').trim(), 4000)
        if (!task) return bad('task 必填：要子任务做什么？它看不到你现在的对话，得写完整')
        // 执行器没接上就在这儿拒，别等排队跑起来才失败。
        // 早先的写法是照样返回「已开子任务 xxx」，用户看到 id 以为派成了，
        // 几秒后它静默变 failed —— 这种「先答应再失败」比直接拒绝难查得多。
        if (typeof runner !== 'function') {
          return bad('子任务的执行器没接上（index.js 没注入 runner），现在派不出去')
        }
        const id = newId()
        const rec = {
          id,
          task,
          goal: clip(String(a?.goal ?? '').trim(), 500),
          depth: Number(ctx?.depth ?? 0) + 1,
          parentProject: ctx?.projectId ?? '',
          steps: Math.max(5, Math.min(120, Number(a?.steps ?? c.maxSteps) || c.maxSteps)),
          state: 'queued',
          createdAt: new Date().toISOString(),
          // 血缘：谁派的。fork 出来的会额外带 forkOf（见 dsh_subagent_fork）。
          lineage: { parentId: String(ctx?.projectId ?? ''), forkOf: '', replaces: '', at: new Date().toISOString() },
        }
        if (rec.depth > c.maxDepth) {
          return bad(`子任务最多套 ${c.maxDepth} 层，这一层已经超了。自己做完吧`)
        }
        writeTask(root, rec)
        // 立刻返回 id，别让主对话卡在这儿等子任务跑完
        schedule(root, rec, {})
        return ok(
          `已开子任务 ${id}（第 ${rec.depth} 层，${rec.steps} 步预算）。它在后台跑，用 dsh_subagent_status 查`,
          { id, state: 'queued', hint: '子任务只回结论，中间过程不会进你的上下文' },
        )
      },
    },
    {
      name: 'dsh_subagent_fork',
      kind: 'text',
      label: '派一个带着上下文的子任务',
      desc:
        '从已有子任务派生一个新的：它会带上那一段的过程（不是从零开始），' +
        '适合「刚才那条路走偏了，换个方向接着做」「同一个活分两个方向试」。' +
        'id 传父任务的 id（dsh_subagent_status 能列出来）。' +
        '派生出来的任务会记一条血缘（forkOf），事后能用 dsh_subagent_trace 查。',
      params: {
        id: '必填。从哪个子任务派生',
        task: '必填。这一支要做什么（在原来基础上改了什么）',
        steps: '可选。步数预算，默认沿用父任务的',
      },
      run: async (ctx, a) => {
        const root = dataRoot()
        const parentId = String(a?.id ?? '').trim()
        const parent = parentId ? readTask(root, parentId) : null
        if (!parent) return bad(`没有子任务 ${parentId}（先 dsh_subagent_status 看一下有哪些）`)
        if (typeof runner !== 'function') return bad('子任务的执行器没接上（index.js 没注入 runner），现在派不出去')
        const c = cfg()
        const task = clip(String(a?.task ?? '').trim(), 4000)
        if (!task) return bad('task 必填：这一支要做什么？')

        // 继承的是「过程」，不是「结论」：把父任务已经做过的事压成几行带上，
        // 新任务从那儿接着做，而不是把父任务的结论当成自己的答案。
        const carry = carryText(parent)
        const id = newId()
        const rec = {
          id,
          task: carry ? `${task}\n\n【从 ${parent.id} 带过来的过程】\n${carry}` : task,
          goal: clip(String(a?.goal ?? parent.goal ?? '').trim(), 500),
          depth: Number(parent.depth ?? 1),
          parentProject: String(parent.parentProject ?? ctx?.projectId ?? ''),
          steps: Math.max(5, Math.min(120, Number(a?.steps ?? parent.steps) || c.maxSteps)),
          state: 'queued',
          createdAt: new Date().toISOString(),
          lineage: {
            parentId: String(parent.lineage?.parentId ?? ''),
            forkOf: String(parent.id),
            replaces: '',
            at: new Date().toISOString(),
          },
        }
        writeTask(root, rec)
        schedule(root, rec, {})
        return ok(`已从 ${parent.id} 派生 ${id}（带上了它的过程）`, {
          id,
          forkOf: parent.id,
          hint: '两个都在跑，用 dsh_subagent_status 看各自结论',
        })
      },
    },
    {
      name: 'dsh_subagent_trace',
      kind: 'read',
      label: '查子任务的血缘',
      desc:
        '给一个子任务 id，往回列出它是从哪来的（fork 链 / 父项目），' +
        '以及它派生出了谁。查「这个结论是哪条路得出的」时用它。',
      params: { id: '必填。子任务 id' },
      run: async (_ctx, a) => {
        const root = dataRoot()
        const id = String(a?.id ?? '').trim()
        if (!id) return bad('id 必填')
        const all = listTasks(root)
        const self = all.find((x) => x.id === id)
        if (!self) return bad(`没有子任务 ${id}`)
        const back = []
        let cur = self
        for (let i = 0; i < 16 && cur; i++) {
          back.push(cur.id)
          const next = cur.lineage?.forkOf || ''
          cur = next ? all.find((x) => x.id === next) : null
        }
        const kids = all.filter((x) => String(x.lineage?.forkOf ?? '') === id).map((x) => x.id)
        return ok(`血缘：${back.join(' ← ')}${kids.length ? `；派生了 ${kids.join('、')}` : ''}`, {
          id,
          chain: back,
          children: kids,
        })
      },
    },
    {
      name: 'dsh_subagent_status',
      kind: 'read',
      label: '查子任务',
      desc: '查子任务跑到哪了。传 id 看一个，不传列出最近 10 个。',
      params: { id: '可选。看哪一个' },
      run: async (_ctx, a) => {
        const root = dataRoot()
        const id = String(a?.id ?? '').trim()
        if (id) {
          const t = readTask(root, id)
          if (!t) return bad(`没有子任务 ${id}`)
          return ok(
            `${id}：${t.state}${t.state === 'done' ? `，结论 ${clip(t.summary, 200)}` : ''}`,
            { ...t, hint: t.state === 'failed' ? t.error || '' : '' },
          )
        }
        let list = []
        try {
          list = fs
            .readdirSync(dir(root))
            .filter((f) => f.endsWith('.json'))
            .map((f) => {
              try {
                return JSON.parse(fs.readFileSync(path.join(dir(root), f), 'utf8'))
              } catch {
                return null
              }
            })
            .filter(Boolean)
        } catch {
          list = []
        }
        const recent = list.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt))).slice(0, 10)
        const live = list.filter((t) => t.state === 'running' || t.state === 'queued').length
        return ok(`子任务 ${list.length} 个，进行中 ${live} 个`, {
          items: recent.map((t) => ({
            id: t.id,
            state: t.state,
            depth: t.depth,
            task: clip(t.task, 60),
            summary: clip(t.summary || '', 120),
            at: ago(t.createdAt),
          })),
        })
      },
    },
    {
      name: 'dsh_subagent_result',
      kind: 'read',
      label: '取子任务结论',
      desc: '子任务跑完后，取它的完整结论。没跑完会告诉你还要等。',
      params: { id: '必填' },
      run: async (_ctx, a) => {
        const id = String(a?.id ?? '').trim()
        if (!id) return bad('id 必填')
        const t = readTask(dataRoot(), id)
        if (!t) return bad(`没有子任务 ${id}`)
        if (t.state === 'running' || t.state === 'queued') {
          return ok(`还在跑（${t.state}），等一会儿再取`, { id, state: t.state })
        }
        if (t.state === 'failed') return bad(`${id} 失败了：${t.error || '没给原因'}`)
        return ok(clip(t.summary || '（子任务没给结论）', 600), { id, summary: t.summary, detail: t.detail })
      },
    },
  ],
  api: {
    /** 由 core/agent/index.js 启动时注入，别的地方不要调。 */
    attachRunner(fn) {
      runner = typeof fn === 'function' ? fn : null
      return !!runner
    },
    hasRunner: () => typeof runner === 'function',
    list: () => listTasks(dataRoot()),
    stats: () => ({ running, queued: queue.length, ...cfg() }),
  },
})
