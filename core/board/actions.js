/**
 * 章板动作层 —— 中栏「画布模式」的所有写操作都从这里进。
 *
 * 与 core/canvas/actions.js 的分工（两套画布互不干扰）：
 *   · core/canvas/actions.js  = 「项目画布」独立窗口，四层自动布局 + 便签 + 分组，写 canvas.json
 *   · core/board/actions.js   = 中栏章板，一章一板，卡片可摆可连，写 board.json
 *
 * 每个动作都返回人话 + 结构化结果，界面直接显示，不用自己拼句子。
 */
import { readProject } from '../store.js'
import { BOARD_SCHEMA, CARD_KINDS, SOURCE_KINDS, cardIdOf, chapterOf, emptyChapter, normalizeChapter, readBoard, setChapter, writeBoard } from './store.js'
import { castOfChapter, seedChapter, shotsOfChapter, lineRefOf, curFileOfCard, lineAudioFile, SEED_VERSION } from './seed.js'
import { addBoundGenCard, addGenCard, addSourceCard, applyConnect, applyDisconnect, moveCard, nodeOf, readinessOf, removeCard, sourcesOf } from './bind.js'
import { applySnapshot, depthOf, readHistory, redoStep, undoStep, pushStep, writeHistory } from './history.js'
import { copyCards, duplicateCards, groupCards, mergeGroups, moveGroup, pasteCards, searchNodes, tidyLayout, ungroupCards } from './ops.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])

function done(say, extra = {}) {
  return { ok: true, say, ...extra }
}
function fail(say, code = 'reject', extra = {}) {
  return { ok: false, say, code, ...extra }
}

/** 卡片标题的默认算法 —— 导入资产库卡片时，前端不传 title 就用这个。 */
function titleOfSource(project, kind, ref) {
  if (kind === 'character') {
    const ch = arr(project.characters).find((c) => s(c.name) === s(ref))
    const form = s(ch?.form)
    return form ? `${s(ref)}（${form}）` : s(ref)
  }
  if (kind === 'shot') {
    const sh = arr(project.shots).find((x) => s(x.id) === s(ref))
    const name = s(sh?.name).trim() || s(sh?.visualZh).trim() || s(ref)
    return name.length > 60 ? `${name.slice(0, 60)}…` : name
  }
  if (kind === 'line') {
    // ref = `<shotId>#<index>`
    const i = s(ref).lastIndexOf('#')
    const shotId = i < 0 ? s(ref) : s(ref).slice(0, i)
    const idx = i < 0 ? 0 : Number(s(ref).slice(i + 1)) || 0
    const sh = arr(project.shots).find((x) => s(x.id) === shotId)
    const line = arr(sh?.lines)[idx]
    const who = s(line?.who).trim()
    const text = s(line?.text).trim()
    const short = text.length > 28 ? `${text.slice(0, 28)}…` : text
    return who ? `${who}：${short}` : short || s(ref)
  }
  return s(ref)
}

/**
 * 这一章当前应该有的初始卡片（用于「重新导入」和「添加」弹窗里的候选清单）。
 * 只算这一章出场的，不列全书。
 */
function emptyCatalog() {
  return { characters: [], shots: [], lines: [], images: [], videos: [], audios: [] }
}

function catalogOf(project, chapterId) {
  const shots = shotsOfChapter(project, chapterId)
  const characters = castOfChapter(project, chapterId).map((name) => {
    const ch = arr(project.characters).find((c) => s(c.name) === name)
    return { kind: 'character', ref: name, title: titleOfSource(project, 'character', name), sub: s(ch?.form) || '' }
  })
  const shotList = shots.map((sh) => ({
    kind: 'shot',
    ref: s(sh.id),
    title: titleOfSource(project, 'shot', s(sh.id)),
    sub: s(sh.id),
  }))
  const lineList = []
  for (const sh of shots) {
    arr(sh.lines).forEach((line, i) => {
      if (!s(line?.text).trim()) return
      const ref = lineRefOf(s(sh.id), i)
      lineList.push({ kind: 'line', ref, title: titleOfSource(project, 'line', ref), sub: s(sh.id) })
    })
  }

  // 已经有产物的卡（用户 m12106）：这些不用「生成」造，直接把已出好的摆上板。
  // 只列这一章里真有文件的镜 —— 空的那些让人去点「生成图片」更直接。
  const images = []
  const videos = []
  const audios = []
  for (const sh of shots) {
    const shotId = s(sh.id)
    if (!shotId) continue
    const shotLabel = titleOfSource(project, 'shot', shotId)
    const cast = arr(sh.people).length ? arr(sh.people) : arr(sh.refCharacters)
    const refs = cast.map(s).filter(Boolean)
    if (curFileOfCard(sh.image)) {
      images.push({ kind: 'image', ref: shotId, title: `${shotLabel}-1`, sub: '这一镜的图', shotId, refs, seq: 1 })
    }
    if (curFileOfCard(sh.video)) {
      videos.push({ kind: 'video', ref: shotId, title: `${shotLabel}-1`, sub: '这一镜的视频', shotId, refs, seq: 1 })
    }
    arr(sh.lines).forEach((line, i) => {
      if (!s(line?.text).trim()) return
      if (!lineAudioFile(sh, i)) return
      const ref = lineRefOf(shotId, i)
      audios.push({
        kind: 'audio',
        ref,
        title: `${shotLabel}-${i + 1}`,
        sub: titleOfSource(project, 'line', ref),
        shotId,
        refs,
        lineIndex: i,
        seq: i + 1,
      })
    })
  }

  return { characters, shots: shotList, lines: lineList, images, videos, audios }
}

/** 首屏 / 切章时拿这一章的板；第一次进来自动导入一次（seeded 标记落盘）。 */
export async function boardLoad(projectId, chapterId) {
  const id = s(projectId).trim()
  const cid = s(chapterId).trim()
  if (!id) throw new Error('没有项目 id')
  if (!cid) return { ok: true, chapterId: '', chapter: emptyChapter(), catalog: emptyCatalog(), seeded: false }

  const project = await readProject(id)
  const res = readBoard(id)
  const board = res.board
  let chapter = chapterOf(board, cid)
  let seeded = chapter.seeded

  if (!chapter.nodes.length && !chapter.seeded) {
    // 第一次进这一章：把出场的角色 / 分镜 / 台词 / 已有产物导进来，标 seeded。
    const seed = seedChapter(project, cid)
    chapter = normalizeChapter({ ...chapter, nodes: seed.nodes, edges: seed.edges, seeded: true, seedVersion: SEED_VERSION })
    setChapter(board, cid, chapter)
    writeBoard(id, board)
    seeded = true
  } else if (chapter.seedVersion < SEED_VERSION) {
    // 老章（seed 规则升级前铺的板）：补一遍新规则产出的卡，但**绝不动用户已经摆好的东西** ——
    // 位置沿用旧坐标，用户从板上收走的素材卡也不再硬塞回来（否则「收起素材」白按了）。
    // 只补「旧板上根本没有的卡」，且只补生成卡那一批（图片/视频/音频），素材卡维持原样。
    const keepPositions = {}
    for (const n of chapter.nodes) keepPositions[n.id] = { x: n.x, y: n.y }
    const seed = seedChapter(project, cid, { keepPositions })
    const have = new Set(chapter.nodes.map((n) => n.id))
    const added = seed.nodes.filter((n) => !have.has(n.id) && ['image', 'video', 'audio'].includes(n.kind))
    if (added.length) {
      const nodes = [...chapter.nodes, ...added]
      const alive = new Set(nodes.map((n) => n.id))
      const edgeIds = new Set(chapter.edges.map((e) => s(e.id)))
      const edges = [...chapter.edges]
      for (const e of seed.edges) {
        if (!alive.has(e.from) || !alive.has(e.to) || edgeIds.has(s(e.id))) continue
        edgeIds.add(s(e.id))
        edges.push(e)
      }
      chapter = normalizeChapter({ ...chapter, nodes, edges, seedVersion: SEED_VERSION })
      setChapter(board, cid, chapter)
      writeBoard(id, board)
      seeded = false
    } else {
      // 没有新卡可补也要把版本号写下去，否则每次进这一章都重算一遍
      chapter = normalizeChapter({ ...chapter, seedVersion: SEED_VERSION })
      setChapter(board, cid, chapter)
      writeBoard(id, board)
    }
  }

  return {
    ok: true,
    chapterId: cid,
    chapter,
    catalog: catalogOf(project, cid),
    seeded,
    overlayExisted: res.existed,
    file: res.file,
  }
}

/** 强制按当前项目重算这一章的初始卡片，保留用户摆过的位置与所有生成卡。 */
export async function boardReseed(projectId, chapterId) {
  const id = s(projectId).trim()
  const cid = s(chapterId).trim()
  const project = await readProject(id)
  const res = readBoard(id)
  const board = res.board
  const old = chapterOf(board, cid)

  const keepPositions = {}
  for (const n of old.nodes) keepPositions[n.id] = { x: n.x, y: n.y }
  const seed = seedChapter(project, cid, { keepPositions })

  // 生成卡是用户自己造的，不能因为重新导入就丢
  const genCards = old.nodes.filter((n) => ['image', 'video', 'audio'].includes(n.kind))
  const seedIds = new Set(seed.nodes.map((n) => n.id))
  const merged = [...seed.nodes, ...genCards.filter((n) => !seedIds.has(n.id))]

  // 线：旧的留下（两端都还在的）+ 新 seed 铺的那批（也是两端都在才留）。
  // 只留旧的会把「已出过图的镜」那张新卡连不上任何源卡，rebind 之后 refs 变空。
  const alive = new Set(merged.map((n) => n.id))
  const edges = old.edges.filter((e) => alive.has(e.from) && alive.has(e.to))
  const edgeIds = new Set(edges.map((e) => s(e.id)))
  for (const e of seed.edges) {
    if (!alive.has(e.from) || !alive.has(e.to) || edgeIds.has(s(e.id))) continue
    edgeIds.add(s(e.id))
    edges.push(e)
  }

  const chapter = normalizeChapter({ nodes: merged, edges, viewport: old.viewport, seeded: true, seedVersion: SEED_VERSION })
  setChapter(board, cid, chapter)
  writeBoard(id, board)
  return { ok: true, chapter, catalog: catalogOf(project, cid), say: `按项目重新导入了：${seed.nodes.length} 张卡` }
}

/**
 * 章板的所有写动作。
 *
 * 动作清单：
 *   move        挪卡（只写 board.json）
 *   connect     连线（改卡片绑定字段）
 *   disconnect  删线
 *   remove      删卡（只允许删生成卡；素材卡请回资产库删）
 *   clean       一键收走所有素材卡，只留生成卡
 *   addGen      造空白生成卡
 *   addSource   从资产库导入素材卡
 *   addBound    导入已有的图片 / 视频 / 音频卡（带绑定字段，不用再连线）
 *   saveViewport 记视角（不算编辑，不进撤销栈）
 *   undo/redo   撤销 / 重做（栈在 board-history.json）
 *   group/groupMerge/ungroup  成组 / 合并分组 / 解组
 *   moveGroup   整组平移
 *   duplicate   创建副本（只对生成卡有意义）
 *   copy/paste  复制到剪贴板 / 粘贴（同样只收生成卡）
 *   tidy        按「素材在左、产物在右」重新摆一遍
 *   search      按标题 / 编号找卡，只回命中 id 不改盘
 *   history     查还有几步可撤销 / 可重做
 */
export async function boardAct(projectId, payload) {
  const id = s(projectId).trim()
  if (!id) throw new Error('没有项目 id，画板动不了')
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = s(p.action).trim()
  const cid = s(p.chapterId).trim()
  if (!cid) return fail('没有章节 id')

  const res = readBoard(id)
  const board = res.board
  const chapter = chapterOf(board, cid)

  const commit = (next, say, extra = {}, opts = {}) => {
    // 结构性改动之前，先把「改之前的样子」压进撤销栈。
    // 视角（saveViewport）不算编辑 —— 它不是内容，走自己的分支不进历史。
    if (opts.history !== false) {
      const h = readHistory(id)
      const pushed = pushStep(h.history, cid, chapter)
      if (pushed.pushed) writeHistory(id, pushed.history)
    }
    setChapter(board, cid, next)
    writeBoard(id, board)
    return done(say, { chapter: chapterOf(board, cid), ...extra })
  }

  if (action === 'move') {
    const cardId = s(p.cardId).trim()
    if (!cardId) return fail('不知道要挪哪张卡')
    const r = moveCard(chapter, cardId, p.x, p.y)
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, '位置记下了')
  }

  if (action === 'connect') {
    const from = s(p.from).trim()
    const to = s(p.to).trim()
    if (!from || !to) return fail('连线缺端点')
    const r = applyConnect(chapter, from, to)
    if (!r.ok) return fail(r.say)
    const card = nodeOf(r.chapter, to)
    const say = card?.title ? `已绑定：${card.title}` : '连上了'
    return commit(r.chapter, say)
  }

  if (action === 'disconnect') {
    const edgeId = s(p.edgeId).trim()
    if (!edgeId) return fail('没有线 id')
    const r = applyDisconnect(chapter, edgeId)
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, '线删掉了')
  }

  if (action === 'remove') {
    const cardId = s(p.cardId).trim()
    const card = nodeOf(chapter, cardId)
    if (!card) return fail('没有这张卡')
    const r = removeCard(chapter, cardId)
    if (!r.ok) return fail(r.say)
    // 素材卡（角色/台词/分镜）从板上移走，**资产库里的东西一个字节都不动**。
    // 早先这里是硬拒绝，结果 140 镜的章一进来 264 张卡铺满画布，一张都收不起来。
    const say = SOURCE_KINDS.includes(card.kind)
      ? `「${card.title}」从这块板上移走了（资产库里的还在）`
      : r.say
    return commit(r.chapter, say)
  }

  if (action === 'clean') {
    // 一键把素材卡全收走，只留生成卡和它们之间的线。
    // 大章（140 镜 = 264 张卡）先铺开看全貌，然后一键收干净，专心做要出的那几镜。
    const keep = new Set(chapter.nodes.filter((n) => !SOURCE_KINDS.includes(n.kind)).map((n) => n.id))
    const nodes = chapter.nodes.filter((n) => keep.has(n.id))
    const edges = chapter.edges.filter((e) => keep.has(e.from) && keep.has(e.to))
    const dropped = chapter.nodes.length - nodes.length
    if (!dropped) return fail('板上没有素材卡可收')
    return commit({ ...chapter, nodes, edges }, `收走了 ${dropped} 张素材卡，生成卡都留着`)
  }

  if (action === 'addGen') {
    const kind = s(p.kind).trim()
    const r = addGenCard(chapter, kind, { x: p.x, y: p.y })
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, '加了一张空白卡，把分镜卡（角色卡可选）连上去', { cardId: r.cardId })
  }

  if (action === 'addSource') {
    const kind = s(p.kind).trim()
    const ref = s(p.ref).trim()
    if (!SOURCE_KINDS.includes(kind)) return fail('只能导入角色 / 台词 / 分镜卡')
    if (!ref) return fail('没有卡片标识')
    const project = await readProject(id)
    const title = s(p.title).trim() || titleOfSource(project, kind, ref)
    const r = addSourceCard(chapter, kind, ref, title, { x: p.x, y: p.y })
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, `导入了「${title}」`, { cardId: r.cardId })
  }

  if (action === 'addBound') {
    // 「添加已有的图片 / 视频 / 音频」（用户 m12106）：项目里这一镜已经出过东西了，
    // 直接把它摆上板，不造空卡也不用再连线 —— 卡生下来就带着 shotId / refs / lineIndex。
    const kind = s(p.kind).trim()
    const ref = s(p.ref).trim()
    if (!['image', 'video', 'audio'].includes(kind)) return fail('只能导入已有的图片 / 视频 / 音频')
    if (!ref) return fail('没有卡片标识')
    const project = await readProject(id)
    const shotId = s(p.shotId).trim() || (kind === 'audio' ? ref.slice(0, Math.max(0, ref.lastIndexOf('#'))) : ref)
    const shot = arr(project.shots).find((x) => s(x.id) === shotId)
    const title = s(p.title).trim() || s(ref)
    const r = addBoundGenCard(
      chapter,
      kind,
      ref,
      title,
      { shotId, refs: arr(p.refs), lineIndex: p.lineIndex, seq: p.seq },
      { x: p.x, y: p.y },
    )
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, `导入了「${title}」`, { cardId: r.cardId, shot: shot ? s(shot.id) : '' })
  }

  if (action === 'saveViewport') {
    const next = { ...chapter, viewport: { x: p.x ?? chapter.viewport.x, y: p.y ?? chapter.viewport.y, k: p.k ?? chapter.viewport.k } }
    setChapter(board, cid, next)
    writeBoard(id, board)
    return done('视角记住了', { touchesProject: false })
  }

  // ---------------------------------------------------------------- 撤销 / 重做

  if (action === 'undo' || action === 'redo') {
    const h = readHistory(id)
    const step = action === 'undo' ? undoStep(h.history, cid, chapter) : redoStep(h.history, cid, chapter)
    if (!step.ok) return fail(step.say)
    const next = normalizeChapter(applySnapshot(chapter, step.snap))
    writeHistory(id, step.history)
    setChapter(board, cid, next)
    writeBoard(id, board)
    const depth = depthOf(step.history, cid)
    return done(action === 'undo' ? '撤销了一步' : '重做了一步', {
      chapter: chapterOf(board, cid),
      undoDepth: depth.undo,
      redoDepth: depth.redo,
    })
  }

  // ---------------------------------------------------------------- 分组

  if (action === 'group' || action === 'groupMerge' || action === 'ungroup') {
    const ids = arr(p.cardIds).map(s).filter(Boolean)
    if (!ids.length) return fail('先选中要处理的卡片')
    const fn = action === 'group' ? groupCards : action === 'groupMerge' ? mergeGroups : ungroupCards
    const r = fn(chapter, ids)
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, r.say, { group: r.group || '' })
  }

  if (action === 'moveGroup') {
    const groupId = s(p.group).trim()
    if (!groupId) return fail('没有组 id')
    const r = moveGroup(chapter, groupId, p.dx, p.dy)
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, '', { touchesProject: false })
  }

  // ---------------------------------------------------------------- 副本 / 剪贴板

  if (action === 'duplicate') {
    const ids = arr(p.cardIds).map(s).filter(Boolean)
    if (!ids.length) return fail('先选中要复制的卡片')
    const r = duplicateCards(chapter, ids, { dx: p.dx, dy: p.dy })
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, r.say, { cardIds: r.cardIds })
  }

  if (action === 'copy') {
    const ids = arr(p.cardIds).map(s).filter(Boolean)
    if (!ids.length) return fail('先选中要复制的卡片')
    const r = copyCards(chapter, ids)
    if (!r.ok) return fail(r.say)
    // 剪贴板只回数据，不写盘 —— 复制本身不是一次编辑
    return done(r.say, { clip: r.clip, touchesProject: false })
  }

  if (action === 'paste') {
    const clip = p.clip && typeof p.clip === 'object' ? p.clip : null
    if (!clip) return fail('剪贴板是空的')
    const r = pasteCards(chapter, clip, { dx: p.dx, dy: p.dy })
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, r.say, { cardIds: r.cardIds })
  }

  // ---------------------------------------------------------------- 整理 / 搜索

  if (action === 'tidy') {
    const r = tidyLayout(chapter)
    if (!r.ok) return fail(r.say)
    return commit(r.chapter, r.say)
  }

  if (action === 'search') {
    // 搜索不改任何东西，只回命中 id，让界面去选中 / 居中
    const hits = searchNodes(chapter, p.query)
    return done(hits.length ? `找到 ${hits.length} 张卡` : '没找到匹配的卡', {
      hits,
      touchesProject: false,
    })
  }

  if (action === 'history') {
    const h = readHistory(id)
    const depth = depthOf(h.history, cid)
    return done('', { ...depth, touchesProject: false })
  }

  return fail(`不认的章板动作：${action || '(空)'}`)
}

/** 一张生成卡要生成时需要的一切（给主进程的生成包装层用）。 */
export async function boardGenPlan(projectId, chapterId, cardId) {
  const id = s(projectId).trim()
  const cid = s(chapterId).trim()
  const res = readBoard(id)
  const chapter = chapterOf(res.board, cid)
  const card = nodeOf(chapter, cardId)
  if (!card) return fail('没有这张卡')
  const ready = readinessOf(chapter, cardId)
  if (!ready.ready) return fail(ready.why || '还不能生成', 'not-ready', { readiness: ready })
  const src = sourcesOf(chapter, cardId)
  const project = await readProject(id)
  const shot = arr(project.shots).find((x) => s(x.id) === ready.shotId)

  return done('可以生成', {
    kind: card.kind,
    cardId,
    shotId: ready.shotId,
    refs: ready.refs,
    lineIndex: ready.lineIndex,
    title: card.title,
    shot: shot ? { id: s(shot.id), name: s(shot.name), visualZh: s(shot.visualZh), shotSize: s(shot.shotSize) } : null,
    imageCardIds: src.image.map((n) => n.id),
    lineRefs: src.line.map((n) => n.ref),
  })
}

export default { boardLoad, boardReseed, boardAct, boardGenPlan, CARD_KINDS, BOARD_SCHEMA }
