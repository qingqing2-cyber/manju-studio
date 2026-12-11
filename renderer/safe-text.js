/**
 * 对话框里的「安全文本」：模型偶尔会把整段工具调用 JSON 当正文吐出来
 * （常见是单引号键、末尾多一串「判断：…」）。那串东西人看不懂，
 * 也不该占着气泡。这里只做显示层清洗，不改历史、不改模型上下文。
 *
 * 2026-12-10（用户 m43744 截图）：`{"thought':'…','tool':'read_doc_entry',…}`
 * 直接铺在对话里。历史里已经存进去的也走这里，重开就能正常显示。
 */

const FENCE_RE = /^\s*```(?:json)?\s*([\s\S]*?)```\s*$/i

function bodyOf(text) {
  let s = String(text ?? '').trim()
  const m = s.match(FENCE_RE)
  if (m) s = m[1].trim()
  return s
}

/** 像不像一段「工具调用 JSON」而不是人话。 */
export function looksLikeRawAction(text) {
  const s = bodyOf(text)
  if (!s.startsWith('{')) return false
  return /["']?(?:thought|tool|args)["']?\s*:/.test(s)
}

/** 从坏 JSON 里尽量抠出 thought；抠不出返回空串。 */
export function rawActionThought(text) {
  const s = bodyOf(text)
  const m = /["']thought["']\s*:\s*["']((?:[^"'\\]|\\.)*)["']/.exec(s)
  if (!m) return ''
  return m[1]
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\')
    .trim()
}

/**
 * 助手气泡最终显示的文字。
 * - 正常文本原样返回；
 * - 坏 JSON 只留一句人话 + 抠出来的想法（最多 400 字），绝不把原文甩给人看。
 */
export function sanitizeAssistantText(text) {
  const raw = String(text ?? '')
  if (!looksLikeRawAction(raw)) return raw
  const th = rawActionThought(raw)
  return th
    ? `（它这一步没给出能执行的动作，只写了想法）${th.slice(0, 400)}`
    : '（它这一步的输出格式坏了，已经跳过；原文没显示。）'
}
