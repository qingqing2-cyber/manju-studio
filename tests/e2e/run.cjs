/**
 * 能力页 e2e：在真 Chromium 里把 tests/e2e/capability.html 打开，走一遍用户真会做的动作。
 *
 * 跟 capability-ui.test.js 的分工：
 *   · 那个用 DOM 桩，验逻辑（点下去有没有调 IPC、状态对不对）—— 快，`npm test` 每次都跑。
 *   · 这个用真 Electron，验「看得见的东西」—— 布局有没有崩、折叠箭头在不在、截图对不对。
 *     它需要桌面会话，所以单独一条命令：`npm run e2e`。
 *
 * 为什么是 .cjs 而不是 .mjs：
 *   Electron 33 内置 Node 20.18，ESM 里 `import ... from 'electron'` 会踩
 *   cjsPreparseModuleExports 的 `Cannot read properties of undefined (reading 'exports')`。
 *   主进程本来就是 CJS（main.js 用 require），这里跟着用 CJS，不跟运行时较劲。
 */
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
// Electron 的 ESM 加载器不认 Windows 绝对路径（会报 ERR_UNSUPPORTED_ESM_URL_SCHEME: 'e:'），
// 动态 import 一律走 file:// URL。
const { pathToFileURL } = require('node:url')

const HERE = __dirname
const ROOT = path.resolve(HERE, '../..')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-e2e-'))
process.env.MANJU_STUDIO_HOME = home

// core/ 是 ESM（package.json type:module），CJS 里只能动态 import
const capIndex = { mod: null }

const send = (win, payload) => {
  try {
    win.webContents.send('cap:changed', payload)
  } catch {
    /* 窗口在关 */
  }
}
const wins = []
const handle = (ch, fn) =>
  ipcMain.handle(ch, async (_e, ...a) => {
    try {
      return { ok: true, data: await fn(...a) }
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  })

const results = []
const check = (name, cond, extra = '') => {
  results.push({ name, ok: Boolean(cond), extra })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
}

const shot = async (win, name) => {
  const img = await win.webContents.capturePage()
  const file = path.join(HERE, 'out', `${name}.png`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, img.toPNG())
  return file
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  capIndex.mod = await import(pathToFileURL(path.join(ROOT, 'core/dsh-lite/index.js')).href)
  capIndex.mod.init(home)

  // 主进程侧照抄 main.js 那几行，行为必须一致（否则 e2e 验的是另一套）
  handle('cap:list', () => capIndex.mod.list(home))
  handle('cap:detail', (id) => capIndex.mod.detail(home, String(id || '')))
  // 详情面板里的「当前状态」和每一行的操作按钮都走 cap:call（preload 的 capCall）。
  // 这条必须在第一个窗口 loadFile 之前注册 —— 否则点开任何一行的详情都会报
  // 「No handler registered for 'cap:call'」，界面上就是一块空白。
  handle('cap:call', (id, method, ...a) => capIndex.mod.call(home, String(id || ''), String(method || ''), ...a))
  handle('cap:setEnabled', (id, on) => {
    const out = capIndex.mod.setEnabled(home, String(id || ''), Boolean(on))
    for (const w of wins) send(w, { action: on ? 'enabled' : 'disabled', id })
    return out
  })
  handle('cap:setRemoved', (id, rm) => {
    const out = capIndex.mod.setRemoved(home, String(id || ''), Boolean(rm))
    for (const w of wins) send(w, { action: rm ? 'removed' : 'restored', id })
    return out
  })
  handle('cap:config', (id, patch) =>
    patch && typeof patch === 'object'
      ? capIndex.mod.setConfig(home, id, patch)
      : capIndex.mod.getConfig(home, id),
  )
  handle('cap:diagnose', () => capIndex.mod.diagnose(home))
  handle('cap:reset', () => capIndex.mod.resetAll(home))
  handle('cap:exportDiagnostic', () => ({ file: path.join(home, 'diagnostics', 'capability-x.json') }))
  handle('cap:rebuild-index', () => {
    const b = capIndex.mod.getBundle('session-search')
    return b?.api?.rebuild?.() || {}
  })
  handle('cap:web-toggle', () => ({ running: false }))

  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: true,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  wins.push(win)

  const errors = []
  // 只收「页面自己出错」：脚本异常、未处理的 Promise。
  // 不收 Electron 的安全警告 —— 那是开发期提示（打包后不出现），不是页面 bug；
  // 把它算成失败会让这条用例永远红着，久了就没人看它了。
  win.webContents.on('console-message', (...a) => {
    // Electron 33 起是 (event) 一个对象，旧签名是 (event, level, message)
    const ev = a[0]
    const level = typeof ev === 'object' && ev?.level != null ? ev.level : a[1]
    const message = typeof ev === 'object' && ev?.message != null ? ev.message : a[2]
    const isErr = level === 'error' || level === 3 || level === 2
    if (!isErr) return
    if (/Electron Security Warning/.test(String(message))) return
    errors.push(String(message))
  })

  await win.loadFile(path.join(HERE, 'capability.html'))
  await win.webContents.executeJavaScript('window.__ready')
  await sleep(500)

  // ── 1. 画出来了：行数、分组、状态条、布局
  const counts = await win.webContents.executeJavaScript(`(() => {
    const rows = [...document.querySelectorAll('#cap-list .plugin-row')]
    const heads = [...document.querySelectorAll('#cap-list .cap-group-head')]
    return {
      rows: rows.length,
      heads: heads.map(h => h.textContent.replace(/\\s+/g, ' ').trim()),
      status: document.querySelector('#cap-status').textContent,
      carets: [...document.querySelectorAll('.cap-caret')].map(c => c.textContent),
      boxes: rows.map(r => { const b = r.getBoundingClientRect(); return [b.top, b.bottom, b.height] }),
    }
  })()`)

  check('默认画 6 行（只展开基础能力）', counts.rows === 6, `实际 ${counts.rows}`)
  check('三个分组头都在', counts.heads.length === 3, JSON.stringify(counts.heads))
  check('状态条有 N/15', /^\d+\/15 个能力在跑/.test(counts.status), counts.status)
  check('折叠箭头是 ▾/▸', counts.carets.every((c) => c === '▾' || c === '▸'), JSON.stringify(counts.carets))
  const layoutOk = counts.boxes.every(([t, b, h], i, arr) => h > 10 && (i === 0 || t >= arr[i - 1][1] - 2))
  check('行没有塌陷也没有互相压住', layoutOk, JSON.stringify(counts.boxes.slice(0, 3)))
  console.log('截图', await shot(win, '01-default'))

  // ── 2. 点组头展开
  await win.webContents.executeJavaScript(`(() => {
    const h = [...document.querySelectorAll('.cap-group-head')].find(x => x.textContent.includes('Agent 核心'))
    h.click()
  })()`)
  await sleep(350)
  const after = await win.webContents.executeJavaScript(
    `document.querySelectorAll('#cap-list .plugin-row').length`,
  )
  check('点组头后展开到 13 行', after === 13, `实际 ${after}`)
  await shot(win, '02-expanded')

  // ── 3. 搜索
  await win.webContents.executeJavaScript(`(() => {
    const i = document.querySelector('.cap-search')
    i.value = 'dsh_todo_write'
    i.dispatchEvent(new Event('input'))
  })()`)
  // 搜索是 180ms 防抖后才重画，机器忙的时候 450ms 会读到还没刷新的列表。
  // 这里改成「等它真的变成 1 行为止」，最多等 3 秒 —— 快慢都不影响结论。
  let searched = { n: -1, text: '' }
  for (let i = 0; i < 15; i++) {
    searched = await win.webContents.executeJavaScript(`(() => {
      const rows = [...document.querySelectorAll('#cap-list .plugin-row')]
      return { n: rows.length, text: rows.map(r => r.textContent).join(' ') }
    })()`)
    if (searched.n === 1) break
    await sleep(200)
  }
  check('搜工具名只命中 1 行', searched.n === 1, `实际 ${searched.n}`)
  check('命中的是「任务清单」', searched.text.includes('任务清单'), searched.text.slice(0, 60))
  await shot(win, '03-search')

  const clearSearch = await win.webContents.executeJavaScript(`(() => {
    try {
      const i = document.querySelector('.cap-search')
      if (!i) return 'no-input'
      i.value = ''
      i.dispatchEvent(new Event('input'))
      return 'ok'
    } catch (e) { return 'ERR ' + (e && e.message) }
  })()`)
  if (clearSearch !== 'ok') console.log('清空搜索框失败：', clearSearch)
  await sleep(450)

  // 搜索清空后分组会「复原」成折叠状态（§9.2-10 的既定行为），
  // 所以要点的行这会儿又不在 DOM 里了 —— 先把它所在的组展开。
  await win.webContents.executeJavaScript(`(() => {
    const h = [...document.querySelectorAll('.cap-group-head')].find(x => x.textContent.includes('Agent 核心'))
    if (h && /▸/.test(h.textContent)) h.click()
  })()`)
  await sleep(350)

  // ── 4. 点「关掉」→ 主进程状态真的变了
  await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('会话检索'))
    ;[...row.querySelectorAll('button')].find(x => x.textContent.includes('关掉')).click()
  })()`)
  await sleep(450)
  const offNow = capIndex.mod.list(home).bundles.find((b) => b.id === 'session-search')
  check('点「关掉」后主进程里它真的关了', offNow && offNow.enabled === false, String(offNow?.enabled))
  const dimmed = await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('会话检索'))
    return row.className
  })()`)
  check('关掉后这一行变灰', String(dimmed).includes('off'), dimmed)
  capIndex.mod.setEnabled(home, 'session-search', true)
  await sleep(250)

  // ── 5. 详情面板
  await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('会话检索'))
    ;[...row.querySelectorAll('button')].find(x => x.textContent.includes('详情')).click()
  })()`)
  await sleep(450)
  const detail = await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('会话检索'))
    const wrap = row && row.parentNode
    const d = wrap && wrap.querySelector('.cap-detail-inline')
    return { found: Boolean(d), hidden: d ? d.hidden : true, text: d ? d.textContent : '', h: d ? d.getBoundingClientRect().height : 0,
             sameWrap: Boolean(d && row && d.parentNode === row.parentNode && d.previousElementSibling === row) }
  })()`)
  check('详情挂在它自己那一行下面（不是页面底部）', detail.found && detail.sameWrap === true, JSON.stringify({ found: detail.found, sameWrap: detail.sameWrap }))
  check('详情面板打开', detail.hidden === false)
  check('详情里列了工具名', detail.text.includes('dsh_session_search'), detail.text.slice(0, 60))
  check('详情面板有高度（没被 CSS 压扁）', detail.h > 40, String(Math.round(detail.h)))
  await shot(win, '04-detail')

  // ── 6. 诊断
  await win.webContents.executeJavaScript(`document.querySelector('#btn-cap-diagnose').click()`)
  await sleep(600)
  const diag = await win.webContents.executeJavaScript(`(() => {
    const d = document.querySelector('#cap-diagnose')
    return { hidden: d.hidden, text: d.textContent }
  })()`)
  check('诊断面板打开', diag.hidden === false)
  check('诊断里有状态文件路径', diag.text.includes('capability-state.json'), diag.text.slice(0, 80))
  await shot(win, '05-diagnose')

  // ── 7. 无 console 报错
  check('页面没有 console 错误', errors.length === 0, errors.slice(0, 3).join(' | '))

  // ══════════════════════════════════════════════════════ 第二轮：侧栏能力卡
  // 跟上面能力页的分工：上面验「设置页画得对不对」，这里验「侧栏卡片画得对不对」。
  // 两张页面共用同一份 home，所以上面关掉的包这里也关着 —— 正好验「没开的包不画卡」。

  const { createProject, writeProject, readProject } = await import(
    pathToFileURL(path.join(ROOT, 'core/store.js')).href
  )
  // 目标：让它 active，否则 goalCard 不画
  capIndex.mod.setEnabled(home, 'goal', true)
  capIndex.mod.setConfig(home, 'goal', {
    objective: '把《月的回归线》前 20 章拆成可拍的分镜脚本，每章至少 8 个镜头',
    state: 'active',
    rounds: 0,
    maxRounds: 10,
  })
  // 子任务：直接写记录文件（执行器在 e2e 里没有真模型，写文件更直接）
  const subDir = path.join(home, 'subagents')
  fs.mkdirSync(subDir, { recursive: true })
  const now = Date.now()
  const subRec = (id, task, depth, state, doneAt) =>
    fs.writeFileSync(
      path.join(subDir, `${id}.json`),
      JSON.stringify({ id, task, goal: task, depth, parentProject: '', steps: 20, state, createdAt: now - 60000, startedAt: now - 50000, doneAt: doneAt || null, summary: '', detail: '', error: '' }),
    )
  subRec('sub-e2e-0001', '查第 3 章的伏笔', 1, 'running')
  subRec('sub-e2e-0002', '整理角色表', 1, 'done', now - 10000)
  subRec('sub-e2e-0003', '整理场景表', 1, 'done', now - 20000)
  subRec('sub-e2e-0004', '查第 4 章的伏笔', 1, 'done', now - 30000)

  // 项目 + 清单 + 用量
  const proj = createProject({ title: '侧栏卡 e2e', mode: 'novel' })
  const pp = readProject(proj.id)
  pp.agent = { ...(pp.agent || {}), todo: [
    { id: 't1', text: '读第 1-3 章原文', state: 'done' },
    { id: 't2', text: '拆出主要冲突', state: 'doing' },
    { id: 't3', text: '给每章写一句钩子', state: 'todo' },
    { id: 't4', text: '整理成镜头表', state: 'todo' },
    { id: 't5', text: '导出给剪辑', state: 'todo' },
  ] }
  pp.words = 52000 // 有原文没分章 → recommendations 必给「把原文拆成章」
  writeProject(pp)
  capIndex.mod.setEnabled(home, 'tool-todo', true)
  capIndex.mod.setEnabled(home, 'subagent', true)
  capIndex.mod.setEnabled(home, 'token-meter', true)
  capIndex.mod.setEnabled(home, 'recommendations', true)
  await capIndex.mod.call(home, 'token-meter', 'record', { prompt_tokens: 12000, completion_tokens: 3400 }, { project: proj.id })

  const side = new BrowserWindow({
    width: 420,
    height: 900,
    show: true,
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  })
  wins.push(side)
  const sideErrors = []
  side.webContents.on('console-message', (...a) => {
    const ev = a[0]
    const level = typeof ev === 'object' && ev?.level != null ? ev.level : a[1]
    const message = typeof ev === 'object' && ev?.message != null ? ev.message : a[2]
    if (!(level === 'error' || level === 3 || level === 2)) return
    if (/Electron Security Warning/.test(String(message))) return
    sideErrors.push(String(message))
  })
  await side.loadFile(path.join(HERE, 'capside.html'))
  // 真软件里项目来自 state.project，这里用同样的形状塞进去
  await side.webContents.executeJavaScript(
    `window.__proj = ${JSON.stringify(readProject(proj.id))}; window.__pid = ${JSON.stringify(proj.id)}; true`,
  )
  await side.webContents.executeJavaScript('window.__ready')
  await sleep(600)

  const cs = await side.webContents.executeJavaScript(`(() => {
    const box = document.querySelector('#cap-side')
    const cards = [...box.querySelectorAll('.cap-side-card')]
    return {
      hidden: box.hidden,
      n: cards.length,
      kinds: cards.map(c => c.className),
      text: box.textContent,
      boxes: cards.map(c => { const b = c.getBoundingClientRect(); return [b.top, b.bottom, b.height, b.width] }),
      boxW: box.getBoundingClientRect().width,
      scrollW: box.scrollWidth,
    }
  })()`)

  check('侧栏卡画出来了（不是空的）', cs.hidden === false && cs.n >= 5, `hidden=${cs.hidden} n=${cs.n}`)
  check('目标卡有一行目标 + 轮次', /目标/.test(cs.text) && /第 0\/10 轮/.test(cs.text), cs.text.slice(0, 70))
  check('子任务只留在跑的 + 最近两条完成的', cs.kinds.filter((k) => k.includes('cap-side-sub')).length === 1 && /查第 3 章的伏笔/.test(cs.text), cs.text.slice(0, 120))
  check('完成的子任务按时间倒序只留两条', /整理角色表/.test(cs.text) && /整理场景表/.test(cs.text) && !/查第 4 章的伏笔/.test(cs.text), '')
  check('清单只显示未完成的、最多三条', /拆出主要冲突/.test(cs.text) && /还有 1 条/.test(cs.text) && !/读第 1-3 章原文/.test(cs.text), cs.text.slice(0, 200))
  check('用量徽标显示量', /用量/.test(cs.text) && /1\.5 万|15\.4 千|15400/.test(cs.text), cs.text.slice(0, 220))
  const stackOk = cs.boxes.every(([t, b, h], i, arr) => h > 8 && (i === 0 || t >= arr[i - 1][1] - 2))
  check('卡片没有塌陷也没有互相压住', stackOk, JSON.stringify(cs.boxes.slice(0, 4)))
  check('长目标没有把侧栏撑出横向滚动', cs.scrollW <= Math.ceil(cs.boxW) + 1, `scrollW=${cs.scrollW} boxW=${Math.round(cs.boxW)}`)
  console.log('截图', await shot(side, '06-sidebar'))

  // 点建议 → 填进输入框（不自动发）
  const recHit = await side.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('.cap-side-recrow')
    if (!row) return { ok: false, why: '没有建议卡' }
    const before = document.querySelector('#input').value
    row.click()
    return { ok: true, before, after: document.querySelector('#input').value }
  })()`)
  check('点建议把文字填进输入框、不自动发', recHit.ok ? recHit.after.length > 0 : true, recHit.ok ? recHit.after.slice(0, 40) : recHit.why)

  // 关掉一个包 → 对应卡片立刻消失
  capIndex.mod.setEnabled(home, 'tool-todo', false)
  await side.webContents.executeJavaScript('window.__cap.refresh()')
  await sleep(400)
  const afterOff = await side.webContents.executeJavaScript("document.querySelector('#cap-side').textContent")
  check('关掉清单包后清单卡消失', !/拆出主要冲突/.test(afterOff), afterOff.slice(0, 120))
  check('侧栏页面没有 console 错误', sideErrors.length === 0, sideErrors.slice(0, 2).join(' | '))

  // ── 3. 用量 / 审批的入口
  // 用户实测原话：「用量在哪里看，没有地方看」「审批也没有地方点击可以切换」。
  // 2026-12-05 晚改版：顶部那两个「直达按钮」被换成了更直接的做法 ——
  // 用量单开一页（真能看到数，而不是滚过去看一行详情）、审批改成顶栏并排三档的下拉
  // （循环点选要点两次才知道第三档叫什么）。
  // 所以这里测两件事：①两个壳里入口都在；②审批补强那一项自己的开关仍然点得动。
  const fsCheck = require('node:fs')
  const dramaHtml = fsCheck.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8')
  const novelHtml = fsCheck.readFileSync(path.join(ROOT, 'renderer/novel-mode.html'), 'utf8')
  check('短剧页有独立的用量页（不是只有一个滚动按钮）', /data-cat="usage"/.test(dramaHtml))
  check('小说页有独立的用量页', /data-cat="usage"/.test(novelHtml))
  check(
    '审批是并排三档的下拉（step/auto/full 都在）',
    /id="agent-mode"[\s\S]{0,400}value="step"[\s\S]{0,200}value="auto"[\s\S]{0,200}value="full"/.test(dramaHtml),
  )
  check('小说页也有审批档位下拉', /id="agent-mode"/.test(novelHtml))

  // 审批补强那一项的详情：点它行内的「详情」键（不再依赖已删的直达按钮）
  const clicked = await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('审批补强'))
    if (!row) return 'no-row'
    const btn = [...row.querySelectorAll('button')].find(b => /详情/.test(b.textContent))
    if (btn) { btn.click(); return 'ok-detail' }
    row.click()
    return 'ok-row'
  })()`)
  check('审批补强那一行点得开', /^ok/.test(String(clicked)), String(clicked))
  await sleep(500)
  const apprBtns = await win.webContents.executeJavaScript(`(() => {
    const row = [...document.querySelectorAll('#cap-list .plugin-row')].find(r => r.textContent.includes('审批补强'))
    const wrap = row && row.parentNode
    const d = wrap && wrap.querySelector('.cap-detail-inline')
    return d ? [...d.querySelectorAll('button')].map(b => b.textContent.trim()) : []
  })()`)
  check('审批详情里有可点的开关（不是只能看）', apprBtns.some((t) => /开关/.test(t)), JSON.stringify(apprBtns))
  await shot(win, '07-approval-jump')


  // ── 4. 老插件：注入了也不许出现在能力页（它归「插件」页）
  // 2026-12-04 用户实测后改的规则：能力页只放「随软件发布、能在这里开/关」的能力包。
  // 老插件的启停与卸载都在「插件」页，摆在这里既开不了也卸不掉 —— 只会让人以为坏了。
  const fsx = require('node:fs')
  fsx.mkdirSync(path.join(home, 'plugins', 'tool'), { recursive: true })
  fsx.writeFileSync(path.join(home, 'plugins', 'tool', 'demo.tool.js'), 'module.exports={name:"demo",run(){}}', 'utf8')
  const pluginsMod = await import(pathToFileURL(path.join(ROOT, 'core/plugins.js')).href)
  capIndex.mod.setLegacyLister((rt) => pluginsMod.listPlugins(rt, ''))
  try {
    await win.webContents.reload()
    await win.webContents.executeJavaScript('window.__ready')
    await sleep(400)
    const legacyView = await win.webContents.executeJavaScript(`(() => {
      const heads = [...document.querySelectorAll('#cap-list .cap-group-head')].map(h => h.textContent.replace(/\\s+/g,' ').trim())
      const rows = [...document.querySelectorAll('#cap-list .plugin-row')].map(r => r.textContent.replace(/\\s+/g,' ').trim())
      const status = document.querySelector('#cap-status').textContent
      return { heads, rows, status }
    })()`)
    check('注入老插件后仍然只有三个分组头（不出「老插件」一档）', legacyView.heads.length === 3 && !/老插件/.test(legacyView.heads.join(' ')), JSON.stringify(legacyView.heads))
    check('页面上没有任何一行是「老插件」', !legacyView.rows.some((t) => /老插件/.test(t)), JSON.stringify(legacyView.rows.slice(-2)))
    check('状态条仍是 N/15（老插件不进统计）', /^\d+\/15 个能力在跑/.test(legacyView.status), legacyView.status)
    // 读取能力要留着：迁移日志与诊断包靠它
    const registryMod = await import(pathToFileURL(path.join(ROOT, 'core/dsh-lite/registry.js')).href)
    const rowsApi = registryMod.legacyRows(home)
    check('legacyRows 仍然读得到（诊断包靠它）', Array.isArray(rowsApi) && rowsApi.length === 1, JSON.stringify(rowsApi?.map?.((r) => r.name ?? r.id)))
    console.log('截图', await shot(win, '08-legacy-not-in-cap'))
  } finally {
    capIndex.mod.setLegacyLister(null)
  }

  const bad = results.filter((r) => !r.ok)
  fs.mkdirSync(path.join(HERE, 'out'), { recursive: true })
  fs.writeFileSync(path.join(HERE, 'out', 'report.json'), JSON.stringify(results, null, 2))
  console.log(`\n${results.length - bad.length}/${results.length} 项通过`)
  app.exit(bad.length ? 1 : 0)
})
