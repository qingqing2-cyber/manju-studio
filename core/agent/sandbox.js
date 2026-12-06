/**
 * 写操作的路径沙箱。
 *
 * 为什么要有它：
 *   在这之前，模型写文件的路径完全由它自己决定 —— 参数里给一个 `D:\某处\a.txt`，
 *   工具就真往那儿写。项目里的活本来都该落在项目目录 / 数据目录里，越界的那一次
 *   要么是它理解错了，要么是被提示词带偏了。两种情况都该在动手前拦下来。
 *
 * 为什么只拦「绝对路径」：
 *   相对路径由工具自己拼在项目目录下，跑不到别处去；真正危险的是它拿到一个
 *   绝对路径。只检查绝对路径，误伤面最小，也最容易解释给模型听。
 *
 * 为什么不做「读也拦」：
 *   读要能看 prompts/、模板、手册，范围比写大得多；而越界读的危害远小于越界写。
 *   这一版只守写。
 */

const WIN_ABS = /^[a-zA-Z]:[\\/]/
const UNC = /^\\\\[^\\]/
const POSIX_ABS = /^\//
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i

/** 这个字符串像不像一个本地绝对路径。 */
export function looksAbsolute(s) {
  const v = String(s ?? '').trim()
  if (!v || v.length > 800) return false
  if (URL_LIKE.test(v)) return false
  return WIN_ABS.test(v) || UNC.test(v) || POSIX_ABS.test(v)
}

/** 归一化：统一分隔符、去掉末尾分隔符、Windows 下小写（比较用）。 */
export function norm(p) {
  let v = String(p ?? '').trim().replace(/\\/g, '/')
  v = v.replace(/\/+$/, '')
  return process.platform === 'win32' ? v.toLowerCase() : v
}

/** child 是否在 root 里（含 root 本身）。 */
export function isInside(child, root) {
  const c = norm(child)
  const r = norm(root)
  if (!c || !r) return false
  if (c === r) return true
  return c.startsWith(r.endsWith('/') ? r : `${r}/`)
}

/**
 * 从参数里挑出所有「像路径的字符串」。
 *
 * 两路取并集：
 *   ① 键名像路径的（path / file / dir / out / dest / target / src…）—— 值的类型不确定；
 *   ② 任何值本身长得像绝对路径 —— 键名可能叫 `note`，但内容是 `D:\x\y`。
 * 数组与对象递归进去，深度封顶 4 层。
 */
export function collectPaths(value, depth = 0, key = '') {
  const out = []
  if (depth > 4 || value == null) return out
  if (typeof value === 'string') {
    if (looksAbsolute(value)) out.push({ key, value })
    return out
  }
  if (Array.isArray(value)) {
    for (const v of value) out.push(...collectPaths(v, depth + 1, key))
    return out
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) out.push(...collectPaths(v, depth + 1, k))
  }
  return out
}

/**
 * 检查一组参数。
 *
 * 返回 { ok, bad: [{key, value, why}] }。
 * roots 为空 = 不做判断（宁可放行，也不能因为根没配好让软件不能用）。
 */
export function checkPaths(args, roots = []) {
  const list = (roots || []).filter(Boolean)
  if (!list.length) return { ok: true, bad: [] }
  const bad = []
  for (const p of collectPaths(args)) {
    if (list.some((r) => isInside(p.value, r))) continue
    bad.push({ ...p, why: '不在项目/数据目录里' })
  }
  return { ok: bad.length === 0, bad }
}

/** 给人看的一句话。 */
export function explain(bad = []) {
  const first = bad[0]
  if (!first) return ''
  const more = bad.length > 1 ? `（另有 ${bad.length - 1} 处）` : ''
  return `要写的位置不在允许的目录里：${first.value}${more}。只能写在项目目录或软件数据目录下。`
}
