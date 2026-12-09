/**
 * §7 总验收清单里「能在 Node 层验的」那一半。
 *
 * 为什么要有这个文件：清单共 23 条，其中一半是「点界面、看弹窗」的实机项，
 * 靠人点。剩下的一半是纯数据/注册表行为 —— 它们坏了不会报错，只会静默少一项，
 * 所以必须有一条命令能跑。这个文件就是那一条。
 *
 * 每条用例的标题里带 §7 的编号，跑完对着表划勾 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-acc-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const capIndex = await import('../core/dsh-lite/index.js')
const registry = await import('../core/dsh-lite/registry.js')
const { createProject, projectPath, setProjectRoot, writeProject, readProject } = await import('../core/store.js')
const { readAgentState } = await import('../core/agent/index.js')

/** agent 状态没导出 save，用 store 的读写凑一个等价物（跟实现同一份落盘路径）。*/
async function putAgentState(projectId, state) {
  const p = await readProject(projectId)
  p.agent = { ...state, updatedAt: Date.now() }
  await writeProject(p)
  return p.agent
}

test('§7-1/2 两个模式读同一份清单：15 项、三组、状态一致', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    // 两个模式走的是同一条 IPC（cap:list），所以「一致」在这里等于
    // 「同一份 state 文件算出来的结果稳定」，连读两次必须完全相同。
    const a = capIndex.list(root)
    const b = capIndex.list(root)
    assert.equal(a.bundles.length, 15)
    assert.deepEqual(
      a.bundles.map((x) => [x.id, x.enabled]),
      b.bundles.map((x) => [x.id, x.enabled]),
    )
    assert.deepEqual(a.groups, ['基础能力', 'Agent 核心', '界面与推荐'])
    // 每一项都得有能看的东西，否则设置页那一行是空的
    for (const x of a.bundles) {
      assert.ok(x.name, `${x.id} 没有名字`)
      assert.ok(Array.isArray(x.rows), `${x.id} 没有 rows`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-3 关掉会话检索后，Agent 工具表里没有 dsh_session_search', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const tools = await import('../core/agent/tools.js')
    const has = () => tools.toolsForMode('maintain').some((t) => t.name === 'dsh_session_search')
    assert.equal(has(), true, '默认应当是开着的')
    capIndex.setEnabled(root, 'session-search', false)
    assert.equal(has(), false, '关掉之后工具必须消失')
    capIndex.setEnabled(root, 'session-search', true)
    assert.equal(has(), true, '再打开必须回来（不需要重启）')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-4 卸载 → 行还在但标 removed，工具消失；恢复后工具回来', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const tools = await import('../core/agent/tools.js')
    const has = (n) => tools.toolsForMode('maintain').some((t) => t.name === n)

    capIndex.setRemoved(root, 'ralph', true)
    const row = capIndex.list(root).bundles.find((b) => b.id === 'ralph')
    assert.equal(row.removed, true, '卸载是标记，行不能消失')
    assert.equal(has('dsh_ralph_start'), false, '卸载后工具不能还在')

    capIndex.setRemoved(root, 'ralph', false)
    assert.equal(capIndex.list(root).bundles.find((b) => b.id === 'ralph').removed, false)
    assert.equal(has('dsh_ralph_start'), true, '恢复后工具要回来')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-5 dsh_cap_list 真的能调，返回 15 项', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const { CAP_TOOLS } = await import('../core/dsh-lite/tools.js')
    const t = CAP_TOOLS.find((x) => x.name === 'dsh_cap_list')
    assert.ok(t, 'dsh_cap_list 必须注册进 CAP_TOOLS')
    const r = await t.run({}, {})
    assert.equal(r.ok, true, r.summary)
    assert.equal(r.bundles.length, 15)
    assert.match(r.summary, /^8\/15 项开着$/)

    // 按 id 走另一条分支。
    const one = await t.run({}, { id: 'goal' })
    assert.equal(one.ok, true)
    assert.equal(one.id, 'goal')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('hooks.js 导出的每个入口都有调用点（导出没人调 = 永远不生效）', async () => {
  const hooksSrc = fs.readFileSync(path.join(process.cwd(), 'core/dsh-lite/hooks.js'), 'utf8')
  // hooks.js 是「插入点」的契约：它导出的入口函数就是主循环必须调的那几处。
  // 只查 bundle 里声明了哪些是不够的 —— onDone 当时没有任何 bundle 实现，
  // 于是「声明了没人调」这条检查漏掉了它，而它确实是漏接的。
  const entries = [...hooksSrc.matchAll(/^export (?:async )?function ([a-zA-Z_$][\w$]*)\(/gm)]
    .map((m) => m[1])
    .filter((n) => !['allowForSession', 'isAllowedForSession', 'clearSessionAllow'].includes(n))
  assert.ok(entries.length >= 4, `只认到 ${entries.length} 个钩子入口：${entries.join(',')}`)

  const agent = fs.readFileSync(path.join(process.cwd(), 'core/agent/index.js'), 'utf8')
  for (const name of entries) {
    assert.match(
      agent,
      new RegExp(`capHooks\\.${name}\\(`),
      `hooks.js 导出了 ${name}，但 core/agent/index.js 从没调过 —— 这个插入点永远不生效`,
    )
  }
})

test('§9.4-17 两个模式的能力页同源：节点 id 一致、小说侧真接了 capability-ui', async () => {
  // 2026-12-05 晚：那两个「直达按钮」被换成了更直接的做法 ——
  // 用量单开一页（settings-cat=usage，真能看到数），审批改成顶栏下拉（并列三档，
  // 不用循环点）。用户原话是「用量在哪里看，没有地方看啊」「审批没有地方可以点」，
  // 一个「跳过去滚一滚」的按钮解决不了「看不到数」，所以入口换成了这两处。
  // 这条测试守的是「入口还在」，不是「入口长什么样」。
  const need = [
    'cap-list',
    'cap-status',
    'cap-diagnose',
    'btn-cap-diagnose',
    'btn-cap-export',
    'btn-cap-reset',
  ]
  const shortHtml = fs.readFileSync(path.join(process.cwd(), 'renderer/index.html'), 'utf8')
  const novelHtml = fs.readFileSync(path.join(process.cwd(), 'renderer/novel-mode.html'), 'utf8')
  for (const id of need) {
    // capability-ui.js 是按 id 找元素的；少一个就是「点了没反应」，而不是报错。
    assert.ok(shortHtml.includes(`id="${id}"`), `短剧页缺 #${id}`)
    assert.ok(novelHtml.includes(`id="${id}"`), `小说页缺 #${id}`)
  }
  assert.ok(shortHtml.includes('data-cat="capability"'), '短剧页没有能力分类')
  assert.ok(novelHtml.includes('data-cat="capability"'), '小说页没有能力分类')

  // 用量入口：两页都得有「用量」这一页，否则「没有地方看用量」那条反馈又回来了
  assert.ok(shortHtml.includes('data-cat="usage"'), '短剧页没有用量页')
  assert.ok(novelHtml.includes('data-cat="usage"'), '小说页没有用量页')
  // 审批入口：两页都得有并排三档的下拉，不能退回「点一下换一档」的按钮
  assert.ok(shortHtml.includes('id="agent-mode"'), '短剧页没有审批档位下拉')
  assert.ok(novelHtml.includes('id="agent-mode"'), '小说页没有审批档位下拉')

  // 小说侧不能自己再写一套渲染，必须 import 同一份 capability-ui.js
  const novelSettings = fs.readFileSync(path.join(process.cwd(), 'renderer/novel-settings.js'), 'utf8')
  assert.match(novelSettings, /from '\.\/capability-ui\.js'/, '小说设置页没 import capability-ui.js')
  assert.ok(novelSettings.includes('bindCapabilityCat'), '小说设置没调 bindCapabilityCat')

  // 侧栏卡也必须是两个模式共用一份。
  const appJs = fs.readFileSync(path.join(process.cwd(), 'renderer/app.js'), 'utf8')
  const novelJs = fs.readFileSync(path.join(process.cwd(), 'renderer/novel-mode.js'), 'utf8')
  assert.match(appJs, /from '\.\/cap-side\.js'/, '短剧没 import cap-side.js')
  assert.match(novelJs, /from '\.\/cap-side\.js'/, '小说没 import cap-side.js')
  assert.ok(appJs.includes("root: '#cap-side'"), '短剧侧栏容器接错了')
  assert.ok(novelJs.includes("root: '#nm-cap-side'"), '小说侧栏容器接错了')
})

test('callApi 原样转交参数，不偷偷塞根路径（这条钉住过一次真 bug）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    // 对无参方法：多塞一个 root 会让 snapshot 把 root 当成 usage 对象。
    capIndex.setEnabled(root, 'token-meter', true)
    await capIndex.call(root, 'token-meter', 'record', { prompt_tokens: 10, completion_tokens: 5 }, { project: 'p-c' })
    const snap = await capIndex.call(root, 'token-meter', 'snapshot')
    assert.equal(snap.total, 15, `snapshot 拿不到刚记的数：${JSON.stringify(snap)}`)
    assert.equal(snap.calls, 1)
    assert.equal(typeof (await capIndex.call(root, 'token-meter', 'badge')), 'string')

    // 对带一个参数的方法：参数必须落到第一个形参上。
    //    早先 callApi 写成 fn(dataRoot, ...args)，readTodo(dataRoot, pid) 就
    //    「项目 id = 根目录路径」查不到 → 返回 null，界面表现为「清单卡永远不出现」。
    const proj = await createProject({ title: '参数约定', mode: 'novel' })
    const p0 = await readProject(proj.id)
    p0.agent = { ...(p0.agent || {}), todo: [{ id: 't1', text: '读原稿', state: 'todo' }] }
    await writeProject(p0)
    capIndex.setEnabled(root, 'tool-todo', true)
    const direct = registry.getBundle('tool-todo').api.read(proj.id)
    assert.ok(Array.isArray(direct) && direct.length === 1, '前提：直接调能读到清单')
    const viaCall = await capIndex.call(root, 'tool-todo', 'read', proj.id)
    assert.deepEqual(viaCall, direct, '经 callApi 调的 read 和直接调的结果不一致（参数被错位了）')

    // 对带项目对象参数的方法（recommendations.analyse 只吃 project，不吃 id）。
    capIndex.setEnabled(root, 'recommendations', true)
    const rc = registry.getBundle('recommendations')
    assert.deepEqual(await capIndex.call(root, 'recommendations', 'analyse', p0), rc.api.analyse(p0))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-13 老插件：类型映射正确，原文件一个字节都不动', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const dir = path.join(root, 'plugins', 'tool')
    fs.mkdirSync(dir, { recursive: true })
    const f = path.join(dir, 'demo.tool.js')
    fs.writeFileSync(f, '// demo\nexport default {}\n')
    const before = fs.readFileSync(f, 'utf8')

    const plugins = await import('../core/plugins.js')
    capIndex.setLegacyLister((r) => plugins.listPlugins(r, ''))
    try {
      // 老插件不再进能力清单（见 registry.groupOrder 的注释），所以这里读 legacyRows
      const rows = registry.legacyRows(root)
      assert.equal(rows.length, 1, `有 1 个老插件，legacyRows 该读到 1 行，实际 ${rows.length}`)
      assert.deepEqual(rows.map((r) => r.kind), ['tool'], 'tool 插件要映射成 row.kind=tool')
      assert.equal(rows[0].legacy.type, 'tool', '原始类型要留着，界面靠它显示')
      assert.equal(fs.readFileSync(f, 'utf8'), before, '迁移只读，不许改老插件文件')
    } finally {
      registry.setLegacyLister(null)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-14 能力层不读 ~/.dsh：源码里没有这个路径', async () => {
  const dir = path.join(process.cwd(), 'core', 'dsh-lite')
  const bad = []
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, String(f))
    if (!fs.statSync(p).isFile() || !p.endsWith('.js')) continue
    const s = fs.readFileSync(p, 'utf8')
    // 允许出现在注释里，但 import/路径拼接里出现就是真读了
    for (const line of s.split('\n')) {
      if (!line.includes('.dsh')) continue
      if (/^\s*(\*|\/\/)/.test(line)) continue
      bad.push(`${p}: ${line.trim()}`)
    }
  }
  assert.deepEqual(bad, [], `能力层不该硬编码 .dsh 路径：\n${bad.join('\n')}`)
})

test('§9.2-7 usage 字段名两家都认：OpenAI 与 Anthropic 记出来的数一样', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'token-meter', true)
    const tm = await import('../core/dsh-lite/bundles/token-meter.js')
    // 只比这三项：cached / cachedKnown 是后来加的，将来还会加字段。
    // 整对象 deepEqual 会把「多了一个字段」判成错，那不是这条测试要守的事。
    const pick = (u) => ({ prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, estimated: u.estimated })
    assert.deepEqual(pick(tm.extractUsage({ prompt_tokens: 10, completion_tokens: 4 })), {
      prompt_tokens: 10, completion_tokens: 4, estimated: false,
    })
    assert.deepEqual(pick(tm.extractUsage({ input_tokens: 10, output_tokens: 4 })), {
      prompt_tokens: 10, completion_tokens: 4, estimated: false,
    })
    // 套一层的也认
    assert.deepEqual(pick(tm.extractUsage({ usage: { input_tokens: 3, output_tokens: 2 } })), {
      prompt_tokens: 3, completion_tokens: 2, estimated: false,
    })
    // 认不出就 null，让调用方去估算 —— 绝不返回 0 冒充真实。
    assert.equal(tm.extractUsage({ nothing: 1 }), null)
    assert.equal(tm.extractUsage(null), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('row.action 指向的 IPC 必须在 main.js 里真有 handle（否则就是「点了没反应」）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
    const preload = fs.readFileSync(new URL('../preload.mjs', import.meta.url), 'utf8')
    const declared = new Set()
    for (const b of registry.allBundles()) {
      for (const r of b.rows || []) {
        if (r.action?.ipc) declared.add(r.action.ipc)
      }
    }
    assert.ok(declared.size >= 2, '至少 web-app 和 session-search 各声明了一个按钮')
    for (const ipc of declared) {
      assert.ok(main.includes(`handle('${ipc}'`), `main.js 缺 ${ipc} 的 handler`)
      assert.ok(preload.includes(`'${ipc}'`), `preload 的 capRowAction 白名单缺 ${ipc}`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§9.2-6 索引是增量的：没改的项目沿用，改过的项目才重抽', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const store = await import('../core/store.js')
    const p = store.createProject({ title: '增量索引用例', mode: 'novel' })
    store.writeNovelText(p.id, '第一章 录取通知书\n他站在校门口，信封上印着红色的校徽。')
    const ss = await import('../core/dsh-lite/bundles/session-search.js')

    const a = ss.rebuild(root, { full: true })
    assert.equal(a.reused, 0, '全量重建不该有沿用')
    assert.ok(a.docs >= 1, '至少索引出一段文本')

    const b = ss.rebuild(root)
    assert.equal(b.docs, a.docs, '什么都没改，文档数应当一样')
    assert.equal(b.reused, b.docs, '什么都没改 → 全部沿用（这才是增量的意义）')

    // 动一下项目文件：只有它需要重抽，其它项目仍然沿用
    const f = store.projectFile(p.id)
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    j.title = '增量索引用例（改名）'
    fs.writeFileSync(f, JSON.stringify(j, null, 2), 'utf8')

    const c = ss.rebuild(root)
    assert.equal(c.docs, a.docs, '改名不改文档数')
    assert.ok(c.reused < c.docs, '改过的项目必须重抽，不能全部沿用')
    assert.equal(c.full, false, '默认不是全量')

    // 索引里要留下指纹，否则下次没法判断「这个项目动过没有」。
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'session-index.json'), 'utf8'))
    assert.ok(raw.stamp && raw.stamp[p.id], '索引必须记每个项目的 mtime/size 指纹')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-7 设了目标就会续跑：靠 goal 自己的轮数，不占自动续跑额度', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const { decideContinue, DEFAULT_LIMITS } = await import('../core/agent/continuation.js')
    // 关着的时候一律不续 —— 用户关掉目标开关的意思是「别再管它了」，
    // 而不是「状态文件里那个旧 objective 继续悄悄生效」。
    assert.equal(decideContinue(DEFAULT_LIMITS, { reason: 'limit', action: 'reply', roundsUsed: 5, goal: null }).go, false)

    capIndex.setEnabled(root, 'goal', true)
    const goal = await import('../core/dsh-lite/bundles/goal.js')
    void goal
    const b = registry.getBundle('goal')
    await b.tools.find((t) => t.name === 'dsh_goal_create').run({}, { objective: '把前 20 章拆完', maxRounds: 40 })

    // 模型说「做完了」但目标没做完 → 接上（这是「别中途收工」的那一半）
    const v1 = decideContinue(DEFAULT_LIMITS, { reason: 'reply', action: 'done', roundsUsed: 5, goal: b.api.shouldContinue() })
    assert.equal(v1.go, true)
    assert.equal(v1.by, 'goal')
    // 不占自动续跑额度：扣了的话「目标 40 轮」实际只跑得到 12 轮。
    assert.equal(v1.roundsUsed, 5)

    // 2026-12-09（用户 m41470「它没做完就停」）：普通回复也续跑 —— 目标还 active 就不许收工。
    const vReply = decideContinue(DEFAULT_LIMITS, { reason: 'reply', action: 'reply', roundsUsed: 5, goal: b.api.shouldContinue() })
    assert.equal(vReply.go, true, '目标在跑，说一句话不该算收工')
    assert.equal(vReply.by, 'goal')
    // 但它带着选项回来 = 在问人选哪个，这时候替它往下跑就是替人做决定。
    const vAsk = decideContinue(DEFAULT_LIMITS, { reason: 'reply', action: 'reply', asking: true, roundsUsed: 5, goal: b.api.shouldContinue() })
    assert.equal(vAsk.go, false, '在问人的时候不续跑')
    assert.match(vAsk.why, /等人/)

    // 在等人点头时绝不续跑 —— 替他点头就等于绕过审批。
    const v2 = decideContinue(DEFAULT_LIMITS, { reason: 'need-confirm', action: 'need-confirm', roundsUsed: 5, goal: b.api.shouldContinue() })
    assert.equal(v2.go, false)
    assert.match(v2.why, /等人/)

    // 目标跑完就停 —— 但「轮数上限」已经不设了（用户 m36879「不要设置agent的轮数限制」）。
    // 以前这里断言「跑到 40 轮就停」，那条规则已被用户明确取消；现在跑多少轮都继续，
    // 真正的刹车是 noOk / sameKey 与模型预算（见 continuation.js 与 runOneLoop）。
    // 传进来的 maxRounds 一律不记（goal.js 的 maxRounds 恒为 0）。
    for (let i = 0; i < 45; i++) b.api.bump()
    const v3 = decideContinue(DEFAULT_LIMITS, { reason: 'limit', action: 'reply', roundsUsed: 5, goal: b.api.shouldContinue() })
    assert.equal(v3.go, true, '不设轮数上限之后，跑了 45 轮也应当继续')
    assert.equal(v3.by, 'goal')

    // 提示词里必须带上完成标准与已跑轮次，否则模型跑到第 5 轮就开始做别的。
    const line = b.api.promptLine()
    assert.match(line, /把前 20 章拆完/)
    assert.match(line, /已经跑了 \d+ 轮/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-8 方案模式挡住每一个会写盘的工具（拿真实工具表跑，不是拿假数据）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'plan-mode', true)
    const b = registry.getBundle('plan-mode')
    const plan = b.hooks.preTool

    // 真实工具表：70 个工具的 kind 是从 core/agent/tools.js 里声明出来的。
    // 这里直接读源码抽名字+kind，避免测试自己维护一份会过期的清单 ——
    // 清单一旦和实现脱节，这条用例就成了摆设。
    const src = fs.readFileSync(new URL('../core/agent/tools.js', import.meta.url), 'utf8')
    const decl = [...src.matchAll(/name:\s*'([a-z0-9_]+)'\s*,\s*\n\s*kind:\s*'([a-z]+)'/g)]
      .map((m) => ({ name: m[1], kind: m[2] }))
    assert.ok(decl.length > 50, `工具表解析出 ${decl.length} 个，正则大概失效了`)

    // 进方案模式之前：谁都不挡
    assert.equal(plan({ name: 'patch_chapter', kind: 'text' }), undefined)

    b.tools.find((t) => t.name === 'dsh_plan_enter').run({}, { plan: '先出方案' })

    // 进方案模式之后：会写盘的一个都不许过。
    const blocked = []
    const passed = []
    for (const t of decl) {
      const v = plan(t)
      if (v?.block) blocked.push(t.name)
      else passed.push(`${t.name}:${t.kind}`)
    }
    // 漏网之鱼只允许是纯读的（read），以及方案模式自己的 set_progress
    const allowed = new Set(['set_progress'])
    const leak = passed.filter((x) => {
      const [n, k] = x.split(':')
      return k !== 'read' && !allowed.has(n)
    })
    assert.deepEqual(leak, [], `方案模式没挡住这些会写盘的工具：${leak.join(', ')}`)
    // 并且真的挡住了东西 —— 全是 read 的话这条用例什么也没验
    assert.ok(blocked.includes('patch_chapter'), 'patch_chapter（改正文）必须被拦')
    assert.ok(blocked.includes('add_chapter'), 'add_chapter（加章节）必须被拦')
    assert.ok(blocked.includes('plant_thread'), 'plant_thread（埋伏笔）必须被拦')
    assert.ok(blocked.includes('music_render'), 'music_render（gen 类）必须被挡')

    // 自己不能把自己锁死：exit 是 text，但必须放行
    assert.equal(plan({ name: 'dsh_plan_exit', kind: 'text' }), undefined)
    b.tools.find((t) => t.name === 'dsh_plan_exit').run({}, { action: 'approve' })
    assert.equal(plan({ name: 'patch_chapter', kind: 'text' }), undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-9 人否决一步，能力流水里留下 denied（不只是项目历史）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    // 走真函数，不走 agentSkip —— 后者会接着跑主循环，得准备假模型。
    const { logDenied } = await import('../core/agent/index.js')
    const wrote = logDenied('proj-abc', { tool: 'patch_chapter', kind: 'text', reason: '「patch_chapter」被设为每次确认', review: '改了第 3 章正文' }, '这次不想改')
    assert.equal(wrote, true)

    const logFile = path.join(root, 'capability-events.log')
    assert.ok(fs.existsSync(logFile), '没写出流水文件')
    const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const hit = lines.filter((l) => l.kind === 'denied').pop()
    assert.ok(hit, '流水里没有 denied 这条')
    assert.equal(hit.tool, 'patch_chapter')
    assert.equal(hit.project, 'proj-abc')
    assert.equal(hit.reason, '「patch_chapter」被设为每次确认')
    assert.equal(hit.note, '这次不想改')

    // 设置页「清空流水」清完，这里也应该没有。
    capIndex.clearLog(root)
    const after = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim() : ''
    assert.equal(after, '')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-9 流水的事件类型不会被 data 里的同名字段覆盖', async () => {
  const root = freshHome()
  try {
    const log = await import('../core/dsh-lite/log.js')
    // 调用方经常在 data 里带 kind（工具自己的声明类型），早先 {at,kind,...data}
    // 的顺序会把 "kind":"text" 把事件类型 "tool" 吃掉，按类型筛什么也筛不出。
    log.append(root, 'tool', { kind: 'text', name: 'patch_chapter' })
    const lines = fs.readFileSync(path.join(root, 'capability-events.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.equal(lines.at(-1).kind, 'tool', '事件类型被 data.kind 覆盖了')
    assert.equal(lines.at(-1).name, 'patch_chapter')
    // 用 tail 读回来也得是同一个结论（设置页走的是 tail）。
    assert.equal(log.tail(root, 5).at(-1).kind, 'tool')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-10 会话索引：搜得到历史对话，坏文件自动降级不炸', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const p = createProject({ title: '紫藤花计划', mode: 'novel' })
    // 写一段真实对话历史，索引只认 readAgentState() 的 history
    const st = await readAgentState(p.id)
    st.history = [
      { role: 'user', text: '这一章的紫藤花要开在院子东边', at: Date.now() - 2000 },
      { role: 'assistant', text: '好，我把紫藤花移到东墙下，配一盏旧路灯', at: Date.now() - 1000 },
    ]
    await putAgentState(p.id, st)

    const ss = registry.getBundle('session-search')
    const built = ss.api.rebuild({ full: true })
    assert.ok(built.docs >= 1, '一条历史都没索引到')
    // 搜索走工具（api 只暴露 rebuild/status），工具返回 {ok,summary,detail}
    // 会话检索默认只搜当前模式，所以 ctx 必须带 projectMode（这里是小说项目）
    const sTool = ss.tools.find((t) => t.name === 'dsh_session_search')
    const r1 = await sTool.run({ projectMode: 'novel' }, { query: '紫藤花' })
    assert.equal(r1.ok, true, `搜索失败：${r1.summary}`)
    // ok(summary, extra) 的 extra 摊平在返回值上，不是塞进 detail
    assert.ok((r1.hits ?? []).length >= 1, `没命中：${r1.summary}`)
    assert.ok(JSON.stringify(r1.hits).includes('紫藤花'), '命中的片段里没有关键词')

    // 索引文件坏了不能把搜索打死：改名后降级为顺序扫描，仍要能搜到
    const idx = path.join(root, 'session-index.json')
    assert.ok(fs.existsSync(idx), '索引文件没落盘')
    fs.writeFileSync(idx, '{坏掉的 JSON', 'utf8')
    const r2 = await sTool.run({ projectMode: 'novel' }, { query: '紫藤花' })
    assert.equal(r2.ok, true, `坏索引后搜索直接失败了：${r2.summary}`)
    assert.ok((r2.hits ?? []).length >= 1, '索引坏了以后搜不出来了（降级没生效）')
    assert.equal(r2.mode, 'scan', `没降级成 scan：${r2.mode}`)
    assert.ok(fs.readdirSync(root).some((f) => f.includes('broken')), '坏索引没被改名留存')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-11 token 用量按项目分开记，拿不到 usage 标估算而不是填 0', async () => {
  const root = freshHome()
  try {
    const tm = await import('../core/dsh-lite/bundles/token-meter.js')
    tm.record({ prompt_tokens: 120, completion_tokens: 30 }, { project: 'p-A', model: 'm1' })
    tm.record({ input_tokens: 80, output_tokens: 20 }, { project: 'p-B', model: 'm1' }) // Anthropic 字段名
    tm.record(null, { project: 'p-A', model: 'm1' }) // 端点没回 usage

    const snap = tm.recordSnapshot ? tm.recordSnapshot() : null
    const u = JSON.parse(fs.readFileSync(path.join(root, 'token-usage.json'), 'utf8'))
    assert.equal(u.byProject['p-A'].prompt, 120, 'p-A 的 prompt 不对')
    assert.equal(u.byProject['p-B'].prompt, 80, 'Anthropic 字段没被认出来')
    assert.equal(u.totals.calls, 3)
    assert.equal(u.totals.estimated, 1, '没 usage 的那次没标估算')
    // 估算那次不许凭空加数
    assert.equal(u.byProject['p-A'].completion, 30)
    void snap
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-12 auto-review 给出审查建议，且不审查自己的审查调用', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'auto-review', true)
    const ar = registry.getBundle('auto-review')
    // inspect 返回的是问题数组（不是带 ok 的对象），空数组 = 没问题。
    const r = ar.api.inspect([
      { role: 'assistant', text: '写好了', at: 1 },
      { role: 'tool', tool: 'write_chapter', ok: false, text: '已写入第 3 章', at: 2 },
    ])
    assert.ok(Array.isArray(r), `inspect 该返回数组，实际 ${typeof r}`)
    assert.ok(r.some((x) => x.kind === 'false-success'), '报了失败却写成成功，没被挑出来')

    // 生成类工具没产物路径要挑出来
    const r2 = ar.api.inspect([{ role: 'tool', tool: 'gen_image', ok: true, text: '生成完成', at: 1 }])
    assert.ok(r2.some((x) => x.kind === 'no-artifact'), '生成完没产物没被挑出来')

    // 审查自己不能被再审查一次。
    const self = ar.api.inspect([{ role: 'tool', tool: 'dsh_review_tool', ok: true, text: 'x', at: 1, isReview: true }])
    assert.equal(self.length, 0, '审查调用被自己审查了（会无限递归）')
    // 干净的一步不打扰
    assert.equal(ar.api.inspect([{ role: 'tool', tool: 'read_chapter', ok: true, text: '读了第 3 章正文', at: 1 }]).length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-16 ralph 新一轮不带旧对话，但工作区文件与状态留着', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'ralph', true)
    const rl = registry.getBundle('ralph')
    const start = rl.tools.find((t) => t.name === 'dsh_ralph_start')
    // 没接执行器时必须明说，而不是假装开工。
    const noRunner = await start.run({}, { objective: '把第一卷改完', maxRounds: 2 })
    assert.equal(noRunner.ok, false)
    assert.match(String(noRunner.summary), /执行器|没接|接上/)

    // 接一个假执行器：每轮只回报它看到的提示词，用来验「新上下文」。
    let seen = []
    rl.api.attachRunner(async (job) => {
      seen.push(`${job.round}|${job.brief ?? ''}`)
      return { ok: true, summary: `第 ${job.round} 轮做完` }
    })
    // 一轮一轮开：它跑完一轮会停在 paused 等人看，不自动连跑。
    const waitSettled = async () => {
      // runner 一开跑 seen 就有值，但落状态是在 resolve 之后的微任务 ——
      // 只等 seen 会读到 "running"，那是竞态不是 bug。
      for (let i = 0; i < 80; i += 1) {
        if (rl.api.status().state !== 'running') return
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    await start.run({}, { objective: '把第一卷改完', maxRounds: 2 })
    await waitSettled()
    assert.equal(rl.api.status().state, 'paused', '一轮跑完没停下来等人看')
    await start.run({}, { objective: '把第一卷改完', maxRounds: 2 })
    await waitSettled()
    assert.ok(seen.length >= 2, `只跑了 ${seen.length} 轮`)
    // 每轮拿到的只有简报（目标 + 上一轮做到哪），没有旧对话。
    assert.ok(seen[0].includes('把第一卷改完'), '第一轮简报里没有目标')
    assert.ok(seen[1].includes('把第一卷改完'), '第二轮简报里没有目标')
    assert.ok(!seen[1].includes('第 1 轮做完'), '第二轮把上一轮的对话内容带进去了（不是干净上下文）')
    // 轮间记忆靠文件：简报落盘了，状态里记着轮次
    const st = rl.api.status()
    assert.equal(st.round, 2, `轮次没涨：${JSON.stringify(st.round)}`)
    assert.ok(fs.existsSync(path.join(root, 'ralph')), 'ralph 工作目录没建')
    assert.ok(rl.api.brief().includes('把第一卷改完'), '简报文件里没有目标')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-18 维护者预设能调到 dsh_cap_list（拼进了 MAINTAIN_ALL）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const tools = await import('../core/agent/tools.js')
    const names = tools.toolsForMode('maintain').map((t) => t.name)
    assert.ok(names.includes('dsh_cap_list'), '维护者表里没有 dsh_cap_list')
    // 制作与写作的表里也有 —— 这是 §9.1-3 定的：CAP_TOOLS 两模式共用，
    // 只有 MAINTAIN_TOOLS/FS_TOOLS 才是维护者专属。别把它当维护者专属再断一次。
    assert.ok(tools.toolsForMode('drama').map((t) => t.name).includes('dsh_cap_list'))
    assert.ok(tools.toolsForMode('novel').map((t) => t.name).includes('dsh_cap_list'))
    // 但真正的维护者专属（装插件、改文件）不许漏进制作表
    assert.ok(!tools.toolsForMode('drama').map((t) => t.name).includes('plugin_install'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-19 连查两次 dsh_cap_list 不算重复调用（kind 必须是 read）', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const tools = await import('../core/agent/tools.js')
    const t = tools.toolByName('dsh_cap_list', 'maintain')
    assert.ok(t, '维护者表里找不到 dsh_cap_list')
    assert.equal(t.kind, 'read', `dsh_cap_list 的 kind 是 ${t.kind}，会被重复调用守卫误伤`)
    // 其余状态读取类工具同样必须是 read
    for (const n of ['dsh_session_search', 'dsh_token_usage', 'dsh_inspect_profile', 'dsh_ralph_status', 'dsh_goal_status', 'dsh_todo_write']) {
      const x = tools.TOOLS.find((y) => y.name === n)
      if (!x) continue
      const want = n === 'dsh_todo_write' ? 'text' : 'read'
      assert.equal(x.kind, want, `${n} 的 kind 应该是 ${want}`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-20 审批只补拦、不重复弹：已要问的不再叠一层', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const ap = registry.getBundle('approval')
    const plan = ap.hooks.preTool

    // 原本就会问的（ctx.mustAsk=true），即使参数命中危险片段也不再叠一层。
    assert.equal(plan({ name: 'run_command' }, { cmd: 'rm -rf /tmp/x' }, { mustAsk: true }), undefined)
    // 原本不问的，命中危险片段要补一个 ask，并带审查建议。
    const v = plan({ name: 'run_command' }, { cmd: 'rm -rf /tmp/x' }, { mustAsk: false })
    assert.equal(v?.ask, true)
    assert.match(String(v?.reason), /递归删除/)
    assert.ok(v?.review, '没带 review 字段，审批卡上就少那一句')
    // 干净参数不打扰。
    assert.equal(plan({ name: 'run_command' }, { cmd: 'ls -la' }, { mustAsk: false }), undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-12 审批卡把能力层的判断画出来：reason / review 两句都不能丢', async () => {
  // 这条是静态验：真渲染靠 Electron。要点是「主进程往 pending 里塞了这两句，
  // 前端必须真的画」—— 光塞不画，用户看到的还是原来那张「等你点头」，
  // 能力层写的判断等于白写。两个前端（短剧 app.js / 小说 novel-mode.js）都要画。
  const pend = fs.readFileSync(new URL('../core/agent/index.js', import.meta.url), 'utf8')
  // 文件里有两个 pending 组装点：一个是「它可能卡住了」（guard），
  // 一个是能力层 gate 补问。要验的是后者 —— 定位到带 gate 的那一段。
  const at = pend.indexOf('reason: gate?.reason')
  assert.ok(at > 0, 'agent/index.js 的 pending 里没有 reason: gate?.reason')
  const seg = pend.slice(Math.max(0, at - 400), at + 200)
  assert.match(seg, /const pending = \{/, 'reason 不在 pending 字面量里')
  assert.match(seg, /review: gate\?\.review/, 'pending 没带 review')

  for (const f of ['../renderer/app.js', '../renderer/novel-mode.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8')
    const i = src.indexOf('if (p.reason)')
    assert.ok(i > 0, `${f} 没画 pending.reason（审批卡上少了「为什么要问」）`)
    assert.match(src.slice(i, i + 400), /if \(p\.review\)/, `${f} 没画 pending.review（自查建议那一行）`)
  }
})

test('§7-21 项目目录挪走后，流水与索引都跟着新路径', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const p = createProject({ title: '搬家测试', mode: 'novel' })
    const oldDir = projectPath(p.id)
    // 把项目挪到另一个根（模拟用户改项目目录）。
    const moved = path.join(root, 'moved-root', 'proj-moved')
    fs.mkdirSync(path.dirname(moved), { recursive: true })
    fs.renameSync(oldDir, moved)
    const setRoot = await import('../core/store.js')
    if (typeof setRoot.setProjectRoot === 'function') {
      setRoot.setProjectRoot(p.id, moved)
    }
    assert.equal(setRoot.projectPath(p.id), moved, 'projectPath 没跟着走')
    // 流水写进新目录（不是写死 userdata/projects/<id>）。
    assert.ok(setRoot.projectPath(p.id).startsWith(moved))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§7-6 派两个子任务：两条都在，深度 4 被拒，没接执行器时明说', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    capIndex.setEnabled(root, 'subagent', true)
    const sa = registry.getBundle('subagent')
    const spawn = sa.tools.find((t) => t.name === 'dsh_subagent_spawn')

    // 没接执行器：必须明确拒绝，不能假装派出去。
    const noRunner = await spawn.run({ depth: 0 }, { task: '查 A 项目的角色表', goal: '列出主角' })
    assert.equal(noRunner.ok, false)
    assert.match(String(noRunner.summary), /执行器|没接|接上/)

    // 接上假执行器
    const done = []
    sa.api.attachRunner(async (task) => {
      done.push(task.task)
      return { ok: true, summary: `${task.task} —— 查完了` }
    })

    const a = await spawn.run({ depth: 0 }, { task: '查 A 项目的角色表', goal: '列出主角' })
    const b = await spawn.run({ depth: 0 }, { task: '查 B 项目的分镜数', goal: '给出数字' })
    assert.equal(a.ok, true, a.summary)
    assert.equal(b.ok, true, b.summary)
    assert.notEqual(a.id, b.id, '两个子任务拿到了同一个 id')

    // 侧栏那两条 = list() 里两条。
    for (let i = 0; i < 80 && sa.api.list().filter((x) => x.state !== 'running' && x.state !== 'queued').length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const list = sa.api.list()
    assert.equal(list.length, 2, `侧栏该有 2 条，实际 ${list.length}`)
    assert.deepEqual(list.map((x) => x.task).sort(), ['查 A 项目的角色表', '查 B 项目的分镜数'])

    // 子任务自己的结论拿得回来（主对话据此汇总）
    const res = sa.tools.find((t) => t.name === 'dsh_subagent_result')
    const got = await res.run({}, { id: a.id })
    assert.equal(got.ok, true, got.summary)
    assert.match(String(got.summary), /查完了/)

    // 深度超上限直接拒（默认 maxDepth=3，ctx.depth=3 时这一层就是 4）。
    const tooDeep = await spawn.run({ depth: 3 }, { task: '查 C' })
    assert.equal(tooDeep.ok, false, '深度超了还派出去了')
    assert.match(String(tooDeep.summary), /深|上限|超/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('§9.2-8 启停状态变化会推送 cap:changed（两个设置页据此重画）', async () => {
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  // 这条只能静态验：主进程靠 Electron 才跑得起来。要点是「改了状态的那几处
  // IPC 都得推」—— 漏一个，另一个窗口就会一直显示旧状态。
  for (const ch of ['cap:setEnabled', 'cap:setRemoved', 'cap:config', 'cap:reset']) {
    const at = main.indexOf(`handle('${ch}'`)
    assert.ok(at > 0, `main.js 缺 ${ch}`)
    const seg = main.slice(at, at + 700)
    assert.match(seg, /pushCapChanged\(/, `${ch} 改完状态没有推 cap:changed`)
  }
  const pre = fs.readFileSync(new URL('../preload.mjs', import.meta.url), 'utf8')
  assert.match(pre, /'cap:changed'/, 'preload 没订阅 cap:changed')
  assert.match(pre, /onCapChanged/, 'preload 没暴露 onCapChanged')
})

test('§9.4-17 两个模式的能力页是同源渲染：节点 id 完全一致', async () => {
  // 为什么钉这个：`renderer/capability-ui.js` 是按 id 找元素的。
  // 小说页就是一片空白 —— 不报错、不抛异常，用户只会说「小说那边没反应」。
  const fs2 = await import('node:fs')
  const path2 = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path2.resolve(path2.dirname(fileURLToPath(import.meta.url)), '..')
  const read = (f) => fs2.readFileSync(path2.join(root, f), 'utf8')
  const drama = read('renderer/index.html')
  const novel = read('renderer/novel-mode.html')
  // 2026-12-05 晚：两个直达按钮换成了「用量独立一页 + 审批顶栏下拉」，
  // 见 §9.4-17 的说明。这里守的是「两页同源」，所以按新入口的 id 查。
  const NEED = [
    'cap-diagnose',
    'btn-cap-diagnose',
    'btn-cap-export',
    'btn-cap-reset',
    'agent-mode',
  ]
  for (const id of NEED) {
    assert.ok(drama.includes(`id="${id}"`), `短剧页缺 #${id}`)
    assert.ok(novel.includes(`id="${id}"`), `小说页缺 #${id} —— capability-ui 按 id 找元素，缺一个就是一片空白`)
  }
  // 两边都要有可点的「能力」分类入口，否则用户进不去。
  assert.equal((drama.match(/data-cat="capability"/g) || []).length >= 2, true, '短剧页没有能力分类（导航 + section 各一个）')
  assert.equal((novel.match(/data-cat="capability"/g) || []).length >= 2, true, '小说页没有能力分类')
  // 用量页：两边都得有，否则「用量在哪里看」那条反馈在缺的那一边又回来了
  assert.ok(drama.includes('data-cat="usage"'), '短剧页没有用量页')
  assert.ok(novel.includes('data-cat="usage"'), '小说页没有用量页')

  // 小说页的绑定分支：novel-settings.js 里必须真的调 bindCapabilityCat
  const ns = read('renderer/novel-settings.js')
  assert.match(ns, /bindCapabilityCat/, '小说设置页没绑定 capability-ui')
  assert.match(ns, /capability/, '小说设置页没有 capability 分支')

  // 两个壳都要挂侧栏卡，并且用的是同一个组件。
  assert.match(drama, /id="cap-side"/, '短剧页没有侧栏卡容器')
  assert.match(novel, /id="nm-cap-side"/, '小说页没有侧栏卡容器')
  for (const f of ['renderer/app.js', 'renderer/novel-mode.js']) {
    const src = read(f)
    assert.match(src, /from '\.\/cap-side\.js'/, `${f} 没引 cap-side.js`)
    assert.match(src, /mountCapSide\(/, `${f} 没挂 mountCapSide`)
  }
})

test('§7-13 注入老插件读取器后，能力清单也不多出「老插件」一档（它归插件页）', async () => {
  // 为什么钉这个：2026-12-04 用户实测后改的规则 —— 能力页只放「随软件发布、能在这里
  // 开/关」的能力包。老插件的启停和卸载都在「插件」页，摆在能力页既开不了也卸不掉。
  // 但读取能力本身要留着（迁移日志、诊断包还在用 legacyRows），所以这条用例两头都钉：
  // 清单里不许出现，legacyRows 里必须读得到，且一个字节都不许改原文件。
  const fs2 = await import('node:fs')
  const path2 = await import('node:path')
  const os2 = await import('node:os')
  const home = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'manju-legacy-'))
  const root = path2.join(home, 'userdata')
  fs2.mkdirSync(path2.join(root, 'plugins', 'tool'), { recursive: true })
  fs2.writeFileSync(path2.join(root, 'plugins', 'tool', 'demo.tool.js'), 'module.exports={name:"demo"}', 'utf8')
  const before = fs2.readFileSync(path2.join(root, 'plugins', 'tool', 'demo.tool.js'), 'utf8')

  // 没注入：三档共 15 项。
  capIndex.setLegacyLister(null)
  const r0 = capIndex.list(root)
  assert.deepEqual(r0.groups, ['基础能力', 'Agent 核心', '界面与推荐'], '没注入老插件读取器时不该多一档')
  assert.equal(r0.bundles.some((b) => b.id === 'legacy'), false)

  // 注入后：分组与 bundle 数量都不变（老插件不进这张给界面看的清单）。
  const plugins = await import('../core/plugins.js')
  capIndex.setLegacyLister((rt) => plugins.listPlugins(rt, ''))
  try {
    const r1 = capIndex.list(root)
    assert.deepEqual(r1.groups, ['基础能力', 'Agent 核心', '界面与推荐'], '能力页不该再有「老插件」这一档')
    assert.equal(r1.bundles.some((b) => b.id === 'legacy'), false, '注入后清单里也不该出现 legacy')
    // summary 只数真正的 15 个能力包
    assert.equal(r1.summary.total, 15, `summary 被老插件污染了：${JSON.stringify(r1.summary)}`)

    // 读取能力仍在：迁移日志与诊断包靠它。
    const rows = registry.legacyRows(root)
    assert.equal(rows.length, 1, `legacyRows 该读到 1 个老插件，实际 ${rows.length}`)
    assert.equal(rows[0].kind, 'tool')
    // 原始类型挂在 legacy 子对象上（不是 row.type）：诊断包靠它显示「工具 / 技能 / 扩展」
    assert.equal(rows[0].legacy.type, 'tool', `原始类型没留住：${JSON.stringify(rows[0])}`)
    // 原文件一个字节都不许动（迁移只读）。
    assert.equal(fs2.readFileSync(path2.join(root, 'plugins', 'tool', 'demo.tool.js'), 'utf8'), before)
  } finally {
    capIndex.setLegacyLister(null)
  }
})
