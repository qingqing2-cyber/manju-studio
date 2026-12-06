/**
 * 画布动作层 —— 把界面上的一次操作翻译成「写 canvas.json」或「写 project.json」。
 *
 * 分工（docs/plans/canvas-fusion.md §3.1 反向编辑表）：
 *   · 摆位置 / 折叠 / 便签 / 分组  → 只写 canvas.json，绝不碰 project.json
 *   · 拖镜头跨章节               → 写 project.json 的 shot.chapterId
 *   · 连 shot→character          → 写 project.json 的 shot.refCharacters
 *   · 删业务节点                 → 一律拒绝
 *
 * 每个动作都返回人话 + 结构化结果，界面直接显示，不用自己拼句子。
 */
import { readProject, writeProject } from '../store.js'
import { readOverlay, writeOverlay, patchNodePos, addNote, addGroup, removeItem, normalizeOverlay } from './overlay.js'
import { validateEdge, planDrop, planDelete, edgeToProjectPatch, typeOfNodeId, idOfNodeId, labelOfType } from './validate.js'
import { buildCanvas } from './model.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

/** 一次动作的结果：{ok, say, touchesProject, view?} */
function done(say, extra = {}) {
  return { ok: true, say, ...extra }
}
function fail(say, code = 'reject', extra = {}) {
  return { ok: false, say, code, ...extra }
}

/** 把 shot 从旧章节的 shotIds 里摘掉、塞进新章节。找不到章节就报错。 */
function moveShotToChapter(project, shotId, toChapterId) {
  const chapters = arr(project.chapters)
  const target = chapters.find((c) => s(c.id) === toChapterId)
  if (!target) throw new Error(`没有这一章：${toChapterId}`)
  const shot = arr(project.shots).find((x) => s(x.id) === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)

  for (const c of chapters) {
    if (!Array.isArray(c.shotIds)) continue
    if (c.id === toChapterId) continue
    const i = c.shotIds.indexOf(shotId)
    if (i >= 0) c.shotIds.splice(i, 1)
  }
  if (!Array.isArray(target.shotIds)) target.shotIds = []
  if (!target.shotIds.includes(shotId)) target.shotIds.push(shotId)
  shot.chapterId = toChapterId
  return shot
}

/** 给镜头加一个角色引用（去重，保持原有顺序）。 */
function addShotRef(project, shotId, characterName) {
  const shot = arr(project.shots).find((x) => s(x.id) === shotId)
  if (!shot) throw new Error(`没有这一镜：${shotId}`)
  const name = s(characterName).trim()
  if (!name) throw new Error('角色名是空的')
  const exists = arr(project.characters).some((c) => s(c.name) === name)
  if (!exists) throw new Error(`这个项目里没有叫「${name}」的角色`)

  if (!Array.isArray(shot.refCharacters)) shot.refCharacters = []
  if (!shot.refCharacters.includes(name)) shot.refCharacters.push(name)
  return shot
}

/**
 * 执行一个画布动作。
 *
 * @param {string} projectId
 * @param {{action:string, ...}} payload
 * @returns 动作结果（含刷新后的 view）
 */
export async function canvasAct(projectId, payload) {
  const id = s(projectId).trim()
  if (!id) throw new Error('没有项目 id，画布动不了')
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = s(p.action).trim()

  // ---------- 只写 canvas.json 的那批 ----------
  if (action === 'move' || action === 'patchNode') {
    const nodeId = s(p.nodeId).trim()
    if (!nodeId) return fail('不知道要挪哪个节点。')
    const ov = readOverlay(id).overlay
    const patch = {}
    if (Number.isFinite(p.x)) patch.x = p.x
    if (Number.isFinite(p.y)) patch.y = p.y
    if (typeof p.pinned === 'boolean') patch.pinned = p.pinned
    if (typeof p.collapsed === 'boolean') patch.collapsed = p.collapsed
    if (!Object.keys(patch).length) return fail('没有要改的东西。')
    const next = patchNodePos(ov, nodeId, patch)
    writeOverlay(id, next)
    return done('位置已经记下来了。', { touchesProject: false })
  }

  if (action === 'addNote') {
    const ov = readOverlay(id).overlay
    const next = addNote(ov, { x: p.x, y: p.y, w: p.w, h: p.h, text: p.text, tone: p.tone })
    writeOverlay(id, next)
    return done('便签加好了。', { touchesProject: false, itemId: next.notes.at(-1)?.id })
  }

  if (action === 'addGroup') {
    const ov = readOverlay(id).overlay
    const next = addGroup(ov, { x: p.x, y: p.y, w: p.w, h: p.h, label: p.label, members: p.members })
    writeOverlay(id, next)
    return done('分组框加好了。', { touchesProject: false, itemId: next.groups.at(-1)?.id })
  }

  if (action === 'remove') {
    const itemId = s(p.nodeId).trim()
    const plan = planDelete(itemId)
    if (!plan.ok) return fail(plan.error, plan.code)
    const ov = readOverlay(id).overlay
    const r = removeItem(ov, itemId)
    if (!r.ok) return fail(r.error)
    writeOverlay(id, r.overlay)
    return done(`删掉了这个${labelOfType(typeOfNodeId(itemId))}。`, { touchesProject: false })
  }

  if (action === 'saveViewport') {
    const ov = readOverlay(id).overlay
    const next = normalizeOverlay({
      ...ov,
      viewport: { x: p.x ?? ov.viewport.x, y: p.y ?? ov.viewport.y, k: p.k ?? ov.viewport.k },
    })
    writeOverlay(id, next)
    return done('视角记住了。', { touchesProject: false })
  }

  // ---------- 会改 project.json 的那批 ----------
  if (action === 'connect') {
    const project = await readProject(id)
    const view = buildCanvas(project, readOverlay(id).overlay)
    const r = validateEdge(p.source, p.target, view.edges)
    if (!r.ok) return fail(r.error, r.code)

    const patch = edgeToProjectPatch(r)
    if (patch.action === 'setShotRef') {
      addShotRef(project, patch.shotId, patch.characterName)
      writeProject(id, project)
      const fresh = buildCanvas(project, readOverlay(id).overlay)
      return done(`「${patch.characterName}」加进这一镜了。`, { touchesProject: true, view: fresh })
    }
    return fail('这条线不需要改项目，画布上直接画就行。')
  }

  if (action === 'dropShot') {
    const shotId = idOfNodeId(s(p.nodeId))
    const toChapterId = idOfNodeId(s(p.toChapterId))
    const project = await readProject(id)
    const shot = arr(project.shots).find((x) => s(x.id) === shotId)
    if (!shot) return fail(`没有这一镜：${shotId}`)
    const plan = planDrop(`shot:${shotId}`, s(shot.chapterId), toChapterId)
    if (!plan.ok) return fail(plan.error, plan.code)
    if (!plan.touchesProject) {
      // 同一章内拖动：只记位置。
      const ov = readOverlay(id).overlay
      writeOverlay(id, patchNodePos(ov, `shot:${shotId}`, { x: p.x, y: p.y }))
      return done('位置已经记下来了。', { touchesProject: false })
    }
    moveShotToChapter(project, shotId, toChapterId)
    writeProject(id, project)
    // 位置也要记，否则下次打开又跳回原处。
    const ov = readOverlay(id).overlay
    writeOverlay(id, patchNodePos(ov, `shot:${shotId}`, { x: p.x, y: p.y }))
    const fresh = buildCanvas(project, readOverlay(id).overlay)
    return done(plan.note || '这一镜换章了。', { touchesProject: true, view: fresh })
  }

  return fail(`不认的画布动作：${action || '(空)'}`)
}

export default { canvasAct }
