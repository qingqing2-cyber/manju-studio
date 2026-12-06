/**
 * 语音转录 —— 把音轨读成带时间戳的文字。
 *
 * 为什么需要它：
 *   1. 字幕对轨。现在 film.renderChapter 是「整镜一镜一条字幕」，
 *      台词什么时候开始说、说了多久，全靠猜。有转录就能按真实发音时间切字幕。
 *   2. 文本剪辑。有逐字时间戳，才谈得上「改字即改片」、「去口癖」。
 *
 * 走 faster-whisper（CPU / int8），不占显卡 —— 这台机的 8G 显存要留给出图和出视频，
 * 转录这种「慢一点没关系」的活不该去抢。
 *
 * 三个必须记住的事实（都是实测踩出来的）：
 *   1. faster-whisper 的模型目录里要有 4 个文件：model.bin / config.json /
 *      tokenizer.json / **vocabulary.txt**（不是 .json）。少一个就报
 *      「Cannot load the vocabulary from the model directory」。
 *   2. faster-whisper 1.2.x 与 av 19 不兼容（`open() got an unexpected keyword
 *      argument 'metadata_errors'`），必须 av 14.x。
 *   3. EAC 那边把模型写死在校验目录里（models--Systran--faster-whisper-tiny），
 *      这里不跟它共用命名 —— 我们只认配置里的 modelPath。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { loadConfig, APP_ROOT } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import { findFfmpeg, probe } from './assemble.js'

/**
 * 模型目录：设置 → 开发者 → 本地服务 → 语音转录 里填，或自动扫描。
 * 默认不写死 —— 以前那串 D:/hf-cache/hub/models--Systran--.../snapshots/<hash>
 * 在别人机器上不存在，而且 hash 一升级就失效。
 */

/** 模型目录里必须存在的文件（vocabulary 是 .txt，不是 .json）。 */
const REQUIRED_FILES = ['model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt']

/** 本机装 faster-whisper 的解释器候选。 */
function pythonCandidates() {
  const cfg = loadConfig()
  return [
    cfg.transcribe?.pythonPath,
    process.env.MANJU_TRANSCRIBE_PYTHON,
    // 工程内专用 venv（装 av==14.2.0 + faster-whisper）
    // 用 APP_ROOT 而不是 process.cwd()：打包后 cwd 是快捷方式的工作目录，不是程序目录。
    path.join(APP_ROOT, '.venv-transcribe', 'Scripts', 'python.exe'),
    // PATH 上的 python（EAC 走的也是它）
    'python',
  ].filter(Boolean)
}

let cachedPython = null

/** 找一个真能 import faster_whisper 的解释器。找不到就歇着，别硬跑。 */
export async function findTranscribePython() {
  if (cachedPython) return cachedPython
  for (const p of pythonCandidates()) {
    const ok = await new Promise((resolve) => {
      const child = spawn(p, ['-c', 'import faster_whisper, av; print("ok")'], {
        windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (d) => { out += d })
      child.on('error', () => resolve(false))
      child.on('close', (code) => resolve(code === 0 && out.includes('ok')))
    })
    if (ok) { cachedPython = p; return p }
  }
  throw new Error('没找到能跑 faster-whisper 的 python。装着它的是工程里的 .venv-transcribe，或者 PATH 上的 python —— 两个都跑不起来就要重装一下。')
}

/** 模型目录里文件齐不齐。 */
export async function checkModelDir(dir) {
  const missing = []
  for (const f of REQUIRED_FILES) {
    if (!existsSync(path.join(dir, f))) missing.push(f)
  }
  return { ok: missing.length === 0, missing, dir }
}

/** 转录通道的真实状态（给设置页显示，也给「能不能用」的判断）。 */
export async function transcribeStatus() {
  const cfg = loadConfig()
  const modelDir = resolveLocal('transcribe', 'model')
  let python = ''
  let pyError = ''
  try { python = await findTranscribePython() } catch (e) { pyError = e.message }
  const m = await checkModelDir(modelDir)
  return {
    ok: Boolean(python) && m.ok,
    python,
    pythonError: pyError,
    modelDir,
    modelMissing: m.missing,
  }
}

/** 把 worker 脚本写成临时文件跑：比 -c 拼一长串引号稳当得多。 */
const WORKER = `
import argparse, json, sys
from faster_whisper import WhisperModel

ap = argparse.ArgumentParser()
ap.add_argument('--model', required=True)
ap.add_argument('--audio', required=True)
ap.add_argument('--language', default='')
ap.add_argument('--threads', type=int, default=4)
a = ap.parse_args()

m = WhisperModel(a.model, device='cpu', compute_type='int8',
                 cpu_threads=a.threads, num_workers=1, local_files_only=True)
segs, info = m.transcribe(a.audio, language=(a.language or None), beam_size=5,
                          word_timestamps=True, vad_filter=True)
out = []
for s in segs:
    words = [{'w': w.word, 's': round(w.start, 3), 'e': round(w.end, 3)} for w in (s.words or [])]
    out.append({'start': round(s.start, 3), 'end': round(s.end, 3),
                'text': s.text.strip(), 'words': words})
print(json.dumps({'segments': out, 'language': info.language,
                  'duration': round(info.duration, 3)}, ensure_ascii=False))
`

/**
 * 跑一次转录。
 *
 * @param {string} audioPath 本地音频/视频文件（ffmpeg 能解的都能喂）
 * @returns {{segments,language,duration,srt,modelDir}}
 */
export async function transcribe(audioPath, { language = 'zh', signal, timeoutMs = 20 * 60 * 1000 } = {}) {
  if (!existsSync(audioPath)) throw new Error(`文件不在了：${audioPath}`)
  const cfg = loadConfig()
  const modelDir = resolveLocal('transcribe', 'model')
  const m = await checkModelDir(modelDir)
  if (!m.ok) throw new Error(`模型目录缺文件：${m.missing.join('、')}（目录 ${modelDir}）`)

  const python = await findTranscribePython()

  // 先把音频转成 16k 单声道 wav：whisper 内部也是这么干的，
  // 提前做能少让 python 那边再解一遍容器，还能吃掉视频里的音轨。
  const ff = await findFfmpeg()
  const media = await probe(audioPath)
  if (!media.hasAudio) throw new Error('这个文件没有音轨，转不出文字')

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'manju-asr-'))
  // 失败 / 取消 / 超时也要清：tmpDir 里是整段 16k wav + asr.py，几十分钟的音频上百 MB
  try {
    const wav = path.join(tmpDir, 'in.wav')
    await new Promise((resolve, reject) => {
      const child = spawn(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', audioPath,
        '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', wav], { windowsHide: true })
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`抽音轨失败（ffmpeg 退出码 ${code}）`))))
    })

    const script = path.join(tmpDir, 'asr.py')
    await fs.writeFile(script, WORKER, 'utf8')

    // CPU 线程数按实际核心给，别写死 —— 这台机是 10 核 16 线程。
    const threads = Math.max(2, Math.min(8, os.cpus().length - 2))

    const result = await new Promise((resolve, reject) => {
      const child = spawn(python, ['-X', 'utf8', script, '--model', modelDir,
        '--audio', wav, '--language', language, '--threads', String(threads)],
      { windowsHide: true, env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } })
      let out = ''
      let err = ''
      const timer = setTimeout(() => { try { child.kill() } catch { /* 已经退出 */ } reject(new Error('转录超时')) }, timeoutMs)
      const onAbort = () => { clearTimeout(timer); try { child.kill() } catch { /* 已经退出 */ } reject(new Error('已取消')) }
      signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.on('error', reject)
      child.on('close', (code) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (code !== 0) return reject(new Error(`转录进程退出码 ${code}：${err.slice(-400)}`))
        // 模型有时会往 stdout 打进度条，从最后一个 { 开始截
        const start = out.indexOf('{')
        try { resolve(JSON.parse(out.slice(start))) } catch {
          reject(new Error(`转录结果解析失败：${out.slice(0, 300)}`))
        }
      })
    })

  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }

  return {
    ...result,
    srt: toSrt(result.segments),
    modelDir,
    threads,
  }
}

/** 分段转 SRT 文本。 */
export function toSrt(segments) {
  const stamp = (t) => {
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const s = (t % 60).toFixed(3).padStart(6, '0')
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.replace('.', ',')}`
  }
  return (segments || []).map((seg, i) =>
    `${i + 1}\n${stamp(seg.start)} --> ${stamp(seg.end)}\n${seg.text}\n`).join('\n')
}

/**
 * 把一镜的转录结果贴到台词卡上：给每条台词一个真实起止时间。
 *
 * 为什么按顺序贴而不是按字面匹配：配音文件是**我们自己的 TTS 念台词**生成的，
 * 和台词卡上的文字本来就该一致；但 ASR 一定会有错字（专名、语气词）。
 * 拿字面去匹配会把「沈月」认成「神月」就对不上。按顺序贴才是稳的。
 *
 * @returns {{lines:Array<{text,start,end,transcript}>, unmatched:string[]}}
 */
export function alignToLines(lines, segments) {
  const said = (segments || []).filter((s) => String(s.text || '').trim())
  const src = (lines || []).filter((l) => String(l.text || '').trim())
  const out = src.map((l, i) => ({
    ...l,
    start: said[i] ? said[i].start : null,
    end: said[i] ? said[i].end : null,
    transcript: said[i] ? said[i].text : '',
  }))
  // 段数比台词多出来的那些，说明 ASR 把一句切成了几段，或者多念了什么 —— 报出来给人看
  const unmatched = said.slice(src.length).map((s) => s.text)
  return { lines: out, unmatched, spokenCount: said.length }
}
