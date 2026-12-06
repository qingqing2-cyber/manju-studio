/**
 * 漫剧工坊 —— 剪辑合成（ffmpeg）
 *
 * 只做三件事，但要做到能用：
 *   1. concatClips  按镜头顺序拼接用户导入的视频，支持叠化转场
 *   2. muxAudio     把每镜的配音按各自起始时间贴到成片上
 *   3. probe        读时长/分辨率
 *
 * ffmpeg 检测顺序：配置 → MANJU_FFMPEG → 随包自带 → PATH → imageio-ffmpeg 兜底。
 *
 * 2026-12-06 审计（发布级）：原来「随包自带」这一环是假的 ——
 * CANDIDATE_FFMPEG 里只有一条开发机的 imageio-ffmpeg 路径（homedir()/.dsh/...），
 * 用户机上必然不存在；而 bin/ 里从来没放过 ffmpeg.exe。
 * 结果：装到别人电脑上，「设置」里又没有填 ffmpeg 的输入框，
 * 抽帧 / 配音转码 / 语音转写 / 图片规整 / 出片前处理全部报「找不到 ffmpeg」，
 * 而报错还让用户「到设置里填」—— 那扇门根本不存在。
 * 现在按 mcp/resolve.js 的既有范式补齐 resourcesPath 与 APP_ROOT 两条真实路径。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './store.js'

/** 应用根目录（core/ 往上一级）。打包后在 asar 里，只能用来找 asar 之外的东西。 */
const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

const FFMPEG_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

const CANDIDATE_FFMPEG = [
  // ① 随安装包带的：extraResources 把 bin/ 拷到 resources/bin/
  ...(process.resourcesPath ? [path.join(process.resourcesPath, 'bin', FFMPEG_NAME)] : []),
  // ② 开发态（直接 node main.js）与源码树：<仓库根>/bin/ffmpeg.exe
  path.join(APP_ROOT, 'bin', FFMPEG_NAME),
  // ③ 老开发机的 imageio-ffmpeg 兜底（保留，但排到真路径后面）
  path.join(
    os.homedir(),
    '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python',
    'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v7.1.exe',
  ),
]

let cachedFfmpeg = null

/**
 * 2026-12-06 审计：findFfmpeg() 把找到的路径缓存下来了，但「设置里换了 ffmpeg 路径」
 * 之后没人清这个缓存 —— 用户改完路径点「测试」，测的还是旧的那条，看起来像「改了没用」。
 * 所以配置一写入就调这里清一次。
 */
export function resetFfmpegCache() {
  cachedFfmpeg = null
}

/**
 * 给外部用的 ffmpeg 执行入口（project-flow 生成停顿静音需要）。
 * 内部 runCmd 没导出，这里包一层，避免为了一个静音把 runCmd 全暴露出去。
 */
export async function runFfmpeg(args, timeoutMs = 60000, onProgress) {
  const ff = await findFfmpeg()
  return runCmd(ff, args, timeoutMs, undefined, onProgress)
}

export async function findFfmpeg() {
  if (cachedFfmpeg) return cachedFfmpeg
  const cfg = loadConfig()
  const tries = [cfg.ffmpeg?.path, process.env.MANJU_FFMPEG, ...CANDIDATE_FFMPEG, 'ffmpeg'].filter(Boolean)

  for (const p of tries) {
    try {
      if (p !== 'ffmpeg') await fs.access(p)
      const r = await runCmd(p, ['-version'], 15000)
      if (r.code === 0 && r.stdout.includes('ffmpeg version')) {
        cachedFfmpeg = p
        return p
      }
    } catch {
      // 下一个
    }
  }
  // 2026-12-06 审计：原来只说「请到设置里填」，但设置页当时没有这个输入框，
  // 用户照做会找不到门。现在文案给出真实可点的位置，并说明还有哪些路可走。
  throw new Error(
    '找不到 ffmpeg（剪辑/转码/抽帧都要用它）。\n'
    + '请到「设置 → 通用 → ffmpeg 路径」里选中 ffmpeg.exe 再点「测试」；\n'
    + '或者把 ffmpeg.exe 放到软件目录下的 bin 文件夹里，重开软件即可。',
  )
}

/** 读时长（秒）。 */
export async function probe(file) {
  const ff = await findFfmpeg()
  const r = await runCmd(ff, ['-hide_banner', '-i', file, '-f', 'null', '-'], 60000)
  const text = r.stderr || ''
  const m = text.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/)
  const duration = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0

  const vm = text.match(/Video:.*?(\d{2,5})x(\d{2,5})/)
  const width = vm ? Number(vm[1]) : 0
  const height = vm ? Number(vm[2]) : 0

  const fm = text.match(/(\d+(?:\.\d+)?)\s*fps/)
  const fps = fm ? Number(fm[1]) : 0

  // 有没有音轨 —— 决定规整/拼接时要不要把音频带过去。
  const hasAudio = /Stream #\d+:\d+.*Audio:/.test(text)
  return { duration, width, height, fps, hasAudio }
}

/**
 * 拼接。clips = [{ path, duration }]，按顺序。
 * transition: 'none' | 'fade'，fade 用 xfade 叠化，transitionSeconds 默认 0.5。
 */
export async function concatClips({ clips, outPath, width, height, fps = 24, transition = 'none', transitionSeconds = 0.5, onProgress, signal }) {
  if (!clips?.length) throw new Error('没有可拼接的片段')
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })

  // 先统一规格：scale + pad 到目标尺寸，统一 fps / 像素格式 / 音轨
  const args = ['-y', '-hide_banner', '-loglevel', 'error']
  for (const c of clips) args.push('-i', c.path)

  const filters = []
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`

  // 每段是否带音轨 —— 只在全都带（或已由 keepAudioOrPadSilence 补齐）时才拼音频，
  // 否则 concat 会因为「有的有轨、有的没轨」直接失败。
  const audioClips = clips.filter((c) => c.hasAudio)
  const allHaveAudio = audioClips.length === clips.length

  if (transition === 'fade' && clips.length > 1) {
    // 每段先归一化，再 xfade 链式叠加
    for (let i = 0; i < clips.length; i++) {
      filters.push(`[${i}:v]${vf}[v${i}]`)
    }
    let acc = clips[0].duration
    let last = 'v0'
    for (let i = 1; i < clips.length; i++) {
      const offset = Math.max(0, acc - transitionSeconds)
      const label = `x${i}`
      filters.push(`[${last}][v${i}]xfade=transition=fade:duration=${transitionSeconds}:offset=${offset.toFixed(3)}[${label}]`)
      acc = offset + clips[i].duration
      last = label
    }
    // 叠化时音频没法用 xfade（那是视频滤镜），退而用 acrossfade 交叉淡入淡出，
    // 环境音才不会在转场处被掐断成一刀。
    let aLast = ''
    if (allHaveAudio) {
      for (let i = 0; i < clips.length; i++) {
        filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
      }
      aLast = 'a0'
      for (let i = 1; i < clips.length; i++) {
        const label = `ay${i}`
        filters.push(`[${aLast}][a${i}]acrossfade=d=${transitionSeconds}:c1=tri:c2=tri[${label}]`)
        aLast = label
      }
    }
    const maps = ['-map', `[${last}]`]
    if (aLast) maps.push('-map', `[${aLast}]`)
    args.push('-filter_complex', filters.join(';'), ...maps)
  } else {
    // 硬切：每段归一化后 concat（音频也一起接，环境音才不会在剪辑这一步丢掉）
    for (let i = 0; i < clips.length; i++) {
      filters.push(`[${i}:v]${vf}[v${i}]`)
      if (allHaveAudio) {
        filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
      }
    }
    const ins = clips.map((_, i) => `[v${i}]`).join('')
    if (allHaveAudio) {
      // concat 的输入必须是「一段视频、一段音频」交替：[v0][a0][v1][a1]…
      // 全视频在前（[v0][v1][a0][a1]）会被判非法：音频接到视频 pad 上会报 media type mismatch。
      const pairs = clips.map((_, i) => `[v${i}][a${i}]`).join('')
      filters.push(`${pairs}concat=n=${clips.length}:v=1:a=1[vout][aout]`)
      args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]')
    } else {
      filters.push(`${ins}concat=n=${clips.length}:v=1:a=0[vout]`)
      args.push('-filter_complex', filters.join(';'), '-map', '[vout]')
    }
  }

  args.push(
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  )
  if (allHaveAudio) args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000')
  else args.push('-an')
  args.push(outPath)

  const r = await runCmd(ff, args, 30 * 60 * 1000, signal, onProgress)
  if (r.code !== 0) throw new Error(`拼接失败：${(r.stderr || '').slice(-600)}`)
  return outPath
}

/**
 * 把配音贴到成片上。
 * segments = [{ path, start }]（start 为秒）
 * 可选 bgmPath + bgmVolume。
 */
export async function muxAudio({ videoPath, segments = [], outPath, bgmPath, bgmVolume = 0.18, envVolume = 0.8, fadeOut = true, onProgress, signal }) {
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })

  const { duration } = await probe(videoPath)
  if (!duration) throw new Error('读不到成片时长')

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoPath]
  const info = await probe(videoPath)
  const inputs = []
  for (const seg of segments) {
    if (!seg.path) continue
    args.push('-i', seg.path)
    inputs.push(seg)
  }
  let bgmIndex = -1
  if (bgmPath) {
    args.push('-stream_loop', '-1', '-i', bgmPath)
    bgmIndex = inputs.length + 1
  }

  const filters = []
  const mixLabels = []

  // 成片自带的音轨就是环境音/拟音 —— 保留它，压在配音下面，别整条扔掉。
  // 原来 -map 0:v 只取画面，环境音在混音这一步被无声抹掉，成片只剩人声。
  if (info.hasAudio) {
    filters.push(`[0:a]volume=${envVolume},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[env]`)
    mixLabels.push('[env]')
  }

  inputs.forEach((seg, i) => {
    const idx = i + 1
    const delay = Math.max(0, Math.round(seg.start * 1000))
    // 这一镜被压短时（排剪建议），配音也要跟着截，否则会拖到下一镜头上
    const trim = Number(seg.max) > 0 ? `atrim=0:${Number(seg.max).toFixed(3)},asetpts=PTS-STARTPTS,` : ''
    filters.push(`[${idx}:a]${trim}adelay=${delay}|${delay},volume=1.0[a${idx}]`)
    mixLabels.push(`[a${idx}]`)
  })

  if (bgmIndex > 0) {
    const fadeStart = Math.max(0, duration - 2)
    filters.push(
      `[${bgmIndex}:a]volume=${bgmVolume},atrim=0:${duration.toFixed(3)},asetpts=PTS-STARTPTS` +
      (fadeOut ? `,afade=t=out:st=${fadeStart.toFixed(3)}:d=2` : '') +
      `[bgm]`,
    )
    mixLabels.push('[bgm]')
  }

  if (!mixLabels.length) {
    // 没有配音也没有 BGM：直接复制视频
    args.push('-c', 'copy', outPath)
    const r = await runCmd(ff, args, 30 * 60 * 1000, signal, onProgress)
    if (r.code !== 0) throw new Error(`输出失败：${(r.stderr || '').slice(-600)}`)
    return outPath
  }

  if (mixLabels.length === 1) {
    filters.push(`${mixLabels[0]}apad=whole_dur=${duration.toFixed(3)}[aout]`)
  } else {
    filters.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:normalize=0,apad=whole_dur=${duration.toFixed(3)}[aout]`)
  }

  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '0:v', '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    '-shortest',
    '-movflags', '+faststart',
    outPath,
  )

  const r = await runCmd(ff, args, 30 * 60 * 1000, signal, onProgress)
  if (r.code !== 0) throw new Error(`混音失败：${(r.stderr || '').slice(-600)}`)
  return outPath
}

/**
 * 把字幕烧进画面。
 *
 * 走 ASS 而不是 SRT：SRT 不能设字体/描边/位置，中文字幕在浅底上会糊成一片。
 * ASS 能指定中文字体、描边、底部留白，出片才像样。
 *
 * @param {object} o
 * @param {Array<{start:number,end:number,text:string}>} o.cues 字幕条
 * @param {string} [o.srtPath] 顺带落一份 SRT（给剪映/别的软件用）
 */
export async function burnSubtitles({ videoPath, cues = [], outPath, srtPath, width = 1080, height = 1920, signal }) {
  if (!cues.length) throw new Error('没有字幕可烧')
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })

  const assPath = outPath.replace(/\.mp4$/, '.ass')
  await fs.writeFile(assPath, buildAss(cues, width, height), 'utf8')
  // 顺带留一份 SRT：有的软件只认 SRT
  if (srtPath) await fs.writeFile(srtPath, buildSrt(cues), 'utf8')

  // Windows 上 ass 滤镜的路径要转义：冒号和反斜杠在 filter 语法里有特殊含义
  const esc = assPath.replace(/\\/g, '/').replace(/:/g, '\\:')
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', videoPath,
    '-vf', `subtitles='${esc}'`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    '-c:a', 'copy',
    '-movflags', '+faststart',
    outPath,
  ]
  const r = await runCmd(ff, args, 30 * 60 * 1000, signal)
  if (r.code !== 0) throw new Error(`烧字幕失败：${(r.stderr || '').slice(-600)}`)
  return outPath
}

/** 秒 → ASS 时间 0:00:00.00 */
function assTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  return `${h}:${String(m).padStart(2, '0')}:${ss.toFixed(2).padStart(5, '0')}`
}

/** 秒 → SRT 时间 00:00:01,000 */
function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = Math.floor(s % 60)
  const ms = Math.round((s - Math.floor(s)) * 1000)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

function buildAss(cues, width, height) {
  // 字号跟着画面高度走：竖屏 1344 高用 46，横屏 1080 高也能读
  const fontSize = Math.round(Math.min(width, height) * (height >= width ? 0.052 : 0.05))
  const outline = Math.max(2, Math.round(fontSize * 0.08))
  const marginV = Math.round(height * 0.08)
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // 白字 + 黑描边，底部居中；不用阴影（阴影在压缩后容易出脏边）
    `Style: Def,Microsoft YaHei,${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,${outline},0,2,40,40,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n')
  const events = cues.map((c) => {
    // ASS 里换行要写 \N，逗号不用转义但花括号要注意
    const text = String(c.text || '').replace(/\r?\n/g, '\\N').replace(/{/g, '\\{')
    return `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Def,,0,0,0,,${text}`
  })
  return `${head}\n${events.join('\n')}\n`
}

function buildSrt(cues) {
  return cues.map((c, i) => {
    const text = String(c.text || '').trim()
    return `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${text}\n`
  }).join('\n')
}

/** 从视频抽一帧存成图片（用作分镜首帧的参考）。 */
export async function extractFrame({ videoPath, outPath, time = 0, signal }) {
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })
  const r = await runCmd(ff, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-ss', String(time), '-i', videoPath,
    '-frames:v', '1', '-q:v', '2',
    outPath,
  ], 60000, signal)
  if (r.code !== 0) throw new Error(`抽帧失败：${(r.stderr || '').slice(-400)}`)
  return outPath
}

// ---------------------------------------------------------------- helpers

/**
 * 图片规整：缩放/裁切到目标尺寸，顺手裁掉底部水印。
 *
 * 云端和桌面客户端回来的图尺寸各不相同（豆包 1600×2848、硅基 1024×1820…），
 * 直接拿去做首帧会让视频尺寸跟着乱。统一在这里收口。
 */
export async function normalizeImage({ buffer, outPath, width, height, cropBottom = 0, fit = 'cover' }) {
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(outPath), { recursive: true })
  const src = outPath.replace(/\.(\w+)$/, '.src.$1')
  await fs.writeFile(src, buffer)
  try {
    const steps = []
    if (cropBottom > 0) steps.push(`crop=iw:ih-${cropBottom}:0:0`)
    if (fit === 'cover') {
      steps.push(
        `scale=${width}:${height}:force_original_aspect_ratio=increase`,
        `crop=${width}:${height}`,
      )
    } else {
      steps.push(
        `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
      )
    }
    const r = await runCmd(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vf', steps.join(','), '-q:v', '2', outPath], 120000)
    if (r.code !== 0) throw new Error(`图片规整失败：${(r.stderr || '').slice(-300)}`)
    return outPath
  } finally {
    await fs.rm(src, { force: true }).catch(() => {})
  }
}

function runCmd(cmd, args, timeoutMs = 60000, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false

    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill('SIGKILL')
      reject(new Error(`ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)

    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => {
      stderr += d.toString()
      // ffmpeg 的进度在 stderr，形如 time=00:00:12.34
      const m = d.toString().match(/time=(\d+):(\d+):(\d+\.\d+)/)
      if (m && onProgress) {
        onProgress(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]))
      }
    })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * 裁掉底部 N 像素，输出成真 PNG。
 *
 * 用途：国内生图服务（硅基等）会在右下角烙「AI 生成」水印，API 参数关不掉，
 * 只能在拿到图之后自己切掉。顺手转成真 PNG —— 服务端有时给的是 webp 字节，
 * 却挂在 .png 文件名下，转一道能避免后面播放器/剪辑器认错格式。
 */
/**
 * 给展示图 / 多形态全身图用的「身份参考图」：紧裁到脸 + 去掉白底 + 对齐出图尺寸。
 *
 * 为什么是这三步（2026-11-12 实拍 A/B 得出的，不是猜的）：
 *
 *   ① **紧裁到脸** —— 参考图里脸占的像素越多，身份信息越强。整张头肩像里
 *      脸只占约 1/8，模型基本抓不住；裁到只剩头脸，五官才对得上。
 *   ② **去掉白底** —— 这条是根因。实测对照：
 *        · 带米白底(246,240,229)的参考图 → 出图整体泛白发光、西装变浅灰
 *        · 同一张图抠掉白底换深灰 → 发光消失、深藏青回来了
 *      结论：MOSS 编辑模式把**背景色也一起编码**进去了，白底等于给整张图加了层白光。
 *      这和提示词无关、和 image_strength 也无关（0.65 照样白）。
 *   ③ **对齐出图尺寸** —— 官方节点文档：「The references are used at the size
 *      they come in, scale them first」。参考图按送入像素尺寸参与编码，
 *      给横图去生竖图，模型只能重构图，脸就跑了。
 *
 * 2026-11-12 二次踩坑：键色原来是**写死的米白 0xf6f0e5**（按 CH257 调出来的）。
 * 换成「冷白底 + 浅色皮肤」的角色就出事 —— CH18 吕婉秋底白是 (244,242,236)，
 * 皮肤是 (249,230,218)，两者色距只有 0.087，而阈值是 0.10：
 * **皮肤被一起抠掉**，参考图上整张脸变成深灰底（看上去就是一张黑面具）。
 * 模型拿到黑脸参考认不出人 → 自己编一张更嫩的少女脸；黑底 + 亮边又被当成光源
 * → 整张图泛白发光。用户看到的就是「还是会发光，而且和全身图都不是一个人」。
 *
 * 现在：键色从**源图四角实测**，阈值收到 0.05（背景 ~0.03 仍被吃，皮肤 ~0.087 保得住）。
 * 万一某个角色皮肤比这还接近背景，抠完再验一次中心像素 ——
 * 中心变成铺底灰就说明脸被吃了，退回「不抠底」重出一张（至少脸还在）。
 *
 * @returns {Promise<string>} 产出的参考图绝对路径；失败返回空串（调用方退回原图）
 */
export async function buildFaceRef(src, dest, { width = 0, height = 0 } = {}) {
  const W = width || 768
  const H = height || 1344
  const tmpRgb = tmpPath('rgb')
  const tmpRgba = tmpPath('rgba')
  try {
    const ff = await findFfmpeg()
    const corner = await sampleCornerColor(ff, src)
    // ① 裁到脸 + 放大填满 → 原始 RGB（不过 colorkey，交给 JS 处理）
    await runCmd(
      ff,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vf', buildFaceRefFilter(W, H), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', tmpRgb],
      45000,
    )
    const rgb = await fs.readFile(tmpRgb)
    if (rgb.length !== W * H * 3) throw new Error('rawvideo 尺寸不符')
    // ② 从边缘泛洪抠背景 + 膨胀吃掉白边 → RGBA（背景铺深灰）
    const rgba = corner ? keyOutBorderBackground(rgb, W, H, corner) : rgbToOpaqueRgba(rgb, W, H)
    await fs.writeFile(tmpRgba, rgba)
    // ③ 写回 png
    await runCmd(
      ff,
      ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', tmpRgba, '-frames:v', '1', dest],
      45000,
    )
    await fs.access(dest)
    return dest
  } catch {
    return ''
  } finally {
    await fs.rm(tmpRgb, { force: true }).catch(() => {})
    await fs.rm(tmpRgba, { force: true }).catch(() => {})
  }
}

/** buildFaceRef 铺的深灰底色。 */
const FACE_REF_BG = [0x2f, 0x2f, 0x33]

/**
 * 背景判定容差（RGB 欧氏距离，0-441）。
 *
 * 实测两组数（2026-11-12）：
 *   · 背景/四角噪声：同一个白底上不同位置的色距大约 0~14
 *   · 浅肤色 → 背景：CH18 皮肤 (247,227,213) vs 底 (244,240,236) = 26.6
 * 取 20 —— 噪声吃得掉，浅皮肤保得住，两边都有余量。
 */
const BG_TOL = 20
/** 背景遮罩向人物方向膨胀的像素数：吃掉描边外那圈没被抠掉的白边。 */
const HALO_EAT = 2

function tmpPath(ext) {
  return path.join(os.tmpdir(), `manju-faceref-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`)
}

function rgbToOpaqueRgba(rgb, W, H) {
  const n = W * H
  const out = Buffer.allocUnsafe(n * 4)
  for (let i = 0; i < n; i++) {
    out[i * 4] = rgb[i * 3]
    out[i * 4 + 1] = rgb[i * 3 + 1]
    out[i * 4 + 2] = rgb[i * 3 + 2]
    out[i * 4 + 3] = 255
  }
  return out
}

/**
 * 把「与图像边缘连通的、颜色接近四角底色」的像素换成深灰底。
 *
 * 为什么不用 ffmpeg 的 colorkey（2026-11-12 踩坑）：
 *   colorkey 是**全局按色距**判断的，相似度调到能吃干净背景，就一定连
 *   浅肤色（色距 26 左右）一起吃掉。CH18 吕婉秋就是被抠成一张黑脸，
 *   模型认不出人 → 自己编少女脸；黑底又像光源 → 整张图发光。
 *   泛洪填充只吃「从边缘长进来」的背景，**脸被头发包住，永远长不进去**，
 *   这才是结构上的保证，不是调参运气。
 *
 * 膨胀 2px 是为了吃掉人物外轮廓那圈抗锯齿白边 —— 那圈白才是把图洗亮的东西。
 */
function keyOutBorderBackground(rgb, W, H, key) {
  const n = W * H
  const tol2 = BG_TOL * BG_TOL
  const nearBg = (i) => {
    const o = i * 3
    const dr = rgb[o] - key[0]
    const dg = rgb[o + 1] - key[1]
    const db = rgb[o + 2] - key[2]
    return dr * dr + dg * dg + db * db <= tol2
  }
  const bgMask = new Uint8Array(n)
  const stack = []
  for (let x = 0; x < W; x++) {
    stack.push(x)
    stack.push((H - 1) * W + x)
  }
  for (let y = 0; y < H; y++) {
    stack.push(y * W)
    stack.push(y * W + W - 1)
  }
  while (stack.length) {
    const i = stack.pop()
    if (bgMask[i]) continue
    if (!nearBg(i)) continue
    bgMask[i] = 1
    const x = i % W
    if (x > 0) stack.push(i - 1)
    if (x < W - 1) stack.push(i + 1)
    if (i >= W) stack.push(i - W)
    if (i + W < n) stack.push(i + W)
  }

  let count = 0
  for (let i = 0; i < n; i++) count += bgMask[i]
  // 兜底：真把半张图都判成背景了（立绘异常/裁剪偏了），
  // 宁可原样给出去（略亮），也不要交一张空壳参考图。
  if (count > n * 0.75) return rgbToOpaqueRgba(rgb, W, H)

  let grown = bgMask
  for (let k = 0; k < HALO_EAT; k++) {
    const next = Uint8Array.from(grown)
    for (let i = 0; i < n; i++) {
      if (grown[i]) continue
      const x = i % W
      if (
        (x > 0 && grown[i - 1]) ||
        (x < W - 1 && grown[i + 1]) ||
        (i >= W && grown[i - W]) ||
        (i + W < n && grown[i + W])
      ) {
        next[i] = 1
      }
    }
    grown = next
  }

  const out = Buffer.allocUnsafe(n * 4)
  for (let i = 0; i < n; i++) {
    const o4 = i * 4
    if (grown[i]) {
      out[o4] = FACE_REF_BG[0]
      out[o4 + 1] = FACE_REF_BG[1]
      out[o4 + 2] = FACE_REF_BG[2]
    } else {
      out[o4] = rgb[i * 3]
      out[o4 + 1] = rgb[i * 3 + 1]
      out[o4 + 2] = rgb[i * 3 + 2]
    }
    out[o4 + 3] = 255
  }
  return out
}

/** 取图像四角各 24×24 的平均色，再取中位 —— 某一角有水印/装饰也不会把底色调偏。 */
async function sampleCornerColor(ff, src) {
  const corners = ['crop=24:24:0:0', 'crop=24:24:iw-24:0', 'crop=24:24:0:ih-24', 'crop=24:24:iw-24:ih-24']
  const vals = []
  for (const c of corners) {
    const v = await sampleColorAt(ff, src, c)
    if (v) vals.push(v)
  }
  if (!vals.length) return null
  vals.sort((a, b) => a[0] + a[1] + a[2] - (b[0] + b[1] + b[2]))
  return vals[Math.floor(vals.length / 2)]
}

/**
 * 取图上某块区域的平均色。
 *
 * ffmpeg 的 stdout 在 runCmd 里是按字符串收的（二进制会被 UTF-8 解坏），
 * 所以走「写临时 ppm → 读 Buffer」这条路。
 * PPM(P6) 结构是 "P6\n<w> <h>\n255\n" + RGB，取 255 标记后的 3 字节。
 */
async function sampleColorAt(ff, src, cropExpr) {
  const tmp = tmpPath('ppm')
  try {
    await runCmd(
      ff,
      ['-hide_banner', '-loglevel', 'error', '-i', src, '-vf', `${cropExpr},scale=1:1`, '-frames:v', '1', '-f', 'image2', '-c:v', 'ppm', tmp],
      15000,
    )
    const buf = await fs.readFile(tmp)
    const i = buf.indexOf(Buffer.from('255\n'))
    if (i < 0 || i + 7 > buf.length) return null
    return [buf[i + 4], buf[i + 5], buf[i + 6]]
  } catch {
    return null
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
}

/**
 * 拼「裁到脸 + 放大填满」的 ffmpeg filter（不含抠图，抠图在 JS 里做）。
 *
 * 顺序很重要（第一版写反了，脸缩在左上角一小块里）：
 *   1) 裁到头部：横向中间 40%、纵向上方 24%（正面立绘的脸就在这个框里）
 *   2) 放大填满目标尺寸 —— 脸要占满画布，身份信息才强
 *      （官方节点文档：「The references are used at the size they come in,
 *        scale them first」——参考图按送入尺寸参与编码，尺寸不一致脸就跑了）
 */
function buildFaceRefFilter(width = 0, height = 0) {
  const W = width || 768
  const H = height || 1344
  const crop = 'crop=iw*0.40:ih*0.24:(iw-iw*0.40)/2:ih*0.015'
  return `${crop},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`
}


/**
 * （保留）头肩像裁切。现在展示图改走 buildFaceRef（紧裁 + 去白底），
 * 这个函数留给"只想换景别、不想动身份"的场合。
 */
export async function cropHeadShot(src, dest, { width = 0, height = 0 } = {}) {
  if (!src) return ''
  try {
    const crop = 'crop=iw*0.62:ih*0.50:(iw-iw*0.62)/2:0'
    const filter = width && height
      ? `${crop},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
      : crop
    await runFfmpeg(['-y', '-i', src, '-vf', filter, '-frames:v', '1', dest], 30000)
    await fs.access(dest)
    return dest
  } catch {
    return ''
  }
}

/**
 * 量一张图的亮度分布（只看暗部水位 YLOW 和均值 YAVG）。
 * 用 ffmpeg 的 signalstats，比自己在 JS 里解 PNG 稳，也不吃内存。
 */
export async function measureLuma(file) {
  const ff = await findFfmpeg()
  const args = [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-i', file,
    '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YLOW:file=-,metadata=print:key=lavfi.signalstats.YAVG:file=-',
    '-f', 'null', '-',
  ]
  try {
    const { stdout, stderr } = await runCmd(ff, args, 20000)
    const text = String(stdout || '') + String(stderr || '')
    const ylow = Number((/YLOW=(\d+)/.exec(text) || [])[1])
    const yavg = Number((/YAVG=([\d.]+)/.exec(text) || [])[1])
    if (!Number.isFinite(ylow) || !Number.isFinite(yavg)) return null
    return { ylow, yavg }
  } catch {
    return null
  }
}

/**
 * 立绘「去漂白」—— 把被 MOSS 编辑模式提亮的整身立绘拉回正常曝光。
 *
 * 为什么需要（2026-11-12 实测，不是猜的）：
 *   多形态角色的整身立绘会喂一张「默认形态」的脸参考图。只要**吃了参考图**，
 *   MOSS 就走编辑模式，出来的图整体偏亮、暗部抬到 150 上下（正常立绘是 120 上下），
 *   看着就是「皮肤在发光 / 整个人透光」。
 *
 *   单变量对照（CH303，768x1344，每图约 170s，脚本 scripts/poc-form-ab.mjs）：
 *     · 不吃参考图            → YAVG 201.6 / YLOW 103  ← 干净
 *     · 吃参考图（默认强度）   → YAVG 212.1 / YLOW 153  ← 漂白
 *     · 参考图压暗 25 级       → YAVG 211.3 / YLOW 150  ← 没用
 *     · image_strength 0.95    → YAVG 212.1 / YLOW 150  ← 没用
 *     · image_strength 0.70    → YAVG 212.6 / YLOW 157  ← 没用
 *     · image_strength 0.50    → YAVG 213.9 / YLOW 156  ← 没用
 *   结论：漂白不是参考图的**颜色**带来的，也不是强度带来的，只要进了编辑模式就有。
 *   所以不跟模型较劲，出图后按**默认形态那张的暗部水位**做一次温和回拉。
 *
 * 只动中低亮度段（暗部按缺口下压、亮部几乎不动、纯白保持纯白），
 * 颜色/线条/构图一个字都不改 —— 它只修曝光，不修画。
 *
 * @param {string} file 要修的图（原地覆盖）
 * @param {{targetPath?: string}} opts targetPath = 对照图（默认形态那张），用它的 YLOW 当目标
 * @returns {Promise<{applied: boolean, ylow?: number, targetLow?: number, adjusted?: number}>}
 */
export async function unbleachPortrait(file, { targetPath = '', targetLow: wantLow = 0 } = {}) {
  try {
    const src = await measureLuma(file)
    if (!src) return { applied: false }
    // 目标暗部水位：优先照对照图（同一部剧、同一个风格下的正常立绘）
    let targetLow = 125
    // 显式给了就用它：分镜的正常暗部在 40~80，跟立绘的 125 不是一回事
    if (Number(wantLow) > 0) {
      targetLow = Math.max(40, Math.min(200, Number(wantLow)))
    } else if (targetPath) {
      const t = await measureLuma(targetPath)
      if (t) targetLow = Math.max(95, Math.min(148, t.ylow))
    }
    const deficit = Math.round(src.ylow - targetLow)
    // 缺口小于 8 视为正常（同一条链路上下浮动就有几个点，不该每张都动）
    if (deficit < 8) return { applied: false, ylow: src.ylow, targetLow }

    const d = Math.min(deficit, 45)
    const x1 = src.ylow / 255
    const y1 = (src.ylow - d) / 255
    // 亮部只跟随走七成，纯白仍是纯白：不会把高光压灰、也不会出脏边
    const y80 = 0.8 - (d / 255) * 0.7
    // 皮肤基本落在 0.90~0.96 这一段，只压中低亮度压不到它，所以再加一个点，
    // 让它跟着走四成（多了会发脏、会把人脸压灰）
    const y93 = 0.93 - (d / 255) * 0.45
    const curve = `curves=all='0/0 ${x1.toFixed(4)}/${y1.toFixed(4)} 0.8/${y80.toFixed(4)} 0.93/${y93.toFixed(4)} 1/1'`

    const ext = (path.extname(file) || '.png').slice(1).toLowerCase()
    const tmp = path.join(path.dirname(file), `.tone-${path.basename(file)}`)
    const codec = ext === 'jpg' || ext === 'jpeg' ? ['-c:v', 'mjpeg', '-q:v', '2'] : ['-c:v', 'png']
    await runFfmpeg(['-y', '-i', file, '-vf', curve, '-frames:v', '1', ...codec, tmp], 30000)
    await fs.rename(tmp, file)
    return { applied: true, ylow: src.ylow, targetLow, adjusted: d }
  } catch {
    return { applied: false }
  }
}


/**
 * 读图片宽高。只认 PNG / JPEG / WebP 的头部，纯 JS 解析 ——
 * 不依赖 ffprobe（本机 ffmpeg 旁边不一定有它，缺了会让方向判断全部失效）。
 * @returns {Promise<{w:number,h:number}|null>}
 */
async function imageDims(file) {
  try {
    const fd = await fs.open(file, 'r')
    const head = Buffer.alloc(64 * 1024)
    let n = 0
    try { n = (await fd.read(head, 0, head.length, 0)).bytesRead } finally { await fd.close() }
    const b = head.subarray(0, n)
    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR(宽高各 4 字节大端，偏移 16/20)
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
    }
    // JPEG: 扫 SOFn 段
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let p = 2
      while (p + 9 < b.length) {
        if (b[p] !== 0xff) { p++; continue }
        const m = b[p + 1]
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue }
        const len = b.readUInt16BE(p + 2)
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { w: b.readUInt16BE(p + 7), h: b.readUInt16BE(p + 5) }
        }
        p += 2 + len
      }
      return null
    }
    // WebP: RIFF....WEBP + VP8X/VP8 /VP8L
    if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
      const kind = b.toString('latin1', 12, 16)
      if (kind === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) }
      if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L') {
        const bits = b.readUInt32LE(21)
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 }
      }
      return null
    }
    return null
  } catch {
    return null
  }
}/**
 * 判断一张图是不是「躺着」的（横构图被塞进竖画布 / 竖构图被塞进横画布）。
 *
 * 为什么要做这件事（2026-11-23 实测，不是猜的）：
 *   豆包一次会回 2~4 张候选，其中一部分是把横向构图硬塞进竖画布 —— 天空跑到了
 *   画面右侧、马路从右往左铺。人眼一眼看出躺着，但代码盲取 files[0] 就正好
 *   拿到躺的那张（C01-S01 第一版就是这么废掉的）。
 *
 * 判据：天空通常在画面上方。用 ffmpeg 把图缩成 64x64 读原始像素，
 * 量四边「亮且低饱和」的像素比例，最高的一边就是「上」。
 *   upright 不用动 / rot270 逆时针 90 / rot90 顺时针 90 / rot180 翻转
 *
 * @returns {Promise<'upright'|'rot270'|'rot90'|'rot180'|'unknown'>}
 */
export async function detectOrientation(file) {
  try {
    const ff = await findFfmpeg()
    // runCmd 把 stdout 当文本累加（d.toString()），rawvideo 的二进制会被破坏，
    // 所以先落到临时文件再读回来。
    const tmpRaw = file + '.orient.rgb'
    const r = await runCmd(
      ff,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=64:64', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', tmpRaw],
      20000,
    )
    let buf = null
    try { buf = await fs.readFile(tmpRaw) } catch { buf = null }
    await fs.rm(tmpRaw, { force: true }).catch(() => {})
    if (r.code !== 0 || !buf || buf.length < 64 * 64 * 3) return 'unknown'
    const N = 64
    const at = (x, y) => {
      const o = (y * N + x) * 3
      return [buf[o], buf[o + 1], buf[o + 2]]
    }
    const isSky = (px) => {
      const mx = Math.max(px[0], px[1], px[2]) / 255
      const mn = Math.min(px[0], px[1], px[2]) / 255
      const sat = mx > 0 ? (mx - mn) / mx : 0
      return mx > 0.72 && sat < 0.28
    }
    const band = (pick) => {
      let sky = 0
      let n = 0
      for (let i = 0; i < N; i++) {
        for (let k = 0; k < 8; k++) {
          const xy = pick(i, k)
          if (isSky(at(xy[0], xy[1]))) sky++
          n++
        }
      }
      return n ? sky / n : 0
    }
    const top = band((i, k) => [i, k])
    const bottom = band((i, k) => [i, N - 1 - k])
    const left = band((i, k) => [k, i])
    const right = band((i, k) => [N - 1 - k, i])
    // 2026-11-23 修（第二次）：**横图优先按宽高判，别让天空法抢答**。
    // 豆包有时直接给横图（2848x1600）——内容在横图里必然是正立的，
    // 顺时针转 90° 就是正立的竖图，根本不需要看天空。
    // 室内镜（C01-S05 冰柜前的人群）右侧有大片门口亮光，天空法会把它
    // 当成天空判成 rot270，结果转反、人全躺下 —— 就是这么错的。
    const dimsEarly = await imageDims(file)
    if (dimsEarly && dimsEarly.w > dimsEarly.h) return 'rot90'

    const max = Math.max(top, bottom, left, right)
    // 天空不明显（室内、夜景、全暗）就别动，宁可留一张躺的也不把正的转歪
    // 2026-11-23 修（第三次）：竖图误转的根因是「室内门口亮光」被当成天空。
    // 把竖图触发旋转的门槛从 0.25 提到 0.55 —— 只有侧边天空非常强（真·躺图，如 S01 r=0.95）才转；
    // 室内竖图（S05 r=0.43，其实是正的）就判 unknown 不动，避免把正的转歪。
    if (max < 0.55) return 'unknown'
    const margin = 0.12
    // 2026-11-23 修：豆包两种躺法要往相反方向转 ——
    //   竖画布(1600x2848)里塞横构图 → 天空在右，要逆时针(transpose=2)
    //   直接给横图(2848x1600)      → 天空在右，要顺时针(transpose=1)
    // 只按天空位置判会把这第二种转反（C01-S05 就是这么倒过来的）。
    if (top === max && top - Math.max(bottom, left, right) >= margin) return 'upright'
    if (right === max && right - Math.max(top, bottom, left) >= margin) return 'rot270'
    if (left === max && left - Math.max(top, bottom, right) >= margin) return 'rot90'
    if (bottom === max && bottom - Math.max(top, left, right) >= margin) return 'rot180'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 把躺着的图转正（原地覆盖）。detectOrientation 说不转就直接返回。
 * @returns {Promise<{applied:boolean, from:string}>}
 */
export async function fixOrientation(file) {
  const dir = await detectOrientation(file)
  const filter = dir === 'rot270' ? 'transpose=2'
    : dir === 'rot90' ? 'transpose=1'
      : dir === 'rot180' ? 'transpose=1,transpose=1'
        : ''
  if (!filter) return { applied: false, from: dir }
  try {
    const ff = await findFfmpeg()
    const tmp = file + '.rot.png'
    const r = await runCmd(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-vf', filter, '-frames:v', '1', tmp], 30000)
    if (r.code !== 0) return { applied: false, from: dir }
    await fs.rename(tmp, file)
    return { applied: true, from: dir }
  } catch {
    return { applied: false, from: dir }
  }
}

export async function cropBottomTo(src, dest, pixels) {
  if (!pixels || pixels <= 0) return dest
  const ff = await findFfmpeg()
  // 源和目标是同一个文件时（比如服务端直接给了 .png），ffmpeg 会拒绝原地覆盖，
  // 先写临时文件再换回来。
  const same = path.resolve(src) === path.resolve(dest)
  const out = same ? `${dest}.tmp.png` : dest
  const r = await runCmd(
    ff,
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vf', `crop=iw:ih-${pixels}:0:0`, '-c:v', 'png', out],
    60000,
  )
  if (r.code !== 0) throw new Error(`裁水印失败：${(r.stderr || '').slice(-300)}`)
  if (same) await fs.rename(out, dest)
  return dest
}

/**
 * 把生成的视频规整成「目标画幅 + 24fps + 精确时长」。
 *
 * 为什么要这一步：
 *   - 硅基回的是 736×1248 / 16fps，和 9:16 分镜图（768×1344）比例并不一致，进剪映会有黑边
 *   - 硅基只出 5 秒，镜头可能是 4 秒或 6 秒，直接拼会越拼越偏
 *
 * 策略：先按比例缩放（**裁掉两端而不是补黑边**），统一 fps 与像素格式；
 * 时长不够就「补最后一帧」，多了就裁尾。音轨一律丢弃（配音走音频卡）。
 *
 * @param {object} o
 * @param {number} [o.cropBottom] 先裁掉底部 N 像素（智谱/硅基的视频水印在右下角）
 * @param {'auto'|'cover'|'pad'} [o.fit] auto=比例接近就用 pad，差得多才 cover
 */
export async function normalizeVideo({ src, dest, width, height, fps = 24, seconds, cropBottom = 0, fit = 'auto', sourceIn = 0, stripAudio = false }) {
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(dest), { recursive: true })

  const info = await probe(src)
  // 排剪可能要从镜中间开始取（sourceIn），能用的长度要扣掉前面那段
  const from = Math.max(0, Number(sourceIn) || 0)
  const cur = Math.max(0, (Number(info.duration) || 0) - from)
  const want = Number(seconds) > 0 ? Number(seconds) : 0

  // 源尺寸（裁掉底部之后的有效画面）
  const srcW = Number(info.width) || width
  const srcH = Math.max(1, (Number(info.height) || height) - cropBottom)
  const srcRatio = srcW / srcH
  const dstRatio = width / height

  // auto：两边比例差在 2% 以内就补边（保住构图），差得多才裁切
  let useFit = fit
  if (fit === 'auto') useFit = Math.abs(srcRatio - dstRatio) / dstRatio < 0.02 ? 'pad' : 'cover'

  const steps = []
  // 先把水印所在的底部切掉（在缩放之前切，避免缩放把水印一起放大）
  if (cropBottom > 0) steps.push(`crop=iw:ih-${cropBottom}:0:0`)
  if (useFit === 'cover') {
    steps.push(
      `scale=${width}:${height}:force_original_aspect_ratio=increase`,
      `crop=${width}:${height}`,
    )
  } else {
    steps.push(
      `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    )
  }
  steps.push('setsar=1', `fps=${fps}`, 'format=yuv420p')

  const vf = steps.join(',')

  const args = ['-y', '-hide_banner', '-loglevel', 'error']
  // -ss 放在 -i 前面是「快速定位」，比解码到指定位置快得多
  if (from > 0) args.push('-ss', from.toFixed(3))
  args.push('-i', src)

  if (want > 0 && cur + 0.05 < want) {
    // 不够长：把最后一帧冻住补到目标时长
    const pad = Math.max(0.05, want - cur)
    args.push('-vf', `tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)},${vf}`)
  } else {
    args.push('-vf', vf)
  }

  if (want > 0) args.push('-t', want.toFixed(3))
  // 有音轨就把音轨原样带过去（-c:a copy），别默认丢掉 —— 各家视频模型现在
  // 大多自带环境音/拟音，一路 -an 删掉，最后成片就只剩干巴巴的配音了。
  // stripAudio：这一镜已经有 TTS 配音，就不要片子自带的那条音轨了 ——
  // 否则视频模型自带的人声会和配音叠在一起，同一句念两遍。
  if (info.hasAudio && !stripAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000')
    // 画面被截短时，音轨也要跟着截，否则音画会错位
    if (want > 0) args.push('-af', 'apad', '-shortest')
  } else {
    args.push('-an')
  }
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', dest)

  const r = await runCmd(ff, args, 300000)
  if (r.code !== 0) throw new Error(`规整视频失败：${(r.stderr || '').slice(-300)}`)
  return dest
}

/**
 * 把同一个镜头里的多段配音按顺序接成一条。
 *
 * 卡牌流里「一镜一条音频」，但一镜可能有 2-3 句不同角色的台词，
 * 所以是分别合成再首尾相接，不是叠在一起 —— 叠起来会变成两个人同时说话。
 */
export async function concatAudio(files, dest) {
  const list = (files || []).filter(Boolean)
  if (!list.length) throw new Error('没有可拼接的音频')
  const ff = await findFfmpeg()
  await fs.mkdir(path.dirname(dest), { recursive: true })
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'manju-audio-'))
  const listFile = path.join(dir, 'list.txt')
  // concat 解复用器要求路径用单引号包起来，且内部单引号要转义。
  const body = list.map((f) => `file '${f.replace(/'/g, "'\''")}'`).join('\n')
  await fs.writeFile(listFile, body, 'utf8')
  const run = (extra) => runCmd(
    ff,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, ...extra, dest],
    180000,
  )
  // 先原样拷贝（快、无损）。但各家通道产出的原始格式并不一样：
  // edge / OpenAI 回 mp3，GPT-SoVITS / CosyVoice2 / IndexTTS2 回的是 wav 字节，
  // 而逐句临时文件统一叫 .mp3 —— 把 wav 帧往 mp3 容器里 copy 会报
  // "Exactly one MP3 audio stream is required"。这时统一重编码成 mp3，
  // 语音重编码那点损失可以忽略，换来的是克隆类通道配音能真出片。
  let r = await run(['-c', 'copy'])
  if (r.code !== 0) r = await run(['-vn', '-c:a', 'libmp3lame', '-b:a', '192k'])
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  if (r.code !== 0) throw new Error(`拼接配音失败：${(r.stderr || '').slice(-300)}`)
  return dest
}

/**
 * 每镜在成片里的起始秒数。
 *
 * 纯算术，不碰 ffmpeg —— 但它属于「时间线」这件事，所以放在这里，
 * 不要为了它单独留一个模块。
 */
export function computeStarts(shots) {
  let t = 0
  return (shots || []).map((s) => {
    const start = t
    t += Number(s.duration) || 0
    return { shotId: s.id, start, duration: Number(s.duration) || 0 }
  })
}
