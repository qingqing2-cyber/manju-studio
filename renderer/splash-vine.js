// 许愿台 · 启动藤蔓（四角分叉藤 · 与进度环严格同速）
//
// 用户要的四件事，逐条对应：
//   ① 从四个角落长出来        → CORNERS 四个种子点，只在这四处置根
//   ② 跟着进度条慢慢覆盖全屏  → 见「速度」与「覆盖」两节
//   ③ logo 和进度环保留       → 中央 KEEP 椭圆，茎穿进去就断开、叶落进去就丢弃
//   ④ 覆盖完直接淡出主页面    → 不在这里管，splash.js 的 done() 负责
//
// ── 速度：被明确否掉过三次的地方，别改回去 ──────────────────────
//
// 第一版把所有叶子的 --a 写成 0，于是 grow 还是 0 的时候叶子就全可见了：
// 进度环才爬到 5%，屏幕上已经是一整片绿 —— 用户原话「藤蔓比进度条快」。
// 第二、三版给每个元素单独算 --a/--k，但递归分叉之后子枝的 a 越来越靠后，
// 于是「已画长度」这条曲线是凸的：grow 到 0.5 时屏幕上只有 18%。
//
// 现在的做法是**先建树、再排期**，分两趟：
//   第一趟 growTree() 只算几何，每段记住自己的弧长；
//   第二趟 schedule 把每棵主藤的全部段按「先父后子」排到它自己的一条长度轴上，
//   第 i 段占据 [cum/T, (cum+len)/T]，于是
//       grow=x 时已画长度 = x × 总长度
//   —— 这是恒等式，不是拟合。--a=段首进度、--k=1/(段长占比)。
// 叶子挂在它所在那段的内部位置 t 上：a = segA + t×(segB-segA)。
// 验收脚本 tools/tests/vine-check.mjs 按「画出来的墨量」加权统计，
// 要求 max|visible-grow| < 0.10。
//
// ── 好看：第七版被否掉的地方 ────────────────────────────────
//
// v6 截图的问题（用户原话「太乱而且不好看」）：
//   ① 864 条小卷须满屏乱圈，像钢丝棉 —— 现在只剩几十条，而且半径放大一倍。
//   ② 长枝又直又长、横穿画面像电线 —— 现在枝长收到 0.44~0.56 倍、张角收到
//      0.34~0.60 弧度，枝顺着父藤走；主藤的三层正弦振幅也加大，不会是一条直线。
//   ③ 叶子太小（主藤才 33px）、太碎 —— 现在叶长 22~46px，粗藤上成对出叶。
//   ④ 元素总数 4909 个、markup 2.3MB，DOM 太重 —— 现在约 600 段、900 片叶。
//
// 叶子是尖头叶（两段三次曲线收成一个尖，上下缘不对称），不是椭圆。

const W = 1200, H = 800

// 中央净空椭圆。环 172 + 名字 + 副标题，名字在环下面所以椭圆重心略低。
const CX = 600, CY = 388
const KEEP_RX = 205, KEEP_RY = 178

const EDGE = 40          // 出画布这么多就截断，别把长度浪费在屏幕外

// 固定种子：静态首帧与脚本生成必须是同一份几何
let _seed = 20261203
function rnd () {
  _seed = (_seed * 1664525 + 1013904223) >>> 0
  return _seed / 4294967296
}
const rr = (a, b) => a + rnd() * (b - a)

// ── 净空椭圆 ────────────────────────────────────────────────
function inKeep (x, y) {
  const ux = (x - CX) / KEEP_RX
  const uy = (y - CY) / KEEP_RY
  return ux * ux + uy * uy < 1
}
function outOfBounds (x, y) {
  return x < -EDGE || x > W + EDGE || y < -EDGE || y > H + EDGE
}

// ── Catmull-Rom → 三次贝塞尔 ─────────────────────────────────
function smoothPath (pts) {
  if (pts.length < 2) return ''
  let d = `M${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] || p2
    d += `C${(p1.x + (p2.x - p0.x) / 6).toFixed(1)} ${(p1.y + (p2.y - p0.y) / 6).toFixed(1)} ` +
         `${(p2.x - (p3.x - p1.x) / 6).toFixed(1)} ${(p2.y - (p3.y - p1.y) / 6).toFixed(1)} ` +
         `${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
  }
  return d
}

// 把一串点按「连续不进 KEEP」切成若干段。茎穿过 logo 区域时在那里断开，
// 看上去像从 logo 后面穿过去，而不是被硬砍。
function runsPath (pts) {
  const runs = []
  let cur = []
  for (const p of pts) {
    if (inKeep(p.x, p.y)) {
      if (cur.length) { runs.push(cur); cur = [] }
    } else {
      cur.push(p)
    }
  }
  if (cur.length) runs.push(cur)
  return runs.filter(r => r.length >= 3).map(smoothPath).join('')
}

// ── 一根藤 = 一串粗细递减的短段 ──────────────────────────────
//
// SVG 的 stroke 是等宽的，一根 900px 长、4px 粗的线从头到尾一样粗，眼睛立刻就
// 读成「电线 / 管子」。真藤是从根部粗、往梢部细。
//
// 办法：把一根按 5 个点切块（块与块共享端点，所以接缝看不出来），每块单独一条
// path、单独一个 stroke-width，沿整根线性收窄到 48%。同时把父段的 [a,b] 窗口
// 按块切分，于是动画还是一条一条往外长，不会整根一起冒出来。
function emitStem (pts, width, a, b, out) {
  const runs = []
  let cur = []
  for (const p of pts) {
    if (inKeep(p.x, p.y)) {
      if (cur.length) { runs.push(cur); cur = [] }
    } else {
      cur.push(p)
    }
  }
  if (cur.length) runs.push(cur)

  // 只有够粗够长的段才值得切块。细梢（width<0.8）本来就不到 1px，等宽看不出来，
  // 切块只是白白把 DOM 翻五倍（实测 564 段 → 2748 个 path、markup 涨到 931KB）。
  const taper = width >= 0.8

  for (const run of runs) {
    if (run.length < 3) continue
    if (!taper) {
      out.stems.push({
        d: smoothPath(run), w: width, op: 1,
        a, k: 1 / Math.max(0.004, b - a),
      })
      continue
    }
    const span = run.length - 1
    const CH = Math.max(6, Math.ceil(span / 4))
    for (let i = 0; i < span; i += CH) {
      const slice = run.slice(i, Math.min(run.length, i + CH + 1))
      if (slice.length < 3) continue
      const t0 = i / span
      const t1 = Math.min(1, (i + CH) / span)
      const sa = a + (b - a) * t0
      const sb = a + (b - a) * t1
      out.stems.push({
        d: smoothPath(slice),
        w: width * (1 - 0.52 * (t0 + t1) / 2),
        op: 1,
        a: sa,
        k: 1 / Math.max(0.004, sb - sa),
      })
    }
  }
}

// ── 尖头叶 ──────────────────────────────────────────────────
function leafPath (len, wid) {
  return `M0 0` +
    `C${(len * 0.17).toFixed(1)} ${(-wid * 0.64).toFixed(1)} ` +
    `${(len * 0.63).toFixed(1)} ${(-wid).toFixed(1)} ` +
    `${len.toFixed(1)} 0` +
    `C${(len * 0.60).toFixed(1)} ${(wid * 0.74).toFixed(1)} ` +
    `${(len * 0.15).toFixed(1)} ${(wid * 0.52).toFixed(1)} ` +
    `0 0 Z`
}

// ── 花瓣 ────────────────────────────────────────────────────
//
// 一片花瓣：从原点（花心）沿 +x 长出去的水滴形。
// 因为花心就是原点，CSS 里 `transform-origin: 0 0` 直接就是「绕花心缩放/旋转」，
// 开花的动作因此不需要任何 JS —— 花瓣自己从「向内收拢 30°、缩到 16%」长到
// 「展开到位、100%」，就是一朵花在打开。
function petalPath (len, wid) {
  return `M0 0` +
    `C${(len * 0.28).toFixed(2)} ${(-wid).toFixed(2)} ` +
    `${(len * 0.84).toFixed(2)} ${(-wid * 0.88).toFixed(2)} ` +
    `${len.toFixed(2)} 0` +
    `C${(len * 0.84).toFixed(2)} ${(wid * 0.88).toFixed(2)} ` +
    `${(len * 0.28).toFixed(2)} ${(wid).toFixed(2)} ` +
    `0 0 Z`
}

const TONES = ['a', 'b', 'c']
const FADE = 0.05        // 叶子的淡入窗口，必须小于 1
const FADE_FLOWER = 0.10 // 花开的窗口：比叶子长一倍，花瓣才有「张开」的过程感

// 空气透视：叶的最终不透明度按「长在第几层枝上」分档。
// 下标 = depth（3 = 主茎，0 = 最细梢头）。主茎上的叶是前景、留实；
// 梢头的叶退到后面压淡 —— 满屏时这一层差就是画面有没有纵深的分界线。
// 满屏绿占比几乎不变（叶数、叶面积都没动），变的是「看上去像不像一片有厚度的藤」。
const LEAF_DEPTH_OP = [0.38, 0.60, 0.82, 1.00]

// 几何树。每段 { pts, len, width, kids:[], leaves:[{x,y,angle,len,t}] }
function growTree (x0, y0, ang0, len, width, depth, phase) {
  const N = 30
  // 藤要「软」但**不能抖**。
  // 弯曲模型（第十版，解决「藤茎是直的」）
  //
  // 前几版都错在同一个地方：方向角只做了**单调**偏移 —— `ang0 + bend*t^1.25`。
  // 那是一条大弧。900px 的大弧在 800px 的局部截图里就是一条直线，所以无论把
  // bend 调到多大，藤都读成「电线」。而 v6 试图用高频（f=6.5）补救，波长只有
  // 140px，那不是藤的弯，是抖动，于是变成一团乱麻。
  //
  // 藤的真相在中间频段：**来回摆**，一个波长 260~420px，摆幅 0.28~0.46 弧度
  // （横向位移约 60~130px）。画面上就是「这根藤扭了一下，又扭回来」。
  // 所以现在方向角 = 起点 + 缓慢漂移（决定大走向）+ 慢波（决定蜿蜒）。
  const main = depth >= 3
  // 漂移：整根藤总共偏 0.35~0.65 弧度，只负责「往画面中间倒」
  // v19：drift 0.45~0.70 弧度，配合 620~980 的藤长。
  const drift = (rnd() * 2 - 1) * (main ? rr(0.45, 0.70) : 0.32)
  // 慢波：真正的蜿蜒。主藤波长长一点（更舒展），枝短一点（更俏）
  const amp1 = (main ? rr(0.30, 0.46) : rr(0.26, 0.40))
  const f1 = (main ? rr(2.0, 3.0) : rr(2.6, 3.8))
  const ph1 = rnd() * Math.PI * 2
  // 二次谐波：小振幅，去掉「标准正弦」的机械感
  const amp2 = rr(0.07, 0.15)
  const f2 = f1 * rr(1.7, 2.4)
  const ph2 = rnd() * Math.PI * 2

  const pts = []
  let x = x0, y = y0
  const ds = len / N
  let reached = 0
  for (let i = 0; i <= N; i++) {
    const t = i / N
    // 振幅在根部收敛到 0（根要贴着角），到梢部放开
    const env = Math.pow(t, 0.62)
    const ang = ang0 + drift * Math.pow(t, 1.35)
      + env * (amp1 * Math.sin(t * Math.PI * 2 * f1 + ph1)
             + amp2 * Math.sin(t * Math.PI * 2 * f2 + ph2))
    if (i > 0) { x += Math.cos(ang) * ds; y += Math.sin(ang) * ds }
    if (inKeep(x, y) || outOfBounds(x, y)) { reached = (i - 1) / N; break }
    pts.push({ x, y, ang, t })
    reached = t
  }
  if (pts.length < 3) return null

  const seg = { pts, len: reached * len, width, kids: [], leaves: [] }

  // 叶：按**弧长**等距铺，不是按点数。
  //
  // 决定性的一版。前面所有版本都犯同一个错：主藤太长（1320px）而叶子太稀
  // （spacing 457px，一根主藤只有 3 片叶）—— 于是屏幕上就是十几根光秃长线
  // 从四角放射出去，叶子全挤在角上，读起来像「枝条」不像「藤蔓」。
  //
  // 藤的真相反过来：**茎短、数量多、节节有叶**。叶子在视觉上盖住茎，茎只
  // 从叶缝里露出来一点点。所以：
  //   · 主藤缩短到 520~700（见下方 spec），数量加到每角 7 根
  //   · 节距统一压到 60~90px —— 每一节都有叶，没有光杆段
  //   · 叶子随层级略增（梢头更密），但差距不大，避免「根部秃、梢部爆」
  // ── v20：从「铺满」改成「留白」──────────────────────────────
  //
  // 只调 leafDensity 试过一版，实测几乎没用（满屏 green 64.0% → 64.0%）：
  // 叶数只掉 6%，而叶长由主藤宽度主导、一点没变，总面积原地不动。
  // 真正决定「乱不乱」的是**叶与叶之间有没有空隙**，所以这一版直接动两件事：
  //
  //   · 节距 +40%（spacing 44+9w → 62+11w）—— 叶数掉三成，每片叶周围露出底
  //   · 叶长 +13%（30+6.2w → 34+7.0w）—— 叶少了但不能变小，否则整屏读成碎屑
  //
  // 合起来是「少而大」：同样是盖住画面，但眼睛能数清叶子、能看见叶缝里的米色，
  // 于是有留白、有呼吸。v19 之所以好看，靠的正是这种通透，而不是靠数量。
  const leafDensity = depth >= 3 ? 1.00 : depth >= 2 ? 0.95 : 0.85
  const leafLen = 34 + 7.0 * width
  const spacing = (62 + 11 * width) / leafDensity
  const nLeaf = Math.max(1, Math.floor(seg.len / spacing))
  for (let k = 1; k <= nLeaf; k++) {
    const t = k / (nLeaf + 1)
    // 粗藤三叶一组（左右 + 顶叶），细藤两叶，末梢单叶 —— 叶簇的疏密节奏
    const cluster = width > 2.0 ? [1, 0, -1] : width > 0.8 ? [k % 2 === 0 ? 1 : -1, 0] : [k % 2 === 0 ? 1 : -1]
    for (const side of cluster) {
      const tt = Math.min(0.97, Math.max(0.03, t + (cluster.length > 1 ? rr(-0.018, 0.018) : 0)))
      const p = pts[Math.round(tt * (pts.length - 1))]
      if (!p) continue
      // side=0 那片顺着藤的方向长（叶尖朝前），是「顶叶」；±1 是侧叶。
      const off = side === 0 ? rr(-0.16, 0.16) : side * rr(0.62, 0.94)
      seg.leaves.push({
        x: p.x, y: p.y,
        angle: (p.ang + off) * 180 / Math.PI,
        len: leafLen * rr(0.86, 1.12) * (1 - 0.10 * tt) * (side === 0 ? 0.78 : 1),
        t: tt,
        // 这片叶长在第几层枝上。emit 时用它做「空气透视」：浅层（梢头）压淡、
        // 深层（主茎）留实。纯读取已有变量，不新增 rnd()，几何与 v19 完全一致。
        dep: depth,
      })
    }
  }

  // 花：**不在这里生成**。
  //
  // 这里是共享的 LCG（`_seed`），每多调一次 rnd()，后面所有叶子、分枝、卷须的
  // 随机数就整体错位 —— 于是「加了花」变成「换了一张藤蔓」，和用户认可的
  // v19 完全对不上（实测叶 2401→2416、卷须 190→182）。
  // 花改到整棵树长完之后，用独立的 LCG 单独铺（见 growFlowers）。

  // 枝：从父藤的不同位置出发，但**顺着**父藤走 —— 张角 0.30~0.52 弧度（17°~30°），
  // 长度 0.36~0.46 倍。v6 的 0.52~0.95 弧度 + 0.52~0.66 长度让枝互相斜插，
  // 画面上就是一堆横穿的长直线。
  if (depth > 0) {
    // 分叉点：**层级越高分得越多**，梢头反而少。
    //
    // 覆盖度实测（`_covpage.html`，48×32 网格）：v16 在 grow=1 时只有 56.4%，
    // 空格集中在画面中部与左下 —— 因为主藤虽然够长，但它们几乎平行地斜穿过去，
    // 中间留出一块三角形空地。分叉要负责「横向铺开」：主藤每 1/4 段就甩一根，
    // 甩出去的角度大（0.34~0.62 弧度）且长度够（0.46~0.60 倍），
    // 这样从一根主藤能横向撑开 200~300px，四角各四根就拼成整片。
    const spots = depth >= 3 ? [0.20, 0.46, 0.72]
      : depth === 2 ? [0.30, 0.62]
        : depth === 1 ? [0.42, 0.80]
          : [0.62]
    for (let i = 0; i < spots.length; i++) {
      const t = Math.min(0.92, spots[i] + rr(-0.04, 0.04))
      const p = pts[Math.round(t * (pts.length - 1))]
      if (!p) continue
      // 交替左右，三根时中间那根偏一点，避免全部同侧
      const side = i % 2 === 0 ? 1 : -1
      const kid = growTree(
        p.x, p.y, p.ang + side * rr(0.34, 0.62),
        seg.len * rr(0.46, 0.60),
        width * 0.58,
        depth - 1,
        phase + 1.7
      )
      if (kid) seg.kids.push(kid)
    }
  }
  return seg
}

// ── 排期：先父后子的 DFS，把段铺到长度轴上 ──────────────────
function flatten (seg, acc) {
  acc.push(seg)
  for (const k of seg.kids) flatten(k, acc)
  return acc
}

const ROOTS = []
// 每角三根主藤：一根贴着横边、一根走对角、一根贴着竖边。
// v6 每角两根、都往画面中间斜插，于是屏幕上全是长斜线。
const A = 0.785                       // 对角方向
const CORNERS = [
  // ex/ey = 沿「横边」往里走的方向；fx/fy = 沿「竖边」往里走的方向。
  // 根点不再全部落在顶点上（见下方 spec 的 d 字段），否则五根藤同点射出
  // 一定读成扇形/放射线。
  { x: -34,      y: -34,      base: A,                ph: 0.0, ex: 1,  ey: 0,  fx: 0,  fy: 1  },  // 左上
  { x: W + 34,   y: -34,      base: Math.PI - A,      ph: 1.3, ex: -1, ey: 0,  fx: 0,  fy: 1  },  // 右上
  { x: W + 34,   y: H + 34,   base: Math.PI + A,      ph: 2.6, ex: -1, ey: 0,  fx: 0,  fy: -1 },  // 右下
  { x: -34,      y: H + 34,   base: -A,               ph: 3.9, ex: 1,  ey: 0,  fx: 0,  fy: -1 },  // 左下
]
for (const c of CORNERS) {
  // 每角五根主藤，**粗细差三倍**，这是让画面有「层次」而不是「放射线」的关键。
  //
  // v18 的教训：七根 560~760px、粗细 3.2~4.8 的藤从同一个角呈扇形射出，
  // 屏幕上就是 28 根视觉重量相同的线 —— 眼睛找不到主线，读成「一丛乱线」。
  // 真实的爬藤有明确的主次：一两根粗壮的主茎把画面的走势定下来，
  // 其余细梢只在旁边补空隙。所以：
  //   · 中央一根「主角藤」：最粗（9.0）、最长（980）、叶子最大
  //   · 两侧各一根中等藤（6.2 / 6.0），负责把扇面撑开
  //   · 最外侧两根细藤（3.2）贴着画面边缘走，负责压边
  // 粗细差带来的是**景深**：粗的在前，细的在后。
  //
  // ★ 用户 2026-12-03 明确指定「就这个，别改了」（v19-0p60.png），
  //   下面的 spec 与根点（全部落在角上，不做 d 偏移）就是那一版的参数，改动前先问。
  const spec = [
    { off: -1.02, len: 620, w: 3.2 },
    { off: -0.55, len: 800, w: 6.2 },
    { off: 0.00, len: 980, w: 9.0 },
    { off: 0.55, len: 800, w: 6.0 },
    { off: 1.02, len: 620, w: 3.2 },
  ]
  for (let i = 0; i < spec.length; i++) {
    const s = spec[i]
    const r = growTree(c.x, c.y, c.base + s.off, s.len, s.w, 4, c.ph + i * 2.1)
    if (r) ROOTS.push(r)
  }
}

const out = { stems: [], leaves: [], tendrils: [], flowers: [] }

// ── 花：独立的一遍，不碰藤的随机数 ──────────────────────────────
//
// 为什么单独一遍（这是加花时踩的坑）：
// growTree 用的是全局 LCG，每多一次 rnd()，后面所有叶、枝、卷须的随机数
// 就整体错位。第一次把花写进 growTree 里，结果叶 2401→2416、卷须 190→182，
// 藤蔓整张图都变了 —— 用户当场指出「和我说满意的 v19 不一样」。
//
// 所以花用**自己的 LCG**（种子固定），在整棵树长完之后再走一遍。
// 藤蔓的几何因此与 v19 逐位相同，花纯粹是叠加。
let _fseed = 777771
const frnd = () => ((_fseed = (_fseed * 1664525 + 1013904223) >>> 0) / 4294967296)
const frr = (a, b) => a + (b - a) * frnd()

// 「不用太多」是用户的原话（m01512）。三道闸：
//   ① 只认 width >= 2.4 的段 —— depth 4/3 的主藤才有，梢头一根都没有
//   ② 每段最多两朵，且第二朵要 width >= 6 且再过一次概率
//   ③ 整屏上限（v20 从 44 收到 14）
//
// v20 为什么砍到 14：满屏时 40 朵粉花均匀散在绿叶上，读起来是「撒了一把彩色纸屑」，
// 没有疏密节奏，反而比没有花更乱 —— 用户对 v19 满意的那一版其实**一朵花都没有**。
// 花的作用是「点睛」，不是「装饰密度」：十几朵，而且集中在粗主藤上，
// 眼睛扫过去先看到藤的走势，再偶然发现花，这才有主次。
const FLOWER_MAX = 14
let _fcount = 0
for (const root of ROOTS) {
  for (const seg of flatten(root, [])) {
    if (_fcount >= FLOWER_MAX) break
    if (seg.width < 2.4) continue
    const n = frnd() < 0.55 ? 1 : 0
    const extra = seg.width >= 6.0 && frnd() < 0.5 ? 1 : 0
    if (!n && !extra) continue
    seg.flowers = []
    for (let k = 1; k <= n + extra; k++) {
      if (_fcount >= FLOWER_MAX) break
      const t = k === 1 ? frr(0.34, 0.56) : frr(0.66, 0.86)
      const p = seg.pts[Math.round(t * (seg.pts.length - 1))]
      if (!p) continue
      if (inKeep(p.x, p.y) || outOfBounds(p.x, p.y)) continue
      seg.flowers.push({
        x: p.x, y: p.y,
        // 花朝藤的**外侧**开，不是顺着藤 —— 顺藤会长得像一片怪叶
        angle: (p.ang + (frnd() > 0.5 ? 1 : -1) * frr(1.15, 1.75)) * 180 / Math.PI,
        // 半径 12~17 → 花径 23~33px。叶子是 60~90px，花大约是叶长的四成，
        // 这个比例才看得出是花；再小就是几个脏点（试过 7.5~11，全屏找不到）。
        r: frr(12, 17),
        t,
      })
      _fcount++
    }
  }
}

// ── 排期（第三版，解决「四角不同步」）──────────────────────────
//
// 第二版把所有主藤串到一条公共长度轴上，于是 DFS 顺序里排在前面的角先长满、
// 后面的角还在原地 —— 截图里就是左上右上各一撮、右下几乎空。
//
// 现在**每棵主藤各占一条自己的长度轴**：四角同时推进，谁也不会等谁。
// 同速这条恒等式照样成立，而且更直接：
//     单棵藤在 grow=x 时已画长度 = x × 该藤总长
//   ⇒ 全部藤加起来 = x × 所有藤总长 —— 与进度条严格同步。
// 单棵内部仍是「先父后子」，所以主藤总是领着枝梢跑，这是藤该有的样子。
for (const root of ROOTS) {
  const segs = flatten(root, [])
  // 排期轴权重 = 茎的墨量 + 叶的面积。
  //
  // 只给茎排期（wOf = len*width）看着最"干净"，但实测会出现两段不同步：
  // 粗主藤的 len*width 很大，占住轴的前段，而主藤的叶子最少（spacing 128px 才一组），
  // 于是 grow=0.5 时茎画了一半、叶子只出来 32% —— 前半屏是光杆藤，后半屏才爆叶。
  //
  // 叶也进轴，但打个 0.30 的折扣：叶面积总量约为茎墨量的 2.7 倍，全额入轴会把
  // 低段压到 3%（试过）。0.30 让两者量级接近，叶子就跟着自己的密度均匀铺开。
  const leafArea = (s) => s.leaves.reduce((a, l) => a + l.len * l.len * 0.44, 0)
  // v19：叶面积折扣 0.30。
  const wOf = (s) => s.len * s.width + leafArea(s) * 0.30
  const T = segs.reduce((s, x) => s + wOf(x), 0)
  if (!T) continue

  // 父段的 [a,b] 窗口要能被子枝复用，用 Map 记
  const win = new Map()
  let cum = 0
  for (const seg of segs) {
    const a = cum / T
    cum += wOf(seg)
    const b = cum / T
    win.set(seg, [a, b])

    emitStem(seg.pts, seg.width, a, b, out)

    const [sa, sb] = win.get(seg)
    for (const lf of seg.leaves) {
      const at = sa + lf.t * (sb - sa)
      if (inKeep(lf.x, lf.y) || outOfBounds(lf.x, lf.y)) continue
      const wid = lf.len * rr(0.40, 0.48)
      out.leaves.push({
        x: lf.x, y: lf.y, angle: lf.angle,
        d: leafPath(lf.len, wid),
        len: lf.len, wid,
        tone: TONES[(rnd() * 3) | 0],
        // 叶随茎长出来：茎到这一点，叶就在这一点冒出来（短淡入，不是瞬间跳出来）
        at: Math.min(at, 1 - FADE),
        k: 1 / FADE,
        // 空气透视：长在主茎上的叶（dep 高）是「前景」，留实；梢头的叶退到后面，
        // 压淡 12%~34%。满屏时这层差让画面有前后，而不是一张均匀的绿纸。
        lo: LEAF_DEPTH_OP[Math.min(3, lf.dep)],
      })
    }

    // 花：排期跟叶子同一套 —— 藤长到这一节，花就在这一节开。
    // 开花窗口比叶子宽（0.10 vs 0.05），所以画面上看到的是「花瓣慢慢张开」，
    // 而不是「花凭空出现」。
    for (const fl of (seg.flowers || [])) {
      const at = sa + fl.t * (sb - sa)
      if (inKeep(fl.x, fl.y) || outOfBounds(fl.x, fl.y)) continue
      out.flowers.push({
        x: fl.x, y: fl.y, angle: fl.angle, r: fl.r,
        at: Math.min(at, 1 - FADE_FLOWER),
        k: 1 / FADE_FLOWER,
      })
    }
  }

  // ── 卷须：藤的标志性细节，缺了就只剩树枝 ──────────────────
  // 判据从「width<=0.62」改成「末段」（无子枝）—— depth 降到 4 之后最细段
  // width≈0.70，按线宽筛几乎一条都选不出来（v12 只剩 6 条）。
  // 半径 18~30，只收**一个**优雅的圈（约 200°），不做折返。
  for (const seg of segs) {
    if (seg.kids.length) continue
    if (rnd() > 0.42) continue
    const e = seg.pts[seg.pts.length - 1]
    const p = seg.pts[seg.pts.length - 2]
    if (!e || !p) continue
    const [, sb] = win.get(seg)
    const tan = Math.atan2(e.y - p.y, e.x - p.x)
    const r = rr(16, 28)
    const sd = rnd() > 0.5 ? 1 : -1
    const q1 = { x: e.x + Math.cos(tan + sd * 0.9) * r, y: e.y + Math.sin(tan + sd * 0.9) * r }
    const q2 = { x: q1.x + Math.cos(tan + sd * 2.3) * r * 0.75, y: q1.y + Math.sin(tan + sd * 2.3) * r * 0.75 }
    const q3 = { x: q2.x + Math.cos(tan + sd * 3.6) * r * 0.42, y: q2.y + Math.sin(tan + sd * 3.6) * r * 0.42 }
    const at = Math.min(0.96, sb - FADE)
    out.tendrils.push({
      d: smoothPath([e, q1, q2, q3]),
      a: at,
      k: 1 / Math.max(0.03, 1 - at),
    })
  }
}

// ── 输出 ────────────────────────────────────────────────────
//
// preserveAspectRatio="none"：窗口是 16:9 到 21:9 之间的各种比例，
// 用 slice 会把上下裁掉 —— 而藤蔓的根正好在四个角上，一裁就看不见了。
function markup () {
  let s = `<svg class="splash-vine" viewBox="0 0 ${W} ${H}" ` +
          `preserveAspectRatio="none" aria-hidden="true">`

  // 画序 = 前后层次：叶（最后面）→ 卷须 → 茎（最前面）。
  //
  // v20d 之前是「茎 → 卷须 → 叶」，叶把茎整条盖住，满屏时就只剩一堆互不相干的
  // 叶子，看不出「藤从四个角长进来」这件事 —— 用户说的「太乱」主要来自这里。
  // 茎画在最上面之后，骨架重新露出来，叶子退成它的陪衬。
  for (const tone of TONES) {
    s += `<g class="vine-leaf-${tone}">`
    for (const it of out.leaves) {
      if (it.tone !== tone) continue
      s += `<g transform="translate(${it.x.toFixed(1)} ${it.y.toFixed(1)}) ` +
           `rotate(${it.angle.toFixed(1)})">` +
           `<path d="${it.d}" style="--a:${it.at.toFixed(4)};--k:${it.k.toFixed(2)};` +
           `--lo:${(it.lo == null ? 1 : it.lo).toFixed(2)}"/></g>`
    }
    s += '</g>'
  }

  s += '<g class="vine-tendril">'
  for (const it of out.tendrils) {
    s += `<path d="${it.d}" pathLength="1" style="--a:${it.a.toFixed(4)};--k:${it.k.toFixed(2)}"/>`
  }
  s += '</g>'

  s += '<g class="vine-stem">'
  for (const it of out.stems) {
    s += `<path d="${it.d}" pathLength="1" stroke-width="${it.w.toFixed(2)}" ` +
         `stroke-opacity="${it.op}" style="--a:${it.a.toFixed(4)};--k:${it.k.toFixed(2)}"/>`
  }
  s += '</g>'

  // 花：五瓣 + 花心。
  //
  // 每片花瓣是一个独立 <path>，外面套一层 <g transform="rotate(72i)"> 定它的
  // 方位；花瓣自己的 CSS transform 只负责「从收拢到张开」那一段动作 ——
  // 两者分开，才不会互相覆盖（CSS transform 会盖掉属性 transform）。
  //
  // 五片花瓣的 --a 依次错开 0.012 个 grow 刻度，于是开花是**从第一片开始
  // 一片接一片**张开，不是五片同时跳出来。--k 同步重算，保证最后一片
  // 仍然在同一刻开满。
  const PETALS = 5
  s += '<g class="vine-flower">'
  for (const it of out.flowers) {
    const base = it.at
    const span = 1 - base
    const stagger = Math.min(0.012, span / (PETALS + 3))
    s += `<g transform="translate(${it.x.toFixed(1)} ${it.y.toFixed(1)}) ` +
         `rotate(${it.angle.toFixed(1)})">`
    for (let i = 0; i < PETALS; i++) {
      const a = base + stagger * i
      const k = 1 / Math.max(0.04, 1 - a)
      // --pc：收拢角度。花瓣先都朝同一侧偏（像花苞），再各自回到自己的方位
      const pc = (i === 0 ? 0 : (i <= 2 ? -1 : 1) * (16 + i * 3)).toFixed(1)
      s += `<g transform="rotate(${(360 / PETALS) * i})">` +
           `<path class="vp" d="${petalPath(it.r * 0.96, it.r * 0.40)}" ` +
           `style="--a:${a.toFixed(4)};--k:${k.toFixed(2)};--pc:${pc}"/></g>`
    }
    s += `<circle class="vfc" r="${(it.r * 0.17).toFixed(2)}" ` +
         `style="--a:${base.toFixed(4)};--k:${(1 / Math.max(0.04, 1 - base)).toFixed(2)}"/></g>`
  }
  s += '</g>'

  s += '</svg>'
  return s
}

window.WishVine = {
  markup,
  width: W,
  height: H,
  keep: { cx: CX, cy: CY, rx: KEEP_RX, ry: KEEP_RY },
  counts: () => ({ stems: out.stems.length, leaves: out.leaves.length, tendrils: out.tendrils.length, flowers: out.flowers.length }),
  // 仅供 tools/tests/vine-check.mjs 做加权验收，页面代码不要用
  __geo: out,
}
