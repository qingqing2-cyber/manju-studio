/**
 * 共写三档 —— 「这一程我握多少方向盘」。
 *
 * 为什么是三档而不是一个开关：写作卡住的原因不一样。有时候要人给一个方向自己写，
 * 有时候要人写自己改，有时候只想要一句「接下来往哪走」。三档对应这三种状态，
 * 而且档位是**会变的**（一章里可能来回切），所以它存在项目里、随时可改。
 *
 * 它唯一的作用是改 Agent 的行为：三档各有一句写进 Agent 上下文的约束。不在界面上
 * 「灰掉某个按钮」—— 那会让人以为功能坏了。
 */

export const MODES = [
  { key: 'follow', label: '跟随', hint: '我给方向，它只写我要的那一段，不替我决定剧情' },
  { key: 'assist', label: '辅助', hint: '它按章纲把整章写出来，我再改' },
  { key: 'lead', label: '主笔', hint: '它自己推进剧情，我只在关键处点头' },
]

export const DEFAULT_MODE = 'assist'

export function normalizeMode(m) {
  return MODES.some((x) => x.key === m) ? m : DEFAULT_MODE
}

/** 写进 Agent 上下文的一句约束。 */
export function leadLine(mode) {
  if (mode === 'follow') {
    return '【共写档位：跟随】只写用户明确要求的那一段，不要自行推进剧情、不要新增人物或场景、不要替他决定走向；写完就停，等下一句指示。'
  }
  if (mode === 'lead') {
    return '【共写档位：主笔】你可以自行推进剧情：按章纲写完整章、处理过渡与节奏，只在「要改变大纲」或「要杀/新增主要角色」时停下来确认。'
  }
  return '【共写档位：辅助】按已有章纲把整章写出来，保持既定剧情不动；需要补充细节时自己补，涉及改动大纲的地方先说出来。'
}