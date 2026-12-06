/**
 * 素材探测 —— 剪映草稿里的 width/height/duration 必须准，写错画面会拉伸或截断。
 *
 * 复用 core/assemble.js 的 probe（走 ffmpeg -i，不额外依赖 ffprobe）。
 * 图片没有时长，用剪映自己的惯例值（3 小时素材长），实际显示多长由片段时长决定。
 */

import path from 'node:path'

/** 剪映给静图的素材时长：3 小时。片段多长由 target_timerange 决定，跟它无关。 */
export const STILL_DURATION_US = 10_800_000_000

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.heic', '.tif', '.tiff'])

export function kindOfFile(file) {
  const ext = path.extname(String(file || '')).toLowerCase()
  if (!ext) return 'unknown'
  if (IMAGE_EXT.has(ext)) return ext === '.gif' ? 'gif' : 'photo'
  if (['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.flv', '.wmv'].includes(ext)) return 'video'
  if (['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.wma'].includes(ext)) return 'audio'
  return 'unknown'
}

const cache = new Map()

/**
 * 探一个素材。
 *
 * @returns {Promise<{kind, width, height, durationUs, hasAudio}>}
 *   durationUs 对图片是 STILL_DURATION_US，对音视频是真实时长。
 */
export async function inspect(file) {
  const key = String(file)
  if (cache.has(key)) return cache.get(key)

  const kind = kindOfFile(file)
  const { probe } = await import('../assemble.js')
  let info = null
  try {
    info = await probe(file)
  } catch {
    info = null
  }

  const out = {
    kind,
    width: Number(info?.width) || 0,
    height: Number(info?.height) || 0,
    durationUs: kind === 'photo' || kind === 'gif' ? STILL_DURATION_US : Math.round((Number(info?.duration) || 0) * 1e6),
    hasAudio: Boolean(info?.hasAudio),
  }
  cache.set(key, out)
  return out
}

/** 清缓存：同一次导出里素材不会变，但跨次导出文件可能被重出覆盖。 */
export function clearMediaCache() {
  cache.clear()
}
