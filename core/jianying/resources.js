/**
 * 剪映资源目录 —— 转场 / 动画 / 贴纸 / 特效 / 滤镜 / 蒙版。
 *
 * 资源不是我们自己画的，是剪映的 effect 包（按 resource_id 从它自己的 CDN 取）。
 * 草稿里只要写对 resource_id + path + template，剪映打开时自己会把素材下下来；
 * 路径写错或缓存被清，它也会重下 —— 所以这份目录的作用是「告诉草稿用哪一张卡」，
 * 不是「保证素材在本地」。
 *
 * 目录来源：easy-jianying 的 jyr/data/resources.json（PolyForm Noncommercial 1.0.0），
 * 已裁剪成本项目自用的 data/jianying-resources.json。
 */

import fs from 'node:fs'
import path from 'node:path'

import { APP_ROOT } from '../store.js'
import { clone } from './util.js'

const FILE = path.join(APP_ROOT, 'data', 'jianying-resources.json')

let cached = null

function load() {
  if (cached) return cached
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    cached = Array.isArray(j?.cards) ? j.cards : []
  } catch {
    cached = []
  }
  return cached
}

/** 目录里有哪些类目（给界面/工具列清单用）。 */
export function kinds() {
  const m = new Map()
  for (const c of load()) {
    const k = String(c.kind || '')
    if (!k) continue
    const cur = m.get(k) || { kind: k, total: 0, free: 0, names: [] }
    cur.total += 1
    if (!c.vip) cur.free += 1
    if (cur.names.length < 40) cur.names.push(c.name)
    m.set(k, cur)
  }
  return [...m.values()]
}

/** 某一类的全部卡（默认只给免费的 —— VIP 资源打开会提示开会员，不如不给）。 */
export function list(kind, { includeVip = false } = {}) {
  return load().filter((c) => String(c.kind) === String(kind) && (includeVip || !c.vip))
}

/**
 * 找一张卡。
 *
 * 先按 resource_id 精确匹配，再按名字（全等 → 包含），最后按 category 兜。
 * 找不到返回 null —— 调用方要自己决定「没有转场就硬切」，不要瞎编一个 id。
 */
export function find(kind, query, { includeVip = false } = {}) {
  const all = list(kind, { includeVip })
  const q = String(query || '').trim()
  if (!q) return null
  const byId = all.find((c) => String(c.resource_id) === q)
  if (byId) return byId
  const exact = all.find((c) => String(c.name) === q)
  if (exact) return exact
  const loose = all.find((c) => String(c.name).includes(q) || q.includes(String(c.name)))
  if (loose) return loose
  return all.find((c) => String(c.category || '') === q) || null
}

/**
 * 取一张卡的模板副本，并把 path 里 macOS 的 `@app/` 前缀换成本机路径。
 *
 * 两件事必须分清，混在一起就是「字体永远退回默认」：
 *   · 效果包（转场/动画/贴纸/特效）的 path 在剪映安装目录的 Cache 下；
 *   · **字体不在安装目录**，Windows 上在
 *     `%LOCALAPPDATA%\JianyingPro\User Data\Resources\Font\`（本机实测）。
 * 所以字体卡单独走 fontDir，别拿 appRoot 硬拼。
 *
 * 换不成写空串：剪映会退回默认字体/不加载效果，但不能让整个导出失败。
 *
 * @param {object} card
 * @param {object} [o]
 * @param {string} [o.appRoot]  剪映安装目录（版本子目录）
 * @param {string} [o.appDir]   同上，兼容旧调用名
 * @param {string} [o.fontDir]  剪映字体目录
 */
export function templateOf(card, { appRoot = '', appDir = '', fontDir = '' } = {}) {
  if (!card?.template) return null
  const m = clone(card.template)
  const root = appRoot || appDir
  const isFont = String(card.kind) === 'font'
  const fix = (p) => {
    const s = String(p || '')
    if (!s.startsWith('@app/')) return s
    const rel = s.replace(/^@app\//, '').replace(/^Contents\/Resources\//, 'Resources/')
    if (isFont && fontDir) return path.join(fontDir, path.basename(rel)).split(path.sep).join('/')
    if (!root) return ''
    return path.join(root, rel).split(path.sep).join('/')
  }
  if (m.path) m.path = fix(m.path)
  if (m.font_path) m.font_path = fix(m.font_path)
  return m
}

/** 转场：EDL 里的 cut/fade/dip → 剪映资源。dip 也走叠化（4.5.1 的免费卡里没有更贴的）。 */
export const TRANSITION_FOR = {
  cut: '',
  fade: '叠化',
  dip: '叠化',
}

/** 入场动画的常用档位（文字/贴纸都能用）。 */
export const ANIM_SLOTS = ['in', 'out', 'loop']
