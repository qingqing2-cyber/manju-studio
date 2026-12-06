/**
 * core/multi-key.js —— 多 Key 轮换（2026-11-22 新增）。
 *
 * 用户要求：软件里那些填 key 的通道，也能填多个 key，一个的额度用完了自动换下一个。
 *
 * 设计：
 *   - provider 的 `apiKey` 字段现在可以是三种形态：
 *       1. 单个字符串（老写法，不变，向后兼容）
 *       2. 字符串数组（['k1','k2','k3']，界面里多行输入自动转成这个）
 *       3. 换行/逗号分隔的字符串（'k1\nk2\nk3' 或 'k1,k2,k3'）
 *   - `keysOf(p)` 把上面三种都归一成去空、去重后的字符串数组。
 *   - `withKeyRotation(keys, fn, {onExhaust})`：逐个 key 调 fn，遇到 EXHAUST 类
 *     错误（额度用尽 / 限流 429 / 413）就换下一个 key；非额度错误直接抛。
 *     判定正则复用 account-channels.js 的 EXHAUST_PATTERN，另加「用完了/已用完」等。
 *
 * 注意：这里的轮换是「单次请求内」的。跨请求的「上次用哪个 key 下次优先」状态，
 * 和账号型通道的 `lastOk` 一样，放在 userdata/multi-key-state.json，避免每次都从第一个开始。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { dataRoot } from './data-root.js'

/**
 * Key 的指纹（2026-12-06）。
 *
 * 原来这个状态文件里存的是**完整 Key 明文**（`ok[providerId].key = 'sk-...'`、
 * `exhausted[providerId]['sk-...']`）—— 而 config.json 里的 Key 至少还 chmod 600
 * 收过权限，这个文件是裸写的，随便一个「打包发给别人 / 传网盘求助」就带出去了。
 * 状态文件只需要「认得出是不是同一个 Key」，不需要 Key 本身，所以统一存指纹。
 * 老文件里的明文在 loadState 时会被就地换成指纹，第一次 saveState 之后就不再落盘。
 */
function keyFp(key) {
  return 'fp:' + createHash('sha256').update(String(key)).digest('hex').slice(0, 16)
}

/** 额度用尽 / 限流的判定（对齐 account-channels.js 的 EXHAUST_PATTERN，加了中文常见说法）。 */
export const KEY_EXHAUST_PATTERN = /quota|limit|exhaust|insufficient|429|413|额度|限流|超限|频率|稍后|请求过于频繁|请求太|rate.?limit|too many|不足|冷却|重置|用完了|已用完|没有额度|key.?invalid|invalid.?key|无权限/i

/** 把 provider 的 apiKey 归一成去空、去重的字符串数组。 */
export function keysOf(p) {
  const raw = p?.apiKey
  if (raw == null || raw === '') return []
  let arr
  if (Array.isArray(raw)) {
    arr = raw
  } else {
    arr = String(raw).split(/[\n,，]/)
  }
  const out = []
  for (const k of arr) {
    const t = String(k ?? '').trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

/** 第一个可用 key（没有就返回空串）。 */
export function firstKey(p) {
  return keysOf(p)[0] || ''
}

const STATE_FILE = () => join(dataRoot(), 'multi-key-state.json')

/**
 * 读状态文件。老版本里存的是完整 Key 明文，这里顺手就地换成指纹 ——
 * 只在内存里换，下次 saveState 才落盘；不写回也不影响判定（下面统一按指纹比）。
 */
function loadState() {
  let s
  try {
    s = JSON.parse(readFileSync(STATE_FILE(), 'utf8')) || {}
  } catch {
    return { ok: {}, exhausted: {} }
  }
  const fp = (k) => (typeof k === 'string' && k.startsWith('fp:') ? k : keyFp(k))
  const ok = {}
  for (const [pid, v] of Object.entries(s.ok || {})) {
    if (!v || typeof v.key !== 'string') continue
    ok[pid] = { ...v, key: fp(v.key) }
  }
  const exhausted = {}
  for (const [pid, m] of Object.entries(s.exhausted || {})) {
    if (!m || typeof m !== 'object') continue
    const row = {}
    for (const [k, v] of Object.entries(m)) row[fp(k)] = v
    exhausted[pid] = row
  }
  return { ok, exhausted }
}

function saveState(s) {
  const f = STATE_FILE()
  try {
    mkdirSync(dirname(f), { recursive: true })
    // 原子写：半截 JSON 会让下一次 loadState 直接回落到空状态，
    // 「上次用哪个 key / 谁在冷却」全丢，用户会看到刚冷却完的 key 又被拿去撞墙。
    const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
    writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8')
    renameSync(tmp, f)
  } catch (e) {
    try { unlinkSync(`${f}.tmp-${process.pid}-${Date.now().toString(36)}`) } catch { /* 尽力 */ }
    /* 状态文件写不进去不影响主流程 */
  }
}

/** 记录某个 provider 的哪个 key 最近成功（下次优先用它）。存指纹，不存 Key。 */
export function markKeyOk(providerId, key) {
  if (!key) return
  const s = loadState()
  s.ok = s.ok || {}
  s.ok[providerId] = { key: keyFp(key), at: Date.now() }
  saveState(s)
}

/** 标记某个 key 额度用尽，冷却 minutes 分钟（下次跳过它）。存指纹，不存 Key。 */
export function markKeyExhausted(providerId, key, reason, minutes = 10) {
  if (!key) return
  const s = loadState()
  s.exhausted = s.exhausted || {}
  s.exhausted[providerId] = s.exhausted[providerId] || {}
  s.exhausted[providerId][keyFp(key)] = { until: Date.now() + minutes * 60 * 1000, reason }
  saveState(s)
}

/**
 * 把 keys 按「额度冷却 / 上次成功优先」排序，返回本轮可用的 key 顺序。
 * 冷却期内的 key 排到最后（但仍然保留，只是不优先）。
 */
export function orderKeys(providerId, keys) {
  const s = loadState()
  const ex = (s.exhausted || {})[providerId] || {}
  const ok = (s.ok || {})[providerId]
  const now = Date.now()
  const warm = []
  const cool = []
  for (const k of keys) {
    const until = ex[keyFp(k)]?.until
    if (until && until > now) cool.push(k)
    else warm.push(k)
  }
  // 上次成功的 key 放最前（ok.key 是指纹，得按指纹找回原来那把）
  const okKey = ok?.key ? warm.find((k) => keyFp(k) === ok.key) : ''
  if (okKey) {
    warm.splice(warm.indexOf(okKey), 1)
    warm.unshift(okKey)
  }
  return [...warm, ...cool]
}

/**
 * 多 key 轮换执行：依次用每个 key 调 fn(key)，遇到额度类错误换下一个。
 * 返回 fn 的返回值；全部 key 都失败时，把每个 key 的失败原因汇总抛出。
 *
 * @param {string[]} keys 本轮可用的 key（用 orderKeys 排好）
 * @param {(key: string) => Promise<any>} fn 用单个 key 执行的函数
 * @param {object} opts { providerId, onExhaust, maxTry }
 */
export async function withKeyRotation(keys, fn, { providerId, onExhaust, maxTry } = {}) {
  const list = keys.slice(0, Math.max(1, maxTry || keys.length || 1))
  if (!list.length) throw new Error('这个通道还没有可用的 API Key')
  const fails = []
  for (const key of list) {
    try {
      const r = await fn(key)
      markKeyOk(providerId, key)
      return r
    } catch (e) {
      const msg = String(e?.message || e || '')
      const exhausted = KEY_EXHAUST_PATTERN.test(msg)
      if (exhausted) {
        fails.push({ key: maskKey(key), why: msg, tag: '额度用尽' })
        markKeyExhausted(providerId, key, msg, 10)
        onExhaust?.({ key, reason: msg })
        continue
      }
      // 非额度错误：不轮换，直接抛（多半是地址/参数/网络问题，换 key 没用）
      throw e
    }
  }
  const byTag = {}
  for (const f of fails) (byTag[f.tag] = byTag[f.tag] || []).push(f.why)
  const parts = Object.entries(byTag).map(([t, arr]) => `${t}（${arr.length} 个）`)
  throw new Error(
    `填了 ${list.length} 个 Key，连着试都没通 —— ${parts.join('、')}。` +
    '检查这些 Key 的额度/有效期，或把额度用尽的从设置里删掉。'
  )
}

/** 掩码显示 key（日志/界面用，别把完整 key 打出来）。 */
export function maskKey(key) {
  const k = String(key || '')
  if (k.length <= 8) return k.slice(0, 2) + '***'
  return k.slice(0, 4) + '…' + k.slice(-4)
}
