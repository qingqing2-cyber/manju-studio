// 真应用验收：启动真的 `electron .`（真 main.js / 真 renderer/index.html），
// 用 CDP 在真窗口里点「设置 → 插件 → 能力」，确认能力页与侧栏卡在真壳子里活着。
//
// 为什么另起一套：`run.cjs` 加载的是 tests/e2e/capability.html 与 capside.html 两个替身页，
// 它们证明的是「组件自己对」，证明不了「真壳子把它接进去了」—— 少一个 <div id="cap-side">
// 或 import 路径写错，替身页照样全绿，真软件却是空白。
//
// 跑法（在仓库根）：
//   Remove-Item Env:ELECTRON_RUN_AS_NODE
//   & "node_modules\electron\dist\electron.exe" "tests/e2e/real-app.cjs" 2>$null | Out-File -Encoding utf8 tests\e2e\real.log
//
// 注意：这里用 main.js 自己的 MANJU_CDP_PORT 开关（main.js:126-128，只在 isDev 生效），
// 不去改 main.js 插桩。

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const WebSocket = require('ws')

const ROOT = path.resolve(__dirname, '..', '..')
const PORT = 9411
// 2026-12-06 审计：原来默认值是 `E:\Caches\Temp\manju-real-app` —— 那是作者本机的盘符，
// 别人 clone 下来跑这个端到端测试会在一个不存在的盘上建目录（E 盘没插就 ENOENT）。
// 改成系统临时目录，任何机器都写得进去。
const HOME = process.env.REAL_HOME || path.join(os.tmpdir(), 'manju-real-app')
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
      res.on('end', () => {
        try { resolve(JSON.parse(s)) } catch (e) { reject(e) }
      })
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

  const exe = process.platform === 'win32'
    ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
    : path.join(ROOT, 'node_modules', '.bin', 'electron')

  const env = { ...process.env, MANJU_STUDIO_HOME: HOME, MANJU_CDP_PORT: String(PORT) }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(exe, ['.', `--user-data-dir=${path.join(HOME, 'userdata-chromium')}`], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false,
  })
  let appOut = ''
  child.stdout.on('data', (c) => { appOut += String(c) })
  child.stderr.on('data', (c) => { appOut += String(c) })

  try {
    const target = await waitTargets(60000)
    if (!target) {
      check('真应用窗口起来了', false, appOut.slice(-1500))
      return
    }
    check('真应用窗口起来了', true, target.url.replace(/^.*[\\/]/, ''))

    const cdp = connect(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Runtime.enable')

    // 真流程：main.js:327 先开 home.html，点模式卡才 location.replace 到 index.html。
    // 等模式卡渲染出来（home.js 要走 ipc 拿 modes）
    let cards = []
    for (let i = 0; i < 60; i++) {
      cards = await cdp.eval(`[...document.querySelectorAll('#mode-grid .mode-card')].map(c => c.dataset.mode)`)
      if (cards && cards.length) break
      await sleep(500)
    }
    check('首页画出模式卡', cards.length >= 2, cards)

    if (cards.includes('drama')) {
      await cdp.eval(`(() => {
        const c = [...document.querySelectorAll('#mode-grid .mode-card')].find(x => x.dataset.mode === 'drama')
        c.click(); return true
      })()`)
      // 等 index.html 加载并 boot
      for (let i = 0; i < 60; i++) {
        await sleep(500)
        const url = await cdp.eval('location.pathname')
        if (/index\.html/.test(url || '')) break
      }
    }
    const landed = await cdp.eval('location.pathname')
    check('点「短剧模式」真进了 index.html', /index\.html/.test(landed || ''), landed)

    // 等 boot 跑完（renderer/app.js 的 boot()）
    for (let i = 0; i < 60; i++) {
      const ok = await cdp.eval(`!!document.querySelector('#cap-list') && !!document.querySelector('#cap-side')`)
      if (ok) break
      await sleep(500)
    }

    const nodes = await cdp.eval(`(() => {
      const ids = ['cap-list','cap-status','cap-detail','cap-diagnose','btn-cap-diagnose','btn-cap-export','btn-cap-reset','cap-side']
      return Object.fromEntries(ids.map(id => [id, !!document.getElementById(id)]))
    })()`)
    check('真 index.html 里能力页七个节点都在', Object.entries(nodes).filter(([k]) => k !== 'cap-side').every(([, v]) => v), nodes)

    // 侧栏容器真的在 DOM 里（cap-side.js 会把它从 hidden 里放出来才说明接了线）
    const sideMounted = await cdp.eval(`(() => {
      const b = document.getElementById('cap-side')
      if (!b) return { found: false }
      return { found: true, cards: b.querySelectorAll('.cap-side-card').length, hidden: b.hidden,
               firstChild: b.firstElementChild ? b.firstElementChild.className : '' }
    })()`)
    check('侧栏容器在真壳子里（有挂载痕迹）', sideMounted.found && sideMounted.firstChild === '', sideMounted)

    // 先真点设置齿轮（app.js: $('#btn-settings').onclick = () => openSettingsDrawer()），
    // 抽屉不开，section 就一直是 display:none —— 后面「真的显示出来了」必假。
    const drawerOpened = await cdp.eval(`(async () => {
      const gear = document.getElementById('btn-settings')
      if (!gear) return { found: false }
      gear.click()
      await new Promise(r => setTimeout(r, 600))
      const d = document.getElementById('drawer')
      return { found: true, show: d.classList.contains('show'), hidden: d.hidden }
    })()`)
    check('点齿轮能打开设置抽屉', drawerOpened.found && drawerOpened.show === true, drawerOpened)

    // 切到设置 → 能力（真结构是 #settings-nav .sn-item[data-cat="capability"]）
    const navClicked = await cdp.eval(`(() => {
      const b = document.querySelector('#settings-nav .sn-item[data-cat="capability"]')
      if (!b) {
        const all = [...document.querySelectorAll('[data-cat="capability"]')]
        return { found: all.length, tag: all.map(x => x.tagName + '.' + x.className) }
      }
      b.click()
      return { found: 1, tag: b.tagName + '.' + b.className, active: b.classList.contains('active') }
    })()`)
    check('设置页有「能力」导航项', navClicked.found >= 1 && navClicked.found !== '0', navClicked)
    await sleep(1200)

    const rendered = await cdp.eval(`(() => {
      const list = document.getElementById('cap-list')
      const rows = [...list.querySelectorAll('.plugin-row')]
      const groups = [...list.querySelectorAll('.cap-group-head')]
      return {
        rows: rows.length,
        groups: groups.map(g => g.textContent.replace(/\\s+/g, ' ').trim()),
        status: (document.getElementById('cap-status') || {}).textContent || '',
        sectionVisible: !!(list.offsetParent || list.getClientRects().length),
      }
    })()`)
    check('能力页在真壳子里画出了分组', rendered.groups.length === 3, rendered.groups)
    check('能力页在真壳子里画出了行', rendered.rows >= 4, rendered.rows)
    check('状态条有 N/13', /\d+\/13/.test(rendered.status), rendered.status)
    check('能力页真的显示出来了（不是藏在幕后）', rendered.sectionVisible === true, rendered.sectionVisible)

    // 真点一次开关：点「会话检索」那行的「关掉」，再确认主进程状态真变
    const toggled = await cdp.eval(`(async () => {
      const rows = [...document.querySelectorAll('#cap-list .plugin-row')]
      const row = rows.find(r => r.textContent.includes('会话检索'))
      if (!row) return { found: false }
      const btn = [...row.querySelectorAll('.btn')].find(b => /关掉|开启/.test(b.textContent))
      if (!btn) return { found: true, btn: 'none' }
      const before = btn.textContent.trim()
      btn.click()
      await new Promise(r => setTimeout(r, 1500))
      const rows2 = [...document.querySelectorAll('#cap-list .plugin-row')]
      const row2 = rows2.find(r => r.textContent.includes('会话检索'))
      const btn2 = row2 && [...row2.querySelectorAll('.btn')].find(b => /关掉|开启/.test(b.textContent))
      return { found: true, before, after: btn2 ? btn2.textContent.trim() : 'gone', cls: row2 ? row2.className : '' }
    })()`)
    check('点「关掉」按钮文案翻转', toggled.found && toggled.after && toggled.after !== toggled.before, toggled)

    const stateFile = path.join(HOME, 'capability-state.json')
    let state = null
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { }
    const ss = state && state.bundles && state.bundles['session-search']
    check('主进程状态文件真写入了', !!ss && ss.enabled === false, ss || 'no file')

    // 诊断面板（真调主进程 IPC）
    const diag = await cdp.eval(`(async () => {
      const btn = document.getElementById('btn-cap-diagnose')
      if (!btn) return { found: false }
      btn.click()
      await new Promise(r => setTimeout(r, 2500))
      const box = document.getElementById('cap-diagnose')
      return { found: true, hidden: box.hidden, text: (box.textContent || '').slice(0, 300) }
    })()`)
    check('诊断面板能打开并画出内容', diag.found && diag.hidden !== true && /capability-state\\.json|capability-state/.test(diag.text || ''), diag)

    // 侧栏卡真的会因为「开了某个包 + 它真有内容」而长出来。
    // 一条硬规则在 cap-side.js 头部写着：包没开就不画卡。所以先真开「目标」，再真设一个目标。
    // 坑：分组默认是折叠的（组头文案以 ▸ 开头），行根本不进 DOM —— 得先点组头展开。
    const sideGrow = await cdp.eval(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const findRow = () => document.querySelector('#cap-list .plugin-row[data-cap="goal"]')
      let row = findRow()
      if (!row) {
        const head = [...document.querySelectorAll('#cap-list .cap-group-head')].find(h => h.textContent.includes('Agent 核心'))
        if (head) { head.click(); await wait(700) }
        row = findRow()
      }
      if (!row) return { found: false }
      const on = [...row.querySelectorAll('.btn')].find(b => b.textContent.trim() === '打开')
      if (on) { on.click(); await wait(1500) }
      // 设目标走 cap:config（goal 的 api 没有 create；create 是工具 dsh_goal_create 的活，
      // 工具只能由 Agent 主循环调，渲染进程没有那个入口）。cap:config 会 pushCapChanged，
      // cap-side 收到事件立刻 refresh —— 这条路径和用户手动改配置走的是同一根线。
      const r2 = await window.manju.capConfig('goal', {
        objective: 'e2e 真应用验收：侧栏卡能长出来',
        state: 'active',
        rounds: 0,
        maxRounds: 40,
        startedAt: new Date().toISOString(),
      })
      // cap-side 的定时器是 4s 一轮；事件推送会立刻刷一次，但留足一轮兜底。
      await wait(5200)
      const box = document.getElementById('cap-side')
      // cap:config 回的是 setConfig 的返回值（不是 goal 的 cfg()），别拿它判有没有写进去；
      // 真正的判据是侧栏卡自己长出来 —— 那说明 goal/current 已经读到 objective 了。
      return { found: true, capOk: !!r2, cfgKeys: r2 && Object.keys(r2).slice(0, 8), hidden: box.hidden,
               html: (box.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160) }
    })()`)
    check('开了「目标」并设目标后，侧栏真长出卡', sideGrow.found && sideGrow.hidden === false && /e2e/.test(sideGrow.html || ''), sideGrow)

    // 截图
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, '10-real-capability.png'), Buffer.from(shot.data, 'base64'))
    const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    fs.writeFileSync(path.join(OUT, '11-real-capability-2.png'), Buffer.from(shot2.data, 'base64'))
    console.log('截图', path.join(OUT, '10-real-capability.png'))

    // 控制台有没有错误
    const errs = appOut.match(/^.*(Error|error:|未捕获|Uncaught).*$/gm) || []
    const real = errs.filter((l) => !/Security Warning|DevTools|Autofill|GPU|gpu_|vulkan|dxgi/i.test(l))
    check('主进程/页面日志没有真错误', real.length === 0, real.slice(0, 5))

    cdp.close()
  } finally {
    try { child.kill('SIGKILL') } catch { }
    await sleep(600)
    const logPath = path.join(OUT, 'real.log')
    fs.writeFileSync(logPath, appOut, 'utf8')
    const bad = results.filter((r) => !r.ok)
    fs.writeFileSync(path.join(OUT, 'real-report.json'), JSON.stringify(results, null, 2), 'utf8')
    console.log(`\n${results.length - bad.length}/${results.length} 项通过（日志 ${logPath}）`)
    process.exit(bad.length ? 1 : 0)
  }
}

main().catch((e) => {
  console.error('崩了：', e && e.stack ? e.stack : e)
  process.exit(2)
})
