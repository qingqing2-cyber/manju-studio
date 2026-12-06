/**
 * 提升画质 —— RIFE 补帧 + Real-ESRGAN 超分（本地跑）。
 *
 * 为什么放本地：这两个模型都很小（合计 20 MB 量级），4060 Ti 上一条 5 秒的
 * 镜头约 3 分钟，不花额度、不用等云端排队，画面也不外传。
 *
 * 外部脚本 <root>/enhance.py 由 venv 里的 python 跑：
 *   python enhance.py --in a.mp4 --out b.mp4 --target 1080x1920 --model v3
 * 它按行吐 JSON 进度（{"stage":"rife","done":1,"total":59}），这里逐行读出来，
 * 转成界面认的那种进度（stage / done / total / message）。
 *
 * 实测（480×832 / 30fps / 4.83s / 145 帧）：
 *   1080×1920 / 60fps → 180 秒 / 4.2 MB
 *   2160×3840 / 60fps → 186 秒 / 14.8 MB
 * 超分的计算量只跟**输入**尺寸有关，不跟目标尺寸有关 —— 所以 4K 和 1080P
 * 耗时几乎一样，只是文件大 3.5 倍。界面上的档位提示照这个写。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { loadConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'

// 安装位置：设置 → 开发者 → 本地服务 → 超分 HQV 里填，或者点右上角「自动扫描」。
//
// 这里原来写死了 F:/E:/D:/AI模型/HQV 三个候选（因为本机换过盘），那是
// 「用一台机器的运气换另一台机器的静默失效」——别人装完只会看到「脚本不在」，
// 完全看不出是路径问题。现在只认用户填的 + 扫描结果。
function pickRoot(configured) {
  const c = String(configured || '').trim()
  if (c) return c.replace(/[\\/]+$/, '')
  return String(resolveLocal('enhance', 'home') || '').replace(/[\\/]+$/, '')
}

/** 当前配置（缺项一律回落到出厂值，不让界面炸）。 */
export function enhanceConf() {
  const cfg = loadConfig()
  const e = cfg.enhance ?? {}
  const root = pickRoot(e.root)
  const python = String(e.python || '').trim() || path.join(root, 'venv', 'Scripts', 'python.exe')
  return {
    root,
    python,
    script: path.join(root, String(e.script || 'enhance.py')),
    model: String(e.model || 'v3'),
    target: String(e.target || '1080x1920'),
    multi: Number(e.multi) > 1 ? Number(e.multi) : 2,
  }
}

/** 缺什么（空数组 = 能用）。只查文件，不启动任何进程。 */
export function enhanceProblems() {
  const c = enhanceConf()
  const miss = []
  if (!existsSync(c.python)) miss.push(`python 不在：${c.python}`)
  if (!existsSync(c.script)) miss.push(`脚本不在：${c.script}`)
  if (!existsSync(path.join(c.root, 'weights', 'rife425', 'train_log'))) miss.push(`RIFE 4.25 权重不在：${path.join(c.root, 'weights', 'rife425', 'train_log')}`)
  return miss
}

/** 输出画幅三档（界面上的下拉框）。 */
export const ENHANCE_TARGETS = [
  { id: '1080x1920', label: '1080P（1080×1920）', note: '约 3 分钟/5 秒镜' },
  { id: '1440x2560', label: '2K（1440×2560）', note: '约 3 分钟，文件更大' },
  { id: '2160x3840', label: '4K（2160×3840）', note: '耗时与 1080P 几乎一样，只是文件大 3.5 倍' },
]

/** 超分模型两档。 */
export const ENHANCE_MODELS = [
  { id: 'v3', label: 'v3（快，动漫通用）' },
  { id: '6b', label: '6B（细节更多，慢约 3 倍）' },
]

/**
 * 跑一条。src / dest 都是绝对路径。
 * @returns {{path:string, bytes:number}}
 */
export async function enhanceVideo({ src, dest, target = '', model = '', multi, onProgress, signal } = {}) {
  const c = enhanceConf()
  const miss = enhanceProblems()
  if (miss.length) throw new Error(`补帧超分还不能用：${miss.join('；')}`)
  if (!src || !existsSync(src)) throw new Error(`源视频不在了：${src || '(空)'}`)
  const dir = path.dirname(dest)
  await fs.mkdir(dir, { recursive: true })

  const size = String(target || c.target)
  const mdl = String(model || c.model)
  const args = [c.script, '--in', src, '--out', dest, '--target', size, '--model', mdl]
  const m = Number(multi)
  if (m > 1) args.push('--multi', String(Math.round(m)))

  onProgress?.({ stage: 'start', message: `提升画质：${path.basename(src)} → ${size}` })

  const r = await runPython(c.python, args, { onProgress, signal, cwd: c.root })
  if (r.code !== 0) {
    const tail = String(r.stderr || '').trim() || String(r.stdout || '').trim()
    throw new Error(`补帧超分失败：${tail.slice(-600) || `退出码 ${r.code}`}`)
  }  const info = await fs.stat(dest).catch(() => null)
  if (!info?.size) throw new Error('补帧超分跑完了，但没生成文件')
  onProgress?.({ stage: 'done', done: 1, total: 1, bytes: info.size, message: `完成：${(info.size / 1048576).toFixed(1)} MB` })
  return { path: dest, bytes: info.size }
}

/** 起 python，把 stdout 里的 JSON 行当进度读。 */
function runPython(python, args, { onProgress, signal, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(python, args, {
        cwd: cwd || undefined,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      })
    } catch (e) {
      reject(new Error(`跑不起 python：${e.message}`))
      return
    }
    let out = ''
    let err = ''
    let buf = ''
    let settled = false
    const onAbort = () => {
      try { child.kill() } catch { /* 已经退了 */ }
      // 用户点了取消：立刻抛 AbortError，别等子进程慢慢退出来再说
      if (settled) return
      settled = true
      signal.removeEventListener?.('abort', onAbort)
      reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener?.('abort', onAbort, { once: true })
    }

    child.stdout?.on('data', (d) => {
      const t = d.toString('utf8')
      out += t
      buf += t
      // 进度行可能被切成两半，先攒到换行再解析
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() || ''
      for (const line of lines) {
        const s = line.trim()
        if (!s.startsWith('{')) continue
        try {
          onProgress?.({ ...JSON.parse(s) })
        } catch {
          // 不是 JSON 的那行是脚本的普通日志，忽略
        }
      }
    })
    child.stderr?.on('data', (d) => { err += d.toString('utf8') })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      reject(new Error(`跑不起 python（${python}）：${e.message}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener?.('abort', onAbort)
      resolve({ code, stdout: out, stderr: err })
    })
  })
}
