/**
 * Skill 的「通用 / 专用」归属。
 *
 * 为什么要有这个东西：
 * 2026-12-01 的模式隔离是**按目录**分的 —— skills/ 给短剧、skills-novel/ 给小说，
 * 两边硬隔离。隔离本身是对的（小说模式读到「怎么拆分镜」就会把小说往剧本上带），
 * 但它把两类完全不同的东西用同一把锁锁住了：
 *   · 写小说的 skill（story-*、tomato-novelist）—— 确实只该在小说侧出现；
 *   · 纯工具 skill（ffmpeg、ffmpeg 剪辑、game-qa、doubao-canvas、cli-anything）——
 *     跟写不写小说毫无关系，两个模式都该能用，却被目录位置决定了生死。
 *
 * 所以现在的模型是三层：
 *   common  通用 —— 两个模式都看得见；
 *   drama   专用（短剧）—— 只在短剧模式；
 *   novel   专用（小说）—— 只在小说模式。
 * 用户在设页面把卡片拖到哪一栏，就是哪一栏；没拖过就用这里写的出厂判断。
 *
 * 为什么键是目录名而不是 frontmatter 的 name：
 * 跟 skill-switch.json 同一个理由 —— 目录名在文件系统里唯一，name 是作者写的、会重名会改。
 *
 * 为什么同名目录只能有一个归属：
 * skills/ 和 skills-novel/ 里出现过同名目录（比如 story-short-generator 两边都有）。
 * 若按「模式:目录」存，界面会出现两张同名卡片、各自有归属，用户会以为拖错了。
 * 折中是：归属按目录名全局唯一，而「实际读哪一份文件」仍然按模式优先（skills.js 决定）。
 * 也就是——标签是「这个 skill 两栏都该出现」，不是「哪一份文件」。
 *
 * 存储：<数据根>/skill-scope.json
 *   { "ffmpeg-skill": "common", "tomato-novelist": "novel" }
 * 只记用户明确改过的。文件不存在 = 全按出厂判断，这是正常状态，不是错误。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from '../store.js'

const FILE_NAME = 'skill-scope.json'

export const SCOPES = ['common', 'drama', 'novel']
export const SCOPE_LABELS = { common: '通用', drama: '短剧专用', novel: '小说专用' }

function file(root) {
  return path.join(root, FILE_NAME)
}

/** 读全表。坏文件按空表处理 —— 归属丢了不该让整个 Skill 页打不开。 */
function readAll() {
  let root = ''
  try {
    root = dataRoot()
    const j = JSON.parse(fs.readFileSync(file(root), 'utf8'))
    const out = {}
    for (const [k, v] of Object.entries(j || {})) {
      if (typeof k !== 'string' || !k.trim()) continue
      if (SCOPES.includes(v)) out[k.trim()] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeAll(all) {
  const root = dataRoot()
  fs.mkdirSync(root, { recursive: true })
  const tmp = `${file(root)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
  fs.renameSync(tmp, file(root))
}

/** 用户明确设过的归属（没有就是 undefined）。 */
export function scopeOf(dir) {
  const key = String(dir || '').trim()
  if (!key) return undefined
  return readAll()[key]
}

/** 设置归属。scope 传 null / '' 表示「恢复出厂判断」。 */
export function setScope(dir, scope) {
  const key = String(dir || '').trim()
  if (!key) throw new Error('要给一个 skill 目录名')
  if (scope === null || scope === undefined || scope === '') {
    const all = readAll()
    delete all[key]
    writeAll(all)
    return { dir: key, scope: factoryDefault(key) || null, explicit: false }
  }
  if (!SCOPES.includes(scope)) throw new Error(`归属只能是 ${SCOPES.join(' / ')}`)
  const all = readAll()
  all[key] = scope
  writeAll(all)
  return { dir: key, scope, explicit: true }
}

/** 全表（给界面一次拿齐，省得每个 skill 各读一遍文件）。 */
export function allScopes() {
  return readAll()
}

// ── 出厂判断 ────────────────────────────────────────────────────────────
//
// 判据只有一条：**换一个模式，这个 skill 还有没有意义？**
//   有 → 通用；没有（它服务的是某一类作品的写法/流程）→ 那一类专用。

/** 通用：与「写小说还是做短剧」无关的工具与方法。先判这一类。 */
const ALWAYS_COMMON = [
  // 开工前问清需求 / 会话交接：跟写什么无关
  'grill-first', 'session-handoff',
  // 出图 / 出视频 / 素材
  'doubao-canvas', 'dreamina-free-credits', 'kling-accounts', 'doubao-captcha',
  'comfyui-skill-openclaw', 'jimeng-prompt-library', 'image-edit-retouch-prompt',
  'moss-image-prompt-enhancer', 'character-refs', 'video-recap', 'video-reference',
  'video-studio', 'code-animation-prompts', 'brand-promo-video-generator',
  // 音频 / 剪辑 / 工程
  'anyaudio-clipbay', 'anyaudio-scoring', 'ffmpeg-skill', 'browser-cdp', 'speech', 'musescore',
  // 游戏 / 通用创作流程
  'game-build', 'game-design', 'game-qa', 'novel-to-game', 'novel-game-analyze',
  'viral-copy-structure',
]
const ALWAYS_COMMON_PREFIX = [/^cli-anything[-/]/, /^cli-hub-/, /^game-/, /^anyaudio-/, /^remotion-/, /^univer/]

/** 短剧专用：分镜、运镜、镜头表、漫剧角色卡 —— 小说侧读到只会把小说写歪。 */
const ALWAYS_DRAMA = [
  'story-short-generator', 'video-generate', 'h3-prompt-writing', 'comfyflash',
  'toonflow-methods',
  // 名字带 novel 但产物是短剧资产（大纲→剧本→分镜→美术）这一段
  'novel-outline', 'novel-script', 'novel-storyboard', 'novel-art',
  'novel-characters', 'novel-staging',
]
const ALWAYS_DRAMA_PREFIX = [/^short-drama/, /^manju/]

/** 小说专用：写作手法、平台规则、拆书扫榜。 */
const ALWAYS_NOVEL = [
  'story', 'tomato-novelist', 'story-deslop',
  // 写作技法那一族（2026-12-02 实测：它们被装进了 userdata/plugins/skill，
  // 但内容是审章、伏笔、世界观、主题、场景、分支对话 —— 小说侧的活）
  'review-chapter', 'brainstorm', 'character-analysis', 'character-management',
  'continuity-check', 'long-form-continuity', 'premise-workshop', 'voice-style',
  'dialogue-systems', 'interactive-fiction', 'plot-structure', 'scene-craft',
  'series-continuity', 'theme-craft', 'visual-novel', 'worldbuilding', 'writing-coach',
]
const ALWAYS_NOVEL_PREFIX = [/^story-(long|short)-/, /^story-(import|review|cover|publish|setup)$/]

/** 出厂归属；返回 null 表示这里不下判断，交给目录位置（模式自己的目录 → 本模式）。 */
export function factoryDefault(dir) {
  const d = String(dir || '').trim()
  if (!d) return null
  const low = d.toLowerCase()
  if (ALWAYS_COMMON.includes(low)) return 'common'
  for (const re of ALWAYS_COMMON_PREFIX) if (re.test(low)) return 'common'
  if (ALWAYS_DRAMA.includes(low)) return 'drama'
  for (const re of ALWAYS_DRAMA_PREFIX) if (re.test(low)) return 'drama'
  if (ALWAYS_NOVEL.includes(low)) return 'novel'
  for (const re of ALWAYS_NOVEL_PREFIX) if (re.test(low)) return 'novel'
  return null
}