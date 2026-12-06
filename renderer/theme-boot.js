/**
 * 首帧定主题。
 *
 * 为什么要有这个文件：样式表里默认是深色，app.js 跑起来才按配置
 * 切成浅色 —— 于是每次启动都会先黑一下再变米色（闪一帧）。
 * 这里在 <link rel=stylesheet> 之前同步跑一次，把 data-theme 先写到 <html> 上，
 * 第一帧就是对的颜色。
 *
 * 读的是 localStorage['manju.theme']，那是 app.js 的 applyAppearance()
 * **算完之后写下来的结果**（不是用户偏好 —— 偏好是 config.ui.themeMode，
 * 要异步拉配置才拿得到，赶不上首帧）。
 * 所以这里只负责「别闪」，等 boot() 里的 applyAppearanceFromConfig()
 * 用真实偏好覆盖一次即可。
 *
 * 用外部文件而不是内联 <script>：CSP 是 script-src 'self'，内联会被拦。
 */
(function () {
  var t = null
  try {
    t = localStorage.getItem('manju.theme')
  } catch (e) {
    /* 隐私模式读不了，走系统判断 */
  }
  if (t !== 'dark' && t !== 'light') {
    try {
      var mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)')
      t = mq && mq.matches ? 'dark' : 'light'
    } catch (e) {
      t = 'light'
    }
  }
  document.documentElement.setAttribute('data-theme', t)
})()
