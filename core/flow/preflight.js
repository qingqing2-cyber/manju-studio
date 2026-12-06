/**
 * 出图前闸门（preflight）—— 角色一致性从「查得出」接到「真管用」。
 *
 * 背景：core/assets/identity.js、core/flow/review-repair.js 早就能查出
 * 「角色没建卡 / 身份描述空 / 画面描述空」，但一直停在底层，出图主链
 * （core/project-flow.js 的 generateShotImage）没读它们，用户点出图照样跑。
 * 这里补三件真正接到链上的事：
 *
 *   ① inspectProject()：出图前把身份库冲突 + 分镜表 lint + 通道能力一次查完，
 *      有硬错误就拦下（policy='warn' 可只报不拦），落实「一镜一镜看了没问题再生成下一镜」。
 *   ② collectShotRefs() / buildImageRequest()：把 identity.refs 真的算进这一镜的
 *      refImages 和 prompt 身份锚，不再是「卡上写了但没人用」。
 *   ③ providerSlots()：按 core/image-refcap.js 的真实能力表给出能吃多张参考图的
 *      通道候选；智谱这种纯文生图明确排除，单图通道遇到多角色会点名告警。
 *
 * 硬约束：**零模型、零网络、零余额**。buildImageRequest() 只产参数包（offline:true），
 * 从不调用 core/image.js 的 generateImage；真出图仍由原链路决定，本模块不碰钱。
 *
 * 也不改 core/project-flow.js（那份文件有非法 UTF-8 字节）：接线一律在 main.js
 * 的 IPC 包装层里调 preflightGate()。
 */
import path from 'node:path'
import { findCharacter, pickRefView, characterAnchor } from '../cards.js'
import { buildIdentityLibrary, identityConflicts, identityOf } from '../assets/identity.js'
import { refCapabilityOf, refImageWarnings } from '../image-refcap.js'
import { refCapOf } from '../model-refcap.js'
import { shotIdentityPrefix } from '../shot-continuity.js'
import { lintShotTable } from './review-repair.js'
import { readProject, loadConfig, homeRoot } from '../store.js'

const s = (v) => (v == null ? '' : String(v))
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const uniq = (a) => [...new Set(a)]
const MAX_REFS = 3 // 与底层 generateShotImage / Qwen-Edit 三槽一致

/**
 * 这一镜到底该喂哪几张参考图、身份锚写什么。
 *
 * 取角色名的顺序对齐底层真出图链：refCharacters 优先（参考图链用的就是它），
 * 没有再退回 people（peopleLock 用它）。每个角色：
 *   - 卡上有 identity.refs → 优先用它（用户手动锁的参考图，比抽卡视图更权威）
 *   - 否则按 p.shotRefView[name] 选视图，pickRefView 自动回落全身图
 *   - 都找不到 → missing（由 inspectProject 报「先补卡/补图」）
 *
 * 返回 {names, missing, cards, refImages, promptHint, roles}；project / shot 只读。
 *
 * `max` 是「这次装几张」的上限（2026-12-01，用户 m01148）。原来写死 3，
 * 但上层是能按当前模型算出来的 —— 不传就还是 3，老调用点行为不变。
 */
export function collectShotRefs(project, shot, max = MAX_REFS) {
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : MAX_REFS
  const p = obj(project)
  const sh = obj(shot)
  const chars = Array.isArray(p.characters) ? p.characters : []
  const fromShot = Array.isArray(sh.refCharacters) && sh.refCharacters.length
    ? sh.refCharacters
    : (Array.isArray(sh.people) ? sh.people : [])
  const names = uniq(fromShot.map((x) => s(x).trim()).filter(Boolean))
  const viewMap = obj(p.shotRefView)
  const forms = obj(sh.forms)

  const missing = []
  const cards = []
  const refImages = []
  const hints = []
  const seen = new Set()
  const pushFile = (f) => {
    const file = s(f).trim()
    if (!file || seen.has(file) || refImages.length >= cap) return
    seen.add(file)
    refImages.push(file)
  }

  for (const name of names) {
    const ch = findCharacter(chars, name, forms[name])
    if (!ch) { missing.push(name); continue }
    cards.push(ch)

    const id = identityOf(ch)
    const explicit = Array.isArray(id.refs) ? id.refs.map((f) => s(f).trim()).filter(Boolean) : []
    if (explicit.length) {
      for (const f of explicit) pushFile(f)
    } else {
      const want = s(viewMap[name]).trim() || 'full'
      let picked
      try { picked = pickRefView(ch, want) } catch { picked = null }
      pushFile(picked?.file)
    }

    let anchor = ''
    try { anchor = s(characterAnchor(ch)) } catch { anchor = s(id.identityEn) }
    if (anchor) hints.push(`${name}: ${anchor}`)
  }

  return {
    names,
    missing,
    cards,
    refImages,
    promptHint: hints.join(' | '),
    roles: names.length,
  }
}

/**
 * 一个通道能吃几张参考图：先按**模型**判（core/model-refcap.js），
 * 模型没登记（source === 'default'，即靠兜底猜的）时退回老的按通道表。
 *
 * 为什么要有这一层兜底：老表是实测过的通道级结论（智谱 cogview 连 image 字段都不解析），
 * 比「没登记过的模型按 1 张猜」更可信。两者不冲突时以模型为准。
 */
function capOf(cfg, providerId, provDef, kind) {
  const d = obj(provDef)
  const model = s(d.model || d.unet || d.ttsModel || '')
  let byModel = null
  try {
    byModel = refCapOf({ kind: 'image', providerId, model, overrides: obj(cfg).refCaps })
  } catch {
    byModel = null
  }
  const legacy = refCapabilityOf(kind, providerId)
  if (byModel && byModel.source !== 'default') {
    return {
      max: Number(byModel.max) || 0,
      note: s(byModel.note) || s(legacy.note),
      verified: Boolean(byModel.verified),
      from: s(byModel.from) || s(legacy.from),
      source: byModel.source,
      family: s(byModel.family),
    }
  }
  return { ...legacy, source: 'channel' }
}

/**
 * 通道能力体检：当前通道能吃几张、哪些通道能吃多张、智谱这类纯文生图排除掉。
 *
 * 2026-12-01（用户 m01148）改成**按模型**判：同一个通道换个模型能力完全不同
 * （硅基的 Qwen-Image-Edit 吃 3 张、同通道的 Z-Image 一张不吃），按 kind 判会误报。
 * 现在主判走 core/model-refcap.js，`core/image-refcap.js` 只在模型没登记、
 * 推断不出家族时兜底 —— 两套口径叠起来，不会出现「新模型没人认识就说 0 张」。
 */
export function providerSlots(cfg, opts = {}) {
  const image = obj(obj(cfg).image)
  const providers = obj(image.providers)
  const activeId = s(opts.providerId || image.active) || 'comfyui'
  const activeDef = obj(providers[activeId])
  const activeKind = s(activeDef.kind)
  const activeCap = capOf(cfg, activeId, activeDef, activeKind)
  const active = {
    providerId: activeId,
    kind: activeKind,
    label: s(activeDef.label) || activeId,
    ...activeCap,
  }

  const roles = Math.max(0, Number(opts.roles) || 0)
  const given = Math.max(0, Number(opts.given) || 0)
  const warnings = []
  try {
    warnings.push(...refImageWarnings({
      kind: activeKind,
      given,
      roles,
      archEdit: opts.archEdit ?? null,
      providerId: activeId,
    }))
  } catch (e) {
    warnings.push(`参考图能力表没读出来：${s(e?.message || e)}`)
  }
  if (Number(activeCap.max) <= 0) {
    warnings.push('当前通道是纯文生图，参考图不会进画面，人物一致性没保障')
  }

  const candidates = []
  const zhipuExcluded = []
  for (const [id, def] of Object.entries(providers)) {
    const d = obj(def)
    const kind = s(d.kind)
    const cap = capOf(cfg, id, d, kind)
    const max = Number(cap.max) || 0
    const note = s(cap.note)
    const row = { providerId: id, kind, label: s(d.label) || id, max, note, verified: Boolean(cap.verified) }
    // 「补齐图片」的候选必须真能吃图；纯文生图 / 没有图片入参的通道明确排除。
    if (max <= 0 || /没有图片入参/.test(note)) {
      zhipuExcluded.push(id)
      continue
    }
    // 智谱即使哪天改了能力表也单独钉死：用户点名排除它（纯文生图）。
    if (id === 'zhipu' || /纯文生图/.test(note)) {
      zhipuExcluded.push(id)
      continue
    }
    candidates.push(row)
  }
  candidates.sort((a, b) => b.max - a.max)
  const recommended = candidates.find((x) => x.max >= 2 && x.kind !== 'comfyui')
    || candidates.find((x) => x.max >= 2)
    || null

  return {
    active,
    warnings,
    candidates,
    recommended,
    zhipuExcluded: uniq(zhipuExcluded),
    roles,
    given,
    hint: recommended
      ? `多角色镜建议切到「${recommended.label}」（能吃 ${recommended.max} 张参考图）`
      : '当前配置里没有能吃多张参考图的通道，多角色镜只能靠文字锚',
  }
}

/**
 * 全场体检。同步函数：界面按钮 / IPC 包装层可以直接 await 也能直接读。
 *
 * @returns {{ok, allowGenerate, policy, blocking, warnings, shots, identity, provider}}
 *   ok            = 有没有硬错误（与 policy 无关，界面要显示真实状态）
 *   allowGenerate = policy='warn' 时永远 true；否则 = ok
 */
export function inspectProject(project, opts = {}) {
  const p = obj(project)
  const cfg = opts.cfg || loadConfig()
  const policy = opts.policy === 'warn' ? 'warn' : 'block'
  const all = Array.isArray(p.shots) ? p.shots : []
  const ids = Array.isArray(opts.shotIds) && opts.shotIds.length
    ? opts.shotIds.map((x) => s(x))
    : null
  const targets = ids ? all.filter((sh) => ids.includes(s(sh?.id))) : all.slice()

  // gateMode='gate' 是**真出图闸门**的窄口径：只拦「本批镜」的缺卡 / 空画面。
  // 老项目 16 章 110 镜里别的章缺卡、时长没填、台词偏长这类历史问题，
  // 不该把当前这一镜一刀切挡掉 —— 那是「一镜一镜看了没问题再生成下一镜」，
  // 不是「全项目体检不合格就永远不许出图」。完整报告（不带 gateMode）
  // 仍如实列出全部硬错误，给界面和手册看。
  const gateMode = opts.gateMode === 'gate'
  // 这次每镜最多装几张参考图：按当前**模型**算（core/model-refcap.js），
  // 算不出来才退回 3（老行为）。
  const collectMax = (() => {
    const pid = s(opts.providerId || obj(cfg.image).active) || 'comfyui'
    const prov = obj(obj(cfg.image).providers?.[pid])
    const kind = s(prov.kind)
    const cap = capOf(cfg, pid, prov, kind)
    const n = Number(cap.max)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : MAX_REFS
  })()
  const gateNames = new Set()
  for (const sh of targets) {
    const from = Array.isArray(sh?.refCharacters) && sh.refCharacters.length
      ? sh.refCharacters
      : (Array.isArray(sh?.people) ? sh.people : [])
    for (const n of from) { const t = s(n).trim(); if (t) gateNames.add(t) }
  }
  const identityRelevant = (c) => {
    if (!gateMode) return true
    const key = s(c.key)
    const fromMsg = s(c.message).match(/角色「([^」]+)」/)?.[1]?.trim() || ''
    const fromKey = key.startsWith('name:') ? key.slice(5).trim() : ''
    return (fromMsg && gateNames.has(fromMsg)) || (fromKey && gateNames.has(fromKey))
  }

  const blocking = []
  const warnings = []
  const shots = []
  const err = (shotId, message, extra = {}) =>
    blocking.push({ shotId: s(shotId), level: 'error', message: s(message), ...extra })
  const warn = (shotId, message, extra = {}) =>
    warnings.push({ shotId: s(shotId), level: 'warn', message: s(message), ...extra })

  if (!targets.length) err('', '镜头表里没有选中任何镜，先选镜再出图')

  // 跨集身份库：空身份描述 / 多 seed / 未建卡占位，全项目扫一遍
  let library = null
  let conflicts = { ok: true, conflicts: [] }
  try {
    library = buildIdentityLibrary(p)
    conflicts = identityConflicts(library)
  } catch (e) {
    warn('', `身份库扫描没跑起来：${s(e?.message || e)}`)
  }
  for (const c of conflicts.conflicts || []) {
    const row = { key: c.key, source: 'identity' }
    // 闸门模式：跟本批镜无关的身份库冲突降级成提醒（不丢信息，也不误杀）
    if (c.level === 'error' && identityRelevant(c)) err('', c.message, row)
    else if (c.level === 'error') warn('', c.message, { ...row, downgraded: true })
    else warn('', c.message, row)
  }

  for (const sh of targets) {
    const shotId = s(sh?.id)
    const refs = collectShotRefs(p, sh, collectMax)
    const lint = lintShotTable([sh])

    for (const nm of refs.missing) {
      err(shotId, `角色「${nm}」没建身份卡，先补卡再出图`, { source: 'refs' })
    }
    if (refs.names.length && !refs.refImages.length) {
      warn(shotId, '这一镜一个角色参考图都没找到，只能按文字描述出图（脸可能不稳）', { source: 'refs' })
    }
    for (const it of lint.issues || []) {
      const row = { field: it.field, source: 'lint' }
      // 闸门模式：只有空画面是硬拦；时长/景别/台词节奏这类降级成提醒
      const hard = it.level === 'error' && (!gateMode || it.field === 'visual')
      if (hard) err(shotId, it.message, row)
      else if (it.level === 'error') warn(shotId, it.message, { ...row, downgraded: true })
      else warn(shotId, it.message, row)
    }
    shots.push({
      shotId,
      refs,
      lint: { ok: lint.ok, issues: lint.issues || [], stats: lint.stats },
    })
  }

  const providerId = s(opts.providerId || obj(cfg.image).active) || 'comfyui'
  const maxRoles = Math.max(0, ...shots.map((x) => x.refs.roles || 0))
  const maxGiven = Math.max(0, ...shots.map((x) => x.refs.refImages.length || 0))
  const provider = providerSlots(cfg, { roles: maxRoles, given: maxGiven, providerId, archEdit: opts.archEdit ?? null })
  for (const w of provider.warnings || []) warn('', w, { source: 'provider' })

  const ok = blocking.length === 0
  return {
    ok,
    allowGenerate: policy === 'warn' ? true : ok,
    policy,
    projectId: s(p.id),
    shotIds: targets.map((sh) => s(sh?.id)),
    blocking,
    warnings,
    shots,
    identity: { totals: library?.totals ?? {}, conflicts: conflicts.conflicts ?? [] },
    provider,
    checkedAt: new Date().toISOString(),
  }
}

/**
 * 产出「可直接喂 core/image.js generateImage」的参数包。
 * **offline:true = 只算不发**，绝不调模型、绝不花钱。
 *
 * 与底层 generateShotImage 的差别：底层自己从 p.shotRefView 抽脸图；这里额外把
 * identity.refs 算进来，并把身份锚显式拼进 prompt，promptHint 不再无人消费。
 * project / shot 全程只读（测试会比对 JSON.stringify 前后一致）。
 */
export function buildImageRequest(project, shot, opts = {}) {
  const p = obj(project)
  const sh = obj(shot)
  const cfg = opts.cfg || loadConfig()
  const providerId = s(opts.providerId || obj(cfg.image).active) || 'comfyui'
  const reqCap = capOf(cfg, providerId, obj(obj(cfg.image).providers?.[providerId]), s(obj(obj(cfg.image).providers?.[providerId]).kind))
  const refs = collectShotRefs(p, sh, Number(reqCap.max) > 0 ? Number(reqCap.max) : MAX_REFS)
  const visual = s(sh.visualEn || sh.visual || sh.frameEn || sh.description).trim()
  const prompt = [visual, refs.promptHint].filter(Boolean).join(', ')

  let identityPrompt = ''
  try { identityPrompt = s(shotIdentityPrefix(sh, p)) } catch { identityPrompt = '' }
  if (!identityPrompt) identityPrompt = refs.promptHint

  const root = s(opts.projectRoot) || path.join(homeRoot(), 'projects', s(p.id))
  const refImages = refs.refImages.slice()
  const refImagesAbs = refImages.map((f) => (path.isAbsolute(f) ? f : path.join(root, f)))
  const slots = providerSlots(cfg, {
    roles: refs.roles,
    given: refImages.length,
    providerId,
    archEdit: opts.archEdit ?? null,
  })

  return {
    offline: true,
    providerId,
    shotId: s(sh.id),
    prompt,
    negative: s(opts.negative) || 'low quality, extra fingers, extra hands, extra people, watermark, text, logo',
    identityPrompt,
    refImages,
    refImagesAbs,
    width: Number(opts.width) || 768,
    height: Number(opts.height) || 1344,
    seed: opts.seed ?? null,
    warnings: slots.warnings,
    provider: slots,
    refs,
  }
}

/** 真读项目跑一次体检（async，因为 store.readProject 走文件 IO）。 */
export async function runPreflight(projectId, opts = {}) {
  const p = await readProject(projectId)
  if (!p || typeof p !== 'object') throw new Error(`项目 ${s(projectId)} 读不出来`)
  const rep = inspectProject(p, {
    cfg: opts.cfg,
    shotIds: opts.shotIds,
    policy: opts.policy,
    providerId: opts.providerId,
    archEdit: opts.archEdit ?? null,
    gateMode: opts.gateMode,
  })
  return { ...rep, projectId: s(projectId) }
}

/**
 * 出图前唯一要调的闸门。main.js 的 flow:shotImage / flow:images 包装层
 * 在调底层 generateShotImage 之前先 await 它；不合格直接抛，别让模型/钱白跑。
 * opts.skipPreflight=true 是应急通道（老项目数据不齐时先放行），界面会标出来。
 */
export async function preflightGate(projectId, shotIds, opts = {}) {
  if (opts.skipPreflight) {
    return { skipped: true, projectId: s(projectId), shotIds: Array.isArray(shotIds) ? shotIds.map(s) : [] }
  }
  // 真出图默认走窄口径闸门；界面体检不带 gateMode，拿完整报告。
  const rep = await runPreflight(projectId, { ...opts, shotIds, gateMode: opts.gateMode ?? 'gate' })
  if (!rep.allowGenerate) {
    const first = (rep.blocking || []).slice(0, 3)
      .map((x) => `${x.shotId ? `${x.shotId}：` : ''}${x.message}`).join('；')
    throw new Error(`角色一致性出图前闸门拦下了：${first || '这一批分镜不合格'}。先把这几镜看了改好，再生成下一镜。`)
  }
  return rep
}
