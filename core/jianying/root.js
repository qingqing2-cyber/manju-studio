/**
 * 剪映装在哪、草稿写在哪 —— 全走 core/local-paths.js，不在这里写死。
 *
 * 为什么要这么绕：这个软件要开源。任何一处写死 `E:\JianyingPro` 都会让
 * 别人装到 D 盘时看到「找不到剪映」。所以路径统一由 local-paths 的
 * `resolve('jianying', key)` 决定，优先级是
 *
 *   环境变量 MANJU_PATH_JIANYING_<KEY> → 设置页填的 → 自动探测 → 空
 *
 * 设置页里那两项（安装目录 / 草稿目录）就是 `localPaths:extras` 自动列出来的，
 * 前端一行没改 —— 加个 SPECS 条目就长出来了。
 *
 * 自动探测的兜底只做「找得到就用」，找不到返回空串，由调用方给明确提示。
 * 绝不猜一个路径出来：猜错的表现是「导出成功但剪映里没有这个项目」，最难查。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { rawPath, registerDeriver } from '../local-paths.js'

/** 剪映的用户数据目录（Windows）。 */
export function userDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'JianyingPro', 'User Data')
}

/** 读 globalSetting 里的 currentCustomDraftPath（剪映自己记的草稿位置）。 */
function fromGlobalSetting() {
  const file = path.join(userDataDir(), 'Config', 'globalSetting')
  try {
    const text = fs.readFileSync(file, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('currentCustomDraftPath=')) continue
      // 值是 `C:\\Users\\...`（反斜杠被转义过一层）
      const raw = line.slice('currentCustomDraftPath='.length).trim()
      const unescaped = raw.replace(/\\\\/g, '\\')
      if (unescaped) return unescaped
    }
  } catch { /* 没装或没跑过 */ }
  return ''
}

/** 装剪映的根目录候选 —— 只在「设置里没填」时用。 */
function installRootCandidates() {
  return [
    process.env.JIANYING_HOME,
    path.join(process.env['ProgramFiles'] || 'C:/Program Files', 'JianyingPro'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'JianyingPro'),
    path.join(process.env.LOCALAPPDATA || '', 'JianyingPro'),
    'C:/JianyingPro',
    'D:/JianyingPro',
    'E:/JianyingPro',
  ].filter(Boolean)
}

/**
 * 真正的版本子目录（里面有 videoeditor.dll）。
 *
 * 本机是 `E:\JianyingPro\4.5.1.10461\`。用户在设置里既可能填根目录
 * （E:\JianyingPro），也可能直接填版本目录，两种都认。
 */
export function appDir() {
  const configured = rawPath('jianying', 'home')
  const roots = configured ? [configured] : installRootCandidates()

  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue
      // 直接就是版本目录
      if (fs.existsSync(path.join(root, 'videoeditor.dll'))) return root.split(path.sep).join('/')
      const entries = fs.readdirSync(root, { withFileTypes: true })
      const cands = entries
        .filter((e) => e.isDirectory() && /^\d+(\.\d+)+$/.test(e.name))
        .map((e) => path.join(root, e.name))
        .filter((d) => fs.existsSync(path.join(d, 'videoeditor.dll')))
        .sort((a, b) => {
          const va = (path.basename(a).match(/\d+/g) || []).map(Number)
          const vb = (path.basename(b).match(/\d+/g) || []).map(Number)
          for (let i = 0; i < Math.max(va.length, vb.length); i++) {
            const d = (vb[i] || 0) - (va[i] || 0)
            if (d) return d
          }
          return 0
        })
      if (cands.length) return cands[0].split(path.sep).join('/')
    } catch { /* 下一个 */ }
  }
  return ''
}

/** 剪映版本号（'4.5.1.10461'）。取不到就空串。 */
export function appVersion() {
  const d = appDir()
  return d ? path.basename(d) : ''
}

/**
 * 剪映自带的字体目录。
 *
 * 实测在 `%LOCALAPPDATA%\JianyingPro\User Data\Resources\Font\`（后现代体.otf /
 * 悠然体.ttf / 新青年体.ttf），**不在安装目录下**。安装目录的
 * `Resources\Font\` 在这台机器上是空的 —— 早先按安装目录拼，字体永远加载不上。
 */
export function fontDir() {
  const configured = rawPath('jianying', 'fontDir')
  if (configured) return configured
  const guess = path.join(userDataDir(), 'Resources', 'Font')
  try {
    if (fs.existsSync(guess)) return guess
  } catch { /* 没有就算了 */ }
  return ''
}

/**
 * 草稿根目录。返回 null 表示找不到 —— 调用方要给明确提示，不猜。
 *
 * @param {string} [override] 调用时临时指定的（工具参数里带的那种）
 */
export function draftRoot(override = '') {
  const tries = [
    override,
    rawPath('jianying', 'draftRoot'),
    process.env.JIANYING_DRAFT_ROOT,
    fromGlobalSetting(),
    path.join(userDataDir(), 'Projects', 'com.lveditor.draft'),
  ]
  for (const p of tries) {
    if (!p) continue
    try {
      if (fs.existsSync(p)) return p
    } catch { /* 下一个 */ }
  }
  return null
}

/** 剪映在不在跑。开着也能读新草稿，但它退出时会用内存索引覆盖一次。 */
export function isRunning() {
  try {
    return fs.existsSync(path.join(userDataDir(), '.lock'))
  } catch {
    return false
  }
}

/** 能用来导出的东西齐不齐。给界面和工具做状态提示。 */
export function status() {
  const root = draftRoot()
  const dir = appDir()
  return {
    ok: Boolean(root && dir),
    draftRoot: root || '',
    appDir: dir,
    fontDir: fontDir(),
    version: appVersion(),
    running: isRunning(),
    hint: !root
      ? '找不到剪映的草稿目录 —— 先打开一次剪映（它会记下自己的草稿路径），或在「设置 → 开发者 → 本地服务」里手填'
      : !dir
        ? '找不到剪映安装目录（缺 videoeditor.dll）—— 草稿能写，但剪映可能读不了'
        : '',
  }
}


/**
 * 把本模块的「自动找到的位置」交给 local-paths。
 *
 * 没这一步，设置里「本地服务 → 剪映专业版」三个路径框全是空的，
 * 用户会以为剪映没装。实际上剪映就在 E:/JianyingPro，只是没人告诉设置页。
 *
 * 这里只负责报默认值；用户手填的优先级在 resolve() 里已经更高。
 */
registerDeriver('jianying', (key) => {
  if (key === 'home') return appDir()
  if (key === 'draftRoot') return draftRoot() || ''
  if (key === 'fontDir') return fontDir()
  return ''
})
