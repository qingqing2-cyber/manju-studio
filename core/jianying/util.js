/**
 * 剪映草稿的几个基础工具。
 *
 * 这一层不碰任何业务，只做四件事：造 id、秒↔微秒、颜色、原子写盘。
 * 时间单位统一用微秒（剪映草稿里所有时间都是 µs），入口处转一次，
 * 后面全程不再出现「这是秒还是微秒」的猜谜。
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** 剪映认大写 UUID。小写也能读，但既然官方这么写，就照它的来。 */
export function newId() {
  return crypto.randomUUID().toUpperCase()
}

/** 秒 → 微秒。草稿里所有时间字段都是这个单位。 */
export function us(sec) {
  return Math.round(Number(sec || 0) * 1e6)
}

/** 微秒 → 秒。只用于算总长、给日志看。 */
export function sec(usVal) {
  return Number(usVal || 0) / 1e6
}

/**
 * '#RRGGBB' → [r, g, b]，每个分量 0..1。
 * 剪映的文字颜色不是十六进制串，是三元素浮点数组 —— 写错了会变成黑字。
 */
export function hexToRgb(hex) {
  const s = String(hex || '#FFFFFF').trim().replace(/^#/, '')
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [1, 1, 1]
  return [0, 2, 4].map((i) => Math.round((parseInt(full.slice(i, i + 2), 16) / 255) * 1e6) / 1e6)
}

/** 草稿 JSON 一律紧凑写。剪映自己写出来的也是紧凑格式。 */
export function dump(obj) {
  return JSON.stringify(obj)
}

/**
 * 原子写：同目录临时文件 + rename。
 *
 * 直接覆盖写有风险 —— 剪映正在扫草稿目录时读到半个文件，会把草稿标成损坏。
 * 同盘 rename 是原子的，读到的永远是完整版本。
 */
export async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.xyt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  await fs.writeFile(tmp, text, 'utf8')
  await fs.rename(tmp, file)
}

/** 深拷贝。草稿里大量模板要改字段，不能共享引用。 */
export function clone(o) {
  return JSON.parse(JSON.stringify(o))
}
