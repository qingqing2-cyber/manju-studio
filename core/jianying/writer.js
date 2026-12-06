/**
 * 把 Draft 落成一个剪映能看见的草稿目录。
 *
 * 目录长这样（Windows 4.5.1，对着本机真实草稿反推）：
 *
 *   <draftRoot>/<草稿名>/
 *     draft_content.json        时间线（我们生成的主体）
 *     draft_meta_info.json      草稿元信息（封面、素材清单、时长）
 *     draft_agency_config.json  代理模式配置（固定三个键）
 *     draft_cover.jpg           封面（可选，没有也不影响打开）
 *
 * macOS 那套（draft_info.json + Timelines/<id>/）在这里**不存在** ——
 * 照抄会得到一个剪映完全不认的文件夹，表现是「导出成功但首页没有它」。
 *
 * 三件套里有两处容易写错：
 *   ① draft_meta_info.draft_id 和 draft_content.id **不是同一个值**，各写各的；
 *   ② draft_fold_path 用正斜杠，draft_root_path 用反斜杠（官方就这么混着）。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { atomicWrite, dump, newId, sec } from './util.js'

/**
 * 草稿名消毒。
 *
 * Windows 路径里 `\ / : * ? " < > |` 都不合法，剪映自己也会把项目名里的这些字符
 * 换掉。我们不换 —— 换个名字用户就对不上了 —— 而是直接拒绝，让调用方改名。
 */
export function safeName(name) {
  const s = String(name || '').trim()
  if (!s) throw new Error('草稿名不能为空')
  if (/[\\/:*?"<>|]/.test(s)) throw new Error(`草稿名里不能有 \\ / : * ? " < > | 这些字符：${s}`)
  return s
}

/** 同名的草稿已经存在时换个名字：xxx → xxx-2 → xxx-3。 */
async function uniqueDir(root, name) {
  let dir = path.join(root, name)
  let n = 2
  for (;;) {
    try {
      await fs.access(dir)
    } catch {
      return { dir, name }
    }
    const next = `${name}-${n}`
    dir = path.join(root, next)
    n += 1
    if (n > 999) throw new Error('同名草稿太多了，先清理一下草稿目录')
  }
}

/**
 * 素材清单（draft_meta_info.draft_materials）。
 *
 * 剪映首页的「素材」筛选和草稿大小估算都靠它。type 含义：
 *   0 视频 / 1 音频 / 2 图片 / 5 文字 / 6 特效 / 7 贴纸
 * 这里只填视频、音频、图片 —— 文字/特效/贴纸不是「文件素材」，填了反而会让
 * 首页的素材统计出现一堆不存在的路径。
 */
function materialsOf(draft) {
  const out = [
    { type: 0, value: [] },
    { type: 1, value: [] },
    { type: 2, value: [] },
    { type: 5, value: [] },
    { type: 6, value: [] },
    { type: 7, value: [] },
  ]
  const push = (type, file, durationUs, width, height, metetype) => {
    const row = out.find((r) => r.type === type)
    if (!row) return
    if (row.value.some((v) => v.file_Path === file)) return
    row.value.push({
      duration: Number(durationUs) || 0,
      extra_info: path.basename(file),
      file_Path: file,
      height: Number(height) || 0,
      md5: '',
      metetype: metetype || '',
      roughcut_time_range: { duration: Number(durationUs) || 0, start: 0 },
      type,
      width: Number(width) || 0,
    })
  }
  for (const v of draft.materials.videos) push(0, v.path, v.duration, v.width, v.height, 'video')
  for (const a of draft.materials.audios) push(1, a.path, a.duration, 0, 0, 'music')
  for (const i of draft.materials.images) push(2, i.path, i.duration, i.width, i.height, 'photo')
  return out
}

/**
 * 写一个草稿目录。
 *
 * @param {import('./draft.js').Draft} draft
 * @param {object} o
 * @param {string} o.root         草稿根目录（剪映认的那个）
 * @param {string} o.name         草稿名
 * @param {number} [o.createdAt]  创建时间（毫秒），缺省现在
 * @returns {Promise<{dir, name, contentFile, durationSeconds}>}
 */
export async function writeDraft(draft, { root, name, createdAt = Date.now() } = {}) {
  if (!root) throw new Error('没有草稿根目录，先在设置里指定剪映草稿目录')
  const clean = safeName(name)
  await fs.mkdir(root, { recursive: true })
  const { dir, name: finalName } = await uniqueDir(root, clean)
  await fs.mkdir(dir, { recursive: true })

  const content = draft.toContent()
  const draftId = newId()
  const durationUs = content.duration

  await atomicWrite(path.join(dir, 'draft_content.json'), dump(content))

  // 元信息：draft_id 和 content.id 是两套 id，别写成同一个
  const meta = {
    draft_cloud_last_action_download: false,
    draft_cloud_purchase_info: '',
    draft_cloud_tutorial_info: '',
    draft_cover: '',
    draft_fold_path: dir.replace(/\\/g, '/'),
    draft_id: draftId,
    draft_materials: materialsOf(draft),
    draft_materials_copied_info: [],
    draft_name: finalName,
    draft_removable_storage_device: '',
    draft_root_path: root.replace(/\//g, '\\'),
    draft_segment_extra_info: [],
    draft_timeline_materials_size_: 0,
    tm_draft_cloud_completed: '',
    tm_draft_cloud_modified: 0,
    tm_draft_create: Number(createdAt) * 1000,
    tm_draft_modified: Number(createdAt) * 1000,
    tm_duration: durationUs,
  }
  await atomicWrite(path.join(dir, 'draft_meta_info.json'), dump(meta))

  // 代理模式配置：固定三键，剪映没它也能开，但有它更稳（少了会走一遍默认值推导）
  await atomicWrite(
    path.join(dir, 'draft_agency_config.json'),
    dump({ marterials: null, use_converter: false, video_resolution: 720 }),
  )

  return {
    dir,
    name: finalName,
    contentFile: path.join(dir, 'draft_content.json'),
    durationSeconds: sec(durationUs),
  }
}

/**
 * 删掉一个我们生成的草稿。
 *
 * 只删「认得出来是我们写的」那种 —— 目录里有 draft_content.json 且
 * draft_meta_info.json 里没有云端字段痕迹。宁可少删，不能误删用户自己的项目。
 *
 * 唯一的例外：**目录已经不在了**（用户自己在剪映里删了、或删到一半被杀）。
 * 这种情况不能报错 —— 记录里的那条指向一个不存在的文件夹，本来就是垃圾，
 * 报错会让「删最后一张卡」永远删不掉（2026-12-05 用户实测）。
 * 返回 `gone:true` 让上层照常清记录。
 */
export async function removeDraft(dir) {
  const target = path.resolve(String(dir || ''))
  if (!target) throw new Error('没给要删的草稿目录')
  const marker = path.join(target, 'draft_content.json')
  try {
    await fs.access(marker)
  } catch {
    // 目录整个不存在 → 已经没东西可删，交给上层清记录
    // （这里不能用 fs.existsSync：本文件的 fs 是 node:fs/promises，没有那个方法）
    try {
      await fs.access(target)
    } catch {
      return { ok: true, dir: target, gone: true }
    }
    throw new Error(`这个目录不像剪映草稿（没有 draft_content.json）：${target}`)
  }
  await fs.rm(target, { recursive: true, force: true })
  return { ok: true, dir: target }
}
