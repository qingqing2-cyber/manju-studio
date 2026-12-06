/**
 * 把「剪辑建议」（editPlans 里的一条）转成「剪辑决定书」（edl）。
 *
 * 为什么要有这一层：界面上「按这份剪」早就做了，但那段逻辑只活在渲染层
 * （`renderer/app.js` 的 edlFromPlan），Agent 在后台调不到。2026-12-06 让剪辑
 * Agent 自己走一遍剪辑链时，它只能看着建议干瞪眼 —— 所以把这段纯计算搬到 core，
 * 界面与 Agent 共用一份，谁都不许再写第二份。
 *
 * 纯函数：不读盘、不写盘，输入 plan + shots，输出 { edl, rows, kept, seconds }。
 *
 * 2026-12-06 补（重要，别再改回去）：
 *   **按 shots 走，不按 decisions 走。** 原来只遍历 decisions，于是「建议里没提到的镜」
 *   会从决定书里整条消失 —— 导出来的成片少一镜，而且 validateEdl 查不出来（它只校验
 *   给它的那些镜）。剪辑建议本来就应该覆盖全章（core/edit-planner.js:236 那段补全），
 *   但只要建议是手改的、是旧版本留下的、或者 Agent 写漏了一镜，成片就会静默少内容。
 *   现在：shots 里的每一镜都出现在决定书里，没被提到的按「整镜保留」处理。
 *
 * @param {object} plan   editPlans 里的一条（decisions 必填）
 * @param {Array}  shots  这一章能进成片的镜头（要有 id / duration），顺序即成片顺序
 */
import { EDL_VERSION } from './edl.js'

/** 叠化时长按镜长收：上限 0.4s、下限 0.12s，短镜不会被叠化吃掉一半。 */
function fadeFor(shotSeconds) {
  const cap = Math.max(0.12, Number(shotSeconds || 0) * 0.25)
  return Number(Math.min(0.4, cap).toFixed(2))
}

export function edlFromPlan(plan, shots = []) {
  const byId = new Map((shots ?? []).map((s) => [String(s.id), s]))

  // 同一镜被写了两条时只认第一条 —— 后面那条大概率是 AI 复读
  const decided = new Map()
  for (const d of plan?.decisions ?? []) {
    const k = String(d?.id ?? '')
    if (!k || !byId.has(k) || decided.has(k)) continue
    decided.set(k, d)
  }

  // 按镜头顺序铺满：建议没提到的按「整镜保留」，不让它从成片里消失
  const rows = (shots ?? []).map((s) => {
    const k = String(s.id)
    const d = decided.get(k)
    if (!d) {
      return {
        id: k,
        keep: 'full',
        seconds: Number(s.duration) || 0,
        reason: '（这份建议没提到这一镜，按原样保留）',
      }
    }
    return d
  })

  const keptCount = rows.filter((d) => d.keep !== 'cut').length
  let k = 0
  let seconds = 0
  const out = rows.map((d) => {
    if (d.keep === 'cut') {
      return { id: String(d.id), keep: 'cut', reason: String(d.reason || '建议删掉') }
    }
    const src = Number(byId.get(String(d.id))?.duration) || 0
    // trim 取建议时长，但不得超过原镜长；keep 就是整镜
    const want = d.keep === 'trim' ? Math.min(Number(d.seconds) || src, src) : src
    const dur = Number(Math.max(0.8, want).toFixed(3))
    const last = k === keptCount - 1
    k += 1
    seconds += dur
    // 建议的秒数比 0.8s 还短时会被抬到 0.8（edl.js 的 MIN_KEEP），
    // 得在理由里说一声，否则界面上「写 0.3 实际 0.8」看着像算错了
    const lifted = want < 0.8
    return {
      id: String(d.id),
      keep: 'keep',
      in: 0,
      out: dur,
      speed: 1,
      transition: last ? 'cut' : 'fade',
      // 同 auto-edit：短镜不挂长叠化，否则一半时间都在过渡
      ...(last ? {} : { fadeSeconds: fadeFor(dur) }),
      reason: lifted
        ? `建议 ${Number(want.toFixed(2))}s，但再短就是闪帧，已抬到 ${dur}s${d.reason ? `。原理由：${d.reason}` : ''}`
        : String(d.reason || ''),
    }
  })
  return {
    edl: {
      v: EDL_VERSION,
      chapterId: plan?.chapterId,
      targetSeconds: 0,
      notes: `采纳剪辑建议 ${plan?.id || ''}：${rows.length} 镜里留 ${keptCount}`.trim(),
      shots: out,
    },
    rows: out,
    kept: keptCount,
    seconds: Number(seconds.toFixed(3)),
  }
}
