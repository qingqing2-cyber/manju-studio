/**
 * 续跑纯逻辑（m01512）—— 不碰 DOM / Electron，可零额度单测。
 *
 * 背景：批量出图撞额度会暂停，点「继续」时必须只补没做的，
 * 把已完成的结果留着、也不重复花额度。以前这段逻辑散在
 * renderer/app.js 的闭包里，既没法测，重启后又丢（断点不落盘），
 * 于是抽成纯函数：一半给 app.js 调，一半给 _test_resume.mjs 断言。
 */

/** 会写断点的渲染层批量任务 kind（core/task-state.js 的 kind 本就是任意字符串）。 */
export const RENDER_BATCH_KINDS = ['image', 'video', 'audio', 'voiceSample', 'characters']

/**
 * 一张卡「当前版本」的文件；没有版本 / current 指空了都算还没做。
 * 与 renderer/app.js 的 curFile 同义 —— 续跑判据统一走这里，别写两套漂移。
 */
export function curFileOf(card) {
  if (!card?.versions?.length) return ''
  return card.versions.find((v) => v.n === card.current)?.file ?? ''
}

/**
 * 从 shots 里挑「ids 指定 且 还没做」的，永远按 shots 原本的顺序返回。
 * ids 的顺序不作数；cardOf(s) 返回空串即视为「这一镜还没做」。
 */
export function pickPending(shots, ids, cardOf) {
  const want = new Set((Array.isArray(ids) ? ids : []).map(String))
  const list = Array.isArray(shots) ? shots : []
  return list.filter((s) => want.has(String(s?.id)) && !String(cardOf(s) || '').trim())
}

/** 把暂停中的任务条压成可落盘的断点对象。resume 存「续跑指令」数据，不是闭包函数。 */
export function makeCheckpoint(t, resume) {
  return {
    status: 'paused',
    kind: t?.kind || '',
    title: t?.title || '',
    total: Number(t?.total) || 0,
    index: Number(t?.index) || 0,
    reason: t?.pauseNote || '',
    resume: resume || null,
  }
}

/** 校验落盘断点能否还原成续跑指令；脏数据一律 null（宁可从头来，也别乱跑）。 */
export function checkpointResume(st) {
  const rs = st?.resume
  if (!rs || typeof rs !== 'object') return null
  if (typeof rs.type !== 'string' || !Array.isArray(rs.ids) || !rs.ids.length) return null
  return rs
}

/**
 * 只认「本任务实例自己写过断点」时留下的归属信息。
 * 清盘必须按这个归属清，不能按 t.kind 盲清 —— 同 kind 的单镜任务
 * 收尾不该把「暂停中的批量」那份 .tasks/<kind>.json 删掉。
 */
export function ownedCheckpoint(t) {
  const o = t?.checkpointOwner
  if (!o || typeof o.pid !== 'string' || typeof o.kind !== 'string') return null
  return { pid: o.pid, kind: o.kind }
}
