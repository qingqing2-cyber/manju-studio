/**
 * 任务断点（暂停 / 继续）
 *
 * 长任务跑到一半撞上「这个账号没额度了」，不能整条报废 —— 把「做到哪儿了」
 * 落盘，用户去设置里换个模型、回来点继续，就接着跑，已经做完的不重复花钱。
 *
 * 位置：projects/<id>/.tasks/<kind>.json
 *       projects/<id>/.tasks/<kind>-cache/<key>.json   （核心层任务的批级缓存）
 *
 * 设计取舍：
 *   - 断点跟着项目走，不跟着进程走 —— 软件关掉重开也能接着跑。
 *   - 任务正常跑完就 clearTaskState() 清掉，下次不会误提示「上次没跑完」。
 *   - 缓存 key 用「批的指纹」而不是序号：分批规则将来改了（比如 8000 字改 6000 字），
 *     老缓存自然对不上、不会被错误复用。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { projectPath, ensureDir } from './store.js'

/** 断点目录（不建目录，只算路径）。 */
export function tasksDir(projectId) {
  return path.join(projectPath(projectId), '.tasks')
}

export function taskStateFile(projectId, kind) {
  return path.join(tasksDir(projectId), `${kind}.json`)
}

/** 批级缓存目录，用到时才建。 */
export function cacheDir(projectId, kind) {
  return ensureDir(path.join(tasksDir(projectId), `${kind}-cache`))
}

/** 读断点；没有 / 坏了都返回 null（宁可当成没有，也别让用户点不开项目）。 */
export function readTaskState(projectId, kind) {
  try {
    const f = taskStateFile(projectId, kind)
    if (!fs.existsSync(f)) return null
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    return raw
  } catch {
    return null
  }
}

/** 写断点（原子替换：先写 .tmp 再 rename，断电也不会留下半截 JSON）。 */
export function writeTaskState(projectId, kind, state) {
  const f = taskStateFile(projectId, kind)
  ensureDir(tasksDir(projectId))
  const body = JSON.stringify({ ...state, kind, updatedAt: new Date().toISOString() }, null, 2)
  const tmp = f + '.tmp'
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, f)
  return f
}

/** 任务跑完了 / 用户主动放弃：断点和缓存一起清掉。 */
export function clearTaskState(projectId, kind) {
  try { fs.rmSync(taskStateFile(projectId, kind), { force: true }) } catch {}
  try { fs.rmSync(path.join(tasksDir(projectId), `${kind}-cache`), { recursive: true, force: true }) } catch {}
}

/** 列出这个项目里所有「暂停中」的任务，给启动时提示用。 */
export function listPausedTasks(projectId) {
  const dir = tasksDir(projectId)
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const kind = name.slice(0, -5)
    const st = readTaskState(projectId, kind)
    if (st && st.status === 'paused') out.push(st)
  }
  return out
}

/** 缓存 key：内容指纹。同样的输入 → 同样的 key，换了分批规则自然对不上。 */
export function cacheKey(text) {
  return crypto.createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** 读批级缓存；没有返回 undefined（注意和「缓存了 null」区分开）。 */
export function readCache(projectId, kind, key) {
  try {
    const f = path.join(tasksDir(projectId), `${kind}-cache`, `${key}.json`)
    if (!fs.existsSync(f)) return undefined
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return undefined
  }
}

/** 写批级缓存。data 必须是可 JSON 序列化的模型原始输出。 */
export function writeCache(projectId, kind, key, data) {
  const dir = cacheDir(projectId, kind)
  const f = path.join(dir, `${key}.json`)
  const tmp = f + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
  fs.renameSync(tmp, f)
  return f
}
