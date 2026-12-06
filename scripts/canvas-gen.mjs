#!/usr/bin/env node
/**
 * 豆包桌面版「工作区画布」纯 HTTP 出图 CLI（agent 可直接调用，不点任何按钮）
 *
 * 用法：
 *   node scripts/canvas-gen.mjs assets [--port 9231]
 *   node scripts/canvas-gen.mjs gen --prompt "..." [--ref CH01-full-v17]... [--ref ./path.png]... [--ratio 9:16] [--out out.png] [--port 9231]
 *   node scripts/canvas-gen.mjs shot --project _eval_006 --shot C01-S75 [--ratio 1:1] [--prev] [--dry] [--port 9231]
 *
 * 关键事实（见 docs/使用手册-角色一致性与任务中心.md / skill doubao-canvas）：
 *   - 参考图字段是 operation.ref_images = [{uri,width,height,format}]，uri = 画布素材节点 asset_key
 *   - 近景/特写必须 --ratio 1:1（9:16 会一律出全身，prompt 压不住）
 *   - 参考图里如果有白底全身立绘，模型会照抄成白底全身 → visualEn 要加构图锁
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import * as canvas from '../core/doubao-canvas.js'

const argv = process.argv.slice(2)
const cmd = argv[0] || 'help'

function arg(name, def = '') {
  const i = argv.indexOf('--' + name)
  return i >= 0 ? (argv[i + 1] || '') : def
}
function argAll(name) {
  const out = []
  argv.forEach((a, i) => { if (a === '--' + name) out.push(argv[i + 1] || '') })
  return out
}
function flag(name) { return argv.includes('--' + name) }

// 端口：显式 --port / CANVAS_PORT 优先；否则由账号池自动挑一个有额度的号（见 ensurePort）
let PORT = Number(arg('port')) || Number(process.env.CANVAS_PORT) || 0

/** 确保 PORT 可用；PORT 为 0 时走账号池：挑号 → 起号 → 确保画布就绪 */
async function ensurePort() {
  const pool = await import('../core/doubao-canvas-pool.js')
  if (!PORT) {
    const { id, port } = await pool.ensureAccount({ id: arg('account') || undefined })
    console.log('账号池选中', id, '端口', port)
    PORT = port
    const c = await pool.ensureCanvas(PORT)
    return c
  }
  return null
}
const RATIOS = ['auto', '9:16', '2:3', '3:4', '1:1', '4:3', '3:2', '16:9']

/**
 * 解析参考图：本地路径 → 先上传拿 uri；画布素材标题 → 直接按标题找。
 * 注意：拖拽上传后画布 items 里不会多出 type:1 节点（实测），所以本地文件只能靠
 * uploadCanvasAsset 返回的 uri，不能靠 byTitle 反查。
 */
async function resolveRefs(list) {
  const ctx = await canvas.readCanvas(PORT)
  const assets = canvas.listAssets(ctx.items)
  const byTitle = new Map()
  for (const a of assets) if (!byTitle.has(a.title)) byTitle.set(a.title, a)
  const refs = []
  const notes = []
  for (const item of list) {
    const isFile = fs.existsSync(item)
    if (isFile) {
      const base = path.basename(item).replace(/\.[a-z]+$/i, '')
      const hit = byTitle.get(base)
      if (hit) {
        refs.push({ uri: hit.uri, width: hit.width || 768, height: hit.height || 1344, format: hit.format || 'png' })
        notes.push(`${item} → 画布已有 ${hit.title}`)
        continue
      }
      console.log('上传素材', item, '...')
      const up = await canvas.uploadCanvasAsset(PORT, item)
      if (!up || !up.uri) { notes.push(`${item} ✗ 上传后没拿到 uri（${JSON.stringify(up).slice(0, 120)}）`); continue }
      refs.push({ uri: up.uri, width: up.width || 1086, height: up.height || 1920, format: up.format || 'png' })
      notes.push(`${item} → 上传 ${up.uri.split('/').pop()}`)
    } else {
      const a = byTitle.get(item)
      if (!a) { notes.push(`${item} ✗ 画布上没有这个标题`); continue }
      refs.push({ uri: a.uri, width: a.width || 768, height: a.height || 1344, format: a.format || 'png' })
      notes.push(`${item} → ${a.title}`)
    }
  }
  return { refs, notes, ctx }
}

async function runGen(prompt, refs, ratio, outPath) {
  const ctx = await canvas.readCanvas(PORT)
  const t0 = Date.now()
  const sub = await canvas.submitCanvasImage(PORT, {
    workspaceId: ctx.workspaceId, conversationId: ctx.conversationId, execUrl: ctx.execUrl,
    docUrl: ctx.docUrl, workspaceVersion: ctx.version, prompt, refs, ratio,
  })
  console.log('已提交', sub.itemId, 'version', sub.version)
  const got = await canvas.waitCanvasImage(PORT, {
    workspaceId: ctx.workspaceId, conversationId: ctx.conversationId, docUrl: ctx.docUrl, itemId: sub.itemId,
  })
  const secs = Math.round((Date.now() - t0) / 1000)
  console.log('出图', got.width + 'x' + got.height, secs + 's')
  if (outPath) {
    const dl = await canvas.downloadCanvasImage(PORT, got.url, outPath)
    console.log('已保存', outPath, dl.bytes, 'B')
  } else {
    console.log('图片地址（无水印）:', got.url)
  }
  return got
}

const SHOT_SIZE_EN = {
  大远景: 'extreme wide shot, establishing shot', 远景: 'wide shot', 全景: 'full shot, full body',
  中景: 'medium shot, cowboy shot', 近景: 'close-up', 特写: 'extreme close-up', 大特写: 'macro close-up',
}
const TIGHT = ['近景', '特写', '大特写']

async function cmdShot(shotIdParam) {
  const projectId = arg('project')
  const shotId = shotIdParam || arg('shot')
  if (!projectId || !shotId) throw new Error('用法: shot --project <id> --shot <id> [--ratio 1:1] [--prev] [--dry] [--port N]')
  const { composePrompt } = await import('../core/styles.js')
  const ROOT = path.resolve('userdata/projects', projectId)
  const projFile = path.join(ROOT, 'project.json')
  const p = JSON.parse(fs.readFileSync(projFile, 'utf8'))
  const shot = p.shots.find((x) => x.id === shotId)
  if (!shot) throw new Error('找不到镜头 ' + shotId)
  // 景别决定画幅：近景/特写必须 1:1（9:16 会一律出全身，prompt 压不住）
  const ratio = arg('ratio', TIGHT.includes(shot.shotSize) ? '1:1' : '9:16')

  function charRec(name) {
    const list = (p.characters || []).filter((c) => c.name === name)
    if (!list.length) return null
    const want = (shot.forms || {})[name]
    return (want && list.find((x) => (x.forms || {})[want] || x.form === want)) || list[0]
  }
  function charFile(name) {
    const c = charRec(name); if (!c) return ''
    const vs = c.image?.versions || []
    const v = vs.find((x) => Number(x.n) === Number(c.image?.current)) || vs[vs.length - 1]
    return v?.file || ''
  }

  // --dry 只看 prompt、不碰画布：没登录也能用（改文案时最常用）
  const dry = flag('dry')
  const ctx = dry ? null : await canvas.readCanvas(PORT)
  const assets = ctx ? canvas.listAssets(ctx.items) : []
  const byTitle = new Map(); for (const a of assets) if (!byTitle.has(a.title)) byTitle.set(a.title, a)

  // 立绘/上一镜这类本地文件：画布上没有同名素材时先上传拿 uri（拖拽不会生成 type:1 节点）
  const refCache = new Map()
  async function refOf(file) {
    if (!file) return null
    if (dry) return { uri: '(dry)', width: 0, height: 0, format: 'png' }  // --dry 不上传、不碰画布
    if (refCache.has(file)) return refCache.get(file)
    const base = path.basename(file).replace(/\.[a-z]+$/i, '')
    let ref = byTitle.get(base)
    if (ref) {
      ref = { uri: ref.uri, width: ref.width || 768, height: ref.height || 1344, format: ref.format || 'png' }
    } else {
      const abs = path.isAbsolute(file) ? file : path.join(ROOT, file)
      if (!fs.existsSync(abs)) { refCache.set(file, null); return null }
      const up = await canvas.uploadCanvasAsset(PORT, abs).catch(() => null)
      if (!up || !up.uri) { refCache.set(file, null); return null }
      ref = { uri: up.uri, width: up.width || 1086, height: up.height || 1920, format: up.format || 'png' }
    }
    refCache.set(file, ref)
    return ref
  }

  const refs = []; const refNotes = []; const faceTags = []
  for (const name of shot.refCharacters || []) {
    const f = charFile(name)
    const r = await refOf(f)
    if (r) { refs.push(r); refNotes.push(name + ' → ' + r.uri.split('/').pop()) }
    else refNotes.push(name + ' ✗ ' + (f ? '参考图上传失败 ' + path.basename(f) : '无立绘'))
    const c = charRec(name)
    const tight = TIGHT.includes(shot.shotSize)
    const sex = /(1boy|1girl|1woman|1man)/.exec(c?.lookEn || '')?.[1] || ''
    const sexAnchor =
      sex === '1boy' ? "1boy, male, teenage boy, masculine, pronounced Adam's apple, masculine jawline"
      : sex === '1man' ? "1man, male, masculine, pronounced Adam's apple, masculine jawline"
      : sex === '1girl' ? '1girl, female, feminine, young woman'
      : sex === '1woman' ? '1woman, female, feminine, mature woman' : ''
    if (sexAnchor) faceTags.push(sexAnchor)
    if (c?.faceEn) faceTags.push(`exact face of ${c.name}: ${c.faceEn}`)
    if (c?.frameEn && !tight) faceTags.push(`body frame of ${c.name}: ${c.frameEn}`)
  }

  const usePrev = flag('prev')
  let prevNote = ''
  if (usePrev) {
    const idx = p.shots.findIndex((x) => x.id === shotId)
    const prev = idx > 0 ? p.shots[idx - 1] : null
    const pv = prev ? (prev.image?.versions || []).find((v) => Number(v.n) === Number(prev.image?.current)) : null
    if (pv?.file) {
      const r = await refOf(pv.file)
      if (r) { refs.push(r); prevNote = prev.id + ' → ' + r.uri.split('/').pop() }
      else prevNote = prev.id + ' ✗ 上一镜图上传失败 ' + path.basename(pv.file)
    }
  }

  const styleId = p.shotStyle || p.style
  const prevHint = usePrev
    ? ', the same location, the same house, the same courtyard and the same lighting as the last reference image, keep the architecture identical, do not copy its camera angle, do not copy its composition, do not copy its pose'
    : ''
  const prompt = composePrompt({
    styleId, subject: shot.visualEn + prevHint, characters: faceTags.join(', '),
    shotSize: SHOT_SIZE_EN[shot.shotSize] || '', extra: '', scene: true,
  })
  console.log('项目', projectId, '镜头', shotId, '风格', styleId, '画幅', shot.shotSize, '比例', ratio)
  console.log('参考图', refNotes.join(' | '), prevNote ? '| prev: ' + prevNote : '')
  console.log('prompt', prompt.length, '字符')
  if (flag('dry')) { console.log(prompt); return }

  const got = await runGen(prompt, refs, ratio, path.join('promo', 'audit', 'canvas-' + shotId + '-raw.png'))
  // 归一成项目画幅；近景/特写按 1:1 存（与出图比例一致，不再被裁成竖图）
  const sq = ratio === '1:1'
  const W = sq ? Math.min(Number(got?.width) || 2048, 2048) : (Number(p.width) * 2 || 1536)
  const H = sq ? (Number(got?.height) || W) : (Number(p.height) * 2 || 2688)
  const versions = shot.image?.versions || []
  const nextN = versions.reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
  const rel = 'images/' + shotId + '-v' + nextN + '.png'
  const outAbs = path.join(ROOT, rel)
  fs.mkdirSync(path.dirname(outAbs), { recursive: true })
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path.join('promo', 'audit', 'canvas-' + shotId + '-raw.png'),
    '-vf', `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`, outAbs])
  const newVer = {
    n: nextN, at: new Date().toISOString(), file: rel, prompt,
    meta: { provider: 'doubao-canvas', file: rel, warnings: [], canvas: { itemId: got ? 'ok' : '?', uri: got?.uri, w: got?.width, h: got?.height, refs: refs.length } },
    view: 'full',
  }
  shot.image = shot.image || {}
  // 默认只保留最新一张（用户要求：有多版图片的只保留最新的一张）；--keep-old 可保留历史
  shot.image.versions = flag('keep-old') ? versions.concat([newVer]) : [newVer]
  shot.image.current = nextN
  fs.writeFileSync(projFile, JSON.stringify(p, null, 1))
  console.log('OK', shotId, 'v' + nextN, '→', rel)
}

async function main() {
  // --dry 只组装 prompt，不需要账号/画布：没登录也能改文案
  if (!flag('dry') && ['assets', 'list', 'gen', 'shot', 'shots'].includes(cmd)) await ensurePort()
  if (cmd === 'assets' || cmd === 'list') {
    const ctx = await canvas.readCanvas(PORT)
    const assets = canvas.listAssets(ctx.items)
    console.log('画布素材', assets.length, '个  (port', PORT + ', ws', ctx.workspaceId + ', ver', ctx.version + ')')
    for (const a of assets) console.log('  ' + a.title + '\t' + a.width + 'x' + a.height + '\t' + a.uri)
    return
  }
  if (cmd === 'gen') {
    const prompt = arg('prompt')
    if (!prompt) throw new Error('用法: gen --prompt "..." [--ref t|path]... [--ratio 9:16] [--out x.png] [--port N]')
    const ratio = arg('ratio', '9:16')
    if (!RATIOS.includes(ratio)) throw new Error('ratio 必须是 ' + RATIOS.join('/'))
    const { refs, notes } = await resolveRefs(argAll('ref').filter(Boolean))
    console.log('参考图', notes.join(' | ') || '(无)')
    await runGen(prompt, refs, ratio, arg('out') || '')
    return
  }
  if (cmd === 'shot') return await cmdShot()

  // 批量：--shot 可以给多个，或 --shots C01-S17,C01-S18；--from/--to 给区间。
  // 逐镜串行（画布一路只能排一个任务），失败的记下来继续下一个，最后统一汇报。
  if (cmd === 'shots') {
    const projectId = arg('project')
    if (!projectId) throw new Error('用法: shots --project <id> --shot C01-S17 --shot C01-S18 [--from C01-S17 --to C01-S22] [--only-missing]')
    const projFile = path.resolve('userdata/projects', projectId, 'project.json')
    const pj = JSON.parse(fs.readFileSync(projFile, 'utf8'))
    let ids = argAll('shot').filter(Boolean)
    const one = arg('shots')
    if (one) ids = ids.concat(one.split(',').map((s) => s.trim()).filter(Boolean))
    const from = arg('from'); const to = arg('to')
    if (from || to) {
      const all = (pj.shots || []).map((s) => s.id)
      const a = from ? all.indexOf(from) : 0
      const b = to ? all.indexOf(to) : all.length - 1
      if (a < 0 || b < 0 || b < a) throw new Error('区间不对：from=' + from + ' to=' + to)
      ids = ids.concat(all.slice(a, b + 1))
    }
    if (flag('only-missing')) {
      const have = new Map((pj.shots || []).map((s) => [s.id, (s.image?.versions || []).length]))
      ids = ids.filter((id) => !have.get(id))
    }
    ids = [...new Set(ids)]
    if (!ids.length) throw new Error('没有要出的镜头')
    console.log('批量出图', ids.length, '镜：', ids.join(' '))
    const ok = []; const bad = []
    for (let i = 0; i < ids.length; i++) {
      console.log('\n=== [' + (i + 1) + '/' + ids.length + '] ' + ids[i] + ' ===')
      try { await cmdShot(ids[i]); ok.push(ids[i]) }
      catch (e) { console.log('✗', ids[i], e?.message || e); bad.push(ids[i] + ': ' + (e?.message || e)) }
    }
    console.log('\n批量完成：成功 ' + ok.length + ' / 失败 ' + bad.length)
    if (ok.length) console.log('  ok:', ok.join(' '))
    if (bad.length) { console.log('  fail:'); for (const b of bad) console.log('   ', b); process.exitCode = 1 }
    return
  }

  console.log('豆包画布出图 CLI\n' +
    '  node scripts/canvas-gen.mjs assets [--port 9231]\n' +
    '  node scripts/canvas-gen.mjs gen --prompt "..." [--ref CH01-full-v17] [--ref ./a.png] [--ratio 9:16] [--out x.png]\n' +
    '  node scripts/canvas-gen.mjs shot --project _eval_006 --shot C01-S75 [--ratio 1:1] [--prev] [--dry]\n' +
    '  node scripts/canvas-gen.mjs shots --project _eval_006 --shot C01-S17 --shot C01-S18 [--from C01-S17 --to C01-S22] [--only-missing]\n')
}

main().catch((e) => { console.error('✗', e?.message || e); process.exit(1) })
