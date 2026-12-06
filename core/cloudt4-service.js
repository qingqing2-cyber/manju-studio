/**
 * 云端 T4 两台的启停 —— 给「本地服务」面板用的薄封装。
 *
 * 面板里那两个「云端 T4」条目（kaggle / kaggle2）不占本机显存、不占端口，
 * 但用户希望它们和 ComfyUI / Ollama 一样「点一下就开始，缺东西自动补」。
 *
 * 这里只做三件事：
 *   ① status()：隧道在不在、ComfyUI 探得通不通（同步缓存，20 秒内有效）
 *   ② start()：拉起 _cloud/kaggle-ensure.ps1 做完整一条龙（detached，进度落 _wk/t4-boot-<profile>.json）
 *   ③ stop()：不真关云端（关了就没了，还得重新部署），只把本地隧道记录标记失效
 *
 * 为什么 start 要 detached 而不是 await：
 *   全量部署实测 8-15 分钟。IPC 是同步等待式的，await 会把界面卡死，
 *   用户点完按钮就只能看着窗口转圈。所以立刻返回「已开始」，进度靠界面轮询。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { dataRoot } from './data-root.js'
import { cloudProbeCached } from './cloudt4.js'
import { resolve as resolveLocal } from './local-paths.js'

// 进度/日志落数据根，不落软件目录：打包成 asar 后那里只读。
const wkDir = () => path.join(dataRoot(), 'wk')
// 部署脚本目录由 local-paths 管（设置 → 开发者 → 本地服务 → 云端 T4）。
const CLOUD_DIR = resolveLocal('cloud-t4', 'home')
const BOOT = path.join(CLOUD_DIR, 'kaggle-ensure.ps1')

/** 两台的身份信息（只给界面看，不参与逻辑）。 */
export const T4_PROFILES = Object.freeze([
  { profile: 'kaggle', label: '云端 T4 · Kaggle MOSS', what: 'Kaggle 免费 T4（ComfyUI + MOSS-Image），空闲 15 分钟自动退出' },
  { profile: 'kaggle2', label: '云端 T4 · Kaggle Wan', what: '第二个 Kaggle kernel（Wan2.2 出视频），空闲 15 分钟自动退出' },
])

/** 每个 profile 对应哪个 Kaggle kernel（push 时用）。 */
const KERNELS = Object.freeze({
  kaggle: { slug: 'kcloud-moss', dir: 'kaggle_kernel' },
  kaggle2: { slug: 'kcloud-wan', dir: 'kaggle_kernel_wan' },
})

function bootFile(profile) {
  return path.join(wkDir(), 't4-boot-' + profile + '.json')
}

/** 读上一次/正在进行的部署进度。 */
export function bootProgress(profile) {
  try {
    const f = bootFile(profile)
    if (!existsSync(f)) return null
    const j = JSON.parse(readFileSync(f, 'utf8'))
    return {
      stage: String(j.stage || ''),
      done: Boolean(j.done),
      failed: Boolean(j.failed),
      failStep: String(j.failStep || ''),
      detail: String(j.detail || ''),
      at: String(j.at || ''),
      comfyUrl: String(j.comfyUrl || ''),
      ttsUrl: String(j.ttsUrl || ''),
      steps: Array.isArray(j.steps) ? j.steps.length : 0,
    }
  } catch {
    return null
  }
}

/**
 * 隧道记录还在不在、多老了。
 *
 * 为什么要单独看这个：探活失败有三种完全不同的原因，界面上得说清是哪一种，
 * 否则用户看到「未部署」会以为从没跑过，其实可能只是 Kaggle 把 kernel 回收了。
 */
export function tunnelInfo(profile) {
  try {
    const f = path.join(CLOUD_DIR, `tunnels_${String(profile || '').toLowerCase()}.json`)
    if (!existsSync(f)) return { exists: false, url: '', ageMin: null, stale: true }
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const rawTs = Number(j?.ts) || 0;
    // kaggle-tunnel.ps1 写毫秒，老记录可能写秒，两种都认
    const ts = rawTs > 1e12 ? rawTs : rawTs * 1000;
    const ageMin = ts ? Math.round((Date.now() - ts) / 60000) : null
    const url = String(j?.url || '')
  // Kaggle kernel 最长 12 小时（run.py 的 MAX_ALIVE=4h 更短），超过 12h 一定死了
    return { exists: Boolean(url), url, ageMin, stale: !url || ageMin === null || ageMin > 720 }
  } catch {
    return { exists: false, url: '', ageMin: null, stale: true }
  }
}

/**
 * 起一个云端 T4。
 *
 * 返回 { started, already, running, progress }：
 *   already  = 隧道本来就在，探测也通（什么都不用做）
 *   running  = 已经有一个部署进程在跑（进度文件里 done/failed 都没有）
 *   started  = 这次真的拉起了进程
 */
export function startCloudT4(profile) {
  const p = String(profile || '').toLowerCase()
  if (!T4_PROFILES.some((x) => x.profile === p)) {
    throw new Error(`不认的云端 T4：${p || '(空)'}`)
  }
  const probe = cloudProbeCached(p)
  if (probe?.online) return { profile: p, started: false, already: true, running: false, progress: bootProgress(p) }

  const prog = bootProgress(p)
  // done/failed 都没有 = 上一轮还在跑；再拉一个会把同一个 runtime 撞坏
  if (prog && !prog.done && !prog.failed) {
    return { profile: p, started: false, already: false, running: true, progress: prog }
  }

  if (!existsSync(BOOT)) throw new Error('找不到 kaggle-ensure.ps1')
  mkdirSync(wkDir(), { recursive: true })
  // 先把旧进度清掉，界面才不会读到上一轮残留的 done:true 就以为已经好了
  writeFileSync(bootFile(p), JSON.stringify({
    at: new Date().toISOString(), profile: p, steps: [], done: false, failed: false, stage: 'spawn',
  }, null, 2), 'utf8')

  const logPath = path.join(wkDir(), 't4-boot-' + p + '.log')
  // kaggle-ensure.ps1 是 PowerShell 脚本，必须用 powershell.exe 跑；-Profile 决定写 tunnels_<p>.json
  const kid = KERNELS[p] || KERNELS.kaggle;
  const child = spawn('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', BOOT,
    '-Slug', kid.slug, '-Profile', p, '-KernelDir', kid.dir,
  ], {
    cwd: CLOUD_DIR,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  child.unref()
  return { profile: p, started: true, already: false, running: true, pid: child.pid, logPath, progress: bootProgress(p) }
}

/**
 * 「停止」云端 T4。
 *
 * 这里刻意不真关云端服务：runtime 关了就得重新走 8-15 分钟的部署，
 * 用户点「停止」通常只是想让它别再占用本地代理端口。所以只做两件事：
 *   ① 删掉本地隧道记录（下次用时自动 ensure 重建）
 *   ② 如果部署进程在跑，标记失败让界面别再转圈
 */
export function stopCloudT4(profile) {
  const p = String(profile || '').toLowerCase()
  const killed = []
  for (const f of [`tunnels_${p}.json`, `tunnels_tts_${p}.json`]) {
    const full = path.join(CLOUD_DIR, f)
    try {
      if (existsSync(full)) {
        writeFileSync(full, JSON.stringify({ url: '', ts: 0, profile: p }), 'utf8')
        killed.push(f)
      }
    } catch { /* 权限之类的问题不影响主流程 */ }
  }
  return { killed, note: '只清了本地隧道记录；Kaggle kernel 空闲 15 分钟会自己退出（run.py 的自杀计时器），不用手动关。' }
}
