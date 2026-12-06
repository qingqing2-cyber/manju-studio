/**
 * 模型「会不会思考」的判定。
 *
 * 为什么要标这个：思考型模型（reasoner / thinking / o 系列 / DeepSeek-R1 这类）
 * 会先输出一大段推理，再把 JSON 埋在后面 ——
 * 实测「不是合法 JSON / 找不到 JSON」多数就是这么来的。
 * 反过来，非思考型模型直接吐结果，同样的 prompt 一次就过。
 *
 * 这个信息对用户是有用的选择依据：要它「老老实实按格式输出」就挑非思考型；
 * 要它「想清楚再写复杂剧情」就挑思考型。
 *
 * 判定只按**模型名**匹配，不猜供应商 —— 同一家可能两种都有。
 */

/** 名字里出现这些词，就是思考型（包括它把思考过程单独拆成字段的情况） */
const THINKING_PATTERNS = [
  /reason/i,          // deepseek-reasoner / reasoning
  /thinking/i,        // doubao-*-thinking / thinking-*
  /\br1\b/i,          // deepseek-r1
  /qwq/i,             // QwQ 系列（专门做推理）
  /^o[134]-/i,        // OpenAI o3 / o4-mini
  /^o[134]$/i,
  /-o[134]/i,
  /magistral/i,
  /reflect/i,
  /deepthink/i,
  /thinking/i,
]

/**
 * 名字里出现这些，明确**不是**思考型。
 *
 * 这条名单是实测收缩过的（2026-11-06）：原来把 `deepseek-flash`、`deepseek-v4-*`
 * 也写进来了（「v4 系列直接出结果」），但真实调用打脸 ——
 * deepseek-flash 和 deepseek-v4-pro 都会先吐 reasoning_content，是思考型。
 * 名字规则本来就不可靠，所以现在这条名单只留已经反复验过、确实直出的那些，
 * 其余一律交给 modelTraits 里的实测结果覆盖。
 */
const NON_THINKING_PATTERNS = [
  /^deepseek-chat/i,  // 唯一确定的一条：540ms 直出 JSON，无推理字段
]

export function isThinkingModel(modelOrProvider) {
  const m = typeof modelOrProvider === 'string'
    ? modelOrProvider
    : String(modelOrProvider?.model || '')
  if (!m) return false
  if (NON_THINKING_PATTERNS.some((re) => re.test(m))) return false
  return THINKING_PATTERNS.some((re) => re.test(m))
}
