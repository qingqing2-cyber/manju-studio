/**
 * ⑩ plan-mode —— 先出方案，人点头再动手。
 *
 * 为什么它必须自己占一个开关：
 *   现有四档（full/auto/ask/…）管的是「每个工具要不要问」，管不住
 *   「整件事该不该现在就开始改文件」。plan-mode 把这一段拆出来：
 *   在它里面，所有写操作一律被挡（不是问，是挡），只能读、只能写方案。
 *
 * 状态存哪：userdata 的 bundle config（`capability-state.json`）。
 *   不存项目里 —— 它是「我现在处在哪种工作方式」，跨项目一致。
 *
 * 它和「审批」的关系：
 *   审批 = 这个工具能不能跑（逐次）。
 *   方案 = 这一整段要不要动手（阶段）。
 *   两个都开时，方案模式里连问都不问，直接挡 —— 问了也没意义，因为
 *   方案没批之前不该有任何写入。
 */
import { registerBundle } from '../registry.js'
import { dataRoot } from '../../store.js'
import { readState, patchBundle } from '../state.js'
import { ok, bad, clip, ago } from '../util.js'
import { append } from '../log.js'
import { isWriteTool } from '../../agent/policy.js'

function cfg() {
  const c = readState(dataRoot()).bundles?.['plan-mode']?.config ?? {}
  return {
    on: c?.on === true,
    plan: String(c?.plan ?? ''),
    at: c?.at ?? null,
    approvedAt: c?.approvedAt ?? null,
  }
}

function save(patch) {
  const root = dataRoot()
  const next = { ...cfg(), ...patch, at: new Date().toISOString() }
  patchBundle(root, 'plan-mode', { config: next })
  return next
}

/**
 * 写操作判定。
 *
 * 旧写法是「gen 类 + 一串写动词前缀」，看着合理，实际漏得厉害：真实工具表里
 * `patch_chapter` / `add_chapter` / `set_shot_ref` / `plant_thread` / `memory_save` /
 * `flow_stage` / `board_act` 全都声明成 text（有几个甚至是 read），名字也不在那个
 * 前缀里 —— 方案模式下它们照常写盘，用户在「先给我个方案」之后发现文件已经被改了。
 * 所以改成按**声明的类型**判：text 和 gen 都是「会改东西」，只有 read 才是纯读。
 *
 * 两个必须放行的例外：
 *   ① 方案模式自己的两个工具（dsh_plan_enter / dsh_plan_exit）。exit 声明成 text，
 *      一律挡的话人批了方案也退不出来，整个机制把自己锁死。
 *   ② set_progress：声明成 read，确实只写一句进度，不碰任何内容文件。
 */
const PASS = new Set(['dsh_plan_enter', 'dsh_plan_exit', 'set_progress'])

/**
 * 写操作判定现在只有一份：`core/agent/policy.js`。
 *
 * 改之前这里自己写了一个 isWrite()，带一长串「哪些声明成 read 其实在写盘」的例外；
 * 主循环里另有一套三元表达式。两份判据迟早会漂，加个新工具就漏一边。
 * 现在两边都读 policy.js —— 这里保留函数名只是为了不改调用点。
 */
const isWrite = isWriteTool

registerBundle({
  id: 'plan-mode',
  name: '方案模式',
  group: 'Agent 核心',
  note: '先写方案，人批准前不许改任何东西',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：开了以后所有写操作都被挡，第一次用会以为坏了
  rows: [
    {
      id: 'plan',
      kind: 'read',
      label: '方案状态',
      callable: 'dsh_plan_enter',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_plan_enter',
      kind: 'read',
      label: '进入方案模式',
      desc:
        '进入方案模式：接下来只许读和想，任何写文件/生成/渲染的调用都会被挡，' +
        '直到人批准。用户说「先给我个方案」「别急着改」时用它。' +
        '进入后把方案写出来给用户看，等他说可以，再调 dsh_plan_exit 批准。',
      params: { plan: '可选。一句话说这次要干什么（会显示在界面上）' },
      run: async (_ctx, a) => {
        const plan = clip(String(a?.plan ?? '').trim(), 300)
        const c = save({ on: true, plan, approvedAt: null })
        append(dataRoot(), 'plan', { event: 'enter', plan })
        return ok(
          '已进入方案模式：现在只能读，写操作会被挡。把方案写出来，用户点头后调 dsh_plan_exit',
          { ...c, hint: '别忘了最后要 dsh_plan_exit，否则它会一直挡着' },
        )
      },
    },
    {
      name: 'dsh_plan_exit',
      kind: 'text',
      label: '批准方案',
      desc:
        '人同意方案后调它，退出方案模式，写操作恢复。' +
        'action=approve 批准并退出；action=discard 放弃（也退出，但记一笔没执行）。' +
        '没经过人同意就调 approve 等于绕过整个机制 —— 只在用户明确说「可以/开始做」之后调。',
      params: { action: 'approve（默认）| discard', plan: '可选。定稿的方案摘要' },
      run: async (_ctx, a) => {
        const c = cfg()
        if (!c.on) return bad('现在不在方案模式里，不用退出')
        const action = String(a?.action ?? 'approve').trim()
        const plan = clip(String(a?.plan ?? c.plan ?? '').trim(), 400)
        const next = save({
          on: false,
          plan,
          approvedAt: action === 'approve' ? new Date().toISOString() : null,
        })
        append(dataRoot(), 'plan', { event: action, plan })
        return ok(
          action === 'discard' ? '方案已放弃，写操作恢复' : '方案已批准，写操作恢复',
          next,
        )
      },
    },
  ],
  hooks: {
    /** 方案模式里，写操作直接挡（不是问）。 */
    preTool(tool) {
      const c = cfg()
      if (!c.on) return undefined
      if (!isWrite(tool)) return undefined
      return {
        block: true,
        reason: `方案模式里不能写：${tool?.name}。先把方案给用户看，他同意后调 dsh_plan_exit`,
      }
    },
    /** 每轮开始把当前方案贴回提示词，免得模型跑着跑着忘了自己在方案模式。 */
    preRound() {
      const c = cfg()
      if (!c.on) return ''
      return `【方案模式】现在只许读和想，写操作会被挡。${c.plan ? `方案：${c.plan}` : ''}\n把方案写清楚给用户看，等他说可以再 dsh_plan_exit。`
    },
  },
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  paramSchema: { setOn: { type: 'boolean' } },
  api: {
    status: cfg,
    isOn: () => cfg().on,
    /**
     * 设置页那个开关。
     *
     * 为什么要有它：这个能力原来只能靠 Agent 自己调 dsh_plan_enter 才能进，
     * 用户想在设置页直接打开「接下来别改文件」是做不到的 —— 界面上只能看状态，
     * 一个能点的都没有。关的时候顺手把 plan 留着（下次打开还是同一件事），
     * 但清掉 approvedAt —— 否则「已批准」的痕迹会跨到下一次。
     */
    setOn(on) {
      const next = save({ on: !!on, approvedAt: on ? cfg().approvedAt : null })
      append(dataRoot(), 'plan', { event: on ? 'enter' : 'exit', plan: next.plan })
      return ok(on ? '方案模式已开：写操作会被挡' : '方案模式已关：写操作恢复', next)
    },
    detail() {
      const c = cfg()
      return {
        ok: true,
        on: c.on,
        plan: c.plan,
        since: c.at ? ago(c.at) : '',
        approvedAt: c.approvedAt,
        text: c.on ? `方案模式中${c.plan ? `：${clip(c.plan, 80)}` : ''}` : '不在方案模式',
      }
    },
  },
})
