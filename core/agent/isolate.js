/**
 * 隔离子任务 / 换人重跑 —— 能力层两个需要「真的跑一个 Agent」的能力的执行器。
 *
 * 为什么不能直接在当前项目上跑：
 *   Agent 的全部状态（history / pending / mode / progress / draftTarget）只存在
 *   `project.agent` **一个槽位**里。父任务和子任务同时往这个槽位写，会互相把对方的
 *   对话覆盖掉 —— 子任务跑完，人自己那段对话就没了，而且是静默丢的，看不出来是谁删的。
 *
 * 所以隔离的办法是「造一个一次性的空项目」：子任务在一本临时书里跑，它想怎么折腾都行，
 * 跑完把整个项目目录删掉，一个字节都不留在人的书库里。结论（它最后说的那句话 +
 * 用过哪些工具）原样带回给父任务。
 *
 * 为什么用 novel 模式建临时项目：
 *   drama 模式会顺手建 images / videos / audios / subtitles / versions / refs 六个空目录，
 *   建了再删是纯浪费；novel 模式只建书那一套，最便宜。
 *
 * 为什么不在这里静态 import `./index.js`：
 *   index.js 会静态 import 本文件（它要在模块末尾把执行器接到 bundle 上），
 *   两边都静态 import 就是模块初始化期的环。这里改成函数里动态 import ——
 *   调用发生时 index.js 早就求值完了，拿到的必然是完整模块。
 */
import { createProject, deleteProject, listProjects, readProject } from '../store.js'

/** 裁一句话：子任务的结论要进 project.json，别让它把文件撑爆。 */
const clip = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 跑一个隔离子任务。
 *
 * @param {object} task  subagent bundle 传过来的任务记录
 *   { id, task, goal, steps, depth, parentProject }
 * @param {object} opts
 *   onEvent  父任务的事件出口（子任务每一步的进度会原样转出去，界面上看得到）
 *   depth    当前层级；子任务里再 spawn 就是 depth+1
 * @returns {Promise<{ok:boolean, summary:string, detail:object}>}
 *   summary 进 subagent 的记录、父任务读得到；detail 是给界面看的结构化信息
 */
export async function runIsolated(task, { onEvent, depth = 1, reuseProject = null } = {}) {
  // 动态 import：见文件头「为什么不在这里静态 import」。
  const { agentSend, agentSetMode, readAgentState } = await import('./index.js')

  const brief = String(task?.task ?? '').trim()
  const goal = String(task?.goal ?? '').trim()
  if (!brief) {
    return { ok: false, summary: '子任务没给内容（task 是空的）', detail: { reason: 'empty-task' } }
  }

  let proj = null
  if (reuseProject) {
    // 换人重跑：每轮都用同一本「工作区」，上一轮写进文件的产出这一轮读得到。
    // 一次性项目做不到这件事 —— 上一轮的文件随目录一起删了，下一轮只能看简报。
    proj = { id: String(reuseProject) }
  } else {
    try {
      proj = createProject({ title: `子任务 ${String(task?.id ?? '').trim()}`.trim(), mode: 'novel' })
    } catch (e) {
      return {
        ok: false,
        summary: `临时项目建不出来：${clip(String(e?.message || e), 300)}`,
        detail: { reason: 'create-project-failed' },
      }
    }
  }
  const id = proj.id

  // 子任务每一步的进度原样转给父任务的事件出口：界面上看到的是「子任务正在做 X」，
  // 而不是父任务卡在那里一动不动。
  const relay = (e) => {
    try {
      onEvent?.(e)
    } catch {
      /* 转发失败不连坐 */
    }
  }

  try {
    // full = 不停下来问人。子任务没人看着，停下来等确认就是永远等下去。
    await agentSetMode(id, 'full')
    const text = goal ? `${brief}\n\n什么算做完：${goal}` : brief
    const res = await agentSend(id, text, { onEvent: relay, depth })

    const st = await readAgentState(id)
    const used = st.history
      .filter((h) => h.role === 'tool' && h.tool)
      .map((h) => h.tool)
    // 结论取它最后说的那句人话；没说过就退回循环返回值里的 text。
    const said = [...st.history].reverse().find((h) => h.role === 'assistant' && String(h.text ?? '').trim())
    const summary =
      clip(String(said?.text ?? res?.text ?? '').trim(), 4000) || '（子任务跑完了，但没留下结论）'

    return {
      ok: res?.action !== 'error',
      summary,
      detail: {
        action: res?.action ?? '',
        steps: used.length,
        tools: [...new Set(used)].slice(0, 30),
        depth,
      },
    }
  } catch (e) {
    return {
      ok: false,
      summary: `子任务跑挂了：${clip(String(e?.message || e), 400)}`,
      detail: { reason: 'threw', error: String(e?.message || e) },
    }
  } finally {
    // 临时项目一定删：留着的话人的书库里会慢慢攒出一堆「子任务 xxx」的空书。
    // 换人重跑的那本例外 —— 它就是它的工作区，删了下一轮就没地方接着做。
    if (!reuseProject) {
      try {
        deleteProject(id, { permanent: true })
      } catch (e) {
        console.warn('[isolate] 临时项目没删掉：', id, e?.message || e)
      }
    }
  }
}

/**
 * 换人重跑的一轮。
 *
 * 跟子任务的差别只在「这一轮要知道自己是第几轮」—— 简报里已经写着前面每一轮的交接，
 * 这一轮的提示词要把轮次说清楚，否则新来的那个（它没有上一轮的上下文）会以为这是第一轮。
 *
 * @param {object} job  ralph bundle 传过来的 { id, round, objective, brief }
 * @returns {Promise<{ok:boolean, error:string, summary:string}>}
 *   ralph 只看 ok / error；summary 顺手带着，将来要在界面上显示轮次结论时用得上
 */
/**
 * 换人重跑的工作区：同一个任务 id 始终用同一本书。
 *
 * 为什么必须复用而不是每轮新建：
 *   换人重跑的语义是「对话清空，工作区不动」。如果每轮都建一本临时书，
 *   上一轮写进 files 的章节、提纲、脚本全都随目录被删了，下一轮只剩简报里
 *   那几行字 —— 那就不叫换人，叫失忆。
 *
 * 为什么按标题找而不是按 id 记：
 *   任务 id 是 `ralph-<时间戳36进制>`，标题里带着它，重启后照样找得回来；
 *   另存一个索引文件反而多一处可能对不上的地方。
 */
export function ensureRalphProject(jobId) {
  const title = `换人重跑 ${jobId}`
  try {
    for (const p of listProjects()) {
      if (String(p?.title ?? '') === title) return p.id
    }
  } catch {
    /* 列表读不出来就当没有，下面新建 */
  }
  const p = createProject({ title, mode: 'novel' })
  return p.id
}

export async function runRalphRound(job, { onEvent } = {}) {
  const objective = String(job?.objective ?? '').trim()
  const brief = String(job?.brief ?? '').trim()
  const round = Number(job?.round) || 1
  const head = `你是第 ${round} 轮接手的。上一轮的人已经把这轮之前的进展写进下面的简报，接着往下做，别重头再来。`
  const ws = ensureRalphProject(String(job?.id ?? 'x'))
  const r = await runIsolated(
    {
      id: `ralph-${String(job?.id ?? 'x')}-${round}`,
      task: `${head}\n\n${brief || `## 目标\n${objective}`}`,
      goal: objective,
      depth: 1,
    },
    { onEvent, reuseProject: ws },
  )
  return { ok: r.ok, error: r.ok ? '' : r.summary, summary: r.summary }
}
