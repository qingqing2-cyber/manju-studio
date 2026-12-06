/**
 * 界面切换自测（离屏）—— 不抢用户鼠标，直接把真渲染进程拉起来点那几个按钮。
 *
 * 为什么用离屏：真软件的窗口可能正被人用着（或者被别的程序盖住），
 * 靠截屏 + 模拟点击既不可靠又会打断人。这里用 BrowserWindow({show:false})
 * 加载同一个 renderer/index.html + 真 preload，然后在页面里直接调 DOM 的
 * click() —— 走的是完全相同的代码路径，但没有一个像素会跑到屏幕上。
 *
 * 验的是三件最容易错的事：
 *   ① 切换器能把 state.who 换过去，按钮的 active 跟着变
 *   ② 换过去之后消息区是**剪辑师**的（不是把制作 Agent 的历史照搬过来）
 *   ③ 输入框的 placeholder 和发送按钮的文字跟着换
 *
 * 跑法：electron core/concat/ui.test.mjs
 */

// electron 33（Node 20.18）的 ESM 加载器在 preparse 阶段拿不到 electron 内置模块的
// exports，`import { app } from 'electron'` 会 TypeError。走 createRequire 从 CJS 侧取。
import { createRequire } from 'node:module'
const { app, BrowserWindow, ipcMain } = createRequire(import.meta.url)('electron')
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

let bad = 0
const ok = (m) => console.log(`  ✓ ${m}`)
const no = (m) => {
  bad++
  console.log(`  ✗ ${m}`)
}

app.whenReady().then(async () => {
  // ---- 把界面需要的 IPC 全打成桩。目的不是验业务，是让页面能起来。
  const project = {
    id: 'uiproj',
    title: '界面自测项目',
    aspectRatio: '9:16',
    style: 'cel',
    stage: 'shots',
    chapters: [{ id: 'C01', name: '第一章', shotIds: ['C01-S01'], source: 'x' }],
    characters: [],
    shots: [{ id: 'C01-S01', chapterId: 'C01', duration: 2 }],
    // 制作 Agent 有一段历史：切到剪辑师之后这段**不该**出现在屏幕上
    agent: {
      mode: 'step',
      history: [{ role: 'user', text: '制作Agent的旧话', at: 1 }],
      pending: null,
    },
  }

  const stub = (ch, fn) => ipcMain.handle(ch, async () => ({ ok: true, data: fn ? fn() : {} }))

  stub('project:list', () => [])
  stub('project:read', () => project)
  stub('config:get', () => ({
    llm: { active: 'x', providers: {} },
    image: { active: 'x', providers: {} },
    video: { active: 'x', providers: {} },
    tts: { active: 'x', providers: {}, rate: '+0%' },
    edit: { providerId: '', model: '' },
    ffmpeg: { path: '' },
    concat: { path: '' },
    styles: {},
    agent: { maxSteps: 200, autoContinue: true, autoContinueRounds: 2 },
  }))
  stub('config:paths', () => ({ dataRoot: ROOT, projectsRoot: ROOT }))
  stub('ui:get', () => ({}))
  stub('styles:list', () => [])
  stub('flow:taskState', () => [])
  stub('flow:pendingFormIdentities', () => ({ roles: 0, cards: 0 }))
  // 主题：页面一起来就会把深浅色告诉主进程去改窗口按钮条，不打桩会在控制台刷
  // 「No handler registered for 'ui:titlebar'」，看着像功能坏了，其实只是没桩。
  stub('ui:titlebar', () => ({}))
  // 右上角那个换人控件现在是下拉，选项来自主进程的预设名单（preset:list）。
  // 不打桩的话下拉里只有一行「预设还没读出来」，测试点不到「剪辑师」——
  // 桩必须按 preset:list 的真实形状给（{ active, byRunner, runners, items }）。
  stub('preset:list', () => ({
    active: 'mk',
    byRunner: { maker: 'mk', editor: 'ed' },
    runners: ['maker', 'editor'],
    items: [
      { id: 'mk', name: '制作 Agent', runner: 'maker', builtin: true, description: '写剧本、拆分镜' },
      { id: 'ed', name: '剪辑师', runner: 'editor', builtin: true, description: '管剪辑决定书' },
    ],
  }))
  stub('preset:setActive', () => ({}))
  // 能力总闸：设置页面起来就会问清单 + 拉任务中心，离屏这里给稳定假数据。
  // ---- 能力清单 / 任务中心已搬进主界面弹窗，DOM 换成新 id
  // 桩按 main.js 现在的真实行为给：只返回 ability 组（记账动作已经归任务中心），且带 category。
  stub('flow:actions', () => [
    { action: 'describe', label: '能力清单', kind: 'read', category: '概览', desc: '列出全部能力' },
    { action: 'reviewShots', label: '审分镜表', kind: 'read', category: '出图前检查', desc: '出图前自检' },
    { action: 'lintShots', label: '只审不补', kind: 'read', category: '出图前检查', desc: '只查不补' },
    { action: 'identityLibrary', label: '跨集身份库', kind: 'read', category: '角色一致性', desc: '报跨集冲突' },
    { action: 'mcpServerInfo', label: '反向 MCP 用法', kind: 'read', category: '概览', desc: '只读说明' },
  ])
  ipcMain.handle('flow:call', async (_e, action, payload) => {
    if (action === 'taskCenter') {
      return {
        ok: true,
        data: {
          runs: [],
          stages: ['ingest', 'outline', 'script', 'shots', 'characters', 'images', 'videos', 'voice', 'audios', 'edit', 'deliver'],
          summary: {
            total: 1,
            running: 0,
            paused: 1,
            cancelled: 0,
            done: 0,
            // 真实 taskCenterSummary 返回的是对象，不是数字；桩必须跟着真实形状走，
            // 否则 [object Object] 这类显示 bug 会被桩一直盖住。
            runs: [{
              runId: 'offscreen-run',
              status: 'paused',
              currentStage: 'shots',
              progress: { done: 1, pending: 3, total: 4, pct: 25 },
              lastError: '',
              updatedAt: 1,
            }],
          },
        },
      }
    }
    if (action === 'describe') return { ok: true, data: { actions: [], stages: [], protocolVersion: '2025-11-25' } }
    if (action === 'mcpServerInfo') return { ok: true, data: { readOnly: true, transport: 'stdio', command: 'node mcp-server.mjs [projectId]' } }
    return { ok: true, data: { action, payload, ok: true } }
  })
  stub('caps:group', () => ({}))
  stub('models:nicknames', () => ({}))
  // 首屏还会顺手问一圈「模型 / 编辑 / 增强 / 本地能力 / 账号 / 帧包」的状态。
  // 这些在离屏里没有意义，但不打桩就会在 stderr 刷一大片
  // 「No handler registered for ...」—— 看着像功能坏了，其实是测试没桩。
  //
  // 形状必须跟真 handler 一致：edit:providers / models:localTraits 返回的是**数组**，
  // 给 {} 会让渲染层 (state.editProviders||[]).map 直接抛
  // 「is not a function」，整段设置渲染中断（本轮就是这么挂的）。
  stub('edit:providers', () => [])
  stub('models:localTraits', () => [])
  stub('cap:list', () => [])
  stub('accounts:list', () => [])
  stub('llm:reasoningEfforts', () => ({ efforts: [], support: {} }))
  // 本地语音引擎与几家免费出图账号库：设置页起来就问一句状态。
  // 同样按真实形状给空（账号类返回数组），免得渲染层 .map 抛。
  stub('gsv:status', () => ({}))
  for (const ch of ['wb:accounts', 'doubao:accounts', 'kling:accounts', 'dreamina:accounts']) stub(ch, () => [])
  // 账号卡片的「置顶」标记、豆包宿主条、路径补充信息：都是渲染时顺手问的，
  // 缺桩会在 stderr 刷一屏，测试本身没错但日志没法看。
  stub('accounts:pinned', () => ({}))
  stub('doubao:host', () => ({}))
  stub('localPaths:extras', () => ({}))
  for (const ch of [
    'models:liveSnapshot', 'flow:enhanceConfig', 'comfy:status',
    'ollama:status', 'framepack:status', 'video:providers',
    'tts:providers', 'image:providers',
  ]) stub(ch, () => ({}))
  // 本地服务折叠点开时会真探一次端口；离屏测试给空清单，避免没注册 handler 的报错。
  stub('localServices:list', () => [])

  // 角色一致性体检：假报告 + 真出图调用计数（点检查按钮必须 0 次出图 = 零余额）。
  const pfReport = {
    ok: false,
    allowGenerate: false,
    policy: 'block',
    projectId: 'uiproj',
    shotIds: ['C01-S01', 'S03'],
    blocking: [
      { shotId: 'S03', level: 'error', message: '角色「陌生客」上了分镜却没建身份卡，先补卡再出图' },
      { shotId: 'S03', level: 'error', field: 'visual', message: 'S03 画面描述是空的' },
    ],
    warnings: [
      { shotId: 'C01-S01', level: 'warn', message: '当前通道是纯文生图，参考图不会进画面，人物一致性没保障' },
    ],
    provider: {
      active: { providerId: 'zhipu', kind: 'openai-images', label: '智谱', max: 0 },
      recommended: { providerId: 'doubao', label: '豆包', max: 3 },
      hint: '多角色镜建议切到「豆包」（能吃 3 张参考图）',
    },
    shots: [],
    identity: { ok: false, conflicts: [] },
    checkedAt: '2026-11-15T10:00:00.000Z',
  }
  stub('flow:preflight', () => pfReport)
  // 任务中心单条删除：只删记录，不碰项目
  let deleteRunCalls = 0
  ipcMain.handle('flow:deleteRun', async (_e, pid, runId) => {
    deleteRunCalls++
    return { ok: true, data: { deleted: true, runId, kept: 0 } }
  })
  // 内置 Toonflow：假报告 + Agent 步数/进度 + 出图调用计数（点检查必须 0 次 = 零余额）。
  const tfReport = {
    ok: true,
    offline: true,
    external: false,
    modelCalled: false,
    networkCalled: false,
    balanceUsed: false,
    capability: 'describe',
    capabilities: [
      { name: 'describe', label: '能力清单', readOnly: true },
      { name: 'readCanvas', label: '读项目画布', readOnly: true },
      { name: 'runWorkflow', label: '跑本地节点工作流', readOnly: true },
      { name: 'listMethods', label: '列方法论资源', readOnly: true },
      { name: 'readMethod', label: '读方法论资源', readOnly: true },
    ],
    vendorRoot: 'vendor/toonflow/skills',
    note: '内置能力，不连外部 Toonflow、不需要 Token、不需要它正在运行；全程离线，零余额。',
  }
  stub('flow:toonflow', () => tfReport)
  stub('flow:agentLimits', () => ({ maxSteps: 200, autoContinue: true, autoContinueRounds: 2 }))
  let imageCalls = 0
  ipcMain.handle('flow:shotImage', async () => { imageCalls++; return { ok: true, data: '' } })
  ipcMain.handle('flow:images', async () => { imageCalls++; return { ok: true, data: [] } })
  // 内置工作区：只计数，不真的开窗口；离屏测试验的是「点得到 + 不触发生成」。
  let workspaceCalls = 0
  ipcMain.handle('workspace:open', async (_e, kind) => {
    workspaceCalls++
    return {
      ok: true,
      data: {
        ok: true,
        kind,
        title: kind === 'concat' ? '剪辑决定书工作区' : '章节结构工作区',
        reused: false,
        offline: true,
        external: false,
        modelCalled: false,
        networkCalled: false,
        balanceUsed: false,
      },
    }
  })
  let externalCalls = 0
  stub('shell:openExternal', () => { externalCalls++; return '' })

  // 老 Agent
  stub('flow:agentState', () => ({
    mode: 'step',
    providerId: '',
    pending: null,
    progress: null,
    progressText: '',
    limits: { maxSteps: 200, autoContinue: true, autoContinueRounds: 2 },
    history: [{ role: 'user', text: '制作Agent的旧话', at: 1 }],
    tools: [{ name: 'write_shot', kind: 'text', label: '改镜头的字' }],
  }))
  // 剪辑师：空历史 —— 换过去应该看到欢迎页，而不是上面那段旧话
  stub('edit:editorState', () => ({
    mode: 'step',
    providerId: '',
    chapterId: '',
    pending: null,
    history: [],
    tools: [
      { name: 'write_edl', kind: 'plan', label: '写下剪辑决定书' },
      { name: 'render_film', kind: 'gen', label: '按决定书剪成片' },
    ],
  }))
  // 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
  // 原 stub('edit:engineStatus')（Concat 引擎状态）连同 core/concat/engine.js、
  // preload 的 concatStatus、renderer/workspace.js 的「看剪辑引擎能不能用」按钮一起删了。
  // 界面不再调它，留着这个桩只会让人以为还有那条路。

  const win = new BrowserWindow({
    show: false,
    width: 1600,
    height: 1000,
    webPreferences: {
      // 跟真软件同配置：preload.cjs + sandbox:true（2026-12-05 审计把 ESM preload
      // 转成 CJS 就是为了能开沙箱；测试若还用 mjs + sandbox:false，测的就不是用户跑的路径）。
      preload: path.join(ROOT, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  })

  win.webContents.on('console-message', (_e, _lvl, msg) => {
    if (/error|Error|失败/.test(String(msg))) console.log(`      页面日志: ${msg}`)
  })

  await win.loadFile(path.join(ROOT, 'renderer', 'index.html'))
  await new Promise((r) => setTimeout(r, 1800))

  console.log('\n[1] 换人控件在不在')

  // 换人控件早就从「两个并排胶囊按钮」改成了一个下拉（#who-current 点开 #who-menu），
  // 选项由主进程的预设名单渲染成 .who-item。测试曾经按 .who-btn 找按钮，
  // 那条路在 UI 改版后永远命中 0 个 —— 不是功能坏了，是测试在找一个不存在的东西。
  // 这里顺手把「按名字点一位」封成页面里的公共函数，[3][4] 共用。
  const hasSwitch = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M) return { err: '没有测试钩子' }
      await M.loadPresets()
      M.syncWhoSwitch()
      const cur = document.querySelector('#who-current')
      const menu = document.querySelector('#who-menu')
      const name = document.querySelector('#who-current-name')
      // 点一下当前人，把下拉打开，数一数里面到底有几项。
      cur?.click()
      await new Promise(r => setTimeout(r, 120))
      const items = [...document.querySelectorAll('#who-menu .who-item')].map(b => b.textContent.trim())
      const opened = !!menu && menu.hidden === false
      cur?.click()   // 收回去，别让后面点到它
      // 按显示名点一位（打开下拉 → 找到那项 → 点）。
      window.__pickWho = async (want) => {
        const btn = document.querySelector('#who-current')
        const mm = document.querySelector('#who-menu')
        if (!btn || !mm) return { err: '没有换人下拉' }
        if (mm.hidden) btn.click()
        await new Promise(r => setTimeout(r, 120))
        const hit = [...mm.querySelectorAll('.who-item')].find(x => x.textContent.includes(want))
        if (!hit) return { err: '下拉里没有「' + want + '」', items: [...mm.querySelectorAll('.who-item')].map(x => x.textContent.trim()) }
        hit.click()
        await new Promise(r => setTimeout(r, 600))
        return { ok: true }
      }
      return { hasCur: !!cur, hasMenu: !!menu, opened, current: name ? name.textContent.trim() : '', items }
    })()
  `).catch((e) => ({ err: String(e?.message || e) }))

  if (hasSwitch.err) no(`换人控件检查失败：${hasSwitch.err}`)
  else if (hasSwitch.hasCur && hasSwitch.hasMenu && hasSwitch.opened && hasSwitch.items.length === 2)
    ok(`下拉能打开，里面两位：${hasSwitch.items.join(' / ')}（当前「${hasSwitch.current}」）`)
  else no(`换人下拉不对：${JSON.stringify(hasSwitch)}`)

  console.log('\n[2] 打开项目（这会让界面进入制作 Agent）')

  await win.webContents.executeJavaScript(`
    (async () => {
      // 界面的入口是 openProject；它挂在模块作用域里，走 window.manju 那条不行。
      // 直接用它的公开路径：点项目列表不会有（list 是空的），所以改用 state 注入 + 重绘。
      return true
    })()
  `)

  // 更可靠：直接在页面里造出「已打开项目」的状态，再调 renderMessages。
  // 这也是真软件打开项目后走的那条路（refreshProject → renderMessages）。
  const setup = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M) return { err: '没有测试钩子' }
      M.state.project = ${JSON.stringify(project)}
      M.state.who = 'maker'
      await M.loadPresets()
      await M.loadEditorState()
      M.syncWhoSwitch()
      M.renderMessages()
      return { ok: true }
    })()
  `).catch((e) => ({ err: String(e?.message || e) }))

  if (setup.err) {
    no(`注入状态失败：${setup.err}`)
  } else {
    const makerText = await win.webContents.executeJavaScript(`document.querySelector('#messages').textContent`)
    if (makerText.includes('制作Agent的旧话')) ok('制作 Agent 的历史显示出来了')
    else no(`制作 Agent 历史没显示，界面上是：${makerText.slice(0, 120)}`)
  }

  console.log('\n[3] 换到「剪辑师」')

  const clicked = await win.webContents.executeJavaScript(`
    (async () => {
      const picked = await window.__pickWho('剪辑师')
      if (picked.err) return picked
      const M = window.__manjuTestHooks
      return {
        who: M.state.who,
        current: (document.querySelector('#who-current-name')?.textContent || '').trim(),
        text: document.querySelector('#messages').textContent,
        placeholder: document.querySelector('#input').placeholder,
        sendLabel: document.querySelector('#btn-send').textContent.trim(),
      }
    })()
  `)

  if (clicked.err) {
    no(clicked.err)
  } else {
    if (clicked.who === 'editor') ok('state.who 切到 editor')
    else no(`state.who 还是 ${clicked.who}`)

    // 下拉只有一行标题，选中态就是这一行的文字 —— 没有并排按钮的 active class 了。
    if (clicked.current.includes('剪辑师')) ok(`控件显示当前是「${clicked.current}」`)
    else no(`控件还显示「${clicked.current}」`)

    if (!clicked.text.includes('制作Agent的旧话')) ok('没有把制作 Agent 的历史照搬过来')
    else no('切过去还能看到制作 Agent 的历史 —— 两个人的状态串了')

    if (clicked.text.includes('我是剪辑师')) ok('显示剪辑师的欢迎页')
    else no(`欢迎页没出来，界面上是：${clicked.text.slice(0, 150)}`)

    if (clicked.sendLabel === '交给剪辑师') ok('发送按钮文字跟着换')
    else no(`发送按钮还是「${clicked.sendLabel}」`)

    if (String(clicked.placeholder).includes('剪辑师')) ok('输入框 placeholder 跟着换')
    else no(`placeholder 没换：${String(clicked.placeholder).slice(0, 60)}`)
  }

  console.log('\n[4] 换回「制作 Agent」')

  const back = await win.webContents.executeJavaScript(`
    (async () => {
      const picked = await window.__pickWho('制作 Agent')
      if (picked.err) return picked
      return {
        who: window.__manjuTestHooks.state.who,
        current: (document.querySelector('#who-current-name')?.textContent || '').trim(),
        text: document.querySelector('#messages').textContent,
      }
    })()
  `)
  if (back.err) no(back.err)
  else {
    if (back.who === 'maker') ok('切回 maker')
    else no(`切不回来：${back.who}`)
    if (String(back.current).includes('制作')) ok(`控件显示当前是「${back.current}」`)
    else no(`控件没切回来：${back.current}`)
    if (back.text.includes('制作Agent的旧话')) ok('制作 Agent 的历史还在（没被清掉）')
    else no('切回来历史丢了')
  }

  console.log('\n[5] 主界面弹窗：任务中心 / 能力清单')

  // 新结构：任务中心与能力清单都在主界面弹窗里，先点按钮把弹窗打开。
  const openTc = await win.webContents.executeJavaScript(`
    (async () => {
      const b = document.querySelector('#btn-open-task-center')
      if (!b) return { err: '主界面没有任务中心按钮' }
      b.click()
      await new Promise(r => setTimeout(r, 600))
      return {
        shown: document.querySelector('#modal-task-center')?.classList.contains('show') || false,
        text: document.querySelector('#modal-task-center')?.textContent || '',
      }
    })()
  `).catch((e) => ({ err: String(e?.message || e) }))

  if (!openTc.err && openTc.shown) ok('主界面对话框下方有「任务中心」按钮，点了弹窗打开')
  else no(`任务中心弹窗没打开：${JSON.stringify(openTc).slice(0, 200)}`)
  if (/阶段/.test(openTc.text) && /续跑/.test(openTc.text)) ok('任务中心弹窗自己说清了是干什么的')
  else no(`任务中心没有用途说明：${String(openTc.text).slice(0, 160)}`)

  const flowInit = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M || !M.populateFlowActions || !M.refreshFlowRuns) return { err: '没有 flow 测试钩子' }
      await M.populateFlowActions()
      await M.refreshFlowRuns()
      return { ok: true }
    })()
  `).catch((e) => ({ err: String(e?.message || e) }))

  if (flowInit.err) {
    no(`flow 控制台初始化失败：${flowInit.err}`)
  } else {
    const dom = await win.webContents.executeJavaScript(`
      (() => ({
        options: [...document.querySelectorAll('#abilities-list .abilities-item')].map(o => o.dataset.action),
        cats: [...document.querySelectorAll('#abilities-list .abilities-cat')].map(o => o.textContent),
        ready: document.querySelector('#abilities-list')?.dataset.ready || '',
        runsText: document.querySelector('#flow-runs')?.textContent || '',
        status: document.querySelector('#flow-status')?.textContent || '',
        selected: document.querySelector('#flow-runs')?.dataset.selectedRunId || '',
      }))()
    `)
    if (dom.ready === '1' && dom.options.includes('describe') && dom.options.includes('reviewShots'))
      ok(`能力面板填好了（${dom.options.length} 项 · ${dom.cats.length} 类）`)
    else no(`能力面板没填对：${JSON.stringify(dom)}`)

    // 用户：「还是很杂乱啊」—— 必须有分类标题把 29 项分开，不能平铺
    if (dom.cats.length >= 3 && dom.cats.includes('出图前检查'))
      ok(`能力按类分组显示：${dom.cats.join(' / ')}`)
    else no(`能力没有按类分组：${JSON.stringify(dom.cats)}`)

    if (dom.runsText.includes('offscreen-run')) ok('任务中心把假断点 run 画出来了')
    else no(`任务中心没画出断点：${dom.runsText.slice(0, 120)}`)

    // 进度是对象：界面要显示「1/4 · 25%」，不能漏出 [object Object]
    if (/25%/.test(dom.runsText) && /1\/4/.test(dom.runsText) && !/object Object/.test(dom.runsText))
      ok('断点进度显示成 1/4 · 25%，没有 [object Object]')
    else no(`进度显示不对：${dom.runsText.slice(0, 160)}`)

    // 每行要有「删除」：用户就是问「这些不能删吗」
    if (/删除/.test(dom.runsText)) ok('每条断点旁有「删除」按钮')
    else no(`断点行没有删除按钮：${dom.runsText.slice(0, 160)}`)

    if (/共\s*1\s*条/.test(dom.status)) ok('状态栏显示了任务中心汇总')
    else no(`状态栏没汇总：${dom.status}`)

    // 点「选中」→「续跑选中」：验按钮链把 runId 传进 flow:call
    const resume = await win.webContents.executeJavaScript(`
      (async () => {
        const pick = [...document.querySelectorAll('#flow-runs button')].find(b => b.textContent.trim() === '选中')
        if (pick) pick.click()
        const before = document.querySelector('#flow-runs')?.dataset.selectedRunId || ''
        document.querySelector('#btn-flow-resume')?.click()
        await new Promise(r => setTimeout(r, 300))
        return { before, status: document.querySelector('#flow-status')?.textContent || '', result: document.querySelector('#flow-result')?.textContent || '' }
      })()
    `)
    if (resume.before === 'offscreen-run' && /resumeRun/.test(resume.status + resume.result))
      ok('选中 + 续跑选中把 runId 送进 flow:call')
    else no(`续跑链不对：${JSON.stringify(resume)}`)

    // 运行一个只读动作（反向 MCP 用法）→ 结果落到 #flow-result
    const run = await win.webContents.executeJavaScript(`
      (async () => {
        document.querySelector('#btn-flow-server-info')?.click()
        await new Promise(r => setTimeout(r, 300))
        return {
          status: document.querySelector('#flow-status')?.textContent || '',
          result: document.querySelector('#flow-result')?.textContent || '',
        }
      })()
    `)
    if (/readOnly/.test(run.result) && /mcpServerInfo 完成/.test(run.status))
      ok('「反向 MCP 用法」只读结果摊在结果区')
    else no(`只读动作结果不对：${JSON.stringify(run)}`)

    // 结果区默认讲人话，原始 JSON 折起来：用户原话「输出的文字不是大白话，都看不懂」
    if (!/^\s*\{/.test(run.result.trim()) && /只读 MCP|用法说明/.test(run.result))
      ok('能力结果先用大白话讲结论，不再一上来就是 JSON')
    else no(`结果还是原始 JSON：${run.result.slice(0, 160)}`)
    if (/原始返回/.test(run.result)) ok('原始 JSON 折在「原始返回」里，需要时再展开')
    else no(`没有可展开的原始返回：${run.result.slice(0, 120)}`)

    // 坏 JSON 不能把半个请求发出去：状态栏给出提示即可
    const badJson = await win.webContents.executeJavaScript(`
      (async () => {
        const M = window.__manjuTestHooks
        M.flowSetStatus('SENTINEL')
        document.querySelector('#flow-payload').value = '{bad'
        await M.runFlowAction('describe')
        return document.querySelector('#flow-status')?.textContent || ''
      })()
    `)
    if (/参数 JSON 不对/.test(badJson) && !/describe 完成/.test(badJson))
      ok('坏参数 JSON 被挡下，没发请求')
    else no(`坏参数没挡住：${badJson}`)
  }

  console.log('\n[6] 主界面可见入口「检查角色一致性」：弹报告、零出图、零余额')

  const identityBtn = await win.webContents.executeJavaScript(`
    (() => {
      const b = document.querySelector('#btn-identity-check')
      return { exists: !!b, text: b ? b.textContent.trim() : '' }
    })()
  `)
  if (identityBtn.exists && /角色一致性/.test(identityBtn.text))
    ok(`主界面有可见按钮「${identityBtn.text}」`)
  else no(`主界面没找到角色一致性按钮：${JSON.stringify(identityBtn)}`)

  // 点真按钮：必须调 flow:preflight、弹面板、把假报告摊出来，且一次出图都不发。
  const identityClicked = await win.webContents.executeJavaScript(`
    (async () => {
      const before = document.querySelector('#modal-identity')?.classList.contains('show')
      document.querySelector('#btn-identity-check')?.click()
      await new Promise(r => setTimeout(r, 400))
      const modal = document.querySelector('#modal-identity')
      return {
        before,
        shown: modal?.classList.contains('show') || false,
        summary: document.querySelector('#identity-summary')?.textContent || '',
        report: document.querySelector('#identity-report')?.textContent || '',
      }
    })()
  `)
  if (identityClicked.shown) ok('点按钮弹出检查报告面板')
  else no(`点了没弹面板：${JSON.stringify(identityClicked)}`)
  if (/S03|陌生客|空/.test(identityClicked.summary + identityClicked.report))
    ok('报告把缺卡/空画面写出来了')
  else no(`报告没写阻断项：${(identityClicked.summary + identityClicked.report).slice(0, 160)}`)
  if (/纯文生图|豆包|智谱|3 张/.test(identityClicked.summary + identityClicked.report))
    ok('报告把参考图通道/推荐 provider 写出来了')
  else no(`报告没写 provider：${(identityClicked.summary + identityClicked.report).slice(0, 160)}`)

  if (imageCalls === 0) ok('体检一次出图都没发（零余额）')
  else no(`体检竟然触发了 ${imageCalls} 次出图调用`)

  // 测试钩子直驱渲染：即便换一份报告也能画出来。
  const direct = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M || !M.renderIdentityReport) return { err: '没有 renderIdentityReport 钩子' }
      M.renderIdentityReport({
        ok: true, allowGenerate: true, policy: 'block', projectId: 'uiproj',
        shotIds: ['C01-S01'], blocking: [], warnings: [],
        provider: { active: { label: '豆包', max: 3 }, hint: '' },
        identity: { ok: true, conflicts: [] }, checkedAt: 'x',
      })
      return { report: document.querySelector('#identity-report')?.textContent || '' }
    })()
  `)
  if (!direct.err && /通过|没查到|合格|放行/.test(direct.report))
    ok('测试钩子直驱渲染合格报告')
  else no(`直驱渲染不对：${JSON.stringify(direct)}`)

  // 关掉按钮移除 .show
  const closed = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-identity-close')?.click()
      await new Promise(r => setTimeout(r, 200))
      return !document.querySelector('#modal-identity')?.classList.contains('show')
    })()
  `)
  if (closed) ok('关掉按钮把面板收起来')
  else no('关掉按钮没生效')

  // 点遮罩（面板外）也要关，和设置抽屉一样。
  const backdropClosed = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M || !M.renderIdentityReport) return { err: '没有 renderIdentityReport 钩子' }
      M.renderIdentityReport({
        ok: true, allowGenerate: true, policy: 'block', projectId: 'uiproj',
        shotIds: ['C01-S01'], blocking: [], warnings: [],
        provider: { active: { label: '豆包', max: 3 }, hint: '' },
        identity: { ok: true, conflicts: [] }, checkedAt: 'x',
      })
      const modal = document.querySelector('#modal-identity')
      modal.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await new Promise(r => setTimeout(r, 100))
      return { shown: modal.classList.contains('show') }
    })()
  `)
  if (!backdropClosed.err && backdropClosed.shown === false) ok('点检查报告面板外面也能关掉')
  else no(`点面板外面没关掉：${JSON.stringify(backdropClosed)}`)

  console.log('\n[7] 续跑设置：主界面独立弹窗，设置页不再重复')

  const agentCfg = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M || !M.renderSettings || !M.renderAgentProgress) return { err: '没有设置/进度测试钩子' }
      M.renderSettings()
      M.renderAgentProgress({
        task: '做完第 1 章', note: '写到 S17', count: 17, round: 1,
        limits: { maxSteps: 200, autoContinue: true, autoContinueRounds: 2 },
        text: '【进度】做完第 1 章：写到 S17。接着往下做，别重头再来。',
      })
      document.querySelector('#btn-agent-limits')?.click()
      await new Promise(r => setTimeout(r, 60))
      const modal = document.querySelector('#modal-agent-limits')
      return {
        settings: !!document.querySelector('#agent-continuation-section'),
        shown: !!modal && modal.classList.contains('show'),
        max: document.querySelector('#cfg-agent-max-steps')?.value || '',
        auto: document.querySelector('#cfg-agent-auto-continue')?.value || '',
        rounds: document.querySelector('#cfg-agent-continue-rounds')?.value || '',
        progress: document.querySelector('#agent-progress-text')?.textContent || '',
      }
    })()
  `)
  if (!agentCfg.err && agentCfg.settings === false)
    ok('设置页不再重复放 Agent 续跑（入口只在主界面）')
  else no(`设置页还留着 Agent 续跑：${JSON.stringify(agentCfg)}`)
  if (!agentCfg.err && agentCfg.shown && agentCfg.max === '200' && agentCfg.auto === 'true' && agentCfg.rounds === '2')
    ok('点主界面「续跑设置」弹出独立弹窗，步数/自动续跑/轮数都填好')
  else no(`续跑弹窗没填对：${JSON.stringify(agentCfg)}`)
  if (/接着往下做|别重头再来|写到 S17/.test(agentCfg.progress))
    ok('弹窗里显示一句话进度')
  else no(`一句话进度没显示：${JSON.stringify(agentCfg)}`)

  console.log('\n[8] 内置工作区：可见、开窗、零余额、旧入口默认不可见')

  const wsEntry = await win.webContents.executeJavaScript(`
    (() => {
      const tf = document.querySelector('#btn-open-toonflow-workspace')
      const cc = document.querySelector('#btn-open-concat-workspace')
      const tfS = document.querySelector('#btn-open-toonflow-workspace-settings')
      const ccS = document.querySelector('#btn-open-concat-workspace-settings')
      return {
        tf: !!tf, tfText: tf ? tf.textContent.trim() : '',
        cc: !!cc, ccText: cc ? cc.textContent.trim() : '',
        tfS: !!tfS, ccS: !!ccS,
      }
    })()
  `)
  if (wsEntry.tf && wsEntry.cc && /章节结构/.test(wsEntry.tfText) && /剪辑决定书/.test(wsEntry.ccText))
    ok(`主界面有可见启动按钮「${wsEntry.tfText}」「${wsEntry.ccText}」`)
  else no(`主界面没找到两个按功能命名的工作区启动按钮：${JSON.stringify(wsEntry)}`)
  // 设置页不再重复放工作区按钮：主界面已经有了，重复入口只会让人不知道点哪个。
  if (!wsEntry.tfS && !wsEntry.ccS) ok('设置页不再重复放工作区启动按钮')
  else no(`设置页还留着重复的工作区按钮：${JSON.stringify(wsEntry)}`)

  const beforeWs = workspaceCalls
  const wsClicked = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-open-toonflow-workspace')?.click()
      await new Promise(r => setTimeout(r, 250))
      document.querySelector('#btn-open-concat-workspace')?.click()
      await new Promise(r => setTimeout(r, 250))
      return true
    })()
  `)
  if (wsClicked && workspaceCalls >= beforeWs + 2) ok('点两个启动按钮都真的调了开窗 IPC')
  else no(`启动按钮没调开窗：before=${beforeWs} now=${workspaceCalls}`)
  if (imageCalls === 0) ok('开工作区一次出图都没发（零余额）')
  else no(`开工作区竟然触发了 ${imageCalls} 次出图调用`)
  if (externalCalls === 0) ok('开工作区没有打开外部下载页')
  else no(`开工作区触发了 ${externalCalls} 次外部打开`)

  const legacy = await win.webContents.executeJavaScript(`
    (() => {
      const q = (s) => document.querySelector(s)
      return {
        details: !!q('#legacy-external-advanced'),
        concatPath: !!q('#cfg-concat'),
        testConcat: !!q('#btn-test-concat'),
        getConcat: !!q('#btn-get-concat'),
        addToonflow: !!q('#btn-add-toonflow'),
        mcpList: !!q('#mcp-servers'),
      }
    })()
  `)
  if (!legacy.details && !legacy.concatPath && !legacy.testConcat && !legacy.getConcat && !legacy.addToonflow && !legacy.mcpList)
    ok('设置页已移除独立 Concat 路径与外部 MCP 排障入口')
  else no(`设置页还留着排障入口：${JSON.stringify(legacy)}`)

  const beforeDirect = workspaceCalls
  const wsDirect = await win.webContents.executeJavaScript(`
    (async () => {
      const M = window.__manjuTestHooks
      if (!M || !M.openWorkspaceWindow) return { err: '没有 openWorkspaceWindow 钩子' }
      await M.openWorkspaceWindow('toonflow')
      await new Promise(r => setTimeout(r, 200))
      return { ok: true }
    })()
  `)
  if (!wsDirect.err && workspaceCalls === beforeDirect + 1) ok('测试钩子直驱打开工作区，走同一条真路径')
  else no(`钩子直驱工作区不对：${JSON.stringify({ direct: wsDirect, beforeDirect, now: workspaceCalls })}`)

  console.log('\n[9] 界面收口：去掉重复入口、恢复默认在保存左边')

  const polish = await win.webContents.executeJavaScript(`
    (() => {
      const oldBtn = document.querySelector('#btn-toonflow-local')
      const oldModal = document.querySelector('#modal-toonflow')
      const reset = document.querySelector('#btn-reset-config')
      const save = document.querySelector('#btn-save-config')
      const foot = document.querySelector('.drawer-foot')
      return {
        oldBtn: !!oldBtn,
        oldModal: !!oldModal,
        resetInFoot: !!(reset && foot && foot.contains(reset)),
        resetText: reset ? reset.textContent.trim() : '',
        beforeSave: !!(reset && save && (reset.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING)),
      }
    })()
  `)
  if (!polish.oldBtn && !polish.oldModal) ok('内置 Toonflow 能力入口已收掉，能力留在工作区里')
  else no(`重复入口还在：${JSON.stringify(polish)}`)
  if (polish.resetInFoot && polish.beforeSave && /恢复默认/.test(polish.resetText))
    ok('恢复默认设置已放在保存设置左边')
  else no(`恢复默认按钮位置不对：${JSON.stringify(polish)}`)

  console.log('\n[10] 续跑设置独立按钮 + 能力清单弹窗')

  const limitsBtn = await win.webContents.executeJavaScript(`
    (async () => {
      const b = document.querySelector('#btn-agent-limits')
      if (!b) return { err: '没有续跑设置按钮' }
      const inSwitch = b.closest('.who-switch') !== null
      const text = b.textContent.trim()
      b.click()
      await new Promise(r => setTimeout(r, 400))
      const modal = document.querySelector('#modal-agent-limits')
      return {
        inSwitch, text,
        shown: modal?.classList.contains('show') || false,
        max: document.querySelector('#cfg-agent-max-steps')?.value || '',
      }
    })()
  `)
  if (!limitsBtn.err && limitsBtn.text.includes('续跑') && limitsBtn.inSwitch === false)
    ok('续跑设置是独立按钮，不并进两个 Agent 的切换器')
  else no(`续跑设置按钮不对：${JSON.stringify(limitsBtn)}`)
  if (limitsBtn.shown && limitsBtn.max === '200') ok('点续跑设置弹窗打开并带出当前值')
  else no(`续跑设置弹窗不对：${JSON.stringify(limitsBtn)}`)

  const abilities = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-agent-limits-close')?.click()
      await new Promise(r => setTimeout(r, 150))
      const b = document.querySelector('#btn-open-flow-abilities')
      if (!b) return { err: '没有能力清单按钮' }
      b.click()
      await new Promise(r => setTimeout(r, 400))
      return {
        shown: document.querySelector('#modal-abilities')?.classList.contains('show') || false,
        options: document.querySelectorAll('#modal-abilities .abilities-item').length,
      }
    })()
  `)
  if (!abilities.err && abilities.shown && abilities.options > 0)
    ok('能力清单有自己的按钮，弹窗里就能选能力并运行')
  else no(`能力清单弹窗不对：${JSON.stringify(abilities)}`)

  // 用户 2026-11-15：「能力清单里还有任务中心这些东西，这些不应该在任务中心里面吗」
  const grouping = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-open-flow-abilities')?.click()
      await new Promise(r => setTimeout(r, 400))
      const m = document.querySelector('#modal-abilities')
      // 自动选中的是「数据里的第一项」，不一定是 DOM 第一项（分类会重排）；
      // 所以按 active 找那个被选中的，别写死 .abilities-item:first-child。
      const activeItem = document.querySelector('#abilities-list .abilities-item.active')
      return {
        options: [...document.querySelectorAll('#modal-abilities .abilities-item')].map(o => o.dataset.action),
        text: m?.textContent || '',
        cats: [...document.querySelectorAll('#abilities-list .abilities-cat')].map(o => o.textContent),
        activeCount: document.querySelectorAll('#abilities-list .abilities-item.active').length,
        activeAction: activeItem?.dataset.action || '',
        title: document.querySelector('#ability-title')?.textContent || '',
        desc: document.querySelector('#ability-desc')?.textContent || '',
        runEnabled: !document.querySelector('#btn-flow-run')?.disabled,
      }
    })()
  `)
  const tcNames = ['taskCenter', 'stagePlan', 'beginRun', 'completeStage', 'failStage', 'resumeRun', 'skipStage', 'cancelRun', 'clearFinished']
  const leaked = tcNames.filter((n) => grouping.options.includes(n))
  if (!leaked.length) ok('能力清单里不再混进任务中心的记账动作')
  else no(`记账动作还在能力清单里：${leaked.join('、')}`)
  if (grouping.options.includes('reviewShots') && grouping.options.includes('identityLibrary'))
    ok('能力清单留着真正要手点的动作')
  else no(`能力清单缺了该有的动作：${grouping.options.length} 项`)

  // 用户 2026-11-15 第二轮：「能力清单还是很杂乱啊」——要分类面板，不是长下拉
  if (grouping.cats.length >= 3) ok(`能力按类分组显示：${grouping.cats.join(' / ')}`)
  else no(`能力没有按类分组：${JSON.stringify(grouping.cats)}`)
  if (grouping.activeCount === 1 && grouping.title && grouping.runEnabled)
    ok(`进来自动选中一项（${grouping.activeAction}），标题/说明/运行按钮就位`)
  else no(`默认选中不对：${JSON.stringify({ t: grouping.title, n: grouping.activeCount, r: grouping.runEnabled })}`)
  // 用户：「这里面的能力都是啥啊，都有啥用啊」——选中后要看到这条是干什么的
  if (grouping.desc && !/没有额外说明/.test(grouping.desc))
    ok(`选中后有用途说明：${grouping.desc.slice(0, 30)}…`)
  else no(`选中后没有用途说明：${grouping.desc}`)

  const tcNote = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-abilities-close')?.click()
      document.querySelector('#btn-open-task-center')?.click()
      await new Promise(r => setTimeout(r, 400))
      const t = document.querySelector('#modal-task-center')?.textContent || ''
      document.querySelector('#btn-task-center-close')?.click()
      return t
    })()
  `)
  if (/自动记/.test(tcNote) && /续跑设置/.test(tcNote))
    ok('任务中心说清了「自动记账」和「跟续跑设置不是一回事」')
  else no(`任务中心没解释清楚：${tcNote.slice(0, 160)}`)

  console.log('\n[11] 弹窗叠层：确认框必须压在任务中心弹窗上面')

  const stack = await win.webContents.executeJavaScript(`
    (async () => {
      document.querySelector('#btn-abilities-close')?.click()
      await new Promise(r => setTimeout(r, 150))
      document.querySelector('#btn-open-task-center')?.click()
      await new Promise(r => setTimeout(r, 400))
      const tc = document.querySelector('#modal-task-center')
      const ask = document.querySelector('#modal-ask')
      if (!tc || !ask) return { err: '找不到任务中心或确认弹窗' }
      const zTc = Number(getComputedStyle(tc).zIndex) || 0
      const zAsk = Number(getComputedStyle(ask).zIndex) || 0
      // 真点一次「删除」，让确认框真的弹出来
      const del = [...document.querySelectorAll('#flow-runs button')].find(b => b.textContent.trim() === '删除')
      if (del) del.click()
      await new Promise(r => setTimeout(r, 400))
      const shown = ask.classList.contains('show')
      const rect = shown ? ask.getBoundingClientRect() : null
      // 命中测试：确认框中心的元素必须属于确认框，而不是被任务中心盖住
      let hitInsideAsk = false
      if (rect) {
        const el = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 20)
        hitInsideAsk = !!(el && ask.contains(el))
      }
      document.querySelector('#btn-ask-cancel')?.click()
      document.querySelector('#btn-task-center-close')?.click()
      return { zTc, zAsk, shown, hitInsideAsk }
    })()
  `)
  if (!stack.err && stack.zAsk > stack.zTc)
    ok(`确认框层级 ${stack.zAsk} 高于任务中心 ${stack.zTc}`)
  else no(`确认框层级不对：${JSON.stringify(stack)}`)
  if (!stack.err && stack.shown && stack.hitInsideAsk)
    ok('点「删除」弹出的确认框真的在最上面，不用先关任务中心')
  else no(`确认框被压在下面：${JSON.stringify(stack)}`)

  console.log('\n[12] 本地服务折叠：默认收起，点开才展开')

  const localFold = await win.webContents.executeJavaScript(`
    (() => {
      const head = document.querySelector('[data-fold-toggle="local"]')
      const box = document.querySelector('.fold[data-fold="local"]')
      const list = document.querySelector('#local-services-list')
      if (!head || !box || !list) return { err: '找不到本地服务折叠' }
      const before = box.classList.contains('open')
      const inside = box.contains(list)
      head.click()
      const after = box.classList.contains('open')
      head.click()
      return { before, after, inside, sum: document.querySelector('#fold-sum-local')?.textContent || '' }
    })()
  `)
  if (!localFold.err && localFold.inside && !localFold.before && localFold.after)
    ok('本地服务默认收起，点标题能展开，列表在折叠面板里')
  else no(`本地服务折叠不对：${JSON.stringify(localFold)}`)

  console.log(`\n${bad ? '❌' : '✅'}  ${bad ? `${bad} 项失败` : '全部通过'}\n`)
  win.destroy()
  app.exit(bad ? 1 : 0)
})
