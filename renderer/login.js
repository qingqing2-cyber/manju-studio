/**
 * 登录页
 *
 * 四个视图：登录 / 注册 / 重设密码 / 已登录。
 * 进来先问一句服务在不在 —— 服务没开的时候，「点注册没反应」是最难自查的故障。
 */

const api = window.manju

const $ = (s) => document.querySelector(s)

function unwrap(res) {
  if (!res) throw new Error('没有回应')
  if (res.ok === false) {
    const e = new Error(res.error || '出错了')
    if (res.code) e.code = res.code
    throw e
  }
  return res.data
}

/**
 * 给一个 Promise 套上「最多等这么久」。
 *
 * 只影响这边等多久，不影响它自己跑完。用在启动链上：
 * 宁可先按本地登录态把界面画出来，也不要为一次远程复核白屏十几秒。
 */
function withDeadline(p, ms) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('超时')), ms)),
  ])
}

let toastTimer = 0
function toast(msg, kind = '') {
  const box = $('#toast')
  if (!box) return
  box.textContent = String(msg)
  box.className = `home-toast${kind ? ` ${kind}` : ''}`
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { box.hidden = true }, 2600)
}

// ------------------------------------------------------------------ 视图

const VIEWS = ['login', 'signup', 'forgot', 'done']

function showView(name) {
  for (const v of VIEWS) {
    const node = document.querySelector(`.lf-view[data-view="${v}"]`)
    if (node) node.hidden = v !== name
  }
  const first = document.querySelector(`.lf-view[data-view="${name}"] input`)
  if (first) setTimeout(() => first.focus(), 30)
}

function errOf(id, msg) {
  const node = $(id)
  if (!node) return
  node.textContent = msg || ''
  node.hidden = !msg
}

// ------------------------------------------------------------------ 服务状态

let serverOk = false
let mailVia = ''

async function checkServer() {
  const dot = $('#lf-dot')
  const txt = $('#lf-server-txt')
  if (txt) txt.textContent = '正在连账号服务…'
  if (dot) dot.className = 'lf-dot'
  let r
  try {
    r = unwrap(await api.authPing())
  } catch (e) {
    r = { ok: false, error: String(e?.message || e) }
  }
  serverOk = Boolean(r?.ok)
  mailVia = r?.mailVia || ''
  if (dot) dot.className = `lf-dot ${serverOk ? 'on' : 'bad'}`
  if (txt) {
    txt.textContent = serverOk
      ? `账号服务已连上 · ${r.baseUrl}${mailVia === 'console' ? ' · 验证码打在服务端控制台' : mailVia === 'smtp' ? ' · 验证码发到邮箱' : ''}`
      : `连不上账号服务 · ${r?.baseUrl || ''}`
  }
  return serverOk
}

// ------------------------------------------------------------------ 发码

const cooldowns = { su: 0, fg: 0 }

function startCooldown(which, seconds) {
  const btn = which === 'su' ? $('#btn-su-code') : $('#btn-fg-code')
  const hint = which === 'su' ? $('#su-code-hint') : $('#fg-code-hint')
  if (!btn) return
  let left = seconds
  cooldowns[which] = left
  btn.disabled = true
  btn.textContent = `${left}s`
  const timer = setInterval(() => {
    left -= 1
    cooldowns[which] = Math.max(0, left)
    if (left <= 0) {
      clearInterval(timer)
      btn.disabled = false
      btn.textContent = '发验证码'
      if (hint) { hint.textContent = ''; hint.className = 'lf-hint' }
      return
    }
    btn.textContent = `${left}s`
  }, 1000)
}

async function sendCodeFor(which) {
  const isSu = which === 'su'
  const email = String($(isSu ? '#su-email' : '#fg-email')?.value || '').trim()
  const errId = isSu ? '#su-err' : '#fg-err'
  const hint = isSu ? $('#su-code-hint') : $('#fg-code-hint')
  errOf(errId, '')
  if (!email) {
    errOf(errId, '先填邮箱')
    return
  }
  if (!serverOk && !(await checkServer())) {
    errOf(errId, '账号服务没连上，点右下「改地址」看看服务是不是没开')
    return
  }
  const btn = $(isSu ? '#btn-su-code' : '#btn-fg-code')
  if (btn) { btn.disabled = true; btn.textContent = '发送中…' }
  try {
    const r = unwrap(await api.authCode({ email, purpose: isSu ? 'signup' : 'reset' }))
    if (r?.sent === false) {
      // 服务端对不存在的邮箱故意也回成功，免得变成「哪些邮箱注册过」的探测器
      if (hint) {
        hint.textContent = '如果这个邮箱注册过，码已经发出去了。没收到就看看垃圾箱。'
        hint.className = 'lf-hint'
      }
    } else if (r?.devCode) {
      if (hint) {
        hint.textContent = `服务端没配发信，这次的码是 ${r.devCode}（直接填进来即可）`
        hint.className = 'lf-hint warn'
      }
      const codeInput = $(isSu ? '#su-code' : '#fg-code')
      if (codeInput && !codeInput.value) codeInput.value = r.devCode
    } else {
      if (hint) {
        hint.textContent = `码已发到 ${email}，10 分钟内有效。`
        hint.className = 'lf-hint'
      }
    }
    startCooldown(which, 60)
  } catch (e) {
    const msg = String(e?.message || e)
    errOf(errId, msg)
    if (btn) { btn.disabled = false; btn.textContent = '发验证码' }
    // 409 = 这个邮箱已经注册过了
    if (/已经注册过/.test(msg)) startCooldown(which, 0)
  }
}

// ------------------------------------------------------------------ 登录

async function doLogin() {
  const email = String($('#login-email').value || '').trim()
  const password = String($('#login-pass').value || '')
  errOf('#login-err', '')
  if (!email || !password) return errOf('#login-err', '邮箱和密码都要填')
  const btn = $('#btn-do-login')
  btn.disabled = true
  btn.textContent = '登录中…'
  try {
    const r = unwrap(await api.authLogin({ email, password }))
    toast(`欢迎回来，${r?.user?.pen || ''}`)
    await paintDone(r?.user)
    showView('done')
  } catch (e) {
    errOf('#login-err', String(e?.message || e))
    btn.disabled = false
    btn.textContent = '登录'
  }
}

// ------------------------------------------------------------------ 注册

async function doSignup() {
  const email = String($('#su-email').value || '').trim()
  const code = String($('#su-code').value || '').trim()
  const pen = String($('#su-pen').value || '').trim()
  const pass = String($('#su-pass').value || '')
  const pass2 = String($('#su-pass2').value || '')
  errOf('#su-err', '')
  if (!email) return errOf('#su-err', '邮箱要填')
  if (!/^\d{6}$/.test(code)) return errOf('#su-err', '验证码是 6 位数字')
  if (!pen) return errOf('#su-err', '笔名要填（作品上署的就是它）')
  if (pass.length < 8) return errOf('#su-err', '密码至少 8 位')
  if (pass !== pass2) return errOf('#su-err', '两遍密码不一样')
  const btn = $('#btn-do-signup')
  btn.disabled = true
  btn.textContent = '注册中…'
  try {
    const r = unwrap(await api.authSignup({ email, pen, password: pass, code }))
    toast(`注册好了，${r?.user?.pen || ''}`)
    await paintDone(r?.user)
    showView('done')
  } catch (e) {
    errOf('#su-err', String(e?.message || e))
    btn.disabled = false
    btn.textContent = '注册并登录'
  }
}

// ------------------------------------------------------------------ 重设

async function doReset() {
  const email = String($('#fg-email').value || '').trim()
  const code = String($('#fg-code').value || '').trim()
  const pass = String($('#fg-pass').value || '')
  const pass2 = String($('#fg-pass2').value || '')
  errOf('#fg-err', '')
  if (!email) return errOf('#fg-err', '邮箱要填')
  if (!/^\d{6}$/.test(code)) return errOf('#fg-err', '验证码是 6 位数字')
  if (pass.length < 8) return errOf('#fg-err', '新密码至少 8 位')
  if (pass !== pass2) return errOf('#fg-err', '两遍密码不一样')
  const btn = $('#btn-do-reset')
  btn.disabled = true
  btn.textContent = '改密码中…'
  try {
    const r = unwrap(await api.authReset({ email, code, password: pass }))
    toast('密码改好了，也登录上了')
    await paintDone(r?.user)
    showView('done')
  } catch (e) {
    errOf('#fg-err', String(e?.message || e))
    btn.disabled = false
    btn.textContent = '改密码并登录'
  }
}

// ------------------------------------------------------------------ 已登录

async function paintDone(user) {
  const u = user || null
  $('#done-pen').textContent = u?.pen || '—'
  $('#done-email').textContent = u?.email || '—'
  const av = $('#done-avatar')
  if (av) av.textContent = String(u?.pen || '?').slice(0, 1) || '?'
}

async function doLogout() {
  const btn = $('#btn-do-logout')
  btn.disabled = true
  btn.textContent = '正在退出…'
  try {
    unwrap(await api.authLogout())
    toast('已退出登录。作品还在，只是这台机器不再算登录状态')
    showView('login')
    const stored = unwrap(await api.authStored())
    if (stored?.user?.email) $('#login-email').value = stored.user.email
  } catch (e) {
    toast(String(e?.message || e), 'bad')
  } finally {
    btn.disabled = false
    btn.textContent = '退出登录'
  }
}

// ------------------------------------------------------------------ 主题

function toggleTheme() {
  const root = document.documentElement
  const now = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  const next = now === 'dark' ? 'light' : 'dark'
  root.setAttribute('data-theme', next)
  try { localStorage.setItem('manju.theme', next) } catch { /* 存不了也不影响这一次 */ }
  api.patchConfig({ ui: { themeMode: next } }).catch(() => {})
  api.syncTitleBar?.(next === 'dark')
}

// ------------------------------------------------------------------ 绑定

function bind() {
  for (const b of document.querySelectorAll('[data-go]')) {
    b.onclick = () => {
      const to = b.dataset.go
      if (to === 'back') {
        location.replace('home.html')
        return
      }
      errOf('#login-err', '')
      errOf('#su-err', '')
      errOf('#fg-err', '')
      showView(to)
    }
  }

  $('#btn-do-login').onclick = doLogin
  $('#btn-do-signup').onclick = doSignup
  $('#btn-do-reset').onclick = doReset
  $('#btn-do-logout').onclick = doLogout

  $('#btn-su-code').onclick = () => sendCodeFor('su')
  $('#btn-fg-code').onclick = () => sendCodeFor('fg')

  $('#btn-theme').onclick = toggleTheme
  $('#btn-close').onclick = () => location.replace('home.html')

  // 回车提交
  for (const [sel, fn] of [
    ['#login-pass', doLogin],
    ['#su-pass2', doSignup],
    ['#fg-pass2', doReset],
  ]) {
    const node = $(sel)
    if (node) node.addEventListener('keydown', (e) => { if (e.key === 'Enter') fn() })
  }
  // 验证码框敲满 6 位自动跳下一个
  for (const [sel, next] of [['#su-code', '#su-pen'], ['#fg-code', '#fg-pass']]) {
    const node = $(sel)
    if (!node) continue
    node.addEventListener('input', () => {
      node.value = node.value.replace(/\D/g, '').slice(0, 6)
      if (node.value.length === 6) $(next)?.focus()
    })
  }

  // 改服务地址
  $('#btn-server-cfg').onclick = async () => {
    const box = $('#lf-cfg')
    const input = $('#cfg-base')
    if (box.hidden) {
      input.value = unwrap(await api.authBaseUrl())
      box.hidden = false
      input.focus()
    } else {
      box.hidden = true
    }
  }
  $('#btn-cfg-cancel').onclick = () => { $('#lf-cfg').hidden = true }
  $('#btn-cfg-save').onclick = async () => {
    const url = String($('#cfg-base').value || '').trim()
    if (!url) return
    try {
      unwrap(await api.authSetBaseUrl(url))
      $('#lf-cfg').hidden = true
      const ok = await checkServer()
      toast(ok ? '连上了' : '还是连不上，看看地址对不对、服务起没起', ok ? '' : 'bad')
    } catch (e) {
      toast(String(e?.message || e), 'bad')
    }
  }
}

// ------------------------------------------------------------------ 启动

async function boot() {
  bind()
  try {
    const cfg = unwrap(await api.getConfig())
    const mode = cfg?.ui?.themeMode
    if (mode === 'dark' || mode === 'light') {
      document.documentElement.setAttribute('data-theme', mode)
      api.syncTitleBar?.(mode === 'dark')
    }
  } catch { /* 配置读不到不影响登录 */ }

  /*
   * 探服务 和 读本地登录态 并行跑。
   *
   * 原来是串行的：先探服务（连不上要等 4 秒），再问服务端「我还登录着吗」
   * （连不上要等 15 秒）。两个都超时的时候，这一页要白 19 秒才动。
   * 这两件事互相不依赖，没理由排队。
   */
  const pingTask = checkServer()
  const sessionTask = restoreSession()
  await Promise.all([pingTask, sessionTask])
}

/** 把本地存着的登录态摆出来；服务端复核最多等 2.5 秒，慢就先按本地显示。 */
async function restoreSession() {
  let stored
  try {
    stored = unwrap(await api.authStored())
  } catch {
    showView('login')
    return
  }
  if (!stored?.loggedIn) {
    if (stored?.user?.email) $('#login-email').value = stored.user.email
    showView('login')
    return
  }

  // 先用本地的把人放进「已登录」，界面立刻有东西
  if (stored.user) {
    await paintDone(stored.user)
    showView('done')
  }

  let user = stored.user
  try {
    user = unwrap(await withDeadline(api.authVerify(), 2500))
  } catch {
    // 服务连不上或太慢：保留本地存着的，别把人挡在门外
    return
  }
  if (user) {
    await paintDone(user)
    showView('done')
  }
}

/**
 * 启动 + 收开屏。
 *
 * 开屏由 splash.js 挂（环里的进度是「缓爬到 78% 停住，真好了再补满」），
 * 所以这里只负责在 boot 结束时说一声 done。boot 自己会 toast 报错，
 * 不让它把开屏卡住 —— 出错了也得让人看见界面。
 */
boot().then(
  () => window.__markBooted?.(),
  () => window.__markBooted?.(),
).finally(() => {
  if (window.WishSplash) window.WishSplash.done()
})
