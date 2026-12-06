/**
 * 卡文急救 —— 写不下去时，先把「写」换成「说」。
 *
 * 卡住的真实原因通常不是不会写句子，而是：不知道下一句该往哪走（掀桌），或者
 * 知道往哪走但没劲（加戏）。所以给两条路，每条只问一句、只答一句，不产出正文。
 * 产出正文等于把「写」的门槛又摆回你面前；说清楚方向，人才写得动。
 */

export const RESCUES = [
  {
    key: 'overturn',
    label: '掀桌',
    hint: '想不出下一步 → 让它给三个「能立刻写」的岔路',
  },
  {
    key: 'spice',
    label: '加戏',
    hint: '走得下去但没劲 → 让它往这一场里加一个冲突或转折',
  },
]

/**
 * @param {'overturn'|'spice'} kind
 * @param {{book?:string, chapter?:string, tail?:string, lead?:string}} ctx
 *   tail = 当前这一章最后两三段（让它接着这个语境说，不是凭空编）
 */
export function buildRescuePrompt(kind, ctx = {}) {
  const head = `《${ctx.book || '这本书'}》${ctx.chapter ? `「${ctx.chapter}」` : ''}写到这儿卡住了。`
  const tail = String(ctx.tail || '').trim()
  const scene = tail ? `\n\n最后写到的位置：\n${tail}` : ''
  if (kind === 'overturn') {
    return [
      head + scene,
      '',
      '别写正文。给我三条能立刻往下写的岔路，每条两句：',
      '1. 这一条里发生什么（谁做了什么）；',
      '2. 它会把故事推向哪里（代价或变化）。',
      '三条的方向要真的不同（比如：硬碰 / 绕开 / 坏事变好事），不要同一条路的三种说法。',
      '每条后面标一下「最好写」的是哪条，并说一句为什么。',
    ].join('\n')
  }
  return [
    head + scene,
    '',
    '别写正文。这一场现在太平了。告诉我：',
    '1. 往这场里加一个什么样的冲突或反转（一句说清）；',
    '2. 它会改变谁的处境；',
    '3. 加进去之后，这场戏的收尾要改成什么。',
  ].join('\n')
}