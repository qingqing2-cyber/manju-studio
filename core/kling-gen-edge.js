/**
 * 可灵生成专用 Edge（CDP 9224 / _klgen 独立 profile）
 *
 * 为什么要有它：注册流水线（reg12，CDP 9223 / _klprofile）每 ~2 分钟一轮
 * `Network.clearBrowserCookies`（全浏览器清 cookie）+ `rotateFP`（UA/分辨率/画布指纹轮换），
 * 与设计器共用同一个 Edge 时，账号的登录态最多 2 分钟就被清掉 → 点 Generate 弹
 * 「Verification code sent」验证码挑战 → /api/task/submit 永远发不出去（2026-11-28 实测）。
 * 所以生成通道用独立 Edge 实例，两边彻底隔离，注册出号、设计器出图同时跑。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { dataRoot } from './data-root.js'

// 浏览器档案放数据根下面：打包成 asar 后软件目录只读，写在那里会 EACCES。
const GEN_PORT = 9224
/** 档案目录按调用时现算，别在模块顶层取（测试会切 MANJU_STUDIO_HOME）。 */
const genProfile = () => join(dataRoot(), 'kling-gen-profile')

/** Edge 的三个常见安装位置，全按环境变量推，不写死盘符。 */
function edgeExe() {
  const cands = []
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (base) cands.push(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  }
  for (const p of cands) if (existsSync(p)) return p
  return cands[0] || 'msedge.exe'
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let inflight = null

export async function genEdgeUp(timeoutMs = 1500) {
  try {
    const r = await fetch(`http://127.0.0.1:${GEN_PORT}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    return r.ok
  } catch { return false }
}

/** 探 9224，不通就自动拉起独立 Edge 并等 CDP 就绪。返回端口号；失败抛错。 */
export async function ensureGenEdge() {
  if (await genEdgeUp()) return GEN_PORT
  if (inflight) return inflight
  inflight = (async () => {
    const args = [
      `--remote-debugging-port=${GEN_PORT}`,
      `--user-data-dir=${genProfile()}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,msForceBrowserSignIn',
      '--window-size=1400,1000',
      'https://kling.ai/app',
    ]
    const c = spawn(edgeExe(), args, { detached: true, stdio: 'ignore', windowsHide: false })
    c.unref()
    for (let i = 0; i < 30; i++) {
      await sleep(1500)
      if (await genEdgeUp(3000)) return GEN_PORT
    }
    throw new Error(`生成专用 Edge（${GEN_PORT}）拉起失败：${c.pid} 30s 内 CDP 未就绪`)
  })()
  try {
    return await inflight
  } finally {
    inflight = null
  }
}

export const genEdgeProfileExists = () => existsSync(genProfile())
