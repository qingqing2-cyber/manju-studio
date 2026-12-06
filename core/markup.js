/**
 * 返修标记 —— 在正文里用 Markdown 那样标「这里要改」，再让 Agent 按标记改。
 *
 * 为什么用标记而不是「选中→点按钮」：写的时候人不想打断自己。选中再点按钮要求
 * 手离开键盘、眼睛离开句子，标记只需要多打两个星号。两种都支持：界面上选中文字
 * 也能打标记（把选区包起来），但底层都是这一份解析。
 *
 * 标记：
 *   **这段要扩写**      加粗 = 扩
 *   ~~这段要删~~        删除线 = 删（或精简）
 *   *这段要润色*        斜体 = 润
 *
 * 解析结果分两半：clean（去掉标记的正文，给 Agent 当上下文）+ marks（按出现顺序，
 * 每条带 kind 和文字）。行内 `*` 容易误伤（乘号、脚注），所以单星号要求「两侧不是
 * 空白、内部不含星号」，且**优先匹配双星号**，避免 `**删**` 被单星号吃成两半。
 */
const RULES = [
  { kind: 'expand', re: /\*\*([^*\n]+?)\*\*/g },
  { kind: 'trim', re: /~~([^~\n]+?)~~/g },
  // 单星号要防乘号（3*4*5）与脚注：要求开符号左边不是「字/数字」，收符号右边也不是「字/数字」。
  // \w 在 JS 里只含 ASCII，所以中文字算「非字」，中文旁边的单星号仍然成立。
  { kind: 'polish', re: /(^|[^\w*])\*([^*\n\s][^*\n]*?)\*(?=[^\w*]|$)/gu },
]

export const MARK_LABEL = { expand: '扩写', trim: '精简', polish: '润色' }

/**
 * @param {string} text
 * @returns {{ clean:string, marks:{kind:string, text:string, index:number}[] }}
 */
export function parseMarks(text) {
  let src = String(text || '')
  const marks = []

  // 双星号先处理，处理完把标记内容用占位符换掉，防止单星号规则再吃一遍
  src = src.replace(RULES[0].re, (_, inner) => {
    marks.push({ kind: 'expand', text: inner, index: marks.length })
    return `\u0001${marks.length - 1}\u0002`
  })
  src = src.replace(RULES[1].re, (_, inner) => {
    marks.push({ kind: 'trim', text: inner, index: marks.length })
    return `\u0001${marks.length - 1}\u0002`
  })
  src = src.replace(RULES[2].re, (m, pre, inner) => {
    marks.push({ kind: 'polish', text: inner, index: marks.length })
    return `${pre}\u0001${marks.length - 1}\u0002`
  })

  // 占位符换回原文（clean 里保留被标记的句子本身 —— Agent 需要看到它）
  const clean = src.replace(/\u0001(\d+)\u0002/g, (_, i) => marks[Number(i)]?.text ?? '')
  return { clean, marks }
}

/** 把一段选中文字包成标记；kind 决定用哪种符号。 */
export function wrapMark(text, kind) {
  const t = String(text || '')
  if (!t.trim()) return t
  if (kind === 'expand') return `**${t}**`
  if (kind === 'trim') return `~~${t}~~`
  return `*${t}*`
}

/**
 * 给 Agent 的指令。带上下文：书名、章名、编号的标记清单。
 * 不把整章贴进去 —— Agent 那边本来就有这一章（它是同一个项目的会话）。
 */
export function buildMarkPrompt({ book, chapter, marks }) {
  const list = marks
    .map((m, i) => `${i + 1}. [${MARK_LABEL[m.kind] || m.kind}] ${m.text}`)
    .join('\n')
  return [
    `按正文里的修改标记改《${book || '这本书'}》的「${chapter || '当前章'}」。`,
    '',
    '标记清单（按出现顺序）：',
    list,
    '',
    '要求：',
    '1. 给三个改法，每条只改标记圈住的那一处，前后文一个字不动；',
    '2. 三个改法的方向要有区别（比如：更克制 / 更狠 / 换一个角度），不要同义改写三遍；',
    '3. 每条改成「原文 → 改后」，改后那句要能直接粘回正文；',
    '4. 改完把这一处标记去掉（正文里不再留 ** ~~ * 符号）。',
  ].join('\n')
}