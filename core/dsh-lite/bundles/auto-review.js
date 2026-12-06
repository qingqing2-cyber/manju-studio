/**
 * ⑤ auto-review —— 做完一件大事，先自己挑一遍毛病。
 *
 * 为什么它必须自己防递归：
 *   它要在「一轮结束时」插一句「你刚才那步做对了吗」。这句话本身会触发
 *   模型再调工具（去检查），检查完这一轮又结束 —— 又插一句，又调工具。
 *   于是永远收不了尾。所以每次审查都打 `isReview` 标记，带标记的那一轮
 *   不再审查。
 *
 * 审什么（只审有客观依据的，不审「写得好不好」）：
 *   · 这一步失败了却当成成功往下走
 *   · 调了工具但没给用户任何结论
 *   · 连续两次调同一个工具同样的参数（重复劳动）
 *   · 生成了文件但没检查它存不存在
 * 审美类的问题（文笔、构图）不在这儿审 —— 那是人的活，机器审只会说废话。
 */
import { registerBundle } from '../registry.js'
import { dataRoot } from '../../store.js'
import { readState } from '../state.js'
import { ok } from '../util.js'
import { append } from '../log.js'

const REVIEW_MARK = 'isReview'

function cfg() {
  const c = readState(dataRoot()).bundles?.['auto-review']?.config ?? {}
  return {
    on: c?.on !== false,
    every: Math.max(3, Math.min(50, Number(c?.every ?? 8) || 8)), // 每几步审一次
    maxPerRound: Math.max(1, Math.min(3, Number(c?.maxPerRound ?? 2) || 2)),
    /**
     * 质量门：查出问题就不许收工（主循环会拦下这一轮的 done，硬留一轮去修）。
     * 默认开 —— 只提醒不拦，等于没有质量门，模型自己说没问题就过了。
     * 关掉它的人要的是「提醒但别管我」，所以文案前缀也一起去掉。
     */
    gate: c?.gate !== false,
  }
}

/** 从最近的调用里找客观问题。 */
export function inspect(history) {
  const calls = (Array.isArray(history) ? history : []).filter((m) => m?.tool)
  const issues = []
  const recent = calls.slice(-12)

  // 1. 失败被当成功
  for (const c of recent) {
    if (c.ok === false && /完成|已生成|已写入|搞定|成功/.test(String(c.text ?? ''))) {
      issues.push({ kind: 'false-success', tool: c.tool, why: `${c.tool} 报了失败，但你写的是成功` })
    }
  }
  // 2. 连续同参数重复
  for (let i = 1; i < recent.length; i++) {
    const a = recent[i - 1]
    const b = recent[i]
    if (a?.tool && a.tool === b?.tool && JSON.stringify(a.args ?? {}) === JSON.stringify(b?.args ?? {})) {
      issues.push({ kind: 'repeat', tool: b.tool, why: `${b.tool} 连着两次同样的参数 —— 第二次不会有新结果` })
    }
  }
  // 3. 生成类工具跑完没有任何产物路径
  for (const c of recent) {
    if (!/^(gen_|render_|board_gen|flow_gen)/.test(String(c?.tool ?? ''))) continue
    if (c.ok === false) continue
    const t = String(c.text ?? '')
    if (!/\.(png|jpg|jpeg|webp|mp4|wav|mp3|srt)/i.test(t) && !/已生成|存到|保存/.test(t)) {
      issues.push({ kind: 'no-artifact', tool: c.tool, why: `${c.tool} 说跑完了，但没看到产物路径` })
    }
  }
  // 去重（同一个 tool 同一个 kind 只报一次）
  const seen = new Set()
  return issues.filter((x) => {
    const k = `${x.kind}|${x.tool}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

registerBundle({
  id: 'auto-review',
  name: '自查',
  group: 'Agent 核心',
  note: '每几步回头挑一次自己的毛病（只挑有客观依据的）',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：它会多花 token，得人自己权衡
  rows: [
    {
      id: 'review',
      kind: 'read',
      label: '自查记录',
      callable: 'dsh_review_tool',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_review_tool',
      kind: 'read',
      label: '检查刚才那几步',
      desc:
        '回头看最近十几步有没有客观问题：失败当成功、同参数重复调、生成完没产物。' +
        '用户说「检查一下」「刚才那步对吗」时用它。它只查有依据的问题，' +
        '不评价写得好不好（那是人的判断）。',
      params: { project: '可选' },
      run: async (ctx) => {
        const { readProject } = await import('../../store.js')
        const pid = ctx?.projectId
        if (!pid) return ok('没有项目，没得查', { issues: [] })
        let p
        try {
          p = await readProject(pid)
        } catch {
          return ok('读不到项目', { issues: [] })
        }
        const issues = inspect(p?.agent?.history)
        if (!issues.length) return ok('最近十几步没查出客观问题', { issues: [] })
        return ok(`查出 ${issues.length} 处：${issues.map((x) => x.why).join('；')}`, { issues })
      },
    },
  ],
  hooks: {
    /**
     * postRound —— 每轮结束调一次。返回一段提醒（会被插进下一轮的提示词）。
     * 带 isReview 标记的轮次直接跳过，这就是防递归的那一刀。
     */
    postRound(ctx) {
      const c = cfg()
      if (!c.on) return ''
      if (ctx?.[REVIEW_MARK]) return ''
      const steps = Number(ctx?.steps ?? 0)
      if (!steps || steps % c.every !== 0) return ''
      const issues = inspect(ctx?.history)
      if (!issues.length) return ''
      append(dataRoot(), 'review', { steps, issues: issues.map((x) => x.kind) })
      // 【不算完】是给主循环看的开关，不是给人看的话术：主循环认这个前缀，
      // 就会把这一轮的「做完了」拦下来再跑一轮。前缀在，提醒才有牙齿。
      const head = c.gate ? '【不算完】' : ''
      return `${head}【自查】刚才这几步有 ${issues.length} 处问题：\n${issues.map((x) => `- ${x.why}`).join('\n')}\n先修掉再继续，别把问题带到下一步。`
    },
  },
  api: {
    inspect,
    status: cfg,
    /** 设置页详情：看最近一次自查记了什么。 */
    detail() {
      const c = cfg()
      return { ok: true, ...c, mark: REVIEW_MARK }
    },
  },
})
