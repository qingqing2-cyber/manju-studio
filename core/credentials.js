/**
 * 读 DSH 凭据库（~/.dsh/.credentials.yaml）里的账号型渠道登录态。
 *
 * 为什么不用 PyYAML：本机 PATH 上第一个 python（C:\Python315）没装 PyYAML，
 * 从快捷方式启动 Electron 时会拿不到 yaml，直接抛
 *   ModuleNotFoundError: No module named 'yaml'
 * —— 生图一次网络请求都发不出去，进度条「闪一下就没了」就是这么来的。
 * 凭据文件里账号行本身就是单行 YAML 单引号串、值是 JSON，纯 Node 按行
 * 筛 + JSON.parse 就够，零依赖、不开子进程、不受 PATH 影响。
 *
 * 行形如：
 *   LOOMY_ACCOUNT_C280A713: '{"access_token":"...","userid":"...","expires_at":...}'
 * 单引号串里若出现单引号，YAML 用 '' 转义，这里还原回 '。
 */
import { readFileSync, existsSync } from 'node:fs'
import { credFile } from './cred-path.js'

/**
 * 凭据文件路径。实际定位逻辑在 core/cred-path.js —— 那里同时负责
 * 「目录不存在时先建」和「原子写」，读和写必须指向同一个文件，
 * 所以这里只做转出，不再自己拼一遍 homedir()。
 */
export function credentialsFile() {
  return credFile()
}

/** 取出前缀匹配的所有账号对象（坏行跳过，不抛）。 */
export function listAccounts(prefix) {
  const f = credentialsFile()
  if (!existsSync(f)) return []
  let text = ''
  try { text = readFileSync(f, 'utf8') } catch { return [] }
  const out = []
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z0-9_-]+):\s*(.*?)\s*$/)
    if (!m || !m[1].startsWith(prefix)) continue
    let v = m[2]
    // 去掉外层单引号 + 还原 YAML 的 '' 转义
    if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
      v = v.slice(1, -1).replace(/''/g, "'")
    }
    try {
      const o = JSON.parse(v)
      if (o && typeof o === 'object') out.push(o)
    } catch { /* 不是 JSON 就跳过这一行 */ }
  }
  return out
}

/** 按 expires_at / expire_time 取最新的那个账号（没有则 null）。 */
export function newestAccount(prefix) {
  const list = listAccounts(prefix)
  if (!list.length) return null
  const stamp = (a) => Number(a?.expires_at ?? a?.expire_time ?? 0) || 0
  list.sort((a, b) => stamp(b) - stamp(a))
  return list[0]
}

/** 最新账号的 access_token（没有则空串）。 */
export function readAccountToken(prefix) {
  const a = newestAccount(prefix)
  return String(a?.access_token ?? a?.accessToken ?? '').trim()
}
