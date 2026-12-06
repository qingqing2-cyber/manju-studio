/**
 * 能力状态 —— 一个 JSON 文件，记「哪些能力开着、哪些被卸了、各自的配置是什么」。
 *
 * 为什么不像老插件那样用 `.disabled` 空文件：
 *   老五类的状态跟插件同目录，好处是卸载时一起删、不留孤儿。
 *   但能力层不是「装进来的文件」，它是软件自带的一段代码 —— 用户能卸掉的
 *   只是「入口」，代码本身还在。所以状态必须独立成一份数据，
 *   卸载 = 把 removed 置 true（并从注册表里隐藏），恢复 = 置回 false。
 *
 * 落点：<dataRoot>/capability-state.json
 * 原子写：先写 .tmp → 旧文件转 .bak → 新的 rename 到位；失败把 .bak 改回去。
 *        照抄 core/plugins.js 的 installFile，理由一样：断电/崩溃不能留半截状态。
 *
 * 形状：
 * {
 *   schemaVersion: 1,
 *   bundles: { <id>: { enabled: bool, removed: bool, config: {} } },
 *   meta: { createdAt, migratedAt, version }
 * }
 */
import fs from 'node:fs'
import path from 'node:path'

export const SCHEMA_VERSION = 1

export function statePath(dataRoot) {
  return path.join(dataRoot, 'capability-state.json')
}

function emptyState() {
  return { schemaVersion: SCHEMA_VERSION, bundles: {}, meta: { createdAt: new Date().toISOString() } }
}

/** 读；文件不存在或坏了都退回空状态（坏文件先改名留证，别直接覆盖掉用户数据）。 */
export function readState(dataRoot) {
  const file = statePath(dataRoot)
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return emptyState()
  }
  let obj
  try {
    obj = JSON.parse(raw)
  } catch {
    try {
      fs.renameSync(file, `${file}.broken-${Date.now()}`)
    } catch {
      /* 改名失败就算了，反正要写新的 */
    }
    return emptyState()
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return emptyState()
  const st = emptyState()
  st.schemaVersion = Number(obj.schemaVersion) || SCHEMA_VERSION
  st.meta = { ...st.meta, ...(obj.meta && typeof obj.meta === 'object' ? obj.meta : {}) }
  if (obj.bundles && typeof obj.bundles === 'object') {
    for (const [id, v] of Object.entries(obj.bundles)) {
      if (!v || typeof v !== 'object') continue
      st.bundles[id] = {
        enabled: v.enabled !== false,
        removed: v.removed === true,
        config: v.config && typeof v.config === 'object' ? v.config : {},
      }
    }
  }
  return st
}

/** 原子写：.tmp → .bak → rename。 */
export function writeState(dataRoot, state) {
  const file = statePath(dataRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const bak = `${file}.bak`
  const body = JSON.stringify(state, null, 2)
  fs.writeFileSync(tmp, body, 'utf8')
  try {
    if (fs.existsSync(file)) {
      if (fs.existsSync(bak)) fs.unlinkSync(bak)
      fs.renameSync(file, bak)
    }
    fs.renameSync(tmp, file)
    if (fs.existsSync(bak)) fs.unlinkSync(bak)
  } catch (e) {
    // 回滚：把 .bak 改回去，别留一个坏文件在那儿
    try {
      if (!fs.existsSync(file) && fs.existsSync(bak)) fs.renameSync(bak, file)
    } catch {
      /* 回滚也失败 —— 至少 .bak 还在，用户能手动救 */
    }
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
}

/** 取某个 bundle 的状态；没记过就是「默认开」。 */
export function bundleState(state, id) {
  return state.bundles[id] ?? { enabled: true, removed: false, config: {} }
}

/** 改一个 bundle 的状态，写盘。 */
export function patchBundle(dataRoot, id, patch) {
  const st = readState(dataRoot)
  const cur = bundleState(st, id)
  st.bundles[id] = { ...cur, ...patch, config: { ...cur.config, ...(patch.config ?? {}) } }
  writeState(dataRoot, st)
  return st.bundles[id]
}

/** 全量替换某个 bundle 的 config（设置页保存时用，避免 patch 语义里删不掉键）。 */
export function setBundleConfig(dataRoot, id, config) {
  const st = readState(dataRoot)
  const cur = bundleState(st, id)
  st.bundles[id] = { ...cur, config: config && typeof config === 'object' ? config : {} }
  writeState(dataRoot, st)
  return st.bundles[id]
}

export function setEnabled(dataRoot, id, enabled) {
  return patchBundle(dataRoot, id, { enabled: !!enabled })
}

export function setRemoved(dataRoot, id, removed) {
  return patchBundle(dataRoot, id, { removed: !!removed })
}

/** 恢复出厂：整份状态删掉，下次读就是全默认。 */
export function resetState(dataRoot) {
  const file = statePath(dataRoot)
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file)
  } catch (e) {
    throw new Error(`重置能力状态失败：${e.message}`)
  }
}

/** 备份快照（卸载/迁移前留一份，方案 §6-14 要求）。 */
export function backup(dataRoot, label = '') {
  const file = statePath(dataRoot)
  if (!fs.existsSync(file)) return ''
  const dir = path.join(dataRoot, 'capability-backups')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(dir, `${stamp}${label ? '-' + label : ''}.json`)
  fs.copyFileSync(file, dest)
  // 只留最近 20 份，多了删最老的
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
    while (files.length > 20) {
      const old = files.shift()
      fs.unlinkSync(path.join(dir, old))
    }
  } catch {
    /* 清理失败不影响备份本身 */
  }
  return dest
}
