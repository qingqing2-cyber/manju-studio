#!/usr/bin/env node
/**
 * 带签名的 Windows 打包脚本（许愿台）
 * ---------------------------------------------------------------------------
 * 为什么不用 package.json 的 build.win.signtoolOptions.certificateFile：
 *
 *   1) 仓库是公开的。写进去的路径（哪怕只是 `build/xxx.pfx`）等于告诉所有人
 *      「证书放这儿」，而 pfx 里带着私钥，一旦有人误提交就是灾难。
 *   2) electron-builder 读到 certificateFile 不为空就会**强制**用它签名；
 *      别人 clone 下来没有这个文件 → 直接打包失败。写 CSC_LINK 则相反：
 *      没设置就静默跳过签名，谁都能打出未签名包。
 *
 * 所以：证书路径与密码全部走环境变量，仓库里一个字都不留。
 *
 * 用法：
 *   node scripts/pack-win.mjs              # 打 nsis + portable
 *   node scripts/pack-win.mjs --portable   # 只打便携版
 *   node scripts/pack-win.mjs --dir        # 只出目录（不压缩，调试用）
 *
 * 证书查找顺序（找到第一个就用）：
 *   1. 环境变量 WISHLOOM_PFX        —— 证书文件绝对路径
 *   2. 环境变量 CSC_LINK            —— electron-builder 原生变量，直接透传
 *   3. <项目根>/build/wishloom-codesign.pfx
 *   4. <项目根>/../许愿台/签名证书/wishloom-codesign.pfx   （本机开发时的位置）
 *
 * 密码查找顺序：
 *   1. 环境变量 CSC_KEY_PASSWORD
 *   2. 环境变量 WISHLOOM_PFX_PASSWORD
 *   3. 证书同目录的 pfx-password.txt
 *   4. <项目根>/build/pfx-password.txt
 *
 * 都没有 → 打未签名包，并明确告诉你「这个包没签名」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function firstExisting(list) {
  for (const p of list) {
    if (!p) continue
    try {
      if (fs.statSync(p).isFile() && fs.statSync(p).size > 0) return p
    } catch { /* 不存在，继续找下一个 */ }
  }
  return ''
}

function readPassword(nearPfx) {
  const fromEnv = (process.env.CSC_KEY_PASSWORD || process.env.WISHLOOM_PFX_PASSWORD || '').trim()
  if (fromEnv) return { password: fromEnv, from: '环境变量' }
  const files = [
    nearPfx ? path.join(path.dirname(nearPfx), 'pfx-password.txt') : '',
    path.join(root, 'build', 'pfx-password.txt'),
  ]
  for (const f of files) {
    if (!f) continue
    try {
      const raw = fs.readFileSync(f, 'utf8').trim()
      if (raw) return { password: raw, from: f }
    } catch { /* 没有这个文件 */ }
  }
  return { password: '', from: '' }
}

const args = process.argv.slice(2)
const onlyCheck = args.includes('--check')
const onlyDir = args.includes('--dir')
const onlyPortable = args.includes('--portable')
const onlyInstaller = args.includes('--installer')
// --publish：打完直接传 GitHub Release。
// 为什么要这一条：装上去的人靠 latest.yml 判断有没有新版本，而 latest.yml 只有
// electron-builder 自己发的时候才会生成并一起传上去 —— 手动往 Release 里拖 exe
// 是没用的，客户端永远看不到。要 GH_TOKEN（classic token，repo 权限）。
const doPublish = args.includes('--publish')

let targetArgs
if (onlyDir) targetArgs = ['--dir']
else if (onlyPortable) targetArgs = ['--win', 'portable']
else if (onlyInstaller) targetArgs = ['--win', 'nsis']
else targetArgs = ['--win', 'nsis', 'portable']
if (doPublish) targetArgs.push('--publish', 'always')

// ── 找证书 ────────────────────────────────────────────────────────────────
const pfxCandidates = [
  process.env.WISHLOOM_PFX || '',
  process.env.CSC_LINK || '',
  path.join(root, 'build', 'wishloom-codesign.pfx'),
  path.join(root, '..', '许愿台', '签名证书', 'wishloom-codesign.pfx'),
]
const pfx = firstExisting(pfxCandidates)

const env = { ...process.env }

if (pfx) {
  env.CSC_LINK = pfx
  const { password, from } = readPassword(pfx)
  if (password) {
    env.CSC_KEY_PASSWORD = password
    console.log(`[签名] 证书：${pfx}`)
    console.log(`[签名] 密码：来自 ${from}（不回显）`)
  } else {
    console.log(`[签名] 找到证书 ${pfx}，但没找到密码 —— 这次会打成未签名包。`)
    console.log('       要签名请设置环境变量 CSC_KEY_PASSWORD，或在证书同目录放 pfx-password.txt。')
    delete env.CSC_LINK
  }
} else {
  console.log('[签名] 没找到签名证书 —— 这次会打成未签名包（功能完全一样，只是 Windows 会提示「未知发布者」）。')
  delete env.CSC_LINK
  delete env.CSC_KEY_PASSWORD
}

// ── 调 electron-builder ──────────────────────────────────────────────────
if (onlyCheck) {
  console.log('\n[检查] --check 只做证书探测，不打包。')
  process.exit(0)
}

const eb = path.join(root, 'node_modules', 'electron-builder', 'cli.js')
if (!fs.existsSync(eb)) {
  console.error(`找不到 electron-builder：${eb}\n先跑一次 npm install。`)
  process.exit(1)
}

console.log(`\n[打包] node ${eb} ${targetArgs.join(' ')}\n`)

// 开发版为了让别的清理脚本杀不到，把 electron.exe 复制成了 electron-manju.exe 放在同一个 dist 目录里。
// electron-builder 会把整个 electron/dist 拷进 win-unpacked —— 包里就多出一个 250MB 的重复可执行文件，
// 安装包从 247MB 涨到 325MB。开发版正在跑时该文件被锁住（改名/删除都会失败），
// 所以另做一个「不含它的」electronDist（文件用硬链接，秒级完成、不占额外空间），打包时指过去。
function makeCleanElectronDist(srcDist) {
  const dst = path.join(root, '_wk', 'electronDist-pkg')
  fs.rmSync(dst, { recursive: true, force: true })
  fs.mkdirSync(dst, { recursive: true })
  let linked = 0
  let copied = 0
  const walk = (rel) => {
    const from = path.join(srcDist, rel)
    const to = path.join(dst, rel)
    fs.mkdirSync(to, { recursive: true })
    for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
      const r = path.join(rel, ent.name)
      const toFile = path.join(dst, r)
      if (ent.isDirectory()) {
        walk(r)
        continue
      }
      if (ent.name === 'electron-manju.exe') continue
      fs.mkdirSync(path.dirname(toFile), { recursive: true })
      try {
        fs.linkSync(path.join(srcDist, r), toFile)
        linked++
      } catch {
        fs.copyFileSync(path.join(srcDist, r), toFile)
        copied++
      }
    }
  }
  walk('')
  return { dst, linked, copied }
}

let cleanDist = null
const distOfElectron = path.join(root, 'node_modules', 'electron', 'dist')
if (fs.existsSync(path.join(distOfElectron, 'electron-manju.exe'))) {
  try {
    cleanDist = makeCleanElectronDist(distOfElectron)
    console.log(`[打包] 用干净的 electronDist（硬链接 ${cleanDist.linked}、复制 ${cleanDist.copied}，已排除 electron-manju.exe）`)
    targetArgs.push(`-c.electronDist=${cleanDist.dst}`)
  } catch (e) {
    cleanDist = null
    console.log(`[打包] 准备干净的 electronDist 失败（继续，安装包会偏大）：${e.message}`)
  }
}

const r = spawnSync(process.execPath, [eb, ...targetArgs], {
  cwd: root,
  env,
  stdio: 'inherit',
})

if (cleanDist) {
  try {
    fs.rmSync(cleanDist.dst, { recursive: true, force: true })
  } catch { /* 留着也无害 */ }
}

if (r.status !== 0) {
  console.error(`\n[打包] 失败，退出码 ${r.status}${r.signal ? `（信号 ${r.signal}）` : ''}`)
  process.exit(r.status || 1)
}

// ── 收尾：告诉用户产物在哪、签没签 ────────────────────────────────────────
const outDir = path.join(root, 'dist')
console.log('\n[打包] 完成。产物：')
try {
  for (const name of fs.readdirSync(outDir)) {
    if (!/\.(exe|msi|7z|blockmap|zip)$/i.test(name)) continue
    const full = path.join(outDir, name)
    const st = fs.statSync(full)
    console.log(`  ${name}   ${(st.size / 1024 / 1024).toFixed(1)} MB`)
  }
} catch {
  console.log(`  （没找到 ${outDir}）`)
}
console.log(pfx && env.CSC_LINK ? '\n[签名] 本次已用证书签名。' : '\n[签名] 本次是未签名包。')
