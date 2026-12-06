/**
 * 素材重链接 —— 草稿里的素材路径失效了，把它接回去。
 *
 * 什么时候会失效（都是真事）：
 *   ① 项目目录整体挪了位置（<数据根>/projects → 别的盘）
 *   ② 镜头的视频重出了一版，旧文件被清理，草稿里还指着旧的
 *   ③ 从别的机器拷过来的草稿目录，路径是那台机器的
 *
 * 怎么接：
 *   按「文件名 + 时长」在项目素材里找。**不按路径相似度猜** —— 猜错会把
 *   另一个镜的画面接上来，比接不上更糟（用户看不出来，成片就错了）。
 *   所以三条硬规矩：
 *     1. 只认 basename 完全相同的（不区分大小写）
 *     2. 候选多于一个时，用时长筛（差 > 0.35 秒的不要）
 *     3. 筛完还是多于一个 → 不接，报「有歧义，请手工指定」
 *
 * 接的时候**只改路径，不动时间线**：
 *   draft_content.json 里改 materials 各 bucket 的 path
 *   draft_meta_info.json 里改 draft_materials 的 file_Path
 *   时间线上的 start/duration/source_timerange 一个字节都不碰 —— 那是用户的剪辑。
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

import { atomicWrite, dump } from './util.js'

/** 能被重链接的素材桶（文字/特效/贴纸没有文件路径，不参与）。 */
const FILE_BUCKETS = ['videos', 'audios', 'images']

/** 时长对得上就算同一个文件（秒）。 */
const DURATION_TOLERANCE = 0.35

/**
 * 扫一个目录下的媒体文件，建 basename → 绝对路径[] 的索引。
 *
 * 深度默认 4：项目结构是 `projects/<id>/shots/<镜号>/<文件>`，
 * 4 层足够覆盖，再深就是在扫 node_modules 了。
 */
export async function indexMedia(dir, { depth = 4 } = {}) {
  const map = new Map()
  const walk = async (cur, left) => {
    if (left < 0) return
    let entries
    try {
      entries = await fs.readdir(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const abs = path.join(cur, e.name)
      if (e.isDirectory()) {
        // 明显的噪音目录直接跳过，别把扫描时间浪费在这里
        if (/^(node_modules|\.git|\.cache|dist|build)$/i.test(e.name)) continue
        await walk(abs, left - 1)
      } else if (e.isFile() && /\.(mp4|mov|mkv|webm|m4v|mp3|wav|m4a|aac|flac|jpg|jpeg|png|webp|gif)$/i.test(e.name)) {
        const key = e.name.toLowerCase()
        if (!map.has(key)) map.set(key, [])
        map.get(key).push(abs)
      }
    }
  }
  await walk(path.resolve(String(dir || '')), depth)
  return map
}

/** 媒体文件时长（秒）。读不出来给 0 —— 0 表示「不知道」，不参与时长筛。 */
function probeSeconds(file) {
  try {
    const buf = fsSync.readFileSync(file)
    // 这里不引第三方库：只认 MP4/MOV 的 mvhd（和 draft.js 的探测同一思路）。
    // 读不出就返回 0，交给文件名那一步决定，不猜。
    const idx = buf.indexOf(Buffer.from('mvhd'))
    if (idx < 0) return 0
    const ver = buf[idx + 4]
    if (ver === 1) {
      const timescale = buf.readUInt32BE(idx + 8 + 16)
      const duration = Number(buf.readBigUInt64BE(idx + 8 + 20))
      return timescale > 0 ? duration / timescale : 0
    }
    const timescale = buf.readUInt32BE(idx + 8 + 8)
    const duration = buf.readUInt32BE(idx + 8 + 12)
    return timescale > 0 ? duration / timescale : 0
  } catch {
    return 0
  }
}

/**
 * 给一个失效的素材路径找替代。
 *
 * @param {string} missingPath 草稿里写的那个路径（可能整台机器都不存在）
 * @param {Map<string,string[]>} index indexMedia() 的结果
 * @param {object} [o]
 * @param {number} [o.duration] 这段在素材里的时长（秒），用来消歧
 * @returns {{ok:boolean, path?:string, why?:string, candidates?:string[]}}
 */
export function findReplacement(missingPath, index, { duration = 0 } = {}) {
  const base = path.basename(String(missingPath || ''))
  if (!base) return { ok: false, why: '草稿里这条素材没有路径' }
  const hits = index.get(base.toLowerCase()) || []
  if (!hits.length) return { ok: false, why: `项目里找不到同名文件 ${base}` }
  if (hits.length === 1) return { ok: true, path: hits[0] }

  // 同名多个：用时长筛。只有拿到确定时长才筛，0 不算。
  const want = Number(duration) || 0
  if (want > 0) {
    const near = hits.filter((f) => {
      const d = probeSeconds(f)
      return d > 0 && Math.abs(d - want) <= DURATION_TOLERANCE
    })
    if (near.length === 1) return { ok: true, path: near[0] }
    if (near.length > 1) return { ok: false, why: `${base} 有 ${near.length} 个时长相同的候选，无法判断`, candidates: near }
  }
  return { ok: false, why: `${base} 有 ${hits.length} 个同名文件，无法判断`, candidates: hits }
}

/**
 * 扫描一份草稿里所有失效素材，给出建议（**不写盘**）。
 *
 * @param {object} content draft_content.json 解析后的对象
 * @param {Map<string,string[]>} index
 * @returns {{missing: Array, fixable: Array, ambiguous: Array}}
 */
export function planRelink(content, index) {
  const missing = []
  const fixable = []
  const ambiguous = []

  for (const bucket of FILE_BUCKETS) {
    for (const m of content?.materials?.[bucket] ?? []) {
      const p = String(m?.path || '')
      if (!p) continue
      if (fsSync.existsSync(p)) continue // 还在，不用管

      const dur = Number(m?.duration) || 0 // 微秒
      const got = findReplacement(p, index, { duration: dur / 1e6 })
      const row = { bucket, id: String(m?.id || ''), old: p, name: path.basename(p) }
      if (got.ok) {
        fixable.push({ ...row, next: got.path })
      } else if (got.candidates?.length) {
        ambiguous.push({ ...row, why: got.why, candidates: got.candidates })
      } else {
        missing.push({ ...row, why: got.why })
      }
    }
  }
  return { missing, fixable, ambiguous }
}

/**
 * 执行重链接：改 draft_content.json + draft_meta_info.json。
 *
 * @param {string} dir 草稿目录
 * @param {Array<{bucket,id,next}>} fixes planRelink 里挑出来的那些
 * @param {object} [o]
 * @param {boolean} [o.dryRun=false] true = 只回报要改什么，不写盘
 * @returns {Promise<{changed:number, dryRun:boolean, rows:Array}>}
 */
export async function applyRelink(dir, fixes, { dryRun = false } = {}) {
  const target = path.resolve(String(dir || ''))
  const contentFile = path.join(target, 'draft_content.json')
  const metaFile = path.join(target, 'draft_meta_info.json')

  const content = JSON.parse(await fs.readFile(contentFile, 'utf8'))
  let meta = null
  try {
    meta = JSON.parse(await fs.readFile(metaFile, 'utf8'))
  } catch {
    meta = null
  }

  const rows = []
  for (const f of fixes || []) {
    const bucket = String(f?.bucket || '')
    const id = String(f?.id || '')
    const next = String(f?.next || '')
    if (!FILE_BUCKETS.includes(bucket) || !id || !next) continue
    const mat = (content?.materials?.[bucket] ?? []).find((m) => String(m?.id) === id)
    if (!mat) continue
    rows.push({ bucket, id, from: String(mat.path || ''), to: next })
    mat.path = next
  }

  // 素材清单：按 rows 的 from→to 整体替换一次（比在循环里判等更清楚）
  if (meta && Array.isArray(meta.draft_materials)) {
    const map = new Map(rows.map((r) => [r.from, r.to]))
    for (const grp of meta.draft_materials) {
      for (const v of grp?.value ?? []) {
        const cur = String(v?.file_Path || '')
        if (map.has(cur)) {
          v.file_Path = map.get(cur)
          v.extra_info = path.basename(v.file_Path)
        }
      }
    }
  }

  if (!dryRun && rows.length) {
    await atomicWrite(contentFile, dump(content))
    if (meta) await atomicWrite(metaFile, dump(meta))
  }

  return { changed: rows.length, dryRun: !!dryRun, rows }
}
