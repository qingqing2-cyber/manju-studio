/**
 * 许愿台 —— 主页
 *
 * 这一页只干三件事：
 *   1. 显示「现在是谁在用」（本机笔名，不是服务器账号）
 *   2. 让用户在「短剧模式 / 小说模式」之间选一个
 *   3. 顺手列出最近的作品，点一下直接回到上次的地方
 *
 * 它自己**不碰项目数据**，也不跑 Agent —— 一切从 `window.manju` 走，
 * 拿不到就报错，不在前端猜。所有通道都返回 { ok, data } / { ok:false, error }。
 */

const $ = (sel) => document.querySelector(sel)
const api = window.manju

/* ------------------------------------------------------------------ 小工具 */

let toastTimer = 0
function toast(text, kind = '') {
  const el = $('#toast')
  if (!el) return
  el.textContent = String(text ?? '')
  el.className = `home-toast${kind ? ' ' + kind : ''}`
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.hidden = true
  }, 3200)
}

/**
 * 给一个 Promise 套上「最多等这么久」。
 *
 * 只影响**等**，不影响它自己跑完 —— 超时后原 Promise 继续走，只是这边不等了。
 * 用在启动链上：宁可先画出界面，也不要为一个可以稍后补的远程确认卡住整页。
 */
function withDeadline(p, ms) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), ms)),
  ])
}

/** 统一拆包：失败就抛，让调用处决定要不要 toast。 */
function unwrap(res) {
  if (!res) throw new Error('没有响应（主进程没起来？）')
  if (res.ok === false) {
    const e = new Error(res.error || '操作失败')
    if (res.code) e.code = res.code
    if (res.detail) e.detail = res.detail
    throw e
  }
  return res.data
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 相对时间：3 分钟前 / 昨天 / 11 月 28 日 */
function ago(iso) {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const diff = Date.now() - t
  const min = Math.round(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.round(hr / 24)
  if (day === 1) return '昨天'
  if (day < 30) return `${day} 天前`
  const d = new Date(t)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

/* ------------------------------------------------------------------ 图标 */

const ICONS = {
  drama: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M2.5 9.5h19M7 5l2 4.5M13 5l2 4.5"/><circle cx="8" cy="14" r="1.1" fill="currentColor" stroke="none"/><circle cx="16" cy="14" r="1.1" fill="currentColor" stroke="none"/></svg>',
  novel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4.5h9a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H4z"/><path d="M20 4.5h-1.5a2.5 2.5 0 0 0-2.5 2.5v12"/><path d="M7 8.5h5M7 12h5"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13M13 6l6 6-6 6"/></svg>',
}

/* ------------------------------------------------------------------ 账号 */

/**
 * 两套身份并存，各有各的用处：
 *   - 真账号（auth）：邮箱 + 密码，注册过的，笔名跟账号走。
 *   - 本机笔名（account）：不注册也能用的身份标签，只在这台机器上。
 * 顶栏那个按钮显示的是「当前在用的名字」：登录了就显示账号笔名，没登录就显示本机笔名。
 */
let accountState = { loggedIn: false, penName: '', accountId: '', total: 0 }
let authState = { loggedIn: false, user: null, expiresAt: 0 }

function paintAccount() {
  const dot = $('#acc-dot')
  const name = $('#acc-name')
  const pen = authState.loggedIn ? String(authState.user?.pen || '').trim() : ''
  const local = String(accountState.penName || '').trim()
  const shown = pen || local || '未登录'
  if (dot) {
    dot.classList.toggle('on', Boolean(pen || local))
    dot.classList.toggle('remote', Boolean(pen))
  }
  if (name) name.textContent = shown
  const btn = $('#btn-account')
  if (btn) btn.title = pen ? `已登录：${authState.user?.email || ''}` : local ? '本机笔名（未登录账号）' : '账号'
}

/** 账号菜单里「登录/退出」那一块。 */
function paintAccAuth() {
  const guest = $('#acc-guest')
  const userBox = $('#acc-user')
  const title = $('#acc-menu-title')
  const note = $('#acc-menu-note')
  const pen = authState.loggedIn ? String(authState.user?.pen || '').trim() : ''
  if (guest) guest.hidden = Boolean(pen)
  if (userBox) userBox.hidden = !pen
  if (title) title.textContent = pen ? '账号' : '账号'
  if (note) note.textContent = pen ? '已登录' : '还没登录'
  if (pen) {
    const avatar = $('#acc-avatar')
    const penEl = $('#acc-pen')
    const mailEl = $('#acc-email')
    const expEl = $('#acc-expire')
    if (avatar) avatar.textContent = pen.slice(0, 1) || '?'
    if (penEl) penEl.textContent = pen
    if (mailEl) mailEl.textContent = String(authState.user?.email || '')
    if (expEl) {
      const exp = Number(authState.expiresAt) || 0
      expEl.textContent = exp ? `登录状态有效到 ${new Date(exp).toLocaleDateString('zh-CN')}` : ''
    }
  }
}

async function loadAccount() {
  try {
    accountState = unwrap(await api.accountSummary()) || accountState
  } catch {
    accountState = { loggedIn: false, penName: '', accountId: '', total: 0 }
  }
  // 真账号：先看本地存着的，再问一句服务端还算不算数。
  // 服务连不上时按本地显示 —— 网断了不等于账号没了，不能把人踢回登录页。
  try {
    const stored = unwrap(await api.authStored())
    if (stored?.loggedIn) {
      authState = { loggedIn: true, user: stored.user, expiresAt: stored.expiresAt }
      /*
       * 服务端复核最多等 2.5 秒。
       *
       * 为什么要有这道闸：复核走的是网络，而账号服务在别人家的服务器上。
       * 原来这里是不设上限的 await，账号服务一旦连不上，主进程那边的
       * fetch 要等到 15 秒超时才回来 —— 而 boot() 是在这一行之后才去
       * 读模式卡的，于是整页空着十几秒，用户看到的就是「首页什么都没有」。
       * 本地已经存着登录态了，够先把界面画出来；服务端算不算数是后台的事，
       * 算完了再补一次画面就行。
       */
      try {
        const u = unwrap(await withDeadline(api.authVerify(), 2500))
        if (u) authState = { loggedIn: true, user: u, expiresAt: stored.expiresAt }
        else authState = { loggedIn: false, user: null, expiresAt: 0 }
        paintAccount()
        paintAccAuth()
      } catch {
        /* 服务没开或太慢：保留本地登录态，界面照常 */
      }
    } else {
      authState = { loggedIn: false, user: null, expiresAt: 0 }
    }
  } catch {
    authState = { loggedIn: false, user: null, expiresAt: 0 }
  }
  paintAccount()
  paintAccAuth()
}

async function doAccLogout() {
  try {
    unwrap(await api.authLogout())
    authState = { loggedIn: false, user: null, expiresAt: 0 }
    paintAccount()
    paintAccAuth()
    toast('已退出登录。作品还在，本机笔名照旧')
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function doAccRename() {
  const cur = String(authState.user?.pen || '')
  const box = $('#acc-rename')
  if (!box) return
  if (!box.hidden) {
    box.hidden = true
    return
  }
  const input = $('#acc-rename-input')
  if (input) input.value = cur
  box.hidden = false
  setTimeout(() => { input?.focus(); input?.select() }, 20)
}

async function commitAccRename() {
  const input = $('#acc-rename-input')
  const pen = String(input?.value || '').trim()
  const cur = String(authState.user?.pen || '')
  if (!pen || pen === cur) {
    $('#acc-rename').hidden = true
    return
  }
  try {
    const u = unwrap(await api.authRenamePen(pen))
    authState.user = u
    $('#acc-rename').hidden = true
    paintAccount()
    paintAccAuth()
    toast(`笔名改成「${u.pen}」了`)
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

function renderAccMenu(list) {
  const box = $('#acc-list')
  if (!box) return
  if (!list.length) {
    box.innerHTML = '<div class="acc-row"><span class="acc-row-name" style="color:var(--fg-3)">还没有笔名，下面起一个</span></div>'
    return
  }
  box.innerHTML = list
    .map(
      (a) => `
      <div class="acc-row${a.active ? ' active' : ''}" data-id="${esc(a.id)}" role="button" tabindex="0">
        <span class="acc-row-name">${esc(a.penName)}</span>
        <span class="acc-row-meta">${a.active ? '当前' : esc(ago(a.lastUsedAt))}</span>
        <button class="acc-row-del" data-del="${esc(a.id)}" type="button" title="移除这个笔名（作品不受影响）">✕</button>
      </div>`
    )
    .join('')
}

async function refreshAccMenu() {
  try {
    const list = unwrap(await api.accountList()) || []
    renderAccMenu(list)
  } catch (e) {
    toast(`读笔名失败：${e.message}`, 'error')
  }
}

function toggleAccMenu(force) {
  const menu = $('#acc-menu')
  if (!menu) return
  const next = force === undefined ? menu.hidden : Boolean(force)
  menu.hidden = !next
  if (next) {
    refreshAccMenu()
    paintAccAuth()
    setTimeout(() => $('#acc-new-input')?.focus(), 30)
  }
}

async function createAcc() {
  const input = $('#acc-new-input')
  const pen = String(input?.value || '').trim()
  if (!pen) {
    input?.focus()
    return
  }
  try {
    const r = unwrap(await api.accountCreate(pen))
    accountState = r.summary || accountState
    paintAccount()
    if (input) input.value = ''
    await refreshAccMenu()
    toast(`好，以后你就是「${accountState.penName}」`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

async function switchAcc(id) {
  if (!id) return
  try {
    const r = unwrap(await api.accountSwitch(id))
    accountState = r.summary || accountState
    paintAccount()
    await refreshAccMenu()
    toast(`已切到「${accountState.penName}」`)
  } catch (e) {
    toast(e.message, 'error')
  }
}

async function removeAcc(id) {
  if (!id) return
  try {
    const r = unwrap(await api.accountRemove(id))
    await loadAccount()
    renderAccMenu(r.accounts || [])
    toast('笔名已移除（作品都还在）')
  } catch (e) {
    toast(e.message, 'error')
  }
}

/* ------------------------------------------------------------------ 登录引导 */

/**
 * 登录引导弹窗。
 *
 * 为什么要弹：账号入口在标题栏右上角那个胶囊里，不点开看不出里面有
 * 「登录 / 注册」—— 用户原话「发现不了这个软件可以登录」。
 *
 * 三条规则：
 *   ① 已登录就不弹（没什么可引导的）。
 *   ② 30 天内弹过一次就不再弹 —— 每次开机拦一下是骚扰。
 *   ③ 等开屏演完再弹：开屏 1.7 秒，这时候压一层弹窗会跟启动动画抢视线。
 */
const LOGIN_TIP_KEY = 'manju.loginTip.at'
const LOGIN_TIP_GAP = 30 * 24 * 3600 * 1000

function loginTipWanted() {
  if (authState.loggedIn) return false
  let last = 0
  try {
    last = Number(localStorage.getItem(LOGIN_TIP_KEY)) || 0
  } catch {
    last = 0
  }
  return !last || Date.now() - last > LOGIN_TIP_GAP
}

function markLoginTipShown() {
  try {
    localStorage.setItem(LOGIN_TIP_KEY, String(Date.now()))
  } catch {
    /* 存不下就这次弹了下次再弹，不影响功能 */
  }
}

function closeLoginTip() {
  const box = $('#login-tip')
  if (!box || box.hidden) return
  box.hidden = true
}

function showLoginTip() {
  const box = $('#login-tip')
  if (!box) return
  box.hidden = false
  markLoginTipShown()
  // 键盘也能走：Esc 关掉，Tab 顺序落在主按钮上
  setTimeout(() => $('#btn-lt-login')?.focus(), 60)
}

function bindLoginTip() {
  $('#btn-lt-login')?.addEventListener('click', () => {
    closeLoginTip()
    location.href = 'login.html'
  })
  $('#btn-lt-later')?.addEventListener('click', closeLoginTip)
  // 点遮罩也关：这层是引导不是关卡，想跳过去就得能一秒跳过去
  $('#login-tip .lt-mask')?.addEventListener('click', closeLoginTip)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLoginTip()
  })
}

/* ------------------------------------------------------------------ 模式卡 */

let modesCache = []
let projectsCache = []

function countOf(modeId) {
  return projectsCache.filter((p) => (p.mode || 'drama') === modeId).length
}

function renderModes() {
  const grid = $('#mode-grid')
  if (!grid) return
  grid.innerHTML = modesCache
    .map((m) => {
      const n = countOf(m.id)
      /*
       * 张数说人话。
       *
       * 原来把 stageNoun 做成名字旁边的小徽章（「短剧模式 镜头」），读起来像
       * 名字被截断了。改成放进计数里：「4 个作品 · 共 195 个镜头」。
       * 量词从 modes.js 拿，不在前端拼 —— 拼出来的「1 个章节」不像人话。
       */
      const unit = m.countUnit ? ` · 共 ${n} ${m.countUnit}` : ''
      return `
      <button class="mode-card" type="button" data-mode="${esc(m.id)}">
        <span class="mode-icon">${ICONS[m.icon] || ICONS.drama}</span>
        <h2 class="mode-name">${esc(m.name)}</h2>
        <p class="mode-tagline">${esc(m.tagline)}</p>
        <p class="mode-blurb">${esc(m.blurb)}</p>
        <span class="mode-foot">
          <span class="mode-count">${n ? `${n} 个作品${unit}` : '还没有作品'}</span>
          <span class="mode-enter">进入${ICONS.arrow}</span>
        </span>
      </button>`
    })
    .join('')

  grid.querySelectorAll('.mode-card').forEach((card) => {
    card.onclick = () => enterMode(card.dataset.mode)
  })
}

async function loadModes() {
  try {
    const r = unwrap(await api.modesList())
    modesCache = Array.isArray(r?.modes) ? r.modes : []
  } catch (e) {
    toast(`读模式失败：${e.message}`, 'error')
    modesCache = []
  }
  renderModes()
}

async function loadProjects() {
  try {
    projectsCache = unwrap(await api.listProjects()) || []
  } catch {
    projectsCache = []
  }
  renderModes()
  renderRecent()
}

function renderRecent() {
  const wrap = $('#recent-wrap')
  const list = $('#recent-list')
  if (!wrap || !list) return
  const recent = projectsCache.slice(0, 6)
  if (!recent.length) {
    wrap.hidden = true
    return
  }
  wrap.hidden = false
  const cnt = $('#recent-count')
  if (cnt) cnt.textContent = `共 ${projectsCache.length} 个`
  list.innerHTML = recent
    .map((p) => {
      const mode = p.mode || 'drama'
      const label = mode === 'novel' ? '小说' : '短剧'
      const meta =
        mode === 'novel'
          ? `${p.chapterCount || 0} 章 · ${esc(ago(p.updatedAt))}`
          : `${p.shotCount || 0} 个镜头 · ${esc(ago(p.updatedAt))}`
      return `
      <button class="recent-item" type="button" data-id="${esc(p.id)}" data-mode="${esc(mode)}">
        <span class="recent-item-top">
          <span class="recent-mode ${esc(mode)}">${label}</span>
          <span class="recent-item-title">${esc(p.title)}</span>
        </span>
        <span class="recent-item-meta">${meta}</span>
      </button>`
    })
    .join('')
  list.querySelectorAll('.recent-item').forEach((el) => {
    // 2026-12-07（用户 m37300）：点最近作品直接进那个项目，不再先落书架。
    // 两个模式都支持 ?project=<id>（novel-mode.js:5784、app.js:359 都读了），
    // 所以带 id 进去就是「打开这本书 / 打开这部短剧」。
    el.onclick = () => enterMode(el.dataset.mode, el.dataset.id || '')
  })
}

/**
 * 进模式。
 *
 * 短剧模式 → index.html（原来的主界面，一个字都没动）
 * 小说模式 → novel-mode.html
 *
 * 用 location.replace 而不是 href：主页不该留在历史里 —— 从模式里按返回
 * 回到主页再按前进，会得到两个模式页实例，Agent 状态就重复了。
 */
async function enterMode(modeId, projectId = '') {
  const m = modesCache.find((x) => x.id === modeId)
  if (!m) return
  try {
    await api.modesSetCurrent(modeId)
  } catch {
    /* 记不住偏好不影响进页面 */
  }
  const page = modeId === 'novel' ? 'novel-mode.html' : 'index.html'
  const q = projectId ? `?project=${encodeURIComponent(projectId)}` : ''
  location.replace(page + q)
}

/* ------------------------------------------------------------------ 主题 */

async function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  const next = cur === 'dark' ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', next)
  try {
    localStorage.setItem('manju.theme', next)
    await api.patchConfig({ ui: { themeMode: next } })
    await api.syncTitleBar?.(next === 'dark')
  } catch {
    /* 存不下就只是这一次生效 */
  }
}

/* ------------------------------------------------------------------ 启动 */

async function boot() {
  if (!api) {
    toast('主进程接口没挂上（preload 没加载）', 'error')
    return
  }

  // 标题栏那条副标题用英文名，跟着品牌走
  const sub = $('#tb-sub')
  if (sub) sub.textContent = 'Wishloom'

  $('#btn-account')?.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleAccMenu()
  })
  $('#btn-theme-home')?.addEventListener('click', toggleTheme)
  $('#btn-acc-new')?.addEventListener('click', createAcc)
  $('#acc-new-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') createAcc()
  })
  $('#acc-list')?.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]')
    if (del) {
      e.stopPropagation()
      removeAcc(del.dataset.del)
      return
    }
    const row = e.target.closest('.acc-row[data-id]')
    if (row) switchAcc(row.dataset.id)
  })
  document.addEventListener('click', (e) => {
    const menu = $('#acc-menu')
    if (menu && !menu.hidden && !menu.contains(e.target) && !e.target.closest('#btn-account')) toggleAccMenu(false)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') toggleAccMenu(false)
  })

  // 真账号：去登录页 / 退出 / 改笔名
  $('#btn-go-login')?.addEventListener('click', () => {
    location.href = 'login.html'
  })
  $('#btn-acc-logout')?.addEventListener('click', doAccLogout)
  $('#btn-acc-rename')?.addEventListener('click', doAccRename)
  $('#btn-acc-rename-ok')?.addEventListener('click', commitAccRename)
  $('#acc-rename-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitAccRename()
    if (e.key === 'Escape') { $('#acc-rename').hidden = true }
  })

  // 主题按钮图标按当前深浅色定（简单起见：深色显示月亮，浅色也显示月亮 —— 它是「切换」不是「状态」）
  try {
    const cfg = unwrap(await api.getConfig())
    const mode = cfg?.ui?.themeMode
    if (mode === 'dark' || mode === 'light') {
      document.documentElement.setAttribute('data-theme', mode)
    }
  } catch {
    /* 读不到就沿用 theme-boot 判断 */
  }

  // 页脚那行「许愿台 · Wishloom · 数据目录」已经去掉：
  // 品牌在标题栏，数据目录属于排查信息，不该占着主页最下面一行。
  bindLoginTip()

  /*
   * 先画作品入口，再补账号状态。
   *
   * 反过来的顺序以前出过事：账号那块要等远程复核，远程慢的时候整页
   * 十几秒只有一个标题，用户以为软件坏了。作品列表是本机的，一定快，
   * 先让它出来，账号那栏晚一两秒填上没人会注意。
   */
  await loadModes()
  await loadProjects()
  await loadAccount()
}

/**
 * 启动 + 收开屏。
 *
 * 开屏由 splash.js 挂（环里的进度是「缓爬到 78% 停住，真好了再补满」），
 * 所以这里只负责在 boot 结束时说一声 done。boot 自己会 toast 报错，
 * 不让它把开屏卡住 —— 出错了也得让人看见界面。
 *
 * 登录引导等开屏收完再弹：开屏正在演的时候压一层弹窗，两个都在抢视线，
 * 结果是谁都没看清。2.4 秒 ≈ 开屏最短 1.7 秒 + 淡出 0.48 秒。
 */
boot().then(
  () => window.__markBooted?.(),
  () => window.__markBooted?.(),
).finally(() => {
  if (window.WishSplash) window.WishSplash.done()
  if (loginTipWanted()) {
    setTimeout(showLoginTip, 2400)
  }
})
