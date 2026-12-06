/**
 * 渲染进程共用的 HTML 转义。
 *
 * 为什么单独一个文件：`home.js` / `canvas.js` / `workspace.js` 各自抄了一份 `esc()`，
 * 而 `app.js` / `novel-mode.js` / `novel-settings.js` / `novel-writing.js` / `billion-ui.js`
 * 一处都没有 —— 这几个文件加起来有 200 多处 `innerHTML` 赋值。绝大多数是写死的模板串，
 * 但只要有**一处**把接口返回的字符串插进去，就等于把渲染进程的 DOM 交给了数据源。
 *
 * 2026-12-05 审计：把 7 处插值 sink 全部过一遍。剩下的静态模板不动（静态串没有注入面）。
 *
 * 约定：这个函数只做转义，不做白名单过滤。需要保留富文本的地方（Markdown 渲染）
 * 走 `rich.js`，不要拿这个函数去「顺手消毒」——那样只会把格式全吃掉。
 */

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 把一段不可信的 SVG 塞进 DOM 的安全写法。
 *
 * 为什么不能直接 `box.innerHTML = svg`：SVG 里可以带 `<script>`、`onload=`、
 * `<foreignObject>`，一旦插进文档就是同源执行 —— CSP 的 `script-src 'self'`
 * 拦得住外链脚本，拦不住内联事件处理器。
 *
 * 走 `<img src="data:image/svg+xml,...">` 之后，浏览器把它当**图片**解码：
 * 脚本不执行、事件不触发、外链不加载。代价是失去 CSS 继承（二维码不需要）。
 *
 * @param {string} svg 服务端返回的 SVG 源码
 * @param {string} [alt]
 * @returns {string} 可直接赋给 innerHTML 的 `<img>` 标签
 */
export function svgAsImg(svg, alt = '') {
  const s = String(svg ?? '').trim()
  if (!s) return ''
  return `<img alt="${esc(alt)}" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(s)}">`
}
