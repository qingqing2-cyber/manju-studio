/**
 * ② inspector-profile —— 体检。
 *
 * 解决的是「Agent 跑歪了我不知道从哪看」这件事：不猜、不重跑，直接把
 * 当前项目这一轮的四样硬指标摊开 —— 走到第几步、进度说到哪、哪些工具
 * 失败过、哪些能力开着。
 *
 * 为什么不做成「一键修复」：
 *   这个软件里出问题的原因八成是「模型选错了工具」或「能力被关了」，
 *   两者都不是能自动改的。体检的价值是让人两秒内看出是哪一类，
 *   而不是替他决定。所以这里只读不写，唯一写盘的是「导出诊断」。
 *
 * 数据来源全是本地已有的东西，不打模型、不花余额：
 *   project.agent.history（execTool 每步都往里写）、capability-state.json、
 *   capability-events.log 尾部。
 */
import { registerBundle } from '../registry.js'
import * as state from '../state.js'
import { tail } from '../log.js'
import { dataRoot, readProject, listProjects } from '../../store.js'
import { ok, bad, clip, ago } from '../util.js'

/** 从 history 里数出失败的工具调用与最近一次动作。 */
function scanHistory(history) {
  const h = Array.isArray(history) ? history : []
  const fails = []
  const used = new Map()
  let lastAt = 0
  for (const m of h) {
    if (m?.at && Number(m.at) > lastAt) lastAt = Number(m.at)
    if (!m?.tool) continue
    used.set(m.tool, (used.get(m.tool) ?? 0) + 1)
    if (m.ok === false) {
      fails.push({
        tool: m.tool,
        why: clip(m.text ?? m.thought ?? '', 120),
        at: m.at ?? 0,
        ago: m.at ? ago(m.at) : '',
      })
    }
  }
  // 同一个工具连错三次以上，基本不是偶发，值得单独点名
  const repeat = [...used.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1])
  return {
    steps: h.filter((m) => m?.tool).length,
    fails: fails.slice(-8),
    failCount: fails.length,
    repeat: repeat.slice(0, 5).map(([tool, n]) => ({ tool, times: n })),
    lastAt,
  }
}

registerBundle({
  id: 'inspector-profile',
  name: '体检',
  group: '基础能力',
  note: '看这一轮走到哪、哪些工具失败过、哪些能力开着',
  version: '1.0.0',
  defaultEnabled: true,
  rows: [
    {
      id: 'inspect',
      kind: 'read',
      label: '诊断',
      callable: 'dsh_inspect_profile',
      panel: 'capability-detail',
      // 行右侧那个「诊断」小按钮：点了把结果写进 #plugin-detail
      action: { ipc: 'cap:diagnose', label: '诊断' },
    },
  ],
  tools: [
    {
      name: 'dsh_inspect_profile',
      kind: 'read',
      label: '体检当前项目',
      desc:
        '看这个项目此刻的状态：Agent 走到第几步、进度一句话、哪些工具调用失败过、' +
        '哪些能力开着。觉得「它好像卡住了 / 一直在犯同一个错」时先调这个，' +
        '别靠猜。不传 project 就用当前项目。',
      params: { project: '可选。项目 id，默认当前项目' },
      run: async (ctx, a) => {
        const id = String(a?.project ?? ctx?.projectId ?? '').trim()
        if (!id) return bad('不知道要体检哪个项目 —— 传 project，或在某个项目里调用')
        let p
        try {
          p = readProject(id) // 同步：store 的读全是同步的，别写 await
        } catch {
          return bad(`读不到项目 ${id}：可能已删除，或 id 写错了`)
        }
        const agent = p?.agent ?? {}
        const h = scanHistory(agent.history)
        const root = dataRoot()
        const st = state.readState(root)
        const caps = Object.entries(st.bundles ?? {})
          .filter(([, v]) => v.enabled !== false && v.removed !== true)
          .map(([k]) => k)
        const events = tail(root, 40).filter((e) => e?.kind === 'tool' && e?.ok === false)

        const lines = [
          `项目：${p?.title || p?.name || id}`,
          `模式：${agent.mode || '（未开始）'} · 已走 ${h.steps} 步 · ${agent.turns ?? 0} 轮`,
          `进度：${clip(agent.progress?.text ?? agent.progressText ?? '', 100) || '（还没有进度记录）'}`,
          `工具失败：${h.failCount} 次${h.failCount ? `，最近是 ${h.fails.at(-1)?.tool}` : ''}`,
          `能力开着：${caps.length} 项`,
        ]
        return ok(lines.join('\n'), {
          project: id,
          steps: h.steps,
          turns: agent.turns ?? 0,
          mode: agent.mode ?? '',
          progress: agent.progress ?? null,
          pending: agent.pending ?? null,
          fails: h.fails,
          repeat: h.repeat,
          caps,
          recentFailedEvents: events.slice(-5),
          hint: h.repeat.length
            ? `有工具被反复调用：${h.repeat.map((r) => `${r.tool}×${r.times}`).join('、')} —— 多半是它不知道换个工具，去 设置→插件 看看对应能力开没开`
            : '',
        })
      },
    },
  ],
  api: {
    /** 「导出诊断」：整份快照，给人拿去对照或发给别人看。 */
    async exportAll() {
      const root = dataRoot()
      const st = state.readState(root)
      const projects = []
      let list = []
      try {
        list = listProjects()
      } catch {
        list = []
      }
      for (const it of (Array.isArray(list) ? list : []).slice(0, 50)) {
        const id = it?.id
        if (!id) continue
        try {
          const p = readProject(id)
          const agent = p?.agent ?? {}
          const h = scanHistory(agent.history)
          projects.push({
            id,
            title: p?.title || p?.name || '',
            steps: h.steps,
            turns: agent.turns ?? 0,
            failCount: h.failCount,
            mode: agent.mode ?? '',
          })
        } catch {
          /* 单个项目坏了不该拖垮整份导出 */
        }
      }
      return {
        at: new Date().toISOString(),
        bundles: st.bundles ?? {},
        projects,
        events: tail(root, 200),
      }
    },
  },
})
