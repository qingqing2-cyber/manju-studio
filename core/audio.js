/**
 * 许愿台 —— 配乐与音效（AnyAudio 引擎）
 *
 * 引擎来自 DSH 的 dsh-any-audio 插件，整份 `src/` 已搬到 vendor/anyaudio/src
 * （85 个文件，1.2MB）。搬而不是依赖 node_modules：插件会随 DSH 升级被替换，
 * 而配乐是出片流程里的一环，不能因为别人升级就断。
 *
 * 引擎里那批模块是纯计算的（score 解析 → 事件表 → spessasynth 合成 → 立体声
 * 浮点块 → WAV），只依赖 node:* 和三个 npm 包（spessasynth_core / node-edge-tts /
 * https-proxy-agent），已经装进本项目。**它不认识许愿台的项目结构**，所以这个
 * 文件做两件事：把项目目录递进去，把结果写回项目的 sounds/ 下。
 *
 * 三条刻意的取舍：
 *
 * 1) **不提供「一键生成整片配乐」**。引擎要的是音符级乐谱（每个音符的秒数、
 *    音高、力度），这不是模型能瞎编的东西 —— 编出来的调子比没有更糟。
 *    所以对外只给「按乐谱渲染」，乐谱从哪来（人写 / 模型按模板填）交给调用方。
 *
 * 2) **音效优先用现成素材库，没有才合成**。合成音效（风、雨、脚步）能听出
 *    「电子味」，而短剧里一个开门声不对，观众立刻出戏。所以 search 先查库。
 *
 * 3) **默认音源从用户已有的 ~/.dsh/anyaudio/fonts 里找**，找不到就报清楚
 *    「装一个 SoundFont」而不是静默出一段静音。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { projectPath, APP_ROOT } from './store.js'
import { compileScore } from '../vendor/anyaudio/src/audio/score.js'
import { loadSoundBank, renderCompiled, listPresets } from '../vendor/anyaudio/src/audio/synth.js'
import { encodeWav } from '../vendor/anyaudio/src/audio/wav.js'
import { SFX_TYPES, synthesizeSfx } from '../vendor/anyaudio/src/audio/sfx.js'
import { listFonts, userFontDir } from '../vendor/anyaudio/src/audio/fonts.js'

/** 出的音频落在项目的 sounds/ 下，跟 images/videos/audios 平级分开。 */
export const SOUND_DIRNAME = 'sounds'

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true })
  return p
}

export function soundDir(projectId) {
  return ensureDir(path.join(projectPath(projectId), SOUND_DIRNAME))
}

function stampName(prefix, ext = '.wav') {
  const d = new Date()
  const p = (x) => String(x).padStart(2, '0')
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${ext}`
}

function safeName(raw, fallback) {
  const s = String(raw || '').trim()
  if (!s) return fallback
  // 只留安全字符：文件名会进 URL（manju://）与 ffmpeg 参数，中文留着没问题，
  // 但斜杠、冒号、问号在 Windows 上是非法字符或参数分隔符。
  return s.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || fallback
}

/** 音源列表：本机已装的 SoundFont。 */
export async function fonts() {
  const list = await listFonts().catch(() => [])
  return {
    dir: userFontDir(),
    items: (list || []).map((f) => ({
      name: f.name || path.basename(f.path || ''),
      path: f.path || '',
      bytes: f.bytes || f.size || 0,
      recommended: Boolean(f.recommended),
    })),
  }
}

/** 解析要用的音源：显式给的 > 环境变量 > 第一个已装 > 报错。 */
async function resolveBank(rawPath) {
  if (rawPath) {
    if (!fs.existsSync(rawPath)) throw new Error(`音源文件不在了：${rawPath}`)
    return { path: rawPath, bank: await loadSoundBank(rawPath) }
  }
  const env = process.env.ANYAUDIO_FONT
  if (env && fs.existsSync(env)) return { path: env, bank: await loadSoundBank(env) }
  const list = await listFonts().catch(() => [])
  const hit = (list || []).find((f) => f.path)
  if (!hit) {
    throw new Error(
      `没找到可用的 SoundFont。放一个 .sf2 到 ${userFontDir()}（GeneralUser GS 就够用），或者传 font 参数指定路径。`,
    )
  }
  return { path: hit.path, bank: await loadSoundBank(hit.path) }
}

/**
 * 按乐谱渲染一段音乐。
 *
 * score 的格式就是引擎的乐谱格式（tracks[].notes 是 [起始秒, 时长, 音高, 力度]），
 * 这里原样透传 —— 不在中间加一层「许愿台风格的乐谱」，那种翻译层最后一定
 * 两边语义对不齐，而且吞掉引擎自己算的平衡与归一化。
 */
export async function renderMusic({ projectId, score, name = 'music', font = '', peakDb = -3, durationSec } = {}) {
  if (!projectId) throw new Error('没给项目 id —— 配乐要落在某个项目的 sounds/ 下')
  if (!score || typeof score !== 'object') throw new Error('没给乐谱。至少要 { tracks: [{ instrument, notes: [[秒, 时长, 音高, 力度], …] }] }')

  const compiled = compileScore(score)
  const { path: bankPath, bank } = await resolveBank(font)
  const rendered = await renderCompiled(compiled, {
    soundBank: bank,
    sampleRate: compiled.sampleRate || 48000,
    peakDb,
    durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
  })

  const wav = encodeWav({ sampleRate: rendered.sampleRate, channels: rendered.channels, bitDepth: 16 })
  const file = path.join(soundDir(projectId), safeName(name, 'music') + '.wav')
  fs.writeFileSync(file, wav)

  return {
    file,
    bank: bankPath,
    seconds: rendered.durationSec,
    frames: rendered.frames,
    peakDb: rendered.peakDb,
    warnings: compiled.warnings || [],
    tracks: (compiled.tracks || []).map((t) => ({ name: t.name, notes: t.notes?.length || 0, endSec: t.endSec })),
  }
}

/** 音效合成器知道的类型。 */
export function sfxTypes() {
  return SFX_TYPES.slice()
}

/** 合成一个音效（风、雨、脚步、门…）。 */
export async function renderSfx({ projectId, type, seconds = 2, name = '', seed = 1, gainDb = 0 } = {}) {
  if (!projectId) throw new Error('没给项目 id')
  const t = String(type || '').trim()
  if (!t) throw new Error(`没给音效类型。可用的有：${SFX_TYPES.join('、')}`)
  if (!SFX_TYPES.includes(t)) {
    throw new Error(`没有「${t}」这种合成音效。可用的有：${SFX_TYPES.join('、')}`)
  }
  const dur = Math.max(0.05, Math.min(120, Number(seconds) || 2))
  // synthesizeSfx 直接返回 [左, 右] 两个 Float32Array（不是 { channels }）——
  // 引擎这一层的返回值形状不统一，别照直觉猜，看实现。
  const stereo = synthesizeSfx({ type: t, durationSec: dur, sampleRate: 48000, seed: Number(seed) || 1 })
  // 增益直接乘到样本上：这里只出一个文件，没有「以后在混音里再调」的机会 ——
  // 那件事由引擎的 clip bay 层负责，本项目暂时不用它。
  const gain = Math.pow(10, (Number(gainDb) || 0) / 20)
  const channels = stereo.map((ch) => {
    const out = new Float32Array(ch.length)
    for (let i = 0; i < ch.length; i += 1) out[i] = Math.max(-1, Math.min(1, ch[i] * gain))
    return out
  })
  const wav = encodeWav({ sampleRate: 48000, channels, bitDepth: 16 })
  const file = path.join(soundDir(projectId), safeName(name || t, 'sfx') + '.wav')
  fs.writeFileSync(file, wav)
  return { file, type: t, seconds: dur, sampleRate: 48000 }
}

/** 项目里已有的音频（给界面上「用什么」）。 */
export function listSounds(projectId) {
  const dir = path.join(projectPath(projectId), SOUND_DIRNAME)
  if (!fs.existsSync(dir)) return { dir, items: [] }
  const items = fs
    .readdirSync(dir)
    .filter((f) => /\.(wav|mp3|m4a|ogg|flac)$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f)
      const st = fs.statSync(full)
      return { name: f, file: full, bytes: st.size, mtime: st.mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)
  return { dir, items }
}

/** 音源里的乐器名（模型写乐谱时要知道能点什么）。 */
export async function instruments({ font = '', query = '', limit = 120 } = {}) {
  const { path: bankPath, bank } = await resolveBank(font)
  return { bank: bankPath, items: listPresets(bank, { query, limit }) }
}

/** 默认音源路径（没装就返回空串，不抛）。 */
export async function defaultFont() {
  const list = await listFonts().catch(() => [])
  return (list || [])[0]?.path || ''
}

/** 本机 AnyAudio 引擎版本信息（界面上显示一行「引擎就绪」）。 */
export function engineInfo() {
  return {
    // 用 APP_ROOT（= 本文件所在目录的上一级），不能用 process.cwd()：
    // 打包成 exe 后 cwd 是快捷方式的工作目录，不是程序目录，vendor/ 会找不到。
    root: path.join(APP_ROOT, 'vendor', 'anyaudio', 'src', 'audio'),
    fontsDir: userFontDir(),
    home: path.join(os.homedir(), '.dsh', 'anyaudio'),
    types: SFX_TYPES.length,
  }
}
