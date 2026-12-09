/**
 * H3 本地视频通道（h3-ncnn-vulkan）。
 *
 * nihui 用腾讯 ncnn 框架把 MiniMax-H3（128GB 视频模型）做成单文件可执行：
 *   - 免 CUDA / Python / PyTorch / FFmpeg，NVIDIA + AMD + Intel 走 Vulkan 即跑
 *   - 权重流式加载 + 分块推理，3GB 显存就能出片（低分辨率短视频）
 *   - 支持文生视频(T2VA) / 首尾帧(FL2VA) / 图视频参考(Ref2VA)
 *
 * 本模块只走 FL2VA（首帧图 → 视频），跟 AI短剧「先出首帧再出视频」的流程对齐。
 * 产出是带立体声的 .webm/.mkv，用 ffmpeg 转成无声 mp4 交给上层（video.js 统一处理）。
 *
 * 命令行实测：
 *   h3-ncnn-vulkan -t fl2va -p "提示词" -i 首帧.png -o out.webm
 *                   -s 704,1280 -f 120 -m models/h3 --vram-budget 0 --ram-budget 0
 *   -s 输出尺寸必须是 32 的倍数；-f 帧数(24fps)；-m 模型目录(默认 models/h3)
 *   0 = 自动内存预算（按当前可用显存/内存）
 */
import { join, dirname, basename } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync, statSync, realpathSync } from 'node:fs'

import { hasNcnnFiles, resolve as resolveLocal } from './local-paths.js'
import { findFfmpeg } from './assemble.js'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function runCmd(cmd, args, timeoutMs = 300000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* */ } }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: String(e) }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }) })
  })
}

/** 配置：exe 路径、模型目录、内存预算，统一从 local-paths 解析。 */
function conf(p = {}) {
  // exe 路径：优先用 provider 里填的 exePath；填的是目录就补 exe 文件名；
  // 没填就从 local-paths 的 home（安装目录，由设置页「本地服务」填/扫描）推导。
  // 不写死任何绝对路径 —— 路径一律走设置页，用户改了立刻生效。
  const rawExe = String(p.exePath || resolveLocal('h3-ncnn', 'home') || '').trim()
  let exe = rawExe
  if (rawExe && !/\.exe$/i.test(rawExe) && isDirSafe(rawExe)) {
    exe = join(rawExe, 'h3-ncnn-vulkan.exe')
  }
  return {
    exe,
    modelsDir: String(p.modelsDir || resolveLocal('h3-ncnn', 'models')),
    vramBudget: Number(p.vramBudget || 0),
    ramBudget: Number(p.ramBudget || 0),
    width: Number(p.width || 704),
    height: Number(p.height || 1280),
    fps: Number(p.fps || 24),
  }
}

function isDirSafe(p) {
  try { return existsSync(p) && statSync(p).isDirectory() } catch { return false }
}

/** 路径是否纯 ASCII（Windows 下中文路径会让视频 exe 崩溃）。 */
function isWinAscii(p) {
  return /^[\x00-\x7F]*$/.test(String(p))
}

/**
 * 给含非 ASCII 的真实目录建一个 ASCII junction 别名，返回别名路径。
 * E:\h3vid\j1、j2… 依次编号；已存在的 junction 直接复用（真实目录一致时）。
 */
function ensureAsciiJunction(realDir) {
  const root = 'E:\\h3vid'
  try { mkdirSync(root, { recursive: true }) } catch { /* */ }
  for (let i = 0; i < 26; i++) {
    const alias = join(root, 'j' + i)
    try {
      if (existsSync(alias)) {
        // 已有别名：指向同一个真实目录就直接复用
        const real = fsRealpathSafe(alias)
        if (real && real.toLowerCase() === String(realDir).toLowerCase()) return alias
        continue
      }
      spawnSyncSafe('cmd.exe', ['/c', 'mklink', '/J', alias, String(realDir)])
      if (existsSync(alias)) return alias
    } catch { /* */ }
  }
  return String(realDir) // 26 个都用尽了就原样返回（让它撞错误信息）
}

function fsRealpathSafe(p) {
  try { return realpathSync(p) } catch { return null }
}

function spawnSyncSafe(cmd, args) {
  try { spawnSync(cmd, args, { windowsHide: true, timeout: 10000 }) } catch { /* */ }
}

/** 尺寸取 32 的最近倍数（h3 硬要求）。 */
function round32(n) {
  const v = Math.round(Number(n) / 32) * 32
  return Math.max(32, v)
}

/**
 * 跑一次 FL2VA 出片。
 * @param {{prompt,imageFile,outPath,duration,width,height,signal,onProgress}} opts
 * @returns {Promise<{path,seconds,frames,size}>}
 */
export async function generateH3Video(p, opts) {
  const { prompt, imageFile, outPath, duration, width, height, signal, onProgress } = opts
  const c = conf(p)
  if (!c.exe) {
    throw new Error('还没设置 H3 的安装目录。去「设置 → 本地服务 → H3」选一下装了 h3-ncnn-vulkan.exe 的那个文件夹。')
  }
  if (!existsSync(c.exe)) {
    throw new Error(`H3 可执行文件不存在：${c.exe}。去「设置 → 本地服务 → H3」填安装目录（含 h3-ncnn-vulkan.exe）`)
  }
  const modelDir0 = c.modelsDir
  if (!modelDir0 || !existsSync(join(modelDir0))) {
    throw new Error(`H3 模型目录不存在：${modelDir0 || '(空)'}。先下载 h3 权重（约 128GB），再在「设置 → 本地服务 → H3」填模型目录`)
  }
  // 视频 exe 对非 ASCII 路径会 0xC0000005 崩溃（实测 E:\AI模型\... 传进去变乱码）。
  // 模型目录含非 ASCII 时，在 E:\h3vid 下建 junction 别名，用别名路径喂 exe。
  let modelDir = modelDir0
  if (isWinAscii(modelDir0) === false) {
    modelDir = ensureAsciiJunction(modelDir0)
  }
  const imageFile0 = imageFile
  const imageSafe = isWinAscii(imageFile0) === false ? ensureAsciiJunction(dirname(imageFile0)) : dirname(imageFile0)
  const imageArg = imageSafe === dirname(imageFile0) ? imageFile : join(imageSafe, basename(imageFile0))

  const w = round32(width || c.width)
  const h = round32(height || c.height)
  const frames = Math.max(1, Math.round((Number(duration) || 5) * c.fps))

  const rawOut = outPath + '.webm'
  mkdirSync(dirname(outPath), { recursive: true })

  const args = [
    '-t', 'fl2va',
    '-p', String(prompt),
    '-i', imageArg,
    '-o', rawOut,
    '-s', `${w},${h}`,
    '-f', String(frames),
    '-m', modelDir,
    '--vram-budget', String(c.vramBudget),
    '--ram-budget', String(c.ramBudget),
    '--rough-mode', String(p.roughMode || 0),
    '--kv-cache-mib', String(p.kvCacheMib || 6144),
  ]
  onProgress?.({ stage: `H3 出片（${w}×${h}，${frames}帧）`, pct: 15 })
  const r = await new Promise((resolve, reject) => {
    const child = spawn(c.exe, args, { windowsHide: true })
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* */ } reject(new Error('H3 出片超时（120 分钟）')) }, 120 * 60 * 1000)
    child.stderr.on('data', (d) => {
      stderr += d
      const line = String(d).trim().split('\n').pop()
      if (line) onProgress?.({ stage: line.replace(/\\[.*?\\]\s*/g, '').slice(0, 80), pct: 60 })
    })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`H3 出片失败（exit ${code}）：${stderr.slice(-300)}`))
      } else {
        resolve()
      }
    })
    signal?.addEventListener('abort', () => { try { child.kill() } catch { /* */ } reject(new Error('已取消')) }, { once: true })
  })
  void r

  if (!existsSync(rawOut)) {
    throw new Error(`H3 没生成视频文件：${rawOut}`)
  }

  // webm/mkv → 无声 mp4（AI短剧 统一用 mp4）
  const ff = await findFfmpeg().catch(() => null)
  if (!ff) {
    // 没 ffmpeg 就直接把 webm 当输出（尽量不卡）
    copyFileSync(rawOut, outPath)
    return { path: outPath, seconds: Number(duration) || 5, frames, size: 0 }
  }
  onProgress?.({ stage: '转码 mp4', pct: 80 })
  const conv = await runCmd(ff, ['-y', '-i', rawOut, '-c:v', 'copy', '-an', outPath], 300000)
  if (conv.code !== 0 || !existsSync(outPath)) {
    copyFileSync(rawOut, outPath) // 兜底：直接搬 webm
  }
  const seconds = (frames / c.fps)
  return { path: outPath, seconds, frames, size: 0 }
}

/** 探活：exe 在不在、模型权重在不在。 */
export async function testH3Ncnn(p) {
  const c = conf(p)
  const problems = []
  if (!existsSync(c.exe)) problems.push(`找不到可执行文件：${c.exe}`)
  if (!c.modelsDir || !existsSync(join(c.modelsDir, '..', 'h3')) && !existsSync(c.modelsDir)) {
    // 模型目录判据：目录里存在 .ncnn.param 或 .bin 权重
    problems.push(`模型目录缺权重：${c.modelsDir || '(空)'}`)
  } else if (c.modelsDir) {
    let hasWeight = false
    try {
      const fs = await import('node:fs')
      hasWeight = hasNcnnFiles(c.modelsDir)
    } catch { /* */ }
    if (!hasWeight) problems.push(`模型目录里没有 .ncnn 权重：${c.modelsDir}`)
  }
  return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '就绪（exe + 权重都在）' }
}
