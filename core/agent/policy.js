/**
 * Agent 的「能不能动手」判定 —— 方案模式与审批共用的唯一一份判据。
 *
 * 为什么要有这个文件：
 *   改之前这套判定散在两处：方案模式在 `bundles/plan-mode.js` 里自己写了一个
 *   `isWrite()`（还带一长串「哪些声明成 read 其实在写盘」的例外），审批在主循环里
 *   写了一个三元表达式。两份判据迟早会漂 —— 加一个新工具，改了这边忘了那边，
 *   方案模式就漏拦。现在只有这一份，谁要用谁来读。
 *
 * 为什么按 kind 判而不是按名字前缀：
 *   真实工具表里 `patch_chapter` / `set_shot_ref` / `plant_thread` / `memory_save`
 *   都不是 write 开头，有的甚至声明成 read。按名字判一定漏，按声明的 kind 判才稳。
 */

/** 方案模式下必须放行的三个：进出方案模式的工具，以及只写一句进度的 set_progress。 */
export const PLAN_PASS = new Set(['dsh_plan_enter', 'dsh_plan_exit', 'set_progress'])

/**
 * 这个工具会不会改东西。
 *
 * 判据只有两条：
 *   ① kind 是 text / gen —— 改字段、跑生成，都算动手；
 *   ② 声明成 read 但其实在写盘的少数几个（记忆文件）。
 * 其余（read）当只读。
 */
export function isWriteTool(tool) {
  const name = String(tool?.name ?? '')
  if (!name) return false
  if (PLAN_PASS.has(name)) return false
  const kind = String(tool?.kind ?? '')
  if (kind === 'gen' || kind === 'text') return true
  return /^(memory_save|memory_update|memory_forget)$/.test(name)
}

/**
 * 审批档位。
 *
 *   never —— 全自动，一路做到底（人明确说「不用问我」时才用）
 *   auto  —— 只有花钱出片的（gen）才停
 *   step  —— 除只读外都停（默认，一镜一镜看）
 *
 * 'full' 是旧名字，等价于 never：状态文件里已经存着 full 的项目不能被当成
 * 「未知档位」降级成默认值 —— 那会让一个「全自动」的项目突然开始每步弹窗。
 */
export const APPROVAL_LEVELS = ['never', 'auto', 'step']

export function normalizeLevel(level) {
  const v = String(level ?? '').trim()
  if (v === 'full') return 'never'
  return APPROVAL_LEVELS.includes(v) ? v : 'step'
}

/** 这一步要不要停下来问人。 */
export function shouldAsk(level, tool) {
  const lv = normalizeLevel(level)
  if (lv === 'never') return false
  const kind = String(tool?.kind ?? '')
  if (lv === 'auto') return kind === 'gen'
  return kind !== 'read'
}

/** 给界面/日志用的一句话。 */
export function describeLevel(level) {
  const lv = normalizeLevel(level)
  if (lv === 'never') return '全自动：不再问，一路做到底'
  if (lv === 'auto') return '半自动：只有出片（花钱）才停'
  return '逐步：除了只读，每步都停'
}
