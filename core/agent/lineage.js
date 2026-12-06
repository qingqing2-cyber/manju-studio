/**
 * 血缘：一条记录从哪来、派生过谁、替换过谁。
 *
 * 为什么需要：
 *   一个任务派 5 个子任务、其中两个又各自重跑过一次，事后只能看到 7 个 id，
 *   谁也说不清「这个结论是哪个分支得出的」「这条为什么被那条取代」。
 *   DSH 的 session_trace 就是干这个的；这里先做最小的三字段版本。
 *
 * 三个字段：
 *   parentId —— 谁派的（父会话/父任务）
 *   forkOf   —— 从谁复制上下文而来（派生，带记忆）
 *   replaces —— 取代了谁（重跑、修订）
 *
 * 全是纯函数：不读盘、不依赖时间，方便断言。
 */

export function stamp(base, { parentId = '', forkOf = '', replaces = '' } = {}) {
  const prev = base && typeof base.lineage === 'object' ? base.lineage : {}
  return {
    ...base,
    lineage: {
      parentId: String(parentId || prev.parentId || ''),
      forkOf: String(forkOf || prev.forkOf || ''),
      replaces: String(replaces || prev.replaces || ''),
      at: new Date().toISOString(),
    },
  }
}

/** 从 id 往上走到根，返回 [{id, lineage}]，第一个是它自己。 */
export function chain(records, id, { maxHops = 16 } = {}) {
  const byId = new Map((Array.isArray(records) ? records : []).map((r) => [String(r?.id ?? ''), r]))
  const out = []
  const seen = new Set()
  let cur = byId.get(String(id ?? ''))
  let hops = 0
  while (cur && hops < maxHops && !seen.has(String(cur.id))) {
    seen.add(String(cur.id))
    out.push(cur)
    const next = cur?.lineage?.forkOf || cur?.lineage?.parentId || ''
    cur = next ? byId.get(String(next)) : null
    hops++
  }
  return out
}

/** 谁是从这条派生的（直接子代）。 */
export function children(records, id) {
  const key = String(id ?? '')
  if (!key) return []
  return (Array.isArray(records) ? records : []).filter(
    (r) => String(r?.lineage?.forkOf ?? '') === key || String(r?.lineage?.parentId ?? '') === key,
  )
}

/** 给人看的一条链：`a ← b ← c`（左新右旧）。 */
export function describe(records, id) {
  const list = chain(records, id)
  if (!list.length) return ''
  return list.map((r) => String(r.id)).join(' ← ')
}
