/**
 * 资料库「让模型逐段判一次」（LLM rerank）。
 *
 * 只做两件纯事：把初筛出来的段落写成模型读得懂的清单，再把模型的回答读回成结构化分数。
 * 挑候选、调模型、失败降级都由调用方编排 —— 这样这个文件能单测，也不绑在某一家 provider 上。
 *
 * 为什么不用向量：`core/llm.js` 只有 chat，没有 embeddings 通道。让模型读原文再判，
 * 比算「像不像」更懂意图（它知道用户问的是「她什么时候开始怀疑他」，不是「她怀疑过没有」），
 * 代价是慢几秒、贵一次短文。
 */

/** 每段给模型看多少字：900 字能装下 2–3 个自然段的来龙去脉，再多就是浪费。 */
const EACH_CHARS = 900
/** 一次判多少字：12000 字约等于一次短文的价格；超了就先只判前几段。 */
const BUDGET_CHARS = 12000

/**
 * 把候选写成清单。编号从 1 开始（模型对 0 起始的编号更容易错位，人读也怪）。
 *
 * 正文里的 `{{` 会被替换成 `{ {`：模板渲染把双花括号当占位符，资料正文里万一带了
 * 一对（代码、文档很常见），整条提示词会被判成「占位符写错」而回退内置 —— 宁可
 * 少两个字符，也不要无声换掉模板。
 */
export function renderCandidates(cands, opts = {}) {
  const each = opts.eachChars || EACH_CHARS
  const budget = opts.budgetChars || BUDGET_CHARS
  const lines = []
  let used = 0
  let shown = 0
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]
    const body = String(c.text || '')
      .replace(/\{\{/g, '{ {')
      .trim()
    const cut = body.length > each ? `${body.slice(0, each)}…` : body
    if (shown > 0 && used + cut.length > budget) break
    lines.push(`【候选 ${i + 1}】《${c.title || '未命名'}》${c.where || ''}\n${cut}`)
    used += cut.length
    shown++
  }
  const left = cands.length - shown
  if (left > 0) lines.push(`（后面还有 ${left} 段没给，按初筛分数排在它们后面）`)
  return { text: lines.join('\n\n'), shown, left, chars: used }
}

/** 去掉代码围栏、取第一个 { 或 [ 到最后一个 } 或 ]。 */
function sliceJson(text) {
  const s = String(text || '')
    .replace(/```(?:json)?/gi, '')
    .trim()
  const a = s.search(/[[{]/)
  if (a < 0) return ''
  const close = s[a] === '{' ? '}' : ']'
  const b = s.lastIndexOf(close)
  return b > a ? s.slice(a, b + 1) : ''
}

/**
 * 读回模型的判定。
 *
 * 容错按「模型会犯的错」来写，不是按「模板要求」写：可能包一层 {picks:[…]}，
 * 可能直接给数组，可能用 0 起编号（那就整体 +1），也可能把分数写成字符串。
 */
export function parsePicks(text, maxIndex) {
  const json = sliceJson(text)
  if (!json) throw new Error('模型没给出 JSON')
  let data
  try {
    data = JSON.parse(json)
  } catch {
    throw new Error('模型给的 JSON 解析不了')
  }
  const raw = Array.isArray(data) ? data : data?.picks || data?.items || data?.results || []
  if (!Array.isArray(raw)) throw new Error('模型没给出 picks 列表')

  // 只要出现过一个 i=0，就当它整体是 0 起编号（模型两种写法都见过，不能按每个元素猜）。
  const zeroBased = raw.some((p) => Number(p?.i ?? p?.index ?? p?.id) === 0)
  const byIndex = new Map()
  for (const p of raw) {
    let i = Number(p?.i ?? p?.index ?? p?.id)
    if (!Number.isFinite(i)) continue
    if (zeroBased) i += 1
    if (i < 1 || i > maxIndex) continue
    const score = Math.max(0, Math.min(3, Number(p?.score ?? p?.rating ?? 0) || 0))
    const why = String(p?.why ?? p?.reason ?? '').trim().slice(0, 80)
    const cur = byIndex.get(i)
    if (!cur || score > cur.score) byIndex.set(i, { i, score, why })
  }
  return [...byIndex.values()].sort((a, b) => b.score - a.score || a.i - b.i)
}

/**
 * 把分数贴回段落。0 分的不返回 —— 界面上列一串「模型说无关」只会挡路。
 * 同分按模型给的顺序（也就是它认为的相关程度），不再按 BM25 重排：
 * 这一步的目的就是覆盖初筛的顺序。
 */
export function mergePicks(cands, picks) {
  const items = []
  for (const p of picks) {
    if (p.score <= 0) continue
    const c = cands[p.i - 1]
    if (!c) continue
    items.push({
      docId: c.docId,
      title: c.title,
      where: c.where,
      judgeScore: p.score,
      why: p.why,
      snippet: String(c.text || '')
        .replace(/\s+/g, ' ')
        .slice(0, 160),
      text: c.text,
    })
  }
  // 自己再排一次，不靠调用方：这一步的用途就是「用模型的判断覆盖初筛顺序」，
  // 顺序要是漏在这里，界面就会拿 BM25 的分数排出一列「模型判相关」的东西。
  items.sort((a, b) => b.judgeScore - a.judgeScore)
  return items
}