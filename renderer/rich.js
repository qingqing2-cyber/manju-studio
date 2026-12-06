/**
 * 把 Agent 的回复排成能读的样子。
 *
 * 为什么需要它：回复是模型写的 Markdown（`**重点**`、`- 三条并列`、`### 小标题`），
 * 原来整段塞进 textContent，屏幕上就真出现两个星号和一个减号 —— 一段话挤成一大坨，
 * 分不清哪句是结论、哪句是并列的选项。用户原话：「排版太乱了，不像 DSH 那样看着舒服」。
 *
 * 三个约束：
 *   1. 只用 DOM API 造节点，**不拼 innerHTML** —— 模型输出里的 `<script>` 也只是一段文字；
 *   2. 不引入第三方库（这个应用没有打包器，多一个依赖就多一条要维护的供应链）；
 *   3. 认不出来的语法原样留着，不吞字。宁可少排一点，不能把内容弄丢。
 */

/** 自己造元素：不 import app.js 的 el，免得两个模块互相依赖。 */
function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/** 行内：`**粗**`、`` `代码` ``、`[文字](链接)`。返回一串节点。 */
export function inlineNodes(text) {
  const out = []
  const s = String(text ?? '')
  // 一次扫完，按最左匹配切开；每段只认一种标记，避免嵌套正则互相抢
  const re = /(\*\*|__)(.+?)\1|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g
  let last = 0
  let m
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(document.createTextNode(s.slice(last, m.index)))
    if (m[2] != null) out.push(el('strong', null, m[2]))
    else if (m[3] != null) out.push(el('code', 'md-code', m[3]))
    else if (m[4] != null) {
      const a = el('a', 'md-link', m[4])
      a.href = m[5]
      a.target = '_blank'
      a.rel = 'noreferrer'
      out.push(a)
    }
    last = re.lastIndex
  }
  if (last < s.length) out.push(document.createTextNode(s.slice(last)))
  return out.length ? out : [document.createTextNode(s)]
}

/**
 * 整段 Markdown → 一串节点。
 *
 * 支持的块：
 *   `### 标题`      → 小标题（字号略大、加粗，不抢正文的视觉重量）
 *   `- 项` / `1. 项` → 列表（连续的几行并成一个 ul/ol）
 *   `| a | b |`     → 表格（第二行是 `| --- |` 分隔行才认，否则当普通文字）
 *   `> 引用`        → 引用条
 *   ```代码块```     → 等宽块，保留换行
 *   空行            → 分段
 *   其余            → 段落（段内单个换行保留，中文回复常常一句一行）
 */
export function renderRich(text) {
  const frag = document.createDocumentFragment()
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')

  let buf = []      // 正在攒的段落
  let list = null   // { tag: 'ul'|'ol', node }
  let code = null   // 正在攒的代码块

  const flushPara = () => {
    if (!buf.length) return
    // 整段只有一句粗体（`**A. 方案一**`）—— 模型拿它当小标题用，就按小标题排，
    // 否则它读起来和正文一样重，几套方案会糊成一片。
    const only = buf.length === 1 ? buf[0].match(/^\s*\*\*(.+?)\*\*\s*[:：]?\s*$/) : null
    if (only) {
      const node = el('h5', 'md-h')
      for (const n of inlineNodes(only[1])) node.appendChild(n)
      frag.appendChild(node)
      buf = []
      return
    }
    const p = el('p', 'md-p')
    for (const piece of buf) {
      for (const n of inlineNodes(piece)) p.appendChild(n)
      p.appendChild(document.createElement('br'))
    }
    // 最后那个 <br> 是多余的，去掉（否则段尾多一行空）
    if (p.lastChild?.tagName === 'BR') p.removeChild(p.lastChild)
    frag.appendChild(p)
    buf = []
  }
  const flushList = () => {
    if (list) frag.appendChild(list.node)
    list = null
  }
  const flushAll = () => { flushPara(); flushList() }

  for (let ln = 0; ln < lines.length; ln++) {
    const raw = lines[ln]
    // 代码块围栏
    if (/^\s*```/.test(raw)) {
      if (code) {
        const pre = el('pre', 'md-pre')
        pre.appendChild(el('code', null, code.join('\n')))
        frag.appendChild(pre)
        code = null
      } else {
        flushAll()
        code = []
      }
      continue
    }
    if (code) { code.push(raw); continue }

    if (!raw.trim()) { flushAll(); continue }

    // 表格：`| a | b |` + 下一行 `| --- | --- |` 才算，否则当普通文字。
    // 镜头表、角色表在回复里很常见，排成一行竖线就没法看了。
    if (/^\s*\|.*\|\s*$/.test(raw) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[ln + 1] ?? '')) {
      flushAll()
      const cells = (line) =>
        line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const head = cells(raw)
      const table = el('table', 'md-table')
      const thead = el('thead')
      const hr = el('tr')
      for (const c of head) {
        const th = el('th')
        for (const n of inlineNodes(c)) th.appendChild(n)
        hr.appendChild(th)
      }
      thead.appendChild(hr)
      table.appendChild(thead)
      const tbody = el('tbody')
      ln += 2 // 跳过表头与分隔行
      while (ln < lines.length && /^\s*\|.*\|\s*$/.test(lines[ln])) {
        const tr = el('tr')
        for (const c of cells(lines[ln])) {
          const td = el('td')
          for (const n of inlineNodes(c)) td.appendChild(n)
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
        ln++
      }
      ln-- // for 循环还会 ++，退一格回到最后一个数据行
      table.appendChild(tbody)
      frag.appendChild(table)
      continue
    }

    // 标题：# ~ ####
    const h = raw.match(/^\s{0,3}(#{1,4})\s+(.*)$/)
    if (h) {
      flushAll()
      const node = el(h[1].length <= 2 ? 'h4' : 'h5', 'md-h')
      for (const n of inlineNodes(h[2])) node.appendChild(n)
      frag.appendChild(node)
      continue
    }

    // 分隔线
    if (/^\s*([-*_])\1{2,}\s*$/.test(raw)) {
      flushAll()
      frag.appendChild(el('hr', 'md-hr'))
      continue
    }

    // 引用
    const q = raw.match(/^\s*>\s?(.*)$/)
    if (q) {
      flushPara(); flushList()
      const node = el('blockquote', 'md-quote')
      for (const n of inlineNodes(q[1])) node.appendChild(n)
      frag.appendChild(node)
      continue
    }

    // 列表项：`- ` / `* ` / `1. `（缩进两格以上算子项，先当同级 —— 嵌套不常见，排错更糟）
    const li = raw.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/)
    if (li) {
      flushPara()
      const ordered = /\d/.test(li[1])
      const tag = ordered ? 'ol' : 'ul'
      if (!list || list.tag !== tag) {
        flushList()
        list = { tag, node: el(tag, 'md-list') }
      }
      const item = el('li')
      for (const n of inlineNodes(li[2])) item.appendChild(n)
      list.node.appendChild(item)
      continue
    }

    // 普通行：接着攒段落（列表中途出现普通行 = 列表结束）
    flushList()
    buf.push(raw)
  }
  flushAll()
  if (code) {
    const pre = el('pre', 'md-pre')
    pre.appendChild(el('code', null, code.join('\n')))
    frag.appendChild(pre)
  }
  return frag
}
