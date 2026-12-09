/**
 * 自动更新（2026-12-08 从 main.js 拆出来，外部审查报告建议「拆领域模块」）。
 *
 * 为什么先拆这一块：
 *   · 它自成一体 —— 状态、事件桥、四个 IPC、退出时的两道拦截，别处只有
 *     before-quit 读一眼「是不是正在下载 / 是不是要去装」，依赖面最小；
 *   · 它原来夹在 main.js 960–1200 之间，跨着 app 生命周期函数，读代码时
 *     要在「窗口创建」「退出拦截」「IPC 注册」之间来回跳。
 *
 * 拆出来的规矩：
 *   ① 状态只在本模块里（外面拿到的都是只读快照）；
 *   ② IPC 由 main.js 把 handle() 传进来注册 —— 本模块不 import main.js；
 *   ③ 退出拦截需要问的两件事（正在下载吗 / 正在装吗）用 getter 暴露。
 *
 * 更新源：package.json 的 build.publish（GitHub Releases）。仓库是私有的话
 * electron-updater 还需要 GH_TOKEN 才能读 release，公开仓库不需要。
 */
import { app, BrowserWindow } from 'electron'

/** 当前更新状态。渲染层只读它，主进程每次变化都往 `updater:status` 推一次。 */
let state = {
  phase: 'idle',          // idle | checking | available | not-available | downloading | downloaded | error | unsupported
  version: '',
  releaseDate: '',
  releaseNotes: '',
  percent: 0,
  bytesPerSecond: 0,
  transferred: 0,
  total: 0,
  message: '',
}

/** 正在下载 / 已下载待安装 —— 这时候主窗口关掉会把安装器一起带走，要拦住。 */
let busy = false
/** 正在跑 checkForUpdates()。防重入：连点「检查更新」会推回 checking 状态。 */
let checking = false
/** 是否已经提示过「正在下载，确定要关吗」。第二次点关闭放行。 */
let quitWarned = false

function send() {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('updater:status', state) } catch { /* 窗口正在销毁 */ }
  }
}

function set(patch) {
  state = { ...state, ...patch }
  send()
}

/** 缓存下来的 autoUpdater 实例（wireUpdater 成功后才有）。 */
let _autoUpdater = null
function autoUpdaterRef() {
  if (!_autoUpdater) throw new Error('更新组件还没初始化')
  return _autoUpdater
}

let wired = false

/**
 * 把 autoUpdater 的事件翻译成上面那张状态表。
 *
 * 只在第一次调用时挂（用模块级 flag），否则每查一次更新就多挂一组监听器，
 * 第二次下载会把进度推两遍。
 */
async function wireUpdater() {
  if (wired) return true
  if (!app.isPackaged) {
    set({ phase: 'unsupported', message: '开发模式下不检查更新（只有打包后的安装版才有更新源）' })
    return false
  }
  let mod
  try {
    mod = await import('electron-updater')
  } catch (e) {
    // 打包时漏了 electron-updater（build.files 配错）就会走到这里。
    // 这时软件本身必须照常能用 —— 更新只是锦上添花。
    console.warn('[updater] electron-updater 不可用，自动更新已停用：', e?.message || e)
    set({ phase: 'unsupported', message: '更新组件缺失，请重新下载安装包' })
    return false
  }
  // electron-updater 是 CommonJS 包，而这里是 ESM 的 `import()`。
  // cjs-module-lexer 认不出它是怎么把 autoUpdater 挂上去的（`Object.defineProperty`
  // 形式的再导出），所以 `mod.autoUpdater` 是 undefined —— 而 `mod.default` 才是
  // 那个 module.exports。2026-12-06 实测：打包版一启动就报
  // 「Cannot set properties of undefined (setting 'autoDownload')」，
  // 更新功能整个是死的，但只在 stderr 里一行，界面上完全看不出来。
  const autoUpdater = mod?.autoUpdater || mod?.default?.autoUpdater || null
  if (!autoUpdater) {
    console.warn('[updater] electron-updater 导进来是空的（CJS 转 ESM 的命名导出丢了）')
    set({ phase: 'unsupported', message: '更新组件没拿到底层对象，请重新下载安装包' })
    return false
  }
  _autoUpdater = autoUpdater
  wired = true

  autoUpdater.autoDownload = false      // 让用户点「下载」，别在他干活时偷偷下几 MB
  autoUpdater.autoInstallOnAppQuit = false
  // 关掉自带的日志转发到主进程 stderr（否则一次更新刷几百行）。
  autoUpdater.logger = {
    info: () => {}, warn: () => {}, error: (m) => console.warn('[updater]', m), debug: () => {},
  }

  autoUpdater.on('checking-for-update', () => set({ phase: 'checking', message: '正在检查更新…' }))
  autoUpdater.on('update-available', (info) => {
    set({
      phase: 'available',
      version: String(info?.version || ''),
      releaseDate: String(info?.releaseDate || ''),
      releaseNotes: typeof info?.releaseNotes === 'string' ? info.releaseNotes : '',
      percent: 0,
      message: `发现新版本 ${info?.version || ''}`,
    })
  })
  autoUpdater.on('update-not-available', (info) => {
    set({
      phase: 'not-available',
      version: String(info?.version || ''),
      message: '已经是最新版本',
    })
  })
  autoUpdater.on('download-progress', (p) => {
    busy = true
    set({
      phase: 'downloading',
      percent: Number(p?.percent || 0),
      bytesPerSecond: Number(p?.bytesPerSecond || 0),
      transferred: Number(p?.transferred || 0),
      total: Number(p?.total || 0),
      message: '正在下载更新…',
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    // 2026-12-06 审计：这里原来置 updaterBusy = true。下载已经结束了，
    // 这个「正在忙」标记却永远留着 —— 之后再点「下载更新」会被当成重复请求挡掉。
    // 改成 false：忙的语义只覆盖「正在下」这一段。
    busy = false
    quitWarned = false
    set({
      phase: 'downloaded',
      version: String(info?.version || ''),
      percent: 100,
      message: `新版本 ${info?.version || ''} 已下载完成，重启即可安装`,
    })
  })
  autoUpdater.on('error', (err) => {
    busy = false
    set({ phase: 'error', message: String(err?.message || err || '更新失败') })
  })
  return true
}

/**
 * 「重启并安装」。quitAndInstall 会先让软件退出再跑安装器，
 * 所以 before-quit 那里要放行 —— 见 installOnQuit 标记。
 *
 * 2026-12-06 审计：这个标记原来只在「调用立刻抛错」时复位。实际上安装器
 * 更常见的失败是**异步**的 —— 用户在弹出的安装界面点了取消、或者安装程序
 * 自己崩了，quitAndInstall 早就正常返回了，标记却一直是 true。之后再点关闭，
 * before-quit 里看到 installOnQuit 就直接 return，于是「关不掉了」。
 * 现在加两道兜底：① 一旦发现窗口还在（说明根本没退成），复位；
 * ② 60 秒后无条件复位（真在装的话进程早没了，复位也无害）。
 */
let installOnQuit = false
let installOnQuitTimer = null
function clearInstallOnQuit(reason) {
  if (!installOnQuit) return
  installOnQuit = false
  if (installOnQuitTimer) { clearTimeout(installOnQuitTimer); installOnQuitTimer = null }
  if (reason) console.warn('[updater] 安装没有真的开始，已复位退出标记：', reason)
}

/**
 * 注册四个 IPC。由 main.js 调用（把它的 handle 传进来）。
 *
 * 不在这里 import main.js：那样会绕成循环依赖，而且 IPC 的「来源校验」
 * 也只在 main.js 的 handle 里做了一次 —— 绕过它就等于绕过那道闸。
 */
export function install({ handle }) {
  handle('updater:status', async () => ({ ...state }))

  /** 「检查更新」按钮。手动触发；用户点一次查一次。 */
  handle('updater:check', async () => {
    if (!(await wireUpdater())) return { ...state }
    // 2026-12-06 审计：原来没有防重入。用户在下载途中再点一次「检查更新」，
    // electron-updater 会把状态推回 checking → available，界面上「正在下载 63%」
    // 就没了，而下载其实还在后台跑；再点「下载」又会起第二个下载任务。
    if (state.phase === 'downloading') {
      return { ...state, message: '正在下载更新，等下载完再检查' }
    }
    if (checking) return { ...state, message: '正在检查更新…' }
    checking = true
    try {
      await autoUpdaterRef().checkForUpdates()
    } catch (e) {
      set({ phase: 'error', message: String(e?.message || e || '检查更新失败') })
    } finally {
      checking = false
    }
    return { ...state }
  })

  /** 「下载更新」。只有 available 状态才有意义。 */
  handle('updater:download', async () => {
    if (!(await wireUpdater())) return { ...state }
    // 同理：已经在下载就别再起一个。
    if (state.phase === 'downloading' || busy) {
      return { ...state, message: '正在下载更新…' }
    }
    if (state.phase !== 'available' && state.phase !== 'error') {
      return { ...state, message: '现在没有可下载的更新，先点「检查更新」' }
    }
    try {
      busy = true
      await autoUpdaterRef().downloadUpdate()
    } catch (e) {
      busy = false
      set({ phase: 'error', message: String(e?.message || e || '下载失败') })
    }
    return { ...state }
  })

  handle('updater:install', async () => {
    if (!(await wireUpdater())) return { ...state }
    if (state.phase !== 'downloaded') {
      return { ...state, message: '更新包还没下载完成' }
    }
    try {
      installOnQuit = true
      if (installOnQuitTimer) clearTimeout(installOnQuitTimer)
      installOnQuitTimer = setTimeout(() => clearInstallOnQuit('60 秒内进程没退出'), 60_000)
      if (installOnQuitTimer.unref) installOnQuitTimer.unref()
      // isSilent=false：给用户看安装界面；isForceRunAfter=true：装完自动再开起来
      autoUpdaterRef().quitAndInstall(false, true)
    } catch (e) {
      clearInstallOnQuit(String(e?.message || e || '启动安装失败'))
      set({ phase: 'error', message: String(e?.message || e || '启动安装失败') })
      return { ...state }
    }
    // quitAndInstall 返回了、但 3 秒后窗口还在 = 没退成（用户取消 / 安装器没起来）。
    setTimeout(() => {
      try {
        const alive = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed())
        if (alive) clearInstallOnQuit('窗口还在')
      } catch { /* 取不到窗口就不管，等 60 秒那道兜底 */ }
    }, 3000)
    return { ...state }
  })
}

/** 启动后悄悄查一次（main.js 在窗口出来后调）。没网 / 没 release 只写日志。 */
export async function checkOnStartup() {
  const ok = await wireUpdater()
  if (ok) await autoUpdaterRef().checkForUpdates()
}

/** 退出时拦不拦：正在下载/正在装。 */
export function isBusy() {
  return busy
}

/** 是不是正在装（before-quit 看到它就放行，别拦安装器）。 */
export function isInstalling() {
  return installOnQuit
}

/** 正在下载时第一次点关闭要提示一次，返回 true 表示「这次已经提示过了」。 */
export function warnQuitOnce() {
  if (quitWarned) return false
  quitWarned = true
  return true
}

export function setMessage(message) {
  set({ message })
}

/** 当前状态快照（诊断用）。 */
export function snapshot() {
  return { ...state }
}
