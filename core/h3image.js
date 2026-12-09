/**
 * H3 图片通道（h3image-ncnn-vulkan）。
 *
 * nihui 用 ncnn 把 MiniMax-H3-Image 做成单文件可执行：文生图 + 多参考图像编辑，
 * 免 CUDA / Python / PyTorch，NVIDIA/AMD/Intel 走 Vulkan 即跑，权重流式加载。
 * 3GB 显存能出 1024/2048 分辨率（见 README 预算表）。
 *
 * 命令行实测：
 *   h3image-ncnn-vulkan -p "提示词" -o out.jpg -s 1024,1024 -r 42 -m models/h3image
 *   -s 分辨率（编辑模式=输入尺寸）；-i 参考图（可重复 1-10，编辑用）；-l 步数(默认6)
 *   --vram-budget / --ram-budget 0 = 自动（按当前可用显存/内存）
 *
 * 路径一律走 local-paths（设置页「本地服务」），不写死绝对路径。
 */
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'

import { hasNcnnFiles, resolve as resolveLocal } from './local-paths.js'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 配置：exe 路径、模型目录、内存预算，统一从 local-paths 解析。 */
function conf(p = {}) {
  const rawExe = String(p.exePath || resolveLocal('h3image', 'home') || '').trim()
  let exe = rawExe
  if (rawExe && !/\.exe$/i.test(rawExe) && isDirSafe(rawExe)) {
    exe = join(rawExe, 'h3image-ncnn-vulkan.exe')
  }
  return {
    exe,
    modelsDir: String(p.modelsDir || resolveLocal('h3image', 'models')),
    // 4060 Ti 8GB 实测最优档；provider 里填 0 才走自动
    vramBudget: Number(p.vramBudget != null && p.vramBudget !== '' ? p.vramBudget : 4500),
    ramBudget: Number(p.ramBudget != null && p.ramBudget !== '' ? p.ramBudget : 8000),
    width: Number(p.width || 1024),
    height: Number(p.height || 1024),
    seed: Number(p.seed || 0),
    steps: Number(p.steps || 6),
    roughMode: p.roughMode != null ? Number(p.roughMode) : 1,
  }
}

function isDirSafe(p) {
  try { return existsSync(p) && statSync(p).isDirectory() } catch { return false }
}

/**
 * 出图。返回 { buffer, ext, meta }，跟 image.js 其它通道一致。
 * @param {{prompt,width,height,seed,refImages,initImage,signal,onProgress}} opts
 */
export async function generateH3Image(p, opts) {
  const { prompt, width, height, seed, refImages, initImage, signal, onProgress } = opts
  const c = conf(p)
  if (!existsSync(c.exe)) {
    throw new Error(`H3 图片可执行文件不存在：${c.exe || '(空)'}。去「设置 → 本地服务 → H3图片」填安装目录（含 h3image-ncnn-vulkan.exe）`)
  }
  const modelDir = c.modelsDir
  if (!modelDir || !existsSync(join(modelDir))) {
    throw new Error(`H3 图片模型目录不存在：${modelDir || '(空)'}。先下载 h3image 权重（约 93GB），再在「设置 → 本地服务 → H3图片」填模型目录`)
  }

  const w = Math.max(64, Math.round(Number(width) || c.width))
  const h = Math.max(64, Math.round(Number(height) || c.height))
  // h3image exe 要写文件，用一个临时路径；出图后读成 buffer 交给上层落盘。
  // 兜底用 os.tmpdir() 而不是 process.cwd()：打包后 cwd 可能是只读目录（Program Files）。
  const outPath = opts.outPath || join(resolveLocal('h3image', 'home') || os.tmpdir(), '.h3image-tmp', `${Date.now()}.jpg`)
  mkdirSync(dirname(outPath), { recursive: true })

  const args = [
    '-p', String(prompt),
    '-o', outPath,
    '-s', `${w},${h}`,
    '-m', modelDir,
    '-l', String(c.steps),
    '--vram-budget', String(c.vramBudget),
    '--ram-budget', String(c.ramBudget),
    // 4060 Ti 8GB 实测最优档（b107）：--vram-budget 4500 --ram-budget 8000 --rough-mode 1
    '--rough-mode', String(c.roughMode != null ? c.roughMode : 1),
  ]
  if (Number(seed) > 0) args.push('-r', String(seed))
  // 参考图（编辑模式）：initImage 优先，其次 refImages
  const refs = []
  if (initImage) refs.push(initImage)
  if (Array.isArray(refImages)) refs.push(...refImages.filter(Boolean))
  for (const r of refs.slice(0, 10)) args.push('-i', r)

  onProgress?.({ stage: `H3 出图（${w}×${h}，${refs.length} 张参考）`, pct: 15 })
  await new Promise((resolve, reject) => {
    const child = spawn(c.exe, args, { windowsHide: true })
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* */ } reject(new Error('H3 出图超时（60 分钟）')) }, 60 * 60 * 1000)
    child.stderr.on('data', (d) => {
      stderr += d
      const line = String(d).trim().split('\n').pop()
      if (line) onProgress?.({ stage: line.replace(/\\[.*?\\]\s*/g, '').slice(0, 80), pct: 60 })
    })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`H3 出图失败（exit ${code}）：${stderr.slice(-300)}`))
      else resolve()
    })
    signal?.addEventListener('abort', () => { try { child.kill() } catch { /* */ } reject(new Error('已取消')) }, { once: true })
  })

  if (!existsSync(outPath)) {
    throw new Error(`H3 没生成图片文件：${outPath}`)
  }
  const buffer = readFileSync(outPath)
  const ext = outPath.split('.').pop().toLowerCase()
  return { buffer, ext, meta: { width: w, height: h, seed, steps: c.steps, size: buffer.length } }
}

/** 探活：exe 在不在、模型权重在不在。 */
export async function testH3Image(p) {
  const c = conf(p)
  const problems = []
  if (!existsSync(c.exe)) problems.push(`找不到可执行文件：${c.exe || '(空)'}`)
  if (c.modelsDir) {
    let hasWeight = false
    try {
      const fs = await import('node:fs')
      hasWeight = hasNcnnFiles(c.modelsDir)
    } catch { /* */ }
    if (!hasWeight) problems.push(`模型目录里没有 .ncnn 权重：${c.modelsDir}`)
  } else {
    problems.push('模型目录未配置（去「设置 → 本地服务 → H3图片」填）')
  }
  return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '就绪（exe + 权重都在）' }
}
