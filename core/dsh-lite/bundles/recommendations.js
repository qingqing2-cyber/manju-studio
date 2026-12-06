/**
 * ⑫ personalized-recommendations —— 下一步该做什么。
 *
 * 这类功能最容易做成「复读机」：把项目里的字段读一遍再念给用户听
 * （「你还有 3 章没写」），看起来有用，实际上用户自己也知道。
 *
 * 真正有价值的是**排序**：手上有五件都能做的事，先说哪一件？
 * 所以这里只做一件事 —— 拿项目的真实状态算一个「卡在哪」的分数，
 * 取最高的那一件，并且必须给出「为什么是它」。
 *
 * 判断依据（全部来自项目里已有的字段，不编）：
 *   1. 有原文没拆章        → 拆章（后面全卡在这）
 *   2. 有章没大纲          → 出大纲
 *   3. 有大纲没剧本        → 写剧本
 *   4. 有剧本没分镜        → 拆分镜
 *   5. 有分镜没出图        → 出图（最费时，越早越好）
 *   6. 有图没出视频        → 出视频
 *   7. 有视频没合成        → 合成
 *   8. 有候选稿没采用      → 先定稿（不然白写）
 *   9. 目标卡住 / 子任务失败 → 先处理异常，别往前推
 *
 * 没有建议时不硬凑：返回「现在没有明显卡点」并说明依据，比编一条更有用。
 */
import { registerBundle } from '../registry.js'
import { dataRoot, listProjects, readProject } from '../../store.js'
import { readState } from '../state.js'
import { ok, clip, ago } from '../util.js'

function count(arr) {
  return Array.isArray(arr) ? arr.length : 0
}

/** 算一个项目的卡点。返回 null 表示这条线走完了/没开始。 */
function analyse(p) {
  if (!p) return null
  const mode = p.mode === 'novel' ? 'novel' : 'drama'
  const chapters = count(p.chapters)
  const outline = p.outline && (Array.isArray(p.outline) ? p.outline.length : Object.keys(p.outline).length)
  const script = p.script && (Array.isArray(p.script) ? p.script.length : Object.keys(p.script).length)
  const shots = count(p.shots)
  const shotsWithImg = (p.shots ?? []).filter((s) => s?.image).length
  const shotsWithVid = (p.shots ?? []).filter((s) => s?.video).length
  const candidate = p?.agent?.candidate && (p.agent.candidate.text || p.agent.candidate.content) ? 1 : 0

  const steps = []
  const words = Number(p.words ?? 0) || 0

  if (mode === 'novel') {
    if (words > 0 && chapters === 0) steps.push({ key: 'split', w: 90, what: '把原文拆成章', why: `有 ${words} 字原文但还没分章，后面每一步都要按章走` })
    if (chapters > 0 && !outline) steps.push({ key: 'outline', w: 80, what: '出分集/分卷大纲', why: `已有 ${chapters} 章，但没有大纲` })
    if (outline && !script) steps.push({ key: 'script', w: 70, what: '把大纲写成剧本', why: '大纲在，剧本还没有' })
    if (candidate) steps.push({ key: 'commit', w: 85, what: '定稿候选正文', why: '有一段候选稿还没采用 —— 不定稿它就白写了' })
  } else {
    if (chapters > 0 && !script) steps.push({ key: 'script', w: 70, what: '写剧本', why: `有 ${chapters} 章原文，剧本还没有` })
    if (script && shots === 0) steps.push({ key: 'shot', w: 75, what: '拆分镜', why: '剧本在，分镜表是空的' })
    if (shots > 0 && shotsWithImg < shots) steps.push({ key: 'image', w: 88, what: '出分镜图', why: `${shots} 镜里还有 ${shots - shotsWithImg} 镜没图 —— 出图最慢，越早开始越好` })
    if (shots > 0 && shotsWithImg >= shots && shotsWithVid < shots) steps.push({ key: 'video', w: 86, what: '出镜头视频', why: `${shots} 镜图都有了，还有 ${shots - shotsWithVid} 镜没视频` })
    if (shots > 0 && shotsWithVid >= shots && !p?.render) steps.push({ key: 'render', w: 80, what: '合成成片', why: '所有镜头都有视频了，还没合成' })
    if (candidate) steps.push({ key: 'commit', w: 85, what: '定稿候选正文', why: '有一段候选稿还没采用' })
  }
  if (!steps.length) return null
  steps.sort((a, b) => b.w - a.w)
  return { project: p, best: steps[0], all: steps }
}

function blockedReason() {
  const st = readState(dataRoot())
  const g = st.bundles?.goal?.config ?? {}
  if (g?.state === 'blocked' && g?.note) return { what: '目标卡住了', why: String(g.note) }
  const r = st.bundles?.ralph?.config ?? {}
  if (r?.state === 'failed' && r?.lastError) return { what: '换人重跑上一轮失败了', why: String(r.lastError) }
  return null
}

registerBundle({
  id: 'recommendations',
  name: '下一步建议',
  group: '界面与推荐',
  note: '按项目真实状态算出最该先做的那一件',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：它会主动插话，有人不喜欢被打断
  rows: [
    {
      id: 'reco',
      kind: 'read',
      label: '下一步',
      callable: 'dsh_recommend_next',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_recommend_next',
      kind: 'read',
      label: '问下一步做什么',
      desc:
        '根据项目当前的真实状态（有没有章、有没有剧本、分镜出到哪、有没有候选稿没定）' +
        '算出最该先做的一件事，并说明为什么。用户问「接下来干嘛」「卡在哪了」时用它。' +
        '没有明显卡点时会直接说没有，不会编一条出来。',
      params: { project: '可选。不传就看最近改过的那个' },
      run: async (_ctx, a) => {
        const only = String(a?.project ?? '').trim()
        const bad1 = blockedReason()
        if (bad1) return ok(`${bad1.what}：${clip(bad1.why, 120)} —— 先处理这个再往前推`, bad1)
        if (only) {
          let p
          try {
            p = readProject(only)
          } catch {
            return ok(`项目 ${only} 不存在`, {})
          }
          const r = analyse(p)
          if (!r) return ok(`${p.title || only}：现在没有明显卡点`, { project: only })
          return ok(`建议先做：${r.best.what}`, {
            project: only,
            what: r.best.what,
            why: r.best.why,
            others: r.all.slice(1).map((x) => ({ what: x.what, why: x.why })),
          })
        }
        let list = []
        try {
          list = listProjects() || []
        } catch {
          list = []
        }
        const ranked = []
        for (const it of list.slice(0, 30)) {
          try {
            const p = readProject(it.id)
            const r = analyse(p)
            if (r) ranked.push(r)
          } catch {
            /* 单个项目坏了不影响别的 */
          }
        }
        if (!ranked.length) {
          return ok('所有项目现在都没有明显卡点', { checked: list.length })
        }
        ranked.sort((x, y) => y.best.w - x.best.w)
        const top = ranked[0]
        return ok(`建议先做：${top.best.what}（${top.project.title || top.project.id}）`, {
          project: top.project.id,
          title: top.project.title,
          what: top.best.what,
          why: top.best.why,
          others: ranked.slice(1, 5).map((r) => ({
            title: r.project.title || r.project.id,
            what: r.best.what,
            why: r.best.why,
            at: ago(r.project.updatedAt),
          })),
          checked: list.length,
        })
      },
    },
  ],
  api: {
    analyse,
    /** 设置页详情：把最近几个项目的卡点摊开。 */
    detail() {
      let list = []
      try {
        list = listProjects() || []
      } catch {
        list = []
      }
      return {
        ok: true,
        blocked: blockedReason(),
        items: list.slice(0, 10).map((it) => {
          try {
            const r = analyse(readProject(it.id))
            return {
              id: it.id,
              title: it.title,
              next: r ? r.best.what : '没有明显卡点',
              why: r ? r.best.why : '',
            }
          } catch {
            return { id: it.id, title: it.title, next: '（读不到项目）', why: '' }
          }
        }),
      }
    },
  },
})
