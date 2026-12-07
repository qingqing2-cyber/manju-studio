// 真应用验收（2026-12-07 用户 m06500）：短剧模式「导入 TXT」弹窗。
//
// 起真的 `electron .`（真 main.js / 真 renderer/index.html / 真 app.js），隔离
// MANJU_STUDIO_HOME，用 CDP 在真窗口里走一遍：
//   点书架「导入 TXT」→（替身）选文件 → 弹窗出现 → 改片名/画幅/风格/选文件夹 → 点「导入」
//   → 真的建出项目 → 验证落盘位置与各字段。
// 再验：取消不建任何东西、重开弹窗不带上一次的文件夹、点遮罩=取消。
//
// 为什么 pickNovel / pickProjectRoot 要替身：novel:pick 是系统模态框，CDP 点不到也没法
// 从外部喂返回值。只换这两个取值函数，其余（弹窗、事件、IPC、importNovelFile 落盘）全是真的。
//
// 跑法（仓库根）：node tests\e2e\drama-import-modal.cjs

const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const WebSocket = require('ws')

const ROOT = path.resolve(__dirname, '..', '..')
const PORT = 9412
const HOME = process.env.REAL_HOME || path.join(os.tmpdir(), 'manju-drama-import-e2e')
const OUT = path.join(ROOT, 'tests', 'e2e', 'out')
fs.mkdirSync(OUT, { recursive: true })

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, actual) {
  results.push({ name, ok: !!ok, actual })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${actual === undefined ? '' : JSON.stringify(actual)}`)
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let s = ''
      res.on('data', (c) => (s += c))
      res.on('end', () => { try { resolve(JSON.parse(s)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
}

async function waitTargets(timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`)
      const page = list.find((t) => t.type === 'page' && /index\.html|home\.html/.test(t.url))
      if (page && page.webSocketDebuggerUrl) return page
    } catch { /* 还没起来 */ }
    await sleep(400)
  }
  return null
}

function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  const waiting = new Map()
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(String(raw)) } catch { return }
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id)
      waiting.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  })
  const ready = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
  return {
    ready,
    send(method, params) {
      const myId = ++id
      return new Promise((resolve, reject) => {
        waiting.set(myId, { resolve, reject })
        ws.send(JSON.stringify({ id: myId, method, params: params || {} }))
        setTimeout(() => {
          if (waiting.has(myId)) { waiting.delete(myId); reject(new Error('CDP 超时: ' + method)) }
        }, 20000)
      })
    },
    async eval(expr) {
      const r = await this.send('Runtime.evaluate', {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + (r.exceptionDetails.exception?.description || ''))
      return r.result.value
    },
    close() { try { ws.close() } catch { } },
  }
}

async function main() {
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.mkdirSync(HOME, { recursive: true })

  // 夹具：一本两章的 TXT + 用户「会选」的文件夹
  // 每章正文都要够长：buildChapters 会把过短的章当空章剔掉（既有设计），
  // 第二章只写一句会被吞掉，断言「切成 2 章」就会挂。
  const txt = path.join(HOME, '我的测试小说.txt')
  fs.writeFileSync(txt, [
    '第一章 起点', '',
    '这是第一章的正文，用来走通真窗口里的导入，验证弹窗里选的片名、画幅、风格和文件夹真的生效。'.repeat(2), '',
    '第二章 转折', '',
    '这是第二章的正文，同样要有足够长度才不会被当成空章剔掉，所以多写两句凑够字数。'.repeat(2), '',
  ].join('\r\n'), 'utf8')
  const customRoot = path.join(HOME, '我选的资产位置')
  fs.mkdirSync(customRoot, { recursive: true })

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  // 选文件 / 选文件夹都在主进程侧替身（MANJU_TEST_PICK_FILE / MANJU_TEST_PICK_DIR）：
  // window.manju 被 contextBridge 冻结，渲染层改不动（赋值会抛 Script failed to execute）。
  const env = {
    ...process.env, MANJU_STUDIO_HOME: HOME, MANJU_CDP_PORT: String(PORT),
    MANJU_TEST_PICK_FILE: txt, MANJU_TEST_PICK_DIR: customRoot,
  }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(exe, ['.', `--user-data-dir=${path.join(HOME, 'userdata-chromium')}`], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false,
  })
  let appOut = ''
  child.stdout.on('data', (c) => { appOut += String(c) })
  child.stderr.on('data', (c) => { appOut += String(c) })

  try {
    const target = await waitTargets(60000)
    if (!target) { check('真应用窗口起来了', false, appOut.slice(-1500)); return }
    check('真应用窗口起来了', true)

    const cdp = connect(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Runtime.enable')

    // 首页 → 短剧模式
    let cards = []
    for (let i = 0; i < 60; i++) {
      cards = await cdp.eval(`[...document.querySelectorAll('#mode-grid .mode-card')].map(c => c.dataset.mode)`).catch(() => [])
      if (cards && cards.length) break
      await sleep(500)
    }
    if (!cards.includes('drama')) { check('首页有短剧模式卡', false, cards); return }
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('#mode-grid .mode-card')].find(x => x.dataset.mode === 'drama'); c.click(); return true })()`)
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      if (/index\.html/.test((await cdp.eval('location.pathname').catch(() => '')) || '')) break
    }
    // 等 boot 跑完：书架竖栏的「导入 TXT」按钮绑上事件说明 bindEvents() 已执行
    let bootDone = false
    for (let i = 0; i < 60; i++) {
      bootDone = await cdp.eval(`(() => { const b = document.getElementById('btn-shelf-import'); return !!b && typeof b.onclick === 'function' })()`).catch(() => false)
      if (bootDone) break
      await sleep(500)
    }
    check('短剧模式 boot 完成（书架「导入 TXT」已绑事件）', bootDone)
    if (!bootDone) return

    // ---- 替身说明：选文件 / 选文件夹已在主进程侧由环境变量替身，这里不再动 window.manju ----
    await cdp.eval(`(() => { window.__e2e = { picks: 0 }; return true })()`)

    const homeDirs = () => {
      try { return fs.readdirSync(HOME).filter((n) => fs.statSync(path.join(HOME, n)).isDirectory() && n !== 'userdata-chromium' && n !== 'billion-context') } catch { return [] }
    }
    // 默认书库 = MANJU_STUDIO_HOME\projects（core/data-root.js:129 projectsRoot = join(dataRoot(),'projects')，
    // 而 MANJU_STUDIO_HOME 就是 dataRoot 本身 —— 不是 <HOME>\userdata\projects，别搞混）。
    const countProjects = () => {
      const d = path.join(HOME, 'projects')
      if (!fs.existsSync(d)) return 0
      return fs.readdirSync(d).filter((n) => fs.existsSync(path.join(d, n, 'project.json'))).length
    }
    const before = countProjects()
    const dirsBefore = homeDirs()

    // ---- ① 走一遍完整流程：选文件 → 弹窗 → 改选项 → 导入 ----
    await cdp.eval(`document.getElementById('btn-shelf-import').click(); true`)
    let shown = false
    for (let i = 0; i < 40; i++) {
      shown = await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`)
      if (shown) break
      await sleep(250)
    }
    check('点「导入 TXT」后先弹窗（不再直接建项目）', shown)
    check('弹窗出现时还没建项目', countProjects() === before, { before, now: countProjects() })

    const defaults = await cdp.eval(`(() => ({
      file: document.getElementById('in-file').value,
      title: document.getElementById('in-title').value,
      aspect: document.getElementById('in-aspect').value,
      style: document.getElementById('in-style').value,
      styleOptions: document.getElementById('in-style').options.length,
      root: document.getElementById('in-root').value,
      goDisabled: document.getElementById('btn-in-go').disabled,
      clearHidden: document.getElementById('btn-in-root-clear').hidden,
    }))()`)
    check('文件名回填、片名留空（=取文件名）', defaults.file === '我的测试小说.txt' && defaults.title === '', defaults)
    check('默认值沿用旧行为：9:16 + cel', defaults.aspect === '9:16' && defaults.style === 'cel', defaults)
    check('风格下拉有货（与「新建项目」同源）', defaults.styleOptions > 0, defaults.styleOptions)
    check('项目文件夹留空、「默认」按钮收着', defaults.root === '' && defaults.clearHidden === true, defaults)

    // 布局真量一下：输入框和两个按钮要在同一行（.root-row 的 flex 生效）
    const geo = await cdp.eval(`(() => {
      const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { top: Math.round(b.top), left: Math.round(b.left), w: Math.round(b.width), h: Math.round(b.height) } }
      return { input: r('in-root'), pick: r('btn-in-root'), clear: r('btn-in-root-clear'), modal: document.querySelector('#modal-import-novel .modal-box').getBoundingClientRect().toJSON() }
    })()`)
    const sameRow = Math.abs(geo.input.top - geo.pick.top) < 12 && geo.pick.left > geo.input.left + geo.input.w - 2
    check('「项目文件夹」一行：输入框与按钮并排、没被挤到下一行', sameRow && geo.input.w > 120, geo)

    // 选文件夹
    await cdp.eval(`document.getElementById('btn-in-root').click(); true`)
    await sleep(300)
    const afterPick = await cdp.eval(`({ root: document.getElementById('in-root').value, clearHidden: document.getElementById('btn-in-root-clear').hidden })`)
    check('点「选择…」回填文件夹，「默认」按钮亮出来', afterPick.root === customRoot && afterPick.clearHidden === false, afterPick)

    // 改片名 / 画幅 / 风格
    const styleOpt = await cdp.eval(`(() => { const s = document.getElementById('in-style'); return s.options.length > 1 ? s.options[1].value : 'anime' })()`)
    await cdp.eval(`(() => {
      const t = document.getElementById('in-title'); t.value = '我在弹窗里起的名字'
      const a = document.getElementById('in-aspect'); a.value = '16:9'
      const s = document.getElementById('in-style'); s.value = ${JSON.stringify(styleOpt)}
      return { a: a.value, s: s.value }
    })()`)

    // 截图留证（弹窗状态）
    const shotOpen = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, '20-drama-import-modal.png'), Buffer.from(shotOpen.data, 'base64'))

    // 点「导入」
    await cdp.eval(`document.getElementById('btn-in-go').click(); true`)
    for (let i = 0; i < 10; i++) { await sleep(200); if (!(await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`))) break }
    check('点「导入」后弹窗关闭', !(await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`)))

    // 等项目真建出来
    let pj = null
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(path.join(customRoot, 'project.json'))) {
        try { pj = JSON.parse(fs.readFileSync(path.join(customRoot, 'project.json'), 'utf8')); break } catch { /* 还在写 */ }
      }
      await sleep(200)
    }
    check('项目建在所选文件夹里', !!pj, pj ? path.join(customRoot) : null)
    if (pj) {
      check('片名用弹窗里填的', pj.title === '我在弹窗里起的名字', pj.title)
      check('画幅用弹窗里选的', pj.aspectRatio === '16:9', pj.aspectRatio)
      check('风格用弹窗里选的', pj.style === styleOpt, pj.style)
      check('切成 2 章', Array.isArray(pj.chapters) && pj.chapters.length === 2, pj.chapters && pj.chapters.length)
      check('正文 novel.txt 落在项目文件夹', fs.existsSync(path.join(customRoot, 'novel.txt')))
      check('默认书库里没多出项目', countProjects() === before, { before, now: countProjects() })
    }

    // 等 busy 归零。导入完 openProject() 会把书架收起（hideShelf），接着
    // runNovelSummary() 会调一次模型 —— 沙箱里没配模型，它会失败并弹 toast，
    // 但失败之前 state.busy 一直是 true，这时候点任何导入入口都会被
    // importNovel() 开头的 `if (state.busy) return` 吞掉。所以必须等它结束。
    const waitIdle = async () => {
      for (let i = 0; i < 120; i++) {
        const busy = await cdp.eval(`document.getElementById('status').classList.contains('busy')`).catch(() => false)
        if (!busy) return true
        await sleep(250)
      }
      return false
    }
    check('第一次导入后 busy 已结束', await waitIdle())

    // 书架已收起：后面几段从「项目内」的可见入口触发 —— 欢迎卡和章节页工具栏。
    // 这两个入口和书架竖栏调的是同一个 importNovel()，在这里顺手验掉。
    const shelfShown = await cdp.eval(`!document.getElementById('shelf').hidden`)
    check('导入后进到了项目里（书架已收起）', shelfShown === false, { shelfHidden: !shelfShown })

    /** 打开导入弹窗：优先点给定入口，直到弹窗出现。返回弹窗是否出现。 */
    const openImport = async (clickExpr) => {
      await cdp.eval(`(() => { ${clickExpr}; return true })()`)
      for (let i = 0; i < 40; i++) {
        if (await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`).catch(() => false)) return true
        await sleep(250)
      }
      return false
    }

    // ---- ② 取消：不建任何东西（从章节页工具栏的「导入 TXT」进）----
    // 工具栏按钮没有 id：按文字找。工具栏容器是 #tab-toolbar（renderToolbar）。
    const toolbarImport = `(() => { const b = [...document.querySelectorAll('#tab-toolbar button')].find(x => x.textContent.trim() === '导入 TXT'); if (b) b.click(); return !!b })()`
    let opened = false
    for (let i = 0; i < 20 && !opened; i++) {
      opened = await openImport(toolbarImport)
      if (!opened) await sleep(500)
    }
    check('章节页工具栏「导入 TXT」也走新流程（弹窗出现）', opened)
    if (!opened) {
      // 工具栏没找到就退回欢迎卡那个入口，保证后面的断言还能跑
      opened = await openImport(`(() => { const b = document.querySelector('.welcome-import button.link'); if (b) b.click() })()`)
    }
    // 重开时不带上一次的文件夹
    const reopen = await cdp.eval(`({ root: document.getElementById('in-root').value, title: document.getElementById('in-title').value, clearHidden: document.getElementById('btn-in-root-clear').hidden })`)
    check('重开弹窗不带上一次的文件夹和片名', opened && reopen.root === '' && reopen.title === '' && reopen.clearHidden === true, reopen)
    await cdp.eval(`document.getElementById('btn-in-cancel').click(); true`)
    await sleep(300)
    check('点「取消」弹窗关闭', !(await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`)))
    check('取消后没有建新项目', countProjects() === before && homeDirs().length === dirsBefore.length,
      { projects: countProjects(), dirsBefore, dirsNow: homeDirs() })

    // ---- ③ 点遮罩 = 取消（从欢迎卡的「导入一本 TXT」进）----
    const welcomeImport = `(() => { const b = document.querySelector('.welcome-import button.link'); if (b) b.click() })()`
    opened = await openImport(welcomeImport)
    check('欢迎卡「导入一本 TXT」也走新流程（弹窗出现）', opened)
    if (!opened) opened = await openImport(toolbarImport)
    await cdp.eval(`document.getElementById('modal-import-novel').click(); true`)
    await sleep(300)
    check('点弹窗外面 = 取消', !(await cdp.eval(`document.getElementById('modal-import-novel').classList.contains('show')`)))
    check('点遮罩取消后没建项目', countProjects() === before && homeDirs().length === dirsBefore.length)

    // ---- ④ 留空全部可选项直接导入：落默认书库，结果与改造前一致（9:16 + cel + 文件名）----
    opened = await openImport(toolbarImport) || await openImport(welcomeImport)
    check('第四次能打开弹窗（busy 已清）', opened)
    await cdp.eval(`document.getElementById('btn-in-go').click(); true`)
    let defPj = null
    for (let i = 0; i < 100; i++) {
      const d = path.join(HOME, 'projects')
      if (fs.existsSync(d)) {
        const hit = fs.readdirSync(d).map((n) => path.join(d, n)).find((p) => fs.existsSync(path.join(p, 'project.json')))
        if (hit) { try { defPj = JSON.parse(fs.readFileSync(path.join(hit, 'project.json'), 'utf8')); break } catch { /* 还在写 */ } }
      }
      await sleep(200)
    }
    check('不选文件夹直接导入：落在默认书库', !!defPj, defPj ? path.join(HOME, 'userdata', 'projects') : null)
    if (!defPj) {
      // 没找到就把现场 dump 出来：项目到底建在哪了、弹窗当时填的什么、状态栏说了什么。
      // 不 dump 就只能靠猜 —— 猜错过两回了。
      const dump = {
        projectsDir: fs.existsSync(path.join(HOME, 'projects')) ? fs.readdirSync(path.join(HOME, 'projects')) : null,
        homeDirsNow: homeDirs(),
        tree: (() => { try { const out = []; const walk = (d, depth) => { if (depth > 2) return; for (const n of fs.readdirSync(d)) { const p = path.join(d, n); out.push(path.relative(HOME, p) + (fs.statSync(p).isDirectory() ? '/' : '')); if (fs.statSync(p).isDirectory()) walk(p, depth + 1) } }; walk(HOME, 0); return out } catch (e) { return String(e && e.message) } })(),
        ui: await cdp.eval(`({ modalShown: document.getElementById('modal-import-novel').classList.contains('show'), root: document.getElementById('in-root').value, file: document.getElementById('in-file').value, goDisabled: document.getElementById('btn-in-go').disabled, status: document.getElementById('status').textContent })`).catch((e) => String(e && e.message)),
        logTail: appOut.split(/\r?\n/).filter((l) => /import|导入|flow:|Error/.test(l) && !/GPU|gpu|dxgi|vulkan/i.test(l)).slice(-12),
      }
      console.log('DUMP ' + JSON.stringify(dump, null, 2))
    }
    if (defPj) {
      check('默认导入：片名取文件名、画幅 9:16', defPj.title === '我的测试小说' && defPj.aspectRatio === '9:16', { title: defPj.title, aspect: defPj.aspectRatio })
      check('默认导入：风格 cel', defPj.style === 'cel', defPj.style)
    }

    const errs = (appOut.match(/^.*(Uncaught|未捕获|TypeError|ReferenceError).*$/gm) || []).filter((l) => !/GPU|gpu_|dxgi|vulkan/i.test(l))
    check('页面没有未捕获错误', errs.length === 0, errs.slice(0, 5))

    cdp.close()
  } finally {
    // /T 连子进程树一起收：应用启动时会自己拉起 billion-context 子服务
    // （node … billion-context start），它不随 Electron 主进程一起死 —— 不清掉就是孤儿：
    // 占着沙箱目录里的 index.db，下一轮 rmSync(HOME) 直接 EPERM。
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* 已经没了 */ }
    await sleep(1200)
    try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* 还被占用就留着，不挡验收结果 */ }
    fs.writeFileSync(path.join(OUT, 'drama-import-modal.log'), appOut, 'utf8')
    fs.writeFileSync(path.join(OUT, 'drama-import-modal-report.json'), JSON.stringify(results, null, 2), 'utf8')
    const bad = results.filter((r) => !r.ok)
    console.log(`\n${results.length - bad.length}/${results.length} 项通过`)
    process.exit(bad.length ? 1 : 0)
  }
}

main().catch((e) => { console.error('崩了：', e && e.stack ? e.stack : e); process.exit(2) })
