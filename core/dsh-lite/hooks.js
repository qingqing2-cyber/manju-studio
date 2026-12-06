/**
 * 能力钩子 —— 主循环里那几个「插得进去」的点，以及它们的判定逻辑。
 *
 * 为什么单独一层，而不是让每个 bundle 自己去改 index.js：
 *   主循环只有一份，15 个能力各改一处就变成 15 处硬编码，以后再加还得再改。
 *   所以 index.js 只调这里的 4 个函数，具体谁想插一脚由 registry 分发。
 *
 * 插入点（照 core/agent/index.js 的真实行号）：
 *   preRound  :319  每步开始，thinking 之前
 *   preTool   :422  tool-pick 之前（同步，必须立刻出结果）
 *   postTool  :476  工具执行完、写历史之后
 *   postRound :263  runLoop 判断续跑之前
 *   onDone    :372 / :510  这一轮收尾
 *
 * 审批的合并（方案 §9.1-4）：
 *   现有三档 mustAsk 在 index.js:428-429，这里只回答「额外要不要问」。
 *   返回 {ask, reason, review} —— ask 为 true 时 index.js 把它并进 mustAsk，
 *   review 挂到 pending.review 上给界面显示一行审查意见。
 */
import * as registry from './registry.js'
import * as log from './log.js'

// ---------------------------------------------------------------- 会话内放行
/**
 * 「本次会话允许」记在内存里，键是 `<mode>|<toolKind>`。
 *
 * 为什么按 kind 而不是按工具名：
 *   用户点「本次会话允许」的意思是「这一类操作别再问我了」，不是「这一个工具」。
 *   按工具名记会让他为 20 个出图工具点 20 次。
 * 为什么进程重启就失效：
 *   放行是「我现在盯着」的临时授权，跨会话续存等于永久关掉审批。
 */
const sessionAllow = new Set()

export function allowForSession(mode, kind) {
  sessionAllow.add(`${mode}|${kind}`)
}

export function isAllowedForSession(mode, kind) {
  return sessionAllow.has(`${mode}|${kind}`)
}

export function clearSessionAllow() {
  sessionAllow.clear()
}

// ---------------------------------------------------------------- 钩子入口
/**
 * 每步开始。用于 plan-mode 拦截、goal 检查等「还没动手」的判断。
 *
 * 返回**提醒文本**（可能为空串）。preRound 的返回值不能拦人 —— 它只能说句话，
 * 因为这一步已经开始了，模型已经拿到提示词。真要拦得放在 preTool。
 * 多个能力都要说话时按注册顺序拼起来，用空行隔开。
 */
export async function preRound(dataRoot, ctx) {
  const results = await registry.runHook(dataRoot, 'preRound', ctx, ctx)
  return results
    .map((r) => (typeof r.value === 'string' ? r.value.trim() : ''))
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 工具调用前。同步，返回一个合并后的决定。
 *
 * 这里不走 runHookSync，因为 preTool 的签名是 (tool, args, ctx) —— 三个位置参数，
 * 而 runHookSync 只传 (payload, ctx) 两个。硬套会让每个 bundle 都要从 ctx 里
 * 掏 args，写起来别扭、也容易漏。所以这一处直接分发。
 *
 * 一个能力抛错只记日志、当它没说话 —— 审批规则自己坏了不该让 Agent 卡死。
 */
export function preTool(dataRoot, ctx) {
  let ask = false
  let reason = ''
  let review = null
  for (const b of registry.allBundles()) {
    if (!registry.isOn(dataRoot, b.id)) continue
    const fn = b.hooks?.preTool
    if (typeof fn !== 'function') continue
    let v
    try {
      v = fn(ctx?.tool, ctx?.args, ctx)
    } catch (e) {
      // 钩子自己坏了只记账，当它没说话。审批规则有 bug 不该把 Agent 卡死。
      try {
        log.append(dataRoot, 'error', { where: 'hook:preTool', bundle: b.id, message: String(e?.message || e) })
      } catch {}
      continue
    }
    if (!v || typeof v !== 'object') continue
    if (v.ask) {
      ask = true
      reason = v.reason || reason
    }
    if (v.review) review = v.review
    if (v.block) {
      // 硬拦：plan-mode 用这个把写操作挡在门外
      return { ask: false, block: true, reason: v.reason || '这一步被能力拦下了', review }
    }
  }
  return { ask, block: false, reason, review }
}

/** 工具执行完。 */
export async function postTool(dataRoot, ctx) {
  await registry.runHook(dataRoot, 'postTool', ctx, ctx)
}

/**
 * 一轮结束前。返回拼好的提醒文本（可能为空串）。
 *
 * 这里和 preRound 的区别是**时机**：postRound 在「这一步做完了、还没决定
 * 要不要续跑」之间，所以它说的话能进下一轮的提示词，是「自查」唯一有效的
 * 插入点 —— 放在 postTool 会打断工具链，放在 onDone 已经晚了。
 */
export async function postRound(dataRoot, ctx) {
  const results = await registry.runHook(dataRoot, 'postRound', ctx, ctx)
  return results
    .map((r) => (typeof r.value === 'string' ? r.value.trim() : ''))
    .filter(Boolean)
    .join('\n\n')
}

/** 这一轮收尾（done 或到顶）。 */
export async function onDone(dataRoot, ctx) {
  await registry.runHook(dataRoot, 'onDone', ctx, ctx)
}
