/**
 * IPC 契约自测 —— 验证「剪辑师那条链在真 Electron 里能不能走通」。
 *
 * 两层验证，缺一不可：
 *   ① 静态：main.js 里每个新通道都真的注册了（漏一个 = 界面上点了没反应）
 *   ② 动态：真起一个 Electron 进程，加载真 preload，用真 ipcRenderer.invoke
 *      打一遍 —— 这才能证明「preload 暴露的方法名」和「主进程注册的通道名」对得上。
 *      静态检查查不出这个：两边都写对了，拼错一个字母照样断。
 *
 * 跑法：electron core/concat/ipc.test.mjs
 */

// electron 33（Node 20.18）的 ESM 加载器在 preparse 阶段拿不到 electron 内置模块的
// exports，`import { app } from 'electron'` 会 TypeError: Cannot read properties of
// undefined (reading 'exports')。走 createRequire 从 CJS 侧取同一个对象即可。
import { createRequire } from 'node:module'
const { app, BrowserWindow, ipcMain } = createRequire(import.meta.url)('electron')
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

/**
 * preload 暴露的方法名 → 主进程通道名。这一对必须两边都存在。
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * concatStatus / concatTest / renderFilm 三个方法连同主进程通道一起删了
 * （core/concat/engine.js、compiler.js 整文件删除），这里跟着删 —— 别再加回来。
 * reviewFilm 留着：剪映导出的 mp4 仍然要过客观体检 + 视觉审片。
 */
const PAIRS = [
  ['editorState', 'edit:editorState'],
  ['editorSend', 'edit:editorSend'],
  ['editorApprove', 'edit:editorApprove'],
  ['editorSkip', 'edit:editorSkip'],
  ['editorSetMode', 'edit:editorSetMode'],
  ['editorSetChapter', 'edit:editorSetChapter'],
  ['editorReset', 'edit:editorReset'],
  ['editorLog', 'edit:editorLog'],
  ['readEdl', 'edit:readEdl'],
  ['writeEdl', 'edit:writeEdl'],
  ['previewEdl', 'edit:previewEdl'],
  ['reviewFilm', 'edit:reviewFilm'],
  // 外部 MCP（Toonflow）通道：main.js 真注册 + preload 真能调
  ['mcpList', 'mcp:list'],
  ['mcpAddToonflow', 'mcp:addToonflow'],
  ['mcpUpsert', 'mcp:upsert'],
  ['mcpRemove', 'mcp:remove'],
  ['mcpTest', 'mcp:test'],
  ['mcpTools', 'mcp:tools'],
  ['mcpCall', 'mcp:call'],
  ['mcpResources', 'mcp:resources'],
  ['mcpRead', 'mcp:read'],
  // 融合能力总闸：一个入口 dispatch 38 个本地动作，加能力不再改主进程/桥接层
  ['flowCall', 'flow:call'],
  ['flowActions', 'flow:actions'],
  ['preflight', 'flow:preflight'],
  // 内置 Toonflow 三能力 + Agent 步数/续跑：仍是本地只读，零余额
  ['toonflow', 'flow:toonflow'],
  ['agentLimits', 'flow:agentLimits'],
  // 软件内工作区窗口：只开本地窗口，不连外部应用、不联网
  ['openWorkspace', 'workspace:open'],
  // 任务中心单条删除：只删断点记录
  ['deleteRun', 'flow:deleteRun'],
  // 工作区只读：这一章有哪些镜能剪（和剪辑师同一份事实）
  ['editTimeline', 'edit:timeline'],
  // 老的也得还在 —— 改动不能把已有的弄丢
  ['agentState', 'flow:agentState'],
  ['agentSend', 'flow:agentSend'],
  ['agentApprove', 'flow:agentApprove'],
  ['agentReset', 'flow:agentReset'],
]

let bad = 0
const fail = (m) => {
  bad++
  console.log(`  ✗ ${m}`)
}
const pass = (m) => console.log(`  ✓ ${m}`)

app.whenReady().then(async () => {
  console.log('\n[1] 静态：main.js 里注册了吗')
  const mainSrc = await fs.readFile(path.join(ROOT, 'main.js'), 'utf8')
  const preSrc = await fs.readFile(path.join(ROOT, 'preload.mjs'), 'utf8')

  for (const [method, channel] of PAIRS) {
    const inMain = mainSrc.includes(`handle('${channel}'`)
    const inPre = preSrc.includes(`'${channel}'`)
    if (!inMain) fail(`main.js 没注册 ${channel}`)
    else if (!inPre) fail(`preload.mjs 没指向 ${channel}（${method}）`)
    else pass(`${method} → ${channel}`)
  }

  console.log('\n[2] 动态：真 invoke 一遍（证明两边名字真的对得上）')
  // 起一个真窗口，挂真 preload。main.js 的 handler 由这个进程自己注册一份最小版，
  // 只注册「回一个固定值」的桩 —— 目的是验通道存在，不是验业务逻辑。
  for (const [, channel] of PAIRS) {
    ipcMain.handle(channel, async () => ({ ok: true, data: { stub: channel } }))
  }

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      // 真软件用的是 preload.cjs + sandbox:true（2026-12-05 审计把 ESM preload 转成了
      // CJS，就是为了能开沙箱）。测试必须跟真软件同配置，否则测过的路径不是用户跑的路径。
      preload: path.join(ROOT, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  await win.loadURL('data:text/html,<html><body>ipc probe</body></html>')

  for (const [method] of PAIRS) {
    const r = await win.webContents.executeJavaScript(
      `(async () => {
        try {
          if (typeof window.manju?.['${method}'] !== 'function') return { miss: true }
          const r = await window.manju['${method}']('stub-id')
          return { ok: Boolean(r && r.ok), got: r?.data?.stub || '' }
        } catch (e) { return { err: String(e && e.message || e) } }
      })()`,
    )
    if (r?.miss) fail(`preload 没暴露 ${method}`)
    else if (r?.err) fail(`${method} 调用失败：${r.err}`)
    else if (r?.ok) pass(`${method}()`)
    else fail(`${method} 回了非 ok：${JSON.stringify(r)}`)
  }

  console.log(`\n${bad ? '❌' : '✅'}  ${PAIRS.length * 2 - bad} / ${PAIRS.length * 2} 项通过\n`)
  win.destroy()
  app.exit(bad ? 1 : 0)
})
