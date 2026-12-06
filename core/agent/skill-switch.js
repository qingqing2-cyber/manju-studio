/**
 * Skill 的启用 / 停用开关。
 *
 * 为什么存「被关掉的」而不是「开着的」：
 * 用户装一个新 skill 时，他要的是**立刻能用**。存白名单的话，每装一个新的
 * 都得先记得去设置页勾一下，忘了就以为装失败 —— 这是「新装默认开」唯一
 * 可靠的实现方式。停用表只记被明确关掉的，天然满足「以后装的也默认开」。
 *
 * 为什么按模式分两份：
 * 短剧和小说各有各的 skill 目录，同名 skill（比如都有 story-review 一类的）
 * 在两边是两份不同的文件。用户在小说侧关掉它，不该连短剧侧一起关掉。
 *
 * 为什么键是目录名（dir）而不是 SKILL.md 里的 name：
 * 目录名是文件系统里唯一的，name 是作者自己写的，可能重名、可能改。
 * 界面显示用 name，存盘用 dir。
 *
 * 存储：<数据根>/skill-switch.json
 *   { "drama": ["story-long-write"], "novel": ["tomato-novelist"] }
 * 文件不存在 = 一个都没关（全开），这是正常状态，不是错误。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from '../store.js'
import { normalizeMode } from '../modes.js'

const FILE_NAME = 'skill-switch.json'

function file(dataRootPath) {
  return path.join(dataRootPath, FILE_NAME)
}

/** 读全表。坏文件按空表处理 —— 开关丢了不该让整个 Skill 页打不开。 */
function readAll(root) {
  try {
    const raw = fs.readFileSync(file(root), 'utf8')
    const j = JSON.parse(raw)
    const out = { drama: [], novel: [] }
    for (const mode of ['drama', 'novel']) {
      const list = Array.isArray(j?.[mode]) ? j[mode] : []
      out[mode] = list.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    }
    return out
  } catch {
    return { drama: [], novel: [] }
  }
}

function writeAll(root, all) {
  const dir = root
  fs.mkdirSync(dir, { recursive: true })
  // 临时文件名必须带 pid + 时间戳：固定成 `xxx.tmp` 时，两次保存撞在一起
  // （设置页连点、或主窗口与 Skill 页同时写）会互相截断，rename 上来的
  // 可能是个半截 JSON —— 表现是「开关关掉了，重启又全打开」。
  const tmp = `${file(root)}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
    fs.renameSync(tmp, file(root))
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* 没建出来就算了 */ }
    throw e
  }
}

/** 某个模式下被关掉的目录名集合（给 skills.js 过滤用）。 */
export function disabledSet(mode = 'drama') {
  const want = normalizeMode(mode)
  let root = ''
  try {
    root = dataRoot()
  } catch {
    return new Set()
  }
  return new Set(readAll(root)[want])
}

/** 这个 skill 在当前模式下是不是开着。 */
export function isEnabled(dir, mode = 'drama') {
  if (!dir) return true
  return !disabledSet(mode).has(String(dir))
}

/**
 * 开 / 关一个 skill。
 * @returns {{ enabled: boolean, dir: string }}
 */
export function setEnabled(dir, enabled, mode = 'drama') {
  const want = normalizeMode(mode)
  const key = String(dir || '').trim()
  if (!key) throw new Error('要给 skill 的目录名')
  const root = dataRoot()
  const all = readAll(root)
  const set = new Set(all[want])
  if (enabled) set.delete(key)
  else set.add(key)
  all[want] = [...set].sort()
  writeAll(root, all)
  return { enabled: Boolean(enabled), dir: key }
}

/** 一次改一批（界面上「全部开 / 全部关」用）。 */
export function setMany(dirs, enabled, mode = 'drama') {
  const want = normalizeMode(mode)
  const root = dataRoot()
  const all = readAll(root)
  const set = new Set(all[want])
  for (const d of Array.isArray(dirs) ? dirs : []) {
    const key = String(d || '').trim()
    if (!key) continue
    if (enabled) set.delete(key)
    else set.add(key)
  }
  all[want] = [...set].sort()
  writeAll(root, all)
  return { enabled: Boolean(enabled), count: all[want].length }
}

/** 给设置页：这个模式下关着的有哪些。 */
export function listDisabled(mode = 'drama') {
  const want = normalizeMode(mode)
  let root = ''
  try {
    root = dataRoot()
  } catch {
    return []
  }
  return readAll(root)[want]
}
