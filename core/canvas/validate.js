/**
 * 画布反向编辑的校验层 —— 哪些操作可以落回项目、哪些只能落回画布。
 *
 * 这条边界是画布最容易出事的地方：画布上随手一拖如果直接改了 project.json，
 * 一次误操作就能把分镜结构弄乱。所以所有「改项目」的动作都要先过这里。
 *
 * 三条硬规则（照 docs/plans/canvas-fusion.md §3.1 的反向编辑表）：
 *   ① 拖镜头换章节  → 改项目（chapterId）
 *   ② 连 shot→character → 改项目（refCharacters）
 *   ③ 删节点        → 业务节点一律拒绝，只允许删便签 / 分组
 *
 * 纯函数：不读写文件，只回答「这个动作合不合法、要写哪个字段」。
 */

const s = (v) => (v == null ? '' : String(v))

export const NODE_TYPES = Object.freeze(['project', 'chapter', 'shot', 'character', 'note', 'group'])

/** 边类型白名单。casts 只能 shot→character；contains 只能 project→chapter 或 chapter→shot。 */
export const EDGE_RULES = Object.freeze({
  contains: { from: ['project', 'chapter'], to: ['chapter', 'shot'] },
  casts: { from: ['shot'], to: ['character'] },
})

export function typeOfNodeId(nodeId) {
  const id = s(nodeId)
  const i = id.indexOf(':')
  return i > 0 ? id.slice(0, i) : ''
}

export function idOfNodeId(nodeId) {
  const id = s(nodeId)
  const i = id.indexOf(':')
  return i >= 0 ? id.slice(i + 1) : id
}

/**
 * 校验一条新连线。
 * @returns {{ok:true, type, source, target} | {ok:false, error, code}}
 */
export function validateEdge(source, target, existingEdges = []) {
  const src = s(source).trim()
  const dst = s(target).trim()
  if (!src || !dst) return { ok: false, code: 'empty', error: '连线的两头都得有节点。' }
  if (src === dst) return { ok: false, code: 'self', error: '节点不能连自己。' }

  const st = typeOfNodeId(src)
  const dt = typeOfNodeId(dst)
  if (!NODE_TYPES.includes(st) || !NODE_TYPES.includes(dt)) {
    return { ok: false, code: 'unknown-node', error: '有一头不是画布上的节点。' }
  }
  if (st === 'note' || st === 'group' || dt === 'note' || dt === 'group') {
    return { ok: false, code: 'not-connectable', error: '便签和分组不参与连线。' }
  }

  // 三步顺序照 Toonflow 的约定：先拒自连（上面已做），再比 handle 类型，最后看目标存不存在。
  let type = ''
  if (st === 'shot' && dt === 'character') type = 'casts'
  else if (st === 'project' && dt === 'chapter') type = 'contains'
  else if (st === 'chapter' && dt === 'shot') type = 'contains'
  else {
    return {
      ok: false,
      code: 'bad-pair',
      error: `不允许把「${labelOfType(st)}」连到「${labelOfType(dt)}」。镜头只能连角色；项目只能连章节；章节只能连镜头。`,
    }
  }

  const dup = (Array.isArray(existingEdges) ? existingEdges : []).some(
    (e) => s(e?.source) === src && s(e?.target) === dst && s(e?.type) === type,
  )
  if (dup) return { ok: false, code: 'duplicate', error: '这条线已经连过了。' }

  return { ok: true, type, source: src, target: dst }
}

const LABELS = { project: '项目', chapter: '章节', shot: '镜头', character: '角色', note: '便签', group: '分组' }
export function labelOfType(t) {
  return LABELS[s(t)] || s(t)
}

/**
 * 一次拖动要把节点从 A 章节挪到 B 章节时，判断能不能改项目。
 * 只有镜头跨章节才需要改项目；其余（章、角色、便签）只是摆位置。
 */
export function planDrop(nodeId, fromChapterId, toChapterId) {
  const t = typeOfNodeId(nodeId)
  if (t !== 'shot') return { ok: true, touchesProject: false, patch: null }
  const from = s(fromChapterId).trim()
  const to = s(toChapterId).trim()
  if (!to) return { ok: true, touchesProject: false, patch: null }
  if (from === to) return { ok: true, touchesProject: false, patch: null }
  return {
    ok: true,
    touchesProject: true,
    patch: { chapterId: to },
    note: `这一镜会从「${from || '没归章'}」挪到「${to}」。`,
  }
}

/**
 * 删除请求。业务节点一律拒。
 */
export function planDelete(nodeId) {
  const t = typeOfNodeId(nodeId)
  if (t === 'note' || t === 'group') return { ok: true, touchesProject: false }
  if (!t) return { ok: false, error: '不知道要删的是什么。' }
  return {
    ok: false,
    error: `${labelOfType(t)}是项目数据，画布上不删。要删请回主界面。`,
    code: 'project-data',
  }
}

/** 把一条合法连线翻译成「要改项目的哪个字段」。 */
export function edgeToProjectPatch(edge) {
  const e = edge && typeof edge === 'object' ? edge : {}
  const type = s(e.type)
  const src = s(e.source)
  const dst = s(e.target)
  if (type === 'casts' && typeOfNodeId(src) === 'shot' && typeOfNodeId(dst) === 'character') {
    return { action: 'setShotRef', shotId: idOfNodeId(src), characterName: idOfNodeId(dst) }
  }
  return { action: 'none' }
}

export default {
  NODE_TYPES,
  EDGE_RULES,
  typeOfNodeId,
  idOfNodeId,
  labelOfType,
  validateEdge,
  planDrop,
  planDelete,
  edgeToProjectPatch,
}
