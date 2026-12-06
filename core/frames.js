/**
 * 抽帧 —— 把一镜的视频抽几帧拼成一张图，喂给视觉模型。
 *
 * 为什么拼成一张（contact sheet）而不是一帧一次调用：
 *   31 镜 × 3 帧 = 93 次调用；拼成 31 张图就是 31 次。
 *   视觉模型一次能看多帧，还能顺便比较「开头和结尾是不是同一场景」。
 *
 * 为什么每镜 3 帧：开头 / 中段 / 结尾各一帧，足够看出
 * 「有没有糊、有没有黑、人物是不是走形、结尾有没有崩」。再多是浪费钱。
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { existsSync } from 'node:fs'

import { findFfmpeg, probe } from './assemble.js'

/** 抽一帧到指定路径。time 是秒。 */
export async function grabFrame(videoPath, timeSeconds, outPath, { signal, width = 480 } = {}) {
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })
  const t = Math.max(0, Number(timeSeconds) || 0)
  return new Promise((resolve, reject) => {
    import('node:child_process').then(({ execFile }) => {
      execFile(ff, [
        '-y', '-hide_banner', '-loglevel', 'error',
        // -ss 放在 -i 前面是快速定位，比后面快一个数量级
        '-ss', t.toFixed(3), '-i', videoPath,
        '-frames:v', '1',
        // 抽成统一宽度的小图：视觉模型不需要原分辨率，480 宽够看清构图和脸
        '-vf', `scale=${width}:-2`,
        '-q:v', '3',
        outPath,
      ], { timeout: 60000, windowsHide: true }, (err) => {
        if (err) return reject(new Error(`抽帧失败（${t}s）：${err.message}`))
        resolve(outPath)
      })
    })
  })
}

/**
 * 把几张图横向拼成一张（用 ffmpeg hstack，纯本地不用别的库）。
 *
 * 坑：hstack 要求所有输入的**高度相同**，不同比例的视频缩出来高度会不一致，
 * 直接 hstack 会报 height mismatch。所以先统一 pad 到同一高度再拼。
 */
export async function hstackImages(files, outPath, { height = 360, bg = '0x101010' } = {}) {
  if (!files.length) throw new Error('没有图可拼')
  const ff = await findFfmpeg()
  const args = ['-y', '-hide_banner', '-loglevel', 'error']
  for (const f of files) args.push('-i', f)

  // 每张图：等比缩到目标高度，宽度保持不变（-2 保证偶数）
  const filters = files.map((_, i) =>
    `[${i}:v]scale=-2:${height}:force_original_aspect_ratio=decrease,pad=iw:${height}:(ow-iw)/2:(oh-ih)/2:color=${bg},setsar=1[v${i}]`)
  const inputs = files.map((_, i) => `[v${i}]`).join('')
  filters.push(`${inputs}hstack=inputs=${files.length}[out]`)

  args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3', outPath)
  return new Promise((resolve, reject) => {
    import('node:child_process').then(({ execFile }) => {
      execFile(ff, args, { timeout: 120000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err) return reject(new Error(`拼图失败：${String(stderr).slice(-400)}`))
        resolve(outPath)
      })
    })
  })
}

/**
 * 给一镜做接触印相（contact sheet）：抽 3 帧拼一张。
 *
 * @returns {{sheetPath, frames: number[], duration: number}}
 */
export async function shotContactSheet(videoPath, outDir, { frames = 3, signal, width = 480 } = {}) {
  if (!existsSync(videoPath)) throw new Error(`视频不在了：${videoPath}`)
  const info = await probe(videoPath)
  const dur = Number(info.duration) || 0
  if (dur <= 0) throw new Error('读不到视频时长')

  // 取帧位置：别贴死在第一帧和最后一帧（那两帧常常是转场/黑边），
  // 往里缩一点：开头 5%、结尾 95%，其余均分。
  const n = Math.max(1, Math.min(9, Number(frames) || 3))
  const times = []
  for (let i = 0; i < n; i++) {
    const ratio = n === 1 ? 0.5 : 0.05 + (0.9 * i) / (n - 1)
    times.push(Number((dur * ratio).toFixed(3)))
  }

  // mkdtemp 不会创建父目录，得先建
  await fs.mkdir(outDir, { recursive: true })
  const tmp = await fs.mkdtemp(path.join(outDir, '.frames-'))
  const parts = []
  try {
    for (const [i, t] of times.entries()) {
      parts.push(await grabFrame(videoPath, t, path.join(tmp, `f${i}.jpg`), { signal, width }))
    }
    const sheet = path.join(outDir, 'sheet.jpg')
    await hstackImages(parts, sheet)
    return { sheetPath: sheet, frames: times, duration: dur }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}
