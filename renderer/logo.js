/*
 * 品牌标（logo）。
 *
 * 一个地方维护，六个页面共用：HTML 里只留 <span data-logo="20"></span>，
 * 这个脚本在 DOM 就绪后把 <img> 填进去。
 *
 * ── 为什么是位图，不是矢量 ──────────────────────────────────
 * 这枚标原本是手写 SVG（星 + 门 + 光环），几何干净、20px 也锐利，
 * 但它和用户给的那张原图不是同一张：原图有玻璃球、有球的柔光、
 * 有球面上的高光与星屑、拱门是圆弧不是直梁、星横跨六成宽度。
 * 把这些逐像素重画成 path，画出来的仍然只是「像」，不是它。
 * 所以改用原图本身 —— 一张 73×71 的柔光插画，任何矢量重绘都会丢掉
 * 那些渐变和高光。
 *
 * ── 为什么预生成一堆尺寸 ────────────────────────────────────
 * 原图只有 73px，直接在 104px / 256px 上拉会糊；反过来把 512px 的
 * 大图塞进 20px 的标题栏，浏览器降采样后星的四角会磨平。
 * 所以 renderer/logo/mark-<N>.png 按每个实际用到的边长各出一张，
 * 小尺寸那几张还做了一点点回锐（radius .6 / 60%，压得很轻，
 * 是为了把星角拉回来，不是为了「清晰感」—— 过冲会在浅底上出白边）。
 * 锐化只作用于 RGB，alpha 一律不动：锐化 alpha 会让边缘长出一圈硬边。
 * 生成脚本：.probe/make-logo-v20.py（抠图 + 剪影填洞 + 各尺寸导出）。
 *
 * ── 抠图的关键一点 ──────────────────────────────────────────
 * 原图的白底上有一团柔光，前七版都拿「离白距离」直接当 alpha，
 * 结果球体整体变成半透明，浅底冲淡、深底发灰。正确做法是把
 * 球体当作**不透明贴纸**：剪影内部 alpha=1，只有最外 2px 做渐变，
 * 边缘像素再按白底反解前景色去掉白晕。判据是「叠回白底和原图
 * 逐像素比」—— 实测 mean 0.26 / p99 2，等于原图。
 * 纯白星核必须靠**泛洪填洞**补进去，否则它离白距离为 0 会被当成洞挖掉，
 * 反解出的前景色就成了黑色（这一版之前那个「黑星」就是这个原因）。
 *
 * ── 为什么不写进 HTML ──────────────────────────────────────
 * 六个挂点、五个不同边长，写死就是六份要同步的东西。
 *
 * ── 为什么不用 <img srcset> 全量 ───────────────────────────
 * 这台机器 150% 缩放（devicePixelRatio 1.5），20px 的标题栏实际需要
 * 30px 的图；只给 20px 会被拉虚。所以按 dpr 挑最近的档，再补一个
 * 更大的 2x 候选，窗口拖到别的显示器上也不会突然变糊。
 */
;(function () {
  'use strict'

  // 与 .probe/make-logo-sizes.py 的 SIZES 必须一致
  var SIZES = [20, 24, 30, 40, 52, 76, 104, 128, 256]
  var MAX = SIZES[SIZES.length - 1]

  function pick(need) {
    for (var i = 0; i < SIZES.length; i++) if (SIZES[i] >= need) return SIZES[i]
    return MAX
  }

  function url(size) {
    return 'logo/mark-' + size + '.png'
  }

  /**
   * @param {number} size 边长（CSS px）
   */
  function html(size) {
    var dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
    var base = pick(Math.round(size * dpr))
    var hi = pick(Math.min(MAX, Math.round(size * dpr * 1.7)))
    var set = hi > base ? ' srcset="' + url(base) + ' 1x, ' + url(hi) + ' 2x"' : ''
    return (
      '<img src="' + url(base) + '"' + set +
      ' width="' + size + '" height="' + size + '"' +
      ' alt="" aria-hidden="true" draggable="false">'
    )
  }

  function paint(root) {
    var boxes = (root || document).querySelectorAll('[data-logo]')
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i]
      if (box.dataset.logoDone === '1') continue
      var size = Number(box.dataset.logo) || 20
      box.innerHTML = html(size)
      box.dataset.logoDone = '1'
    }
  }

  window.WishLogo = { html: html, paint: paint, sizes: SIZES }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { paint() })
  } else {
    paint()
  }
})()
