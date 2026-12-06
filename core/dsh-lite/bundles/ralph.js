/**
 * ⑥ ralph —— 换一个「不知道刚才发生了什么」的自己，继续同一件事。
 *
 * 和 continuation（自动续跑）的区别，一句话：
 *   续跑 = 同一段对话再跑一轮（记得所有细节，也会被细节拖累）。
 *   ralph = 丢掉对话，只留工作区 + 一份简报，重开一个干净的开始。
 *
 * 什么时候后者更好：一件事干了几十步、上下文被压缩过好几次、开始重复
 * 做同一件事、或者被一段错误的推理带跑偏了。这时候「记得太多」是负担。
 *
 * 所以这一轮的产出必须**落到文件里**，否则下一轮什么都看不到。
 * 简报（`userdata/ralph/<id>/brief.md`）就是那个交接棒：
 *   · 目标是什么（不变）
 *   · 上一轮做到哪（每轮追加）
 *   · 已知的坑（每轮追加，别重复踩）
 *
 * 轮数硬上限，且每轮都要人点「继续」—— 不自动无限跑。原因是 ralph 每轮
 * 都重读工作区，token 比续跑贵得多；没人看着它跑一夜，第二天只有账单。
 */
import fs from 'node:fs'
import path from 'node:path'
import { registerBundle } from '../registry.js'
import { dataRoot } from '../../store.js'
import { readState, patchBundle } from '../state.js'
import { ok, bad, clip, ago } from '../util.js'
import { append } from '../log.js'

const MAX_ROUNDS_HARD = 30

let runner = null

function rootDir(root) {
  return path.join(root, 'ralph')
}

function jobDir(root, id) {
  return path.join(rootDir(root), id)
}

function briefPath(root, id) {
  return path.join(jobDir(root, id), 'brief.md')
}

function readBrief(root, id) {
  try {
    return fs.readFileSync(briefPath(root, id), 'utf8')
  } catch {
    return ''
  }
}

function appendBrief(root, id, text) {
  fs.mkdirSync(jobDir(root, id), { recursive: true })
  fs.appendFileSync(briefPath(root, id), `${text}\n`, 'utf8')
}

function cfg() {
  const c = readState(dataRoot()).bundles?.ralph?.config ?? {}
  return {
    id: String(c?.id ?? ''),
    objective: String(c?.objective ?? ''),
    round: Number(c?.round ?? 0) || 0,
    maxRounds: Math.max(1, Math.min(MAX_ROUNDS_HARD, Number(c?.maxRounds ?? 6) || 6)),
    state: ['idle', 'running', 'paused', 'done', 'failed'].includes(c?.state) ? c.state : 'idle',
    lastAt: c?.lastAt ?? null,
    lastError: String(c?.lastError ?? ''),
  }
}

function save(patch) {
  const root = dataRoot()
  const next = { ...cfg(), ...patch, lastAt: new Date().toISOString() }
  patchBundle(root, 'ralph', { config: next })
  return next
}

function newId() {
  return `ralph-${Date.now().toString(36)}`
}

registerBundle({
  id: 'ralph',
  name: '换人重跑',
  group: 'Agent 核心',
  note: '丢掉对话、只留简报，重开一个干净的开始',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：比续跑贵，且会丢上下文，得人主动选
  rows: [
    {
      id: 'ralph',
      kind: 'read',
      label: '换人重跑',
      callable: 'dsh_ralph_status',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_ralph_start',
      kind: 'gen',
      label: '开一轮换人重跑',
      desc:
        '当一件事已经干了很多步、开始重复、或者被带偏了，用它重开一个干净的开始。' +
        '它会写一份简报（目标 + 上一轮做到哪 + 已知的坑），然后不带任何旧对话重新跑一轮。' +
        '和「继续」不一样：继续记得所有细节，它什么都不记得，只看简报和工作区文件。' +
        '所以你必须先把这一轮的产出写进文件，否则下一轮看不到。',
      params: {
        objective: '必填。这次要做完什么，每轮都一样，写成不变的',
        brief: '可选。这一轮做到哪、踩了什么坑（会追加进简报）',
        maxRounds: '可选。最多几轮，默认 6，上限 30',
      },
      run: async (_ctx, a) => {
        const root = dataRoot()
        const c = cfg()
        const objective = clip(String(a?.objective ?? c.objective ?? '').trim(), 800)
        if (!objective) return bad('objective 必填：这次要做完什么？每轮都会看到它')
        if (typeof runner !== 'function') {
          return bad('换人重跑的执行器没接上（index.js 没注入 runner），现在开不了')
        }
        if (c.state === 'running') {
          return bad(`已经有一轮在跑了（第 ${c.round}/${c.maxRounds} 轮），等它结束或者 dsh_ralph_cancel`)
        }
        if (c.round >= c.maxRounds && c.state !== 'idle') {
          return bad(`轮数用完了（${c.round}/${c.maxRounds}）。真要接着跑，重新 start 并把 maxRounds 调大`)
        }
        const id = c.id || newId()
        const round = c.round + 1
        if (round === 1) {
          fs.mkdirSync(jobDir(root, id), { recursive: true })
          fs.writeFileSync(
            briefPath(root, id),
            `# 换人重跑简报\n\n## 目标（不变）\n${objective}\n\n## 每一轮\n`,
            'utf8',
          )
        }
        const note = clip(String(a?.brief ?? '').trim(), 2000)
        if (note) appendBrief(root, id, `\n### 第 ${round - 1} 轮交接\n${note}\n`)
        const next = save({
          id,
          objective,
          round,
          maxRounds: Math.max(1, Math.min(MAX_ROUNDS_HARD, Number(a?.maxRounds ?? c.maxRounds) || c.maxRounds)),
          state: 'running',
          lastError: '',
        })
        append(root, 'ralph', { event: 'start', id, round })
        // 异步跑：工具立刻返回，界面能立刻看到「第 N 轮进行中」
        Promise.resolve()
          .then(() =>
            runner({
              id,
              round,
              objective,
              brief: readBrief(root, id),
            }),
          )
          .then((r) => {
            save({ state: r?.ok === false ? 'failed' : 'paused', lastError: clip(String(r?.error ?? ''), 400) })
            append(root, 'ralph', { event: 'end', id, round, ok: r?.ok !== false })
          })
          .catch((e) => {
            save({ state: 'failed', lastError: clip(String(e?.message || e), 400) })
            append(root, 'ralph', { event: 'error', id, round, error: String(e?.message || e) })
          })
        return ok(
          `第 ${round}/${next.maxRounds} 轮已开跑（干净的上下文，只看简报）`,
          { ...next, brief: readBrief(root, id), hint: '跑完它会停下来等人看 —— 不自动无限跑' },
        )
      },
    },
    {
      name: 'dsh_ralph_status',
      kind: 'read',
      label: '看换人重跑',
      desc: '看跑到第几轮、目标是什么、上一轮为什么停。',
      params: {},
      run: async () => {
        const root = dataRoot()
        const c = cfg()
        if (!c.id) return ok('还没开过换人重跑', c)
        return ok(
          `第 ${c.round}/${c.maxRounds} 轮，${c.state}${c.lastError ? `，上次出错：${c.lastError}` : ''}`,
          { ...c, brief: clip(readBrief(root, c.id), 2000), at: ago(c.lastAt) },
        )
      },
    },
    {
      name: 'dsh_ralph_cancel',
      kind: 'text',
      label: '停掉换人重跑',
      desc: '停下当前这一轮，并把状态记为 paused（下次还能接着 start）。',
      params: {},
      run: async () => {
        const c = cfg()
        if (!c.id) return bad('没有在跑的换人重跑')
        const next = save({ state: 'paused' })
        append(dataRoot(), 'ralph', { event: 'cancel', id: c.id })
        return ok('已停', next)
      },
    },
  ],
  api: {
    attachRunner(fn) {
      runner = typeof fn === 'function' ? fn : null
      return !!runner
    },
    status: cfg,
    brief: () => (cfg().id ? readBrief(dataRoot(), cfg().id) : ''),
  },
})
