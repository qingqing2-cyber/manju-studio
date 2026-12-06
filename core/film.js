/**
 * 成片清单：读这一章哪些镜有视频、删历史成片、清理旧版本。
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * 原来这里还有 renderChapter（规整 → 拼接 → 混音 → 烧字幕，真出一个 mp4），
 * 连同 main.js 的 'film:render' handler、preload 的 filmRender 一起删掉了。
 * 现在出片只有一条路：core/jianying 写草稿 → 在剪映里导出。
 * 保留的三个函数都在被用：
 *   filmShots    main.js 的 film:status / edit:timeline，剪映导出前判断「有几个镜能剪」
 *   deleteFilm   界面成片卡的删除按钮（film:delete）
 *   cleanupFilms 界面「清理旧版本」（film:cleanup）
 */

import path from 'node:path'
import fs from 'node:fs/promises'

import { projectPath, readProject, writeProject } from './store.js'

/**
 * 这一章里「有视频」的镜头，按镜号排序。
 *
 * @param {Set<string>|Array<string>|null} onlyIds  只保留这些镜号。
 *   剪映草稿不删镜（用户明确「不允许删分镜」），所以导出时传 null。
 */
export function filmShots(p, chapterId, onlyIds = null) {
  const keep = onlyIds
    ? onlyIds instanceof Set
      ? onlyIds
      : new Set(onlyIds)
    : null
  const list = (p.shots ?? []).filter((s) => (s.chapterId || chapterId) === chapterId)
  const withVideo = list.filter((s) => {
    if (keep && !keep.has(String(s.id))) return false
    const v = s.video?.versions?.length ? s.video.versions.find((x) => x.n === s.video.current) || s.video.versions.at(-1) : null
    return Boolean(v?.file)
  })
  // 镜号排序：S01 / S02 …（按数字而不是字符串，S10 才不会排到 S1 后面）
  return withVideo.sort((a, b) => {
    const na = Number(String(a.id).match(/S(\d+)$/)?.[1] ?? 0)
    const nb = Number(String(b.id).match(/S(\d+)$/)?.[1] ?? 0)
    return na - nb
  })
}

/**
 * 删掉一条成片记录（连同磁盘上的 mp4）。
 *
 * 索引而不是文件名定位：成片文件名可能重名（同一章重出会覆盖），
 * 用「第几条」最不容易删错 —— 界面就是按这个顺序排的。
 *
 * @param {string} id       项目 id
 * @param {number} index    p.films 里的下标
 * @param {object} [o]
 * @param {boolean} [o.keepFile] 只删记录、留文件
 */
export async function deleteFilm(id, index, o = {}) {
  const p = readProject(id)
  if (!p) throw new Error('这个项目找不到了')
  const list = Array.isArray(p.films) ? p.films : []
  const i = Number(index)
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw new Error('这条成片已经不在了')
  const [gone] = list.splice(i, 1)
  writeProject(p)
  let removedFile = false
  if (!o.keepFile && gone?.file) {
    const abs = path.join(projectPath(id), String(gone.file))
    try {
      await fs.unlink(abs)
      removedFile = true
    } catch { /* 文件早被手动删了：记录删掉就算完成 */ }
  }
  return { ok: true, removed: gone, removedFile, left: list.length }
}

/**
 * 清理旧版本成片：每一章只留最新的一条，其余连文件一起删。
 *
 * 「最新」按 at 时间取，不按数组顺序 —— 数组顺序来自渲染先后，
 * 但成片是可以补渲旧章节的，时间才是真的先后。
 *
 * @returns {Promise<{ok:boolean, removed:number, freed:number, left:number}>}
 */
export async function cleanupFilms(id) {
  const p = readProject(id)
  if (!p) throw new Error('这个项目找不到了')
  const list = Array.isArray(p.films) ? p.films : []
  const newest = new Map() // chapterId → { at, idx }
  list.forEach((f, idx) => {
    const k = String(f.chapterId || '')
    const at = String(f.at || '')
    const cur = newest.get(k)
    if (!cur || at > cur.at) newest.set(k, { at, idx })
  })
  const keepIdx = new Set([...newest.values()].map((x) => x.idx))
  const keep = []
  const drop = []
  list.forEach((f, idx) => (keepIdx.has(idx) ? keep.push(f) : drop.push(f)))
  p.films = keep
  writeProject(p)
  let freed = 0
  let removed = 0
  for (const f of drop) {
    if (!f?.file) { removed += 1; continue }
    const abs = path.join(projectPath(id), String(f.file))
    try {
      const st = await fs.stat(abs)
      freed += Number(st.size) || 0
      await fs.unlink(abs)
      removed += 1
    } catch { removed += 1 }
  }
  return { ok: true, removed, freed, left: keep.length }
}
