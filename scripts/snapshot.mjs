/**
 * 数据快照：把软件的数据根整根拷一份到 <用户目录>\许愿台备份\数据快照\<时间戳>。
 *
 * 用法（没有 node 也能跑，用 electron 当 node）：
 *   node_modules\electron\dist\electron.exe --run-as-node scripts\snapshot.mjs
 * 或双击仓库根目录的 snapshot.cmd。
 *
 * 规则：
 *   - 最新一份快照在 20 分钟内 → 直接跳过（避免每次开软件都拷 1.2G）。
 *   - 只留最近 KEEP 份，更老的自动删。
 *   - 先写 .tmp 再改名，中途断了不会留下半份冒充完整快照。
 *
 * 2026-12-06 审计修正（发布前）：
 *   1. 数据根不再自己拼 `APP_ROOT/userdata` —— 那个写法只对「仓库里直接跑」成立。
 *      装进 C:\Program Files 后真实数据在 %APPDATA%\许愿台，便携版在 exe 旁的
 *      userdata/，两处都会被判成「数据根不存在」直接跳过 → 用户以为天天在备份，
 *      其实一份都没备过。现在直接复用 core/data-root.js 的 homeRoot()，与主程序
 *      同一套优先级（MANJU_STUDIO_HOME → 便携版 → 软件目录/userdata → %APPDATA%）。
 *   2. 备份落点原来是「盘根\AI短剧备份」——装 C 盘就变 C:\AI短剧备份，名字还是
 *      项目原名。改成 <用户目录>\许愿台备份，可用 MANJU_BACKUP_HOME 覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// 数据根：跟主程序完全一致（core/data-root.js homeRoot）。
// 这里 import 而不是复制一份逻辑 —— 复制过的两份迟早会漂。
const { homeRoot } = await import('../core/data-root.js')
const SRC = homeRoot()

const DST_ROOT = process.env.MANJU_BACKUP_HOME
  ? path.join(process.env.MANJU_BACKUP_HOME, '数据快照')
  : path.join(os.homedir(), '许愿台备份', '数据快照')

const KEEP = 5
const MIN_GAP_MS = 20 * 60 * 1000

const stamp = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const log = (m) => console.log(`[snapshot] ${m}`)

if (!fs.existsSync(SRC)) {
  log(`跳过：数据根不存在 ${SRC}`)
  process.exit(0)
}
// 备份目录落在数据根里面会自己拷自己，越拷越大 —— 直接拒绝并说清原因。
const rel = path.relative(SRC, DST_ROOT)
if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
  log(`跳过：备份目录不能放在数据根里面（${DST_ROOT} 在 ${SRC} 内），请设 MANJU_BACKUP_HOME 换一处`)
  process.exit(0)
}
fs.mkdirSync(DST_ROOT, { recursive: true })

// 已有一份足够新的就跳过
const existing = fs.readdirSync(DST_ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\d{8}-\d{6}$/.test(e.name))
  .map((e) => ({ name: e.name, t: fs.statSync(path.join(DST_ROOT, e.name)).mtimeMs }))
  .sort((a, b) => b.t - a.t)
if (existing.length && Date.now() - existing[0].t < MIN_GAP_MS) {
  log(`跳过：${existing[0].name} 才 ${Math.round((Date.now() - existing[0].t) / 60000)} 分钟，够新`)
  process.exit(0)
}

const name = stamp()
const tmp = path.join(DST_ROOT, `${name}.tmp`)
const dst = path.join(DST_ROOT, name)
fs.mkdirSync(tmp, { recursive: true })

log(`开始 ${SRC} → ${dst}`)
try {
  // robocopy 退出码 0-7 都算成功（1=有复制，3=有复制+目标有额外文件）
  const out = execFileSync('robocopy', [SRC, tmp, '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/MT:16'], { windowsHide: true })
  void out
} catch (e) {
  const code = e.status
  if (!(code >= 0 && code <= 7)) {
    log(`失败：robocopy exit=${code} ${e.message}`)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    process.exit(1)
  }
}
fs.renameSync(tmp, dst)

const files = (function walk(d) {
  let n = 0
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    n += e.isDirectory() ? walk(path.join(d, e.name)) : 1
  }
  return n
})(dst)
log(`完成 ${name}：${files} 个文件`)

// 只留最近 KEEP 份
const all = fs.readdirSync(DST_ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\d{8}-\d{6}$/.test(e.name))
  .map((e) => ({ name: e.name, t: fs.statSync(path.join(DST_ROOT, e.name)).mtimeMs }))
  .sort((a, b) => b.t - a.t)
for (const old of all.slice(KEEP)) {
  try {
    fs.rmSync(path.join(DST_ROOT, old.name), { recursive: true, force: true })
    log(`清理旧份 ${old.name}`)
  } catch (e) {
    log(`清理 ${old.name} 失败：${e.message}`)
  }
}

void APP_ROOT
