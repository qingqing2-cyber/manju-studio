/**
 * 许愿台 —— 设置页「记忆」分类（两个模式共用这一份）
 *
 * 为什么单独一个文件：短剧（app.js）与小说（novel-mode.js）是两个互不 import 的
 * 渲染进程脚本，而这块 UI 一字不差。抄两份的下场是改一边忘另一边 —— 这个项目里
 * 已经发生过（skill 状态字段改过名，另一边读旧 id，状态永远是空的）。
 *
 * 但它不是「零参数」：两个模式的库不同、星图端口不同、文案里「记住什么」的例子
 * 也不同。所以调用方传 { mode, api, el, toast }，这里只管画和绑。
 *
 * 一个原则：**记忆是明文 md，界面只做增删查，不做「聪明」的加工**。人能打开
 * 文件夹自己看，那是最可信的核对方式；界面里再包一层富文本/标签体系，只会让
 * 「我到底记了什么」更难回答。
 *
 * 版式对的是 DSH 那个记忆面板（@max-null/dsh-memory 的 client.js）：顶部计数条 →
 * 分组标题（可折叠）→ 卡片。差别只有一处：**不分 global / project**。
 * 许愿台两种模式各一本账，「全局/工作区」这层筛选在这儿选什么都是同一堆东西。
 */

/**
 * 冷数据判据（30 天没被检索命中过）。
 *
 * 这里自己算一份、不去 import core/memory.js：那是主进程模块，一进去就 fs/ path，
 * 渲染进程 import 会在模块求值阶段就炸。判据只有一行，两边各写一份比打通一条
 * IPC 通道便宜。COLD_DAYS 与 core/memory.js 的常量必须一致。
 */
const COLD_DAYS = 30
const isCold = (rec, now = Date.now()) => {
  const used = Number(rec?.lastUsedAt) || 0
  return !used || now - used > COLD_DAYS * 864e5
}

const fmtTime = (ms) => {
  const n = Number(ms) || 0
  if (!n) return ''
  const d = new Date(n)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const short = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

export function bindMemoryCat(ctx) {
  // project 是个取值函数而不是 id：设置抽屉是长活的，人会中途换项目。
  // 存一个 id 进来的话，换项目之后这里还在报上一个项目的压缩记录。
  const { mode, api, el, toast, project = () => '' } = ctx

  let bound = false
  let cache = []
  let lastQuery = ''
  // 顶上那三个计数胶囊是**筛选器**，不是计数器。DSH 的记忆面板里点它会把列表
  // 收窄到那一档；这边以前是三个纯 <span>，点上去毫无反应 —— 用户直接报「点不了」。
  // 现在按 DSH 的行为做：点一下只留那一档，再点回来是全部分。
  let filter = 'all' // all | inj | od
  const passFilter = (rec) => {
    if (filter === 'inj') return Boolean(rec.injected)
    if (filter === 'od') return !rec.injected
    return true
  }
  function paintFilter() {
    for (const p of Array.from(document.querySelectorAll('[data-memfilter]'))) {
      const on = p.dataset.memfilter === filter
      p.classList.toggle('on', on)
      p.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
  }
  // 分组的展开状态。默认开三组、收起冷数据 —— 冷数据是「翻旧账」时才看的，
  // 一进来就铺一屏，真正在用的那几条反被推到下面。
  const fold = { injected: true, ondemand: true, pending: true, cold: false }
  // 「跨模式回忆」：只把另一本账读出来看，不写、不删、不钉。
  // 两本账的存在是有意的（领域污染 / 注入预算互不挤占），这个开关只是按需捞。
  let viewingOther = false
  const otherMode = mode === 'drama' ? 'novel' : 'drama'
  const activeMode = () => (viewingOther ? otherMode : mode)
  const modeName = (m) => (m === 'novel' ? '小说' : '短剧')

  function paintCross() {
    const btn = document.getElementById('btn-mem-cross')
    if (btn) {
      btn.textContent = viewingOther ? `回到本模式（${modeName(mode)}）` : `跨模式回忆（看${modeName(otherMode)}）`
      btn.dataset.on = viewingOther ? '1' : '0'
      btn.title = viewingOther
        ? '离开另一本账，回到当前模式的记忆'
        : `只读查看${modeName(otherMode)}模式的记忆；写入仍留在${modeName(mode)}模式`
    }
    const note = document.getElementById('mem-cross-note')
    if (note) {
      note.textContent = viewingOther
        ? `正在只读查看${modeName(otherMode)}模式的记忆。这里不能记、不能删、不能每轮带上；要改请回到${modeName(otherMode)}模式。`
        : ''
    }
    const add = document.querySelector('#mem-new')?.closest('.mem-add')
    if (add) add.style.display = viewingOther ? 'none' : ''
  }

  function paintStat(st) {
    // 版式照 DSH 记忆面板：三格计数胶囊 + 一行预算。老的单行 #mem-stat 若还在
    // （别的页面可能没改到）就退回写文字，不炸。
    const all = document.getElementById('mem-count-all')
    const inj = document.getElementById('mem-count-inj')
    const od = document.getElementById('mem-count-od')
    const budget = document.getElementById('mem-budget')
    const box = document.getElementById('mem-stat')

    if (!st) {
      if (box) box.textContent = '读不到记忆库'
      for (const n of [all, inj, od]) if (n) n.textContent = '—'
      if (budget) budget.textContent = ''
      return
    }

    const prefix = viewingOther ? `${modeName(otherMode)}模式 · ` : ''
    if (all) all.textContent = String(st.total)
    if (inj) inj.textContent = String(st.injected)
    if (od) od.textContent = String(Math.max(0, st.total - st.injected))

    if (budget) {
      const bits = [`${st.injectedChars}/${st.budget} 字预算`]
      if (st.omitted) bits.push(`${st.omitted} 条被预算挤掉`)
      budget.textContent = prefix + bits.join(' · ')
    }
    if (box) {
      const bits = [
        `${prefix}${st.total} 条记忆`,
        `${st.injected} 条常驻`,
        `${st.injectedChars}/${st.budget} 字预算`,
      ]
      if (st.omitted) bits.push(`${st.omitted} 条被预算挤掉`)
      box.textContent = bits.join(' · ')
    }
  }

  /**
   * 注入预览卡：跟 DSH 那个记忆面板的「注入预览」同一件事。
   *
   * 画的是「这一轮模型真的会收到的那些行」，不是另算一份好听话的摘要 ——
   * 主进程那边调的也是 renderInjection，所以这里看到什么，模型就收到什么。
   * 被预算挤掉的条目单独收进 details：人要看的是「为什么这条没进去」，
   * 而不是一屏省略号。
   */
  function paintPreview(box, d) {
    box.textContent = ''
    const self = String(d.self || '')
    const lines = Array.isArray(d.lines) ? d.lines : []
    const omitted = Array.isArray(d.omittedRecords) ? d.omittedRecords : []
    const chars = Number(d.chars) || 0
    const budget = d.budget === null ? null : Number(d.budget) || 0

    const head = el('div', 'mem-preview-head')
    head.appendChild(el('span', 'mem-preview-title', '模型这一轮会被告知什么'))
    const usage = budget === null ? `${chars} 字符` : `${chars}/${budget} 字符`
    head.appendChild(el('span', 'mem-preview-usage', `${usage} ≈ ${Math.ceil((self.length + chars) / 2)} token`))
    box.appendChild(head)

    box.appendChild(el('div', 'mem-preview-self', self))

    const body = el('div', 'mem-preview-lines')
    if (lines.length) {
      for (const ln of lines) body.appendChild(el('div', 'mem-preview-line', ln))
    } else {
      body.appendChild(el('div', 'mem-preview-line empty', '这条一条都没有 —— 本模式没有开着「常驻」的记忆。'))
    }
    box.appendChild(body)

    if (omitted.length) {
      const det = document.createElement('details')
      det.className = 'mem-preview-omitted'
      const sum = document.createElement('summary')
      sum.textContent = `另有 ${omitted.length} 条常驻因预算未注入（点开看是哪几条）`
      det.appendChild(sum)
      for (const r of omitted) {
        det.appendChild(el('div', 'mem-preview-line', r.line || r.summary || String(r.id || '')))
      }
      box.appendChild(det)
    }

    if (d.total !== undefined && d.pinned !== undefined) {
      box.appendChild(el('div', 'mem-preview-foot', `库里共 ${d.total} 条，其中常驻且已生效 ${d.pinned} 条。`))
    }
  }

  /** 分组头：▾ 常驻注入  [11] —— 点一下收起，再点展开。 */
  function groupHead(key, label, count) {
    const head = el('div', 'mem-group-head')
    head.setAttribute('role', 'button')
    head.tabIndex = 0
    const caret = el('span', 'mem-caret', fold[key] ? '▾' : '▸')
    head.appendChild(caret)
    head.appendChild(el('span', 'mem-group-label', label))
    head.appendChild(el('span', 'mem-count', String(count)))
    const toggle = () => {
      fold[key] = !fold[key]
      caret.textContent = fold[key] ? '▾' : '▸'
      body.hidden = !fold[key]
    }
    const body = el('div', 'mem-group-body')
    body.hidden = !fold[key]
    head.onclick = toggle
    head.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        toggle()
      }
    }
    return { head, body }
  }

  function rowOf(rec) {
    const row = el('div', 'mem-row')

    const head = el('div', 'mem-row-head')
    const dot = el('span', 'mem-dot')
    dot.dataset.on = rec.injected ? '1' : '0'
    dot.title = rec.injected ? '每轮都带上' : '按需检索'
    head.appendChild(dot)
    if (rec.topic) head.appendChild(el('span', 'mem-tag', rec.topic))
    if (rec.level === 'project') head.appendChild(el('span', 'mem-tag ghost', '本项目'))
    if (viewingOther) head.appendChild(el('span', 'mem-tag ghost', `来自${modeName(otherMode)}模式 · 只读`))
    head.appendChild(el('span', 'mem-time', fmtTime(rec.updatedAt)))
    row.appendChild(head)

    // 正文：短的直接铺开，长的收成三行 + 「展开」。整屏都是几千字的记忆时，
    // 人根本找不到「那条短的」—— 折叠让列表先当目录用。
    const text = el('div', 'mem-text', rec.content || '')
    const long = String(rec.content || '').length > 140
    if (long) {
      text.classList.add('clamp')
      const more = el('button', 'mem-more', '展开全文')
      more.onclick = () => {
        const on = text.classList.toggle('clamp')
        more.textContent = on ? '展开全文' : '收起'
      }
      row.appendChild(text)
      row.appendChild(more)
    } else {
      row.appendChild(text)
    }

    if (Array.isArray(rec.keywords) && rec.keywords.length) {
      const kws = el('div', 'mem-kws')
      for (const k of rec.keywords.slice(0, 10)) kws.appendChild(el('span', 'mem-kw', k))
      row.appendChild(kws)
    }

    // 元信息行：跟 DSH 那张卡一样，把「它凭什么在这儿」写清楚。
    // 命中次数以前一直是 0（后端从不回写），这里只在真有数时才显示，
    // 免得一屏「命中 0 次」看着像坏了。
    const meta = []
    meta.push(rec.injected ? '常驻注入' : '按需检索')
    if (rec.lastUsedAt) meta.push(`上搜 ${fmtTime(rec.lastUsedAt).slice(0, 10)}`)
    if (rec.hitCount > 0) meta.push(`命中 ${rec.hitCount} 次`)
    if (!rec.lastUsedAt && !rec.hitCount) meta.push('还没被检索过')
    row.appendChild(el('div', 'mem-meta', meta.join(' · ')))

    // 另一本账只给看：不给「每轮带上」和「删掉」按钮。
    // 这两个按钮一旦留在跨模式视图里，人会以为自己改的是当前模式，结果把另一本账动了。
    if (!viewingOther) {
      const tools = el('div', 'mem-tools')
      const pin = el('button', 'btn ghost mini', rec.injected ? '取消常驻' : '常驻注入')
      pin.onclick = async () => {
        const r = await api.memUpdate(mode, rec.id, { injected: !rec.injected }).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) return toast(r?.error || '改不了', 'error')
        await render(lastQuery)
        toast(rec.injected ? '以后按需检索' : '以后每轮都带上')
      }
      tools.appendChild(pin)

      const del = el('button', 'btn ghost mini', '删除')
      del.onclick = async () => {
        const r = await api.memForget(mode, rec.id).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) return toast(r?.error || '删不掉', 'error')
        await render(lastQuery)
        toast('删了')
      }
      tools.appendChild(del)
      row.appendChild(tools)
    }

    return row
  }

  async function render(query = '') {
    const list = document.getElementById('mem-list')
    const note = document.getElementById('mem-note')
    if (!list) return
    lastQuery = query
    paintCross()
    const m = activeMode()
    const st = await api.memStats(m).catch(() => null)
    paintStat(st?.ok ? st.data : null)

    const r = query
      ? await api.memSearch(m, query, { limit: 30 }).catch((e) => ({ ok: false, error: e.message }))
      : await api.memList(m).catch((e) => ({ ok: false, error: e.message }))

    list.innerHTML = ''
    if (!r?.ok) {
      if (note) note.textContent = r?.error || '读不到记忆'
      return
    }
    const data = r.data
    const rows = Array.isArray(data) ? data : (data?.hits || [])
    cache = rows
    paintFilter()
    // 筛选只影响「看到什么」，不影响 stats 与计数胶囊上的数字 —— 那三个数字是
    // 记忆库的实况（总共多少 / 多少常驻），跟着筛选跳会让「全部 2」变成「全部 1」。
    const shown = rows.filter(passFilter)
    const filterName = filter === 'inj' ? '常驻注入' : filter === 'od' ? '按需检索' : ''

    if (note) {
      if (query) {
        note.textContent = (viewingOther ? `只读看${modeName(otherMode)}模式 · ` : '') + (data?.matched === false
          ? (data.note || '字面没匹配到。这不等于「没记过」，只是词不一样 —— 换个说法再搜。')
          : `搜到 ${rows.length} 条`)
      } else if (filterName) {
        note.textContent = (viewingOther ? `只读看${modeName(otherMode)}模式 · ` : '') + `只看${filterName} · ${shown.length} 条（再点一次这个键回到全部）`
      } else {
        note.textContent = viewingOther ? `只读看${modeName(otherMode)}模式 · 共 ${rows.length} 条` : ''
      }
    }

    if (!rows.length) {
      list.appendChild(el('div', 'ls-empty', query ? '没有匹配的记忆。' : (viewingOther ? `${modeName(otherMode)}模式还没有记忆。` : '还没有记忆。上面写一条，或者让 Agent 自己记。')))
      return
    }
    if (!shown.length) {
      list.appendChild(el('div', 'ls-empty', filterName ? `没有${filterName}的记忆。点「全部」看别的。` : '这一档是空的。'))
      return
    }

    // 分组：跟 DSH 那张面板一样分四档，但**不分 namespace** —— 许愿台只有一本账，
    // 「全局 / 工作区」那两个筛选在这儿没有意义（选了也只会全是同一堆）。
    // 搜索时不分组：搜出来的是一份按分数排的答案，再切四段反而难读。
    if (query) {
      for (const rec of shown) list.appendChild(rowOf(rec))
      return
    }

    const coldSet = new Set(shown.filter((r) => !r.injected && isCold(r)).map((r) => r.id))
    const groups = [
      { key: 'injected', label: '常驻注入', items: shown.filter((r) => r.injected) },
      { key: 'ondemand', label: '按需检索', items: shown.filter((r) => !r.injected && !coldSet.has(r.id)) },
      {
        key: 'cold',
        label: `冷数据 · 折叠（${st?.coldDays || 30} 天未检索）`,
        items: shown.filter((r) => !r.injected && coldSet.has(r.id)),
      },
    ].filter((g) => g.items.length)

    for (const g of groups) {
      const { head, body } = groupHead(g.key, g.label, g.items.length)
      list.appendChild(head)
      for (const rec of g.items) body.appendChild(rowOf(rec))
      list.appendChild(body)
    }
  }

  async function paintNebula() {
    const st = document.getElementById('nebula-state')
    const rep = document.getElementById('nebula-report')
    const r = await api.nebulaStatus(mode).catch(() => null)
    const d = r?.ok ? r.data : null
    if (st) {
      st.textContent = d?.running
        ? `运行中 · 端口 ${d.port}`
        : '没在跑（星图要单独启动，占一个端口）'
    }
    // 按钮必须跟着状态走。
    // 之前的问题（用户 m16609 贴图）：星图已经在跑、状态行也写着「运行中 · 端口 7891」，
    // 但「启动星图」还是亮着能点，点下去 startOnce 走 already 分支返回同一个状态 ——
    // 页面一个字都没变，用户看到的就是「点了没反应」。
    // 现在：运行中 → 启动禁用并改成「已运行」，停掉可用；没跑 → 反过来。
    const on = Boolean(d?.running)
    const port = d?.port ?? '?'
    const ns = document.getElementById('btn-nebula-start')
    const no = document.getElementById('btn-nebula-open')
    const nx = document.getElementById('btn-nebula-stop')
    if (ns) {
      ns.disabled = on
      ns.textContent = on ? '已运行' : '启动星图'
      ns.title = on ? `已经在跑（端口 ${port}）；要重启先点「停掉」` : '起一个本机星图服务'
    }
    if (no) {
      // 「打开」不跟着禁用：没在跑的时候点它，主进程会先拉起来再开窗，比让人先点启动少一步。
      no.disabled = false
      no.title = on ? '在软件自己的窗口里打开（Shift+点击 = 用系统浏览器）' : '还没跑，点它会先启动再打开'
    }
    if (nx) nx.disabled = !on
    if (!rep) return
    rep.innerHTML = ''
    if (!d?.running) return
    const ov = await api.nebulaOverview(mode).catch(() => null)
    const s = ov?.ok ? ov.data?.stats : null
    if (!s) return
    const line = el('div', 'mem-text', `图里现在有 ${s.nodes} 个节点、${s.edges} 条连线。`)
    rep.appendChild(line)
    const ws = ov.data?.workspaces || []
    if (ws.length) {
      const kws = el('div', 'mem-kws')
      for (const w of ws.slice(0, 8)) kws.appendChild(el('span', 'mem-kw', `${w.name || w.key} ${w.nodes ?? ''}`))
      rep.appendChild(kws)
    }
  }

  function bind() {
    if (bound) return
    bound = true

    // 页签：记忆 / 记忆星图。照 DSH 那个记忆面板顶上那排 tab 的位置关系，
    // 但许愿台没有「模板」这一页，第二页放本仓库真有的星图。
    const tabs = Array.from(document.querySelectorAll('[data-memtab]'))
    const panes = Array.from(document.querySelectorAll('[data-mempane]'))
    const showTab = (name) => {
      for (const t of tabs) t.classList.toggle('on', t.dataset.memtab === name)
      for (const p of panes) p.hidden = p.dataset.mempane !== name
    }
    for (const t of tabs) t.onclick = () => showTab(t.dataset.memtab)
    if (tabs.length) showTab('list')

    // 顶上三个计数胶囊 = 筛选器。点一下收窄到那一档，再点同一个键回到全部。
    for (const p of Array.from(document.querySelectorAll('[data-memfilter]'))) {
      p.onclick = () => {
        const want = p.dataset.memfilter || 'all'
        filter = filter === want ? 'all' : want
        // 保留当前搜索词：筛的是同一批搜索结果，不是把搜索清掉。
        render(lastQuery)
      }
    }
    paintFilter()

    const cross = document.getElementById('btn-mem-cross')
    if (cross) {
      cross.onclick = async () => {
        viewingOther = !viewingOther
        const q = document.getElementById('mem-query')
        if (q) q.value = ''
        await render('')
        toast(viewingOther ? `正在看${modeName(otherMode)}模式的记忆（只读）` : `回到${modeName(mode)}模式的记忆`)
      }
    }

    const save = document.getElementById('btn-mem-save')
    if (save) {
      save.onclick = async () => {
        const box = document.getElementById('mem-new')
        const content = String(box?.value || '').trim()
        if (!content) return toast('写点什么再记', 'warn')
        if (viewingOther) return toast('在跨模式回忆里只能看，回到本模式再记', 'warn')
        const kwRaw = String(document.getElementById('mem-new-keywords')?.value || '')
        const keywords = kwRaw.split(/[,，、;；\s]+/).map((x) => x.trim()).filter(Boolean)
        const injected = Boolean(document.getElementById('mem-new-injected')?.checked)
        const r = await api.memSave(mode, { content, keywords, injected }).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) return toast(r?.error || '记不住', 'error')
        if (box) box.value = ''
        const kw = document.getElementById('mem-new-keywords')
        if (kw) kw.value = ''
        const inj = document.getElementById('mem-new-injected')
        if (inj) inj.checked = false
        await render('')
        toast(injected ? '记住了，以后每轮都带上' : '记住了')
      }
    }

    const search = document.getElementById('btn-mem-search')
    if (search) {
      search.onclick = () => render(String(document.getElementById('mem-query')?.value || '').trim())
    }
    const q = document.getElementById('mem-query')
    if (q) {
      q.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          render(String(q.value || '').trim())
        }
      }
    }
    const reset = document.getElementById('btn-mem-reset')
    if (reset) {
      reset.onclick = () => {
        const box = document.getElementById('mem-query')
        if (box) box.value = ''
        render('')
      }
    }

    const dir = document.getElementById('btn-mem-dir')
    if (dir) {
      dir.onclick = async () => {
        const r = await api.memDir(activeMode()).catch(() => null)
        if (!r?.ok) return toast('找不到目录', 'error')
        await api.openPath(r.data).catch(() => {})
      }
    }

    const sweep = document.getElementById('btn-mem-sweep')
    if (sweep) {
      sweep.onclick = async () => {
        const r = await api.memSweep(activeMode()).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) return toast(r?.error || '体检失败', 'error')
        const d = r.data || {}
        const bits = []
        if (d.dup?.length) bits.push(`${d.dup.length} 组完全重复`)
        if (d.nearDup?.length) bits.push(`${d.nearDup.length} 组疑似重复`)
        if (d.oversize?.length) bits.push(`${d.oversize.length} 条太长`)
        if (d.thin?.length) bits.push(`${d.thin.length} 条太短`)
        if (d.stale?.length) bits.push(`${d.stale.length} 条失效`)
        if (d.orphan?.length) bits.push(`${d.orphan.length} 条没人用过`)
        toast(bits.length ? `体检：${bits.join('，')}` : '体检：没发现问题', bits.length ? 'warn' : 'info')
      }
    }

    // 注入预览：把「模型这一轮到底被告知了什么」摊开。
    // 跟 DSH 那个记忆面板的「注入预览」是同一件事，也是同一个原则 —— 与真实注入
    // 同源（主进程那边调的也是 renderInjection），否则预览永远好看、实际永远不对。
    const pv = document.getElementById('btn-mem-preview')
    if (pv) {
      pv.onclick = async () => {
        const box = document.getElementById('mem-preview')
        if (!box) return
        if (!box.hidden) {
          box.hidden = true
          pv.dataset.on = '0'
          return
        }
        pv.disabled = true
        const r = await api.memPreview(activeMode()).catch((e) => ({ ok: false, error: e.message }))
        pv.disabled = false
        if (!r?.ok) return toast(r?.error || '取不到注入预览', 'error')
        paintPreview(box, r.data || {})
        box.hidden = false
        pv.dataset.on = '1'
      }
    }

    const ns = document.getElementById('btn-nebula-start')
    if (ns) {
      ns.onclick = async () => {
        if (ns.disabled) return
        ns.disabled = true
        const r = await api.nebulaStart(mode).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) {
          ns.disabled = false
          return toast(r?.error || '起不来', 'error')
        }
        await paintNebula()
        // already 分支：进程本来就在跑。以前这里照样说「星图起来了」，等于骗人 ——
        // 什么都没起，只是把同一个状态又读了一遍。
        const p = r.data?.port ?? '?'
        toast(r.data?.already ? `星图已经在跑了（端口 ${p}）` : '星图起来了', 'info')
      }
    }
    const no = document.getElementById('btn-nebula-open')
    if (no) {
      no.onclick = async (e) => {
        if (no.disabled) return
        // Shift+点击 = 走系统浏览器（老行为），平时开在软件自己的窗口里。
        const external = Boolean(e?.shiftKey)
        no.disabled = true
        const r = external
          ? await api.nebulaOpenExternal(mode).catch((err) => ({ ok: false, error: err.message }))
          : await api.nebulaOpen(mode).catch((err) => ({ ok: false, error: err.message }))
        no.disabled = false
        if (!r?.ok) return toast(r?.error || '打不开', 'error')
        await paintNebula()
        toast(external ? '在系统浏览器里打开了' : '星图窗口开好了', 'info')
      }
    }
    const nx = document.getElementById('btn-nebula-stop')
    if (nx) {
      nx.onclick = async () => {
        const r = await api.nebulaStop(mode).catch((e) => ({ ok: false, error: e.message }))
        if (!r?.ok) return toast(r?.error || '停不掉', 'error')
        await paintNebula()
        toast('停了')
      }
    }
  }

  return {
    /** 进「记忆」分类时调。 */
    async open() {
      bind()
      await render('')
      await paintNebula()
    },
    render,
  }
}
