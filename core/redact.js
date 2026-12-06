/**
 * 脱敏：把「不该出门的东西」从要导出/要发出去的文本里抹掉。
 *
 * 什么时候用：
 *   1. 导出诊断包（设置 → 能力 → 导出诊断）—— 用户会把这份 JSON 发给别人看；
 *   2. 任何「复制诊断信息」「导出日志」之类会把本机状态交给第三方的入口。
 *
 * 抹两类东西：
 *   A. 凭据 —— sk-xxx / Bearer xxx / token、apiKey、password、secret、authorization、cookie。
 *   B. 本机绝对路径里的用户名 —— `C:\Users\Administrator\...`、`/home/ubuntu/...`、
 *      `/Users/qing/...`。**路径本身不算秘密，用户名算**：一份诊断包里出现
 *      `C:\Users\Administrator` 就等于告诉对方「这台机器叫什么名字」。
 *
 * 不抹的东西（重要）：
 *   项目名、章节标题、用户自己写的正文、模型名 —— 这些是排查问题必须的信息，
 *   糊掉就没法定位了。宁可少抹，也不要抹到没法用。
 *
 * 纯函数、零依赖、可单测。
 */

/** 凭据类键名：对象里出现这些键，值一律换掉。 */
const SECRET_KEY = /^(token|access_token|refresh_token|apiKey|api_key|apikey|authorization|password|passwd|secret|client_secret|cookie|set-cookie)$/i

/** 把 Windows / macOS / Linux 家目录里的用户名换成占位符。 */
export function maskUserPath(text) {
  if (typeof text !== 'string' || !text) return text
  return (
    text
      // C:\Users\Administrator\...  或  C:/Users/Administrator/...
      .replace(/([A-Za-z]:[\\/]Users[\\/])([^\\/\s"',;]+)/gi, '$1<用户>')
      // \\?\C:\Users\... 之类带前缀的
      .replace(/(\\\\\?\\[A-Za-z]:\\Users\\)([^\\\s"',;]+)/gi, '$1<用户>')
      // /home/ubuntu/...  /Users/qing/...  /root/...
      .replace(/(\/(?:home|Users)\/)([^/\s"',;]+)/g, '$1<用户>')
  )
}

/** 抹凭据。字符串走正则，对象递归。返回新值，不改入参。 */
export function redactSecrets(v, depth = 0) {
  if (depth > 12) return '[深度超限]'
  if (typeof v === 'string') {
    return v
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
      .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)["'\s:=]+)[^\s"',}]+/gi, '$1[REDACTED]')
  }
  if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1))
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) out[k] = '[REDACTED]'
      else out[k] = redactSecrets(val, depth + 1)
    }
    return out
  }
  return v
}

/**
 * 两件事一起做：先抹凭据，再抹路径用户名。
 * 诊断包统一走这个，不要自己拼。
 */
export function redactAll(v, depth = 0) {
  const cleaned = redactSecrets(v, depth)
  if (typeof cleaned === 'string') return maskUserPath(cleaned)
  if (Array.isArray(cleaned)) return cleaned.map((x) => redactAll(x, depth + 1))
  if (cleaned && typeof cleaned === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(cleaned)) out[k] = redactAll(val, depth + 1)
    return out
  }
  return cleaned
}
