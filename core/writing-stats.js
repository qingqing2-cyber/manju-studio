/**
 * 进度与情绪 —— 给小说模式那个「数据」页算数的地方。
 *
 * 全部本地算，不调模型：用户打开这一页要的是「我现在写到哪、哪章偏短、情绪是不是
 * 平了」，这些从磁盘上的正文就能量出来。为这个发一次请求既慢又花钱。
 *
 * 情绪怎么算（有意做得很粗）：按章扫情绪词（正向 / 负向 / 冲突 / 亲密 四类），
 * 每千字命中数归一成 0–100。它测不出文学质量，但能看出「这一章全程没起伏」——
 * 这正是修订时要找的东西。词表在下面，宁可少也不要把常见字收进来（「的」这种词
 * 收进去会让每章都满分）。
 */
import * as manuscript from './manuscript.js'

const LEX = {
  up: ['笑', '喜', '暖', '松', '赢', '成', '甜', '光', '轻', '安心', '得意', '痛快', '释然', '盼'],
  down: ['哭', '痛', '冷', '怕', '恨', '悔', '输', '败', '死', '血', '碎', '孤', '绝望', '窒息', '崩'],
  conflict: ['怒', '吼', '砸', '逼', '争', '刀', '拳', '杀', '冲', '撕', '摔', '对峙', '威胁', '翻脸'],
  intimate: ['抱', '吻', '靠', '抚', '耳语', '相视', '指尖', '气息', '颈', '唇', '贴近'],
}

function score(text) {
  const n = Math.max(1, text.length)
  const per = (list) => list.reduce((s, w) => s + (text.split(w).length - 1), 0)
  const up = per(LEX.up)
  const down = per(LEX.down)
  const conflict = per(LEX.conflict)
  const intimate = per(LEX.intimate)
  // 起伏 = 四类词的分布有多不均；都在 0 附近说明这章「白开水」
  const total = up + down + conflict + intimate
  const intensity = Math.min(100, Math.round((total / n) * 1000 * 12))
  return { up, down, conflict, intimate, intensity }
}

/** 章尾有没有钩子：最后一段是否以疑问/省略/短句收尾。粗判，够用来挑「平的章」。 */
function hookOf(text) {
  const paras = String(text || '')
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const last = paras[paras.length - 1] || ''
  if (!last) return false
  return /[？?！!…]$/.test(last) || last.length <= 24
}

/**
 * @param {string} projectId
 * @param {{cards?:object[], project?:object}} [opts] project.json 里的章节卡（带 target 字数目标）
 *
 * 2026-12-06 审计：原来这里不接 project，readChapterText 每一章都自己去 readProject，
 * 108 章的项目（7.97MB 的 project.json）就要把它从头解析 108 遍，实测 8 秒以上、
 * 界面一直转圈。调用方（main.js 的 novel:stats）本来就把档案读在手上了，传进来即可。
 */
export function computeStats(projectId, opts = {}) {
  const cards = new Map((opts.cards || []).map((c) => [String(c.id), c]))
  const list = manuscript.listManuscript(projectId)
  const chapters = []
  let total = 0
  for (const c of list.chapters || []) {
    const text = manuscript.readChapterText(projectId, c.id, opts.project) || ''
    const chars = text.length
    total += chars
    const s = score(text)
    chapters.push({
      id: c.id,
      name: c.name,
      volume: Number(c.volume) || 1,
      chars,
      dialogue: manuscript.countDialogue(text),
      paragraphs: manuscript.countParagraphs(text),
      hook: hookOf(text),
      target: Number(cards.get(String(c.id))?.target) || 0,
      ...s,
    })
  }
  const done = chapters.filter((c) => c.chars > 0).length
  return {
    total,
    chapters: chapters.length,
    done,
    avg: done ? Math.round(total / done) : 0,
    series: chapters,
    // 情绪曲线：按章序的 intensity；两条辅助线来自正文实际字数
    flat: chapters.filter((c) => c.chars >= 300 && c.intensity < 8).map((c) => c.name),
    noHook: chapters.filter((c) => c.chars >= 300 && !c.hook).map((c) => c.name),
  }
}