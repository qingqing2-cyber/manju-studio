/**
 * 事件卡 —— 把一句想法拆成能写的一章：一句话 / 因果 / 拆章 / 剧情链，四层。
 *
 * 为什么要有中间层：直接让 Agent「把这段写成章纲」，它会给一份看着完整、写起来
 * 无处落笔的东西。四层是四次收敛：第一层只定这一章要发生什么，第二层补前因后果，
 * 第三层切到场景，第四层接上长线的线索。每层确认一次，人有机会在便宜的地方改。
 *
 * 落盘：写成大纲里的「章纲」条目（outline.chapter），跟别的手写章纲一样能被 Agent
 * 和界面读到 —— 不另造一个只有本功能认识的 JSON。
 */

export const LAYERS = [
  { key: 'one', label: '这一章要发生什么', hint: '一句话。主语 + 动作 + 结果，不要形容词堆叠。' },
  { key: 'cause', label: '为什么非发生不可', hint: '前因（谁逼的）、后果（不解决会怎样）。两句话。' },
  { key: 'beats', label: '拆成几场', hint: '一场一行：地点 · 谁在场 · 冲突 · 收在哪里。三到五场。' },
  { key: 'threads', label: '接上哪些线', hint: '这一章推进/回收哪些线索；埋哪个下一章的钩子。' },
]

/** @returns {{one:string,cause:string,beats:string,threads:string}} */
export function emptyCard() {
  return { one: '', cause: '', beats: '', threads: '' }
}

export function isFilled(card) {
  const c = card || {}
  return Boolean(String(c.one || '').trim() && String(c.cause || '').trim())
}

/** 卡 → 章纲条目的标题与正文（Markdown，跟手写章纲同一种结构）。 */
export function composeEntry(card) {
  const c = card || emptyCard()
  const title = String(c.one || '').trim().slice(0, 40) || '未命名事件'
  const parts = []
  if (String(c.one || '').trim()) parts.push(`## 这一章要发生什么\n\n${String(c.one).trim()}`)
  if (String(c.cause || '').trim()) parts.push(`## 为什么非发生不可\n\n${String(c.cause).trim()}`)
  if (String(c.beats || '').trim()) parts.push(`## 拆成几场\n\n${String(c.beats).trim()}`)
  if (String(c.threads || '').trim()) parts.push(`## 接上哪些线\n\n${String(c.threads).trim()}`)
  return { title, body: parts.join('\n\n') }
}

/** 给 Agent 起头的指令：只做第一层，别一口气写四层。 */
export function buildStartPrompt({ book, idea }) {
  return [
    `帮我把一句想法拆成《${book || '这本书'}》里的一章。`,
    '',
    `想法：${String(idea || '').trim() || '（我还没写，先问我这一章想让人看到什么）'}`,
    '',
    '只做第一步：用一句话说清这一章「谁、做了什么、结果怎样」，然后停下来等我确认。',
    '不要写正文，不要写场景细节，不要一次给四个层次。',
  ].join('\n')
}

/** 第二到第四层，按上一层的答案往下推。 */
export function buildNextPrompt({ layer, card }) {
  const c = card || {}
  if (layer === 'cause') {
    return [
      '接着上一层。这一章要发生的是：',
      `「${String(c.one || '').trim()}」`,
      '',
      '现在补前因后果：谁逼着这件事发生？不解决会怎样？两句话，不要展开成段。',
    ].join('\n')
  }
  if (layer === 'beats') {
    return [
      '接着往下拆场景。已经定的：',
      `- 发生什么：${String(c.one || '').trim()}`,
      `- 前因后果：${String(c.cause || '').trim()}`,
      '',
      '拆成三到五场，一场一行，格式：地点 · 谁在场 · 冲突 · 收在哪里。',
      '每场只写一句，不要写对白。',
    ].join('\n')
  }
  return [
    '最后一步：接线索。已经定的：',
    `- 发生什么：${String(c.one || '').trim()}`,
    `- 场景：${String(c.beats || '').trim().replace(/\n/g, ' / ')}`,
    '',
    '说清两件事：这一章推进或回收了哪些已有线索；章尾留什么钩子给下一章。',
  ].join('\n')
}