/**
 * 开发者文档 → 一张能在浏览器里直接看的网页。
 *
 * 为什么不在设置页里就地渲染：用户 m16806 要求「开发者文档不要坐在这里，
 * 只做一个超链接，点击就跳转到网页去查看」。所以渲染搬到主进程，
 * 产物写进 <userData>/docs-web/index.html，每次点击重写一遍 ——
 * 改了 docs/ 里的 md，再点一次链接看到的就是新的。
 *
 * 为什么自己写 md → HTML 而不引依赖：文档语法就那几种（标题 / 段落 / 列表 /
 * 代码块 / 表格 / 引用 / 分隔线 / 行内代码 / 链接），这个项目一个依赖都不想加。
 * 这一份是**字符串版**（主进程没有 DOM），所以必须先转义再套标签 ——
 * 文档里到处是 `<name>.umd.js` 这种写法，不转义就变成真标签、整段消失。
 */
import path from 'node:path'
import fs from 'node:fs/promises'

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c])

/** 行内：`code` / **粗** / *斜* / [文字](地址)。输入先转义，套标签时不碰尖括号。 */
function inline(s) {
  let t = escapeHtml(s)
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>')
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
  t = t.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  t = t.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>')
  return t
}

/** 把一串同层列表项（带 indent）长成 ul/ol 树。 */
function renderList(items) {
  const root = { indent: -1, children: [] }
  const stack = [root]
  for (const it of items) {
    while (stack.length > 1 && it.indent <= stack[stack.length - 1].indent) stack.pop()
    const node = { ...it, children: [] }
    stack[stack.length - 1].children.push(node)
    stack.push(node)
  }
  const walk = (nodes) => {
    if (!nodes.length) return ''
    const tag = nodes[0].ordered ? 'ol' : 'ul'
    const body = nodes
      .map((n) => `<li>${inline(n.text)}${n.children.length ? walk(n.children) : ''}</li>`)
      .join('')
    return `<${tag}>${body}</${tag}>`
  }
  return walk(root.children)
}

/**
 * 极简 markdown → HTML 字符串。
 * 认不出的语法原样当段落显示，不会吞内容（宁可难看，不能丢字）。
 */
export function mdToHtml(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  const isBlockStart = (s) =>
    /^(#{1,6})\s/.test(s) || /^\s*(```+|~~~+)/.test(s) || /^\s*([-*+]|\d+[.)])\s+/.test(s) ||
    /^\s*>/.test(s) || /^\s*\|/.test(s) || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(s)

  while (i < lines.length) {
    const line = lines[i]

    // 围栏代码块
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w-]*)\s*$/)
    if (fence) {
      const close = new RegExp(`^\\s*${fence[1][0]}{${fence[1].length},}\\s*$`)
      const buf = []
      i++
      while (i < lines.length && !close.test(lines[i])) { buf.push(lines[i]); i++ }
      i++
      const lang = fence[2] ? ` class="lang-${escapeHtml(fence[2])}"` : ''
      out.push(`<pre><code${lang}>${escapeHtml(buf.join('\n'))}</code></pre>`)
      continue
    }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      const lv = Math.min(h[1].length, 4)
      out.push(`<h${lv}>${inline(h[2].trim())}</h${lv}>`)
      i++
      continue
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue }

    // 表格（表头 + 分隔行 + 若干行）
    if (/^\s*\|/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const cells = (s) => s.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim())
      const head = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(cells(lines[i])); i++ }
      out.push(
        '<table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
        '</tbody></table>',
      )
      continue
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const buf = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++ }
      out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`)
      continue
    }

    // 列表（有序 / 无序、带缩进的一并收进来再长树）
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const items = []
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/)
        if (m) {
          items.push({ indent: m[1].replace(/\t/g, '  ').length, ordered: /\d/.test(m[2]), text: m[3] })
          i++
          // 缩进续行并进上一条
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
            items[items.length - 1].text += ' ' + lines[i].trim()
            i++
          }
          continue
        }
        break
      }
      out.push(renderList(items))
      continue
    }

    // 空行
    if (!line.trim()) { i++; continue }

    // 普通段落
    const buf = []
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i]) && !/^\s{2,}\S/.test(lines[i])) {
      buf.push(lines[i].trim())
      i++
    }
    if (buf.length) out.push(`<p>${inline(buf.join(' '))}</p>`)
    else i++
  }
  return out.join('\n')
}

/** 文档正文里的第一行 `# 标题` 已经用页面标题显示了，正文里去掉，免得重复。 */
function stripTitle(text) {
  return String(text).replace(/^\s*#\s+.*\n/, '')
}

/** 整站 HTML：左边目录，右边正文。单文件、无外链，断网也能看。 */
export function buildDocsHtml(docs) {
  const nav = docs.map((d) => `<a href="#doc-${encodeURIComponent(d.id)}">${escapeHtml(d.title)}</a>`).join('')
  const secs = docs
    .map(
      (d) => `<section class="doc" id="doc-${encodeURIComponent(d.id)}">
  <h1 class="doc-title">${escapeHtml(d.title)}</h1>
  <div class="doc-meta">${escapeHtml(d.file)} · ${(d.bytes / 1024).toFixed(1)} KB</div>
${mdToHtml(stripTitle(d.text))}
</section>`,
    )
    .join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>开发者文档 · 漫剧工坊</title>
<style>
  :root {
    --bg: #fbfaf7; --panel: #ffffff; --fg: #1f1d1a; --fg-2: #4a463f; --fg-3: #7d776c;
    --line: #e6e1d6; --bg-2: #f4f1e9; --accent: #3f6b52; --accent-soft: #e8f0ea;
    --code: #f1eee4;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1a1917; --panel: #211f1c; --fg: #eee9df; --fg-2: #c6bfb2; --fg-3: #918a7d;
      --line: #35322d; --bg-2: #262421; --accent: #8fc2a3; --accent-soft: #223028;
      --code: #2a2724;
    }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 15px/1.75 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  }
  .wrap { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 0; max-width: 1180px; margin: 0 auto; }
  nav {
    position: sticky; top: 0; align-self: start; height: 100vh; overflow: auto;
    padding: 28px 18px 40px; border-right: 1px solid var(--line); background: var(--panel);
  }
  nav .brand { font-weight: 700; font-size: 15px; letter-spacing: .02em; }
  nav .sub { color: var(--fg-3); font-size: 12px; margin: 4px 0 18px; }
  nav a {
    display: block; padding: 7px 10px; margin: 1px 0; border-radius: 7px;
    color: var(--fg-2); text-decoration: none; font-size: 13.5px;
  }
  nav a:hover { background: var(--bg-2); color: var(--fg); }
  nav a:target, nav a.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  main { padding: 34px 44px 90px; min-width: 0; }
  .doc { padding-bottom: 26px; }
  .doc + .doc { margin-top: 30px; border-top: 1px solid var(--line); padding-top: 26px; }
  .doc-title { font-size: 28px; line-height: 1.25; margin: 0 0 6px; letter-spacing: -.01em; }
  .doc-meta { color: var(--fg-3); font-size: 12px; margin-bottom: 22px; font-family: ui-monospace, Consolas, monospace; }
  h1, h2, h3, h4 { line-height: 1.35; margin: 26px 0 10px; color: var(--fg); }
  h2 { font-size: 21px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
  h3 { font-size: 17px; }
  h4 { font-size: 15px; color: var(--fg-2); }
  p { margin: 10px 0; color: var(--fg-2); }
  ul, ol { margin: 10px 0; padding-left: 24px; color: var(--fg-2); }
  li { margin: 4px 0; }
  code {
    padding: 1.5px 5px; border-radius: 4px; background: var(--code);
    font: 12.5px/1.5 ui-monospace, Consolas, monospace; color: var(--fg);
  }
  pre {
    margin: 14px 0; padding: 13px 16px; overflow: auto; border-radius: 9px;
    border: 1px solid var(--line); background: var(--code);
  }
  pre code { padding: 0; background: none; font-size: 12.5px; line-height: 1.6; }
  blockquote {
    margin: 14px 0; padding: 2px 0 2px 14px;
    border-left: 3px solid var(--accent); color: var(--fg-3);
  }
  table { border-collapse: collapse; margin: 14px 0; font-size: 13.5px; width: 100%; }
  th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; }
  th { background: var(--bg-2); font-weight: 600; color: var(--fg); }
  hr { border: none; border-top: 1px solid var(--line); margin: 22px 0; }
  a { color: var(--accent); text-underline-offset: 2px; }
  .foot { color: var(--fg-3); font-size: 12px; margin-top: 40px; }
  @media (max-width: 860px) {
    .wrap { grid-template-columns: 1fr; }
    nav { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); }
    main { padding: 24px 20px 60px; }
  }
</style>
</head>
<body>
<div class="wrap">
<nav>
  <div class="brand">开发者文档</div>
  <div class="sub">仓库 docs/ 下的手册 · 改了 md 重新点一次链接就是新的</div>
  ${nav}
</nav>
<main>
${secs}
<div class="foot">本地生成，不联网。</div>
</main>
</div>
</body>
</html>
`
}

/**
 * 扫 docs/ 顶层的 md（跳过 _ 开头的草稿、跳过 plans/ 之类子目录），
 * 渲染成一页写到 siteDir/index.html。
 *
 * 为什么要跳过子目录：docs/plans/ 里是内部 plan 草稿，塞进给人看的文档站只会更乱
 * （这跟 main.js 里原先那份白名单是同一个理由）。
 */
export async function renderDocsSite({ docsDir, siteDir }) {
  let entries = []
  try {
    entries = await fs.readdir(docsDir, { withFileTypes: true })
  } catch {
    throw new Error(`读不到文档目录：${docsDir}`)
  }
  // 排列：开发手册打头（先给结论和地图），插件指南其次（链接就摆在插件市场里），
  // 使用手册第三，其余按中文拼音。不做这个的话「记忆与压缩与配乐」这类专题
  // 会因为首字母排序跑到最前面，进来先看到一份专题而不是全景。
  const rank = (n) =>
    n.startsWith('开发手册') ? 0 : n.startsWith('插件开发指南') ? 1 : n.startsWith('使用手册') ? 2 : 3
  const names = entries
    .filter((d) => d.isFile() && /\.md$/i.test(d.name) && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-Hans'))

  const docs = []
  for (const name of names) {
    const abs = path.join(docsDir, name)
    const [stat, text] = await Promise.all([fs.stat(abs), fs.readFile(abs, 'utf8')])
    const id = name.replace(/\.md$/i, '')
    const title = (text.match(/^\s*#\s+(.+)$/m)?.[1] || id).trim()
    docs.push({ id, title, file: `docs/${name}`, text, bytes: stat.size })
  }
  if (!docs.length) return { file: '', files: [], bytes: 0 }

  const html = buildDocsHtml(docs)
  await fs.mkdir(siteDir, { recursive: true })
  const file = path.join(siteDir, 'index.html')
  await fs.writeFile(file, html, 'utf8')
  return { file, files: docs.map((d) => d.file), bytes: Buffer.byteLength(html, 'utf8') }
}