/**
 * 插件市场 —— 两个模式共用的一份界面。
 *
 * 为什么抽出来：短剧（app.js）和小说（novel-settings.js）原来各有一份一模一样的
 * 市场渲染，改一处要改两遍，还容易漂。现在两边都只调 `createMarketView()`，
 * 差异（toast / 确认框 / el）从参数传进来。
 *
 * 界面结构照 DSH 那个市场的信息架构：搜索 + 分类 chips + 全部/收藏/已装三个页签 +
 * 一键升级 + 插件详情（截图 / 说明 / 哈希 / 来源 / 主页）+ 多源订阅。
 * 安装内核仍走 `api.marketInstall()`（下载 → sha256 校验 → 落盘）。
 */

const FAV_KEY = 'manju.marketFav'

function readFavs() {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw.map(String) : [])
  } catch {
    return new Set()
  }
}

function writeFavs(set) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...set]))
  } catch { /* 隐私模式写不了就算了，收藏只是锦上添花 */ }
}

const TYPE_LABEL = {
  node: '画布节点',
  tool: '工具',
  ext: '扩展',
  skill: 'Skill',
  agent: 'Agent',
}

/**
 * @param {object} ctx
 * @param {object} ctx.api      preload 暴露的 window.manju
 * @param {Function} ctx.el     (tag, className, text) => HTMLElement
 * @param {Function} ctx.toast  (text, kind?) => void
 * @param {Function} ctx.askConfirm  ({title, desc, okText}) => Promise<boolean>
 * @param {Function} ctx.friendly    (err) => string
 */
export function createMarketView(ctx) {
  const { api, el, toast, friendly } = ctx
  const askConfirm = ctx.askConfirm
  const $ = (id) => document.getElementById(id)

  const state = {
    items: [],
    types: [],
    appVersion: '',
    sources: [],
    error: '',
    name: '',
    q: '',
    type: '',
    tab: 'all', // all | fav | installed
    busy: '',
  }
  let bound = false
  let favs = readFavs()

  // ---------- 骨架：页签 / 订阅源，都插在原有设置页结构里 ----------

  function ensureTabs() {
    if ($('market-tabs')) return
    const list = $('market-list')
    if (!list || !list.parentNode) return
    // 页签插在搜索框上面：先选「看哪一栏」，再在那一栏里筛。
    // 直接插在列表前会让「全部/工具」chips 和页签挨在一起，两排都像 chips，分不清。
    const search = $('market-search')
    const anchor = search?.closest('.row') || search || list
    const bar = document.createElement('div')
    bar.id = 'market-tabs'
    bar.className = 'market-tabs'
    for (const [key, label] of [['all', '全部'], ['fav', '收藏'], ['installed', '已装']]) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'mt-tab'
      b.dataset.tab = key
      b.textContent = label
      b.onclick = () => { state.tab = key; paint() }
      bar.appendChild(b)
    }
    const grow = document.createElement('span')
    grow.className = 'mt-grow'
    bar.appendChild(grow)
    const up = document.createElement('button')
    up.type = 'button'
    up.id = 'btn-market-upgrade'
    up.className = 'btn ghost mini'
    up.textContent = '一键升级'
    up.onclick = () => upgradeAll()
    bar.appendChild(up)
    anchor.parentNode.insertBefore(bar, anchor)
  }

  function ensureSources() {
    if ($('market-sources')) return
    const urlInput = $('market-index-url')
    const row = urlInput?.closest('.row')
    if (!row || !row.parentNode) return
    const box = document.createElement('div')
    box.id = 'market-sources'
    box.className = 'market-sources'
    box.innerHTML = ''
    const cap = document.createElement('span')
    cap.className = 'ms-cap'
    cap.textContent = '订阅源'
    box.appendChild(cap)
    const chips = document.createElement('span')
    chips.className = 'ms-chips'
    chips.id = 'market-source-chips'
    box.appendChild(chips)
    const input = document.createElement('input')
    input.id = 'market-source-input'
    input.className = 'text-input'
    input.placeholder = '再加一个索引地址（http(s) 直链 JSON）'
    input.spellcheck = false
    box.appendChild(input)
    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'btn ghost mini'
    add.textContent = '添加源'
    add.onclick = async () => {
      const url = input.value.trim()
      if (!url) return
      try {
        const r = await api.marketSourcesAdd(url)
        if (!r?.ok) throw new Error(r?.error || '加不上')
        input.value = ''
        await render()
        toast('订阅源加好了')
      } catch (e) {
        toast(friendly(e), 'error')
      }
    }
    box.appendChild(add)
    row.parentNode.insertBefore(box, row.nextSibling)
  }

  // ---------- 数据 ----------

  async function render() {
    ensureTabs()
    ensureSources()
    const st = $('market-status')
    if (st) st.textContent = '正在读索引…'
    try {
      const r = await api.marketList()
      if (!r?.ok) throw new Error(r?.error || '读不到市场索引')
      const d = r.data || {}
      state.items = Array.isArray(d.items) ? d.items : []
      state.types = Array.isArray(d.types) ? d.types : []
      state.appVersion = String(d.appVersion || '')
      state.sources = Array.isArray(d.sources) ? d.sources : []
      state.error = String(d.error || '')
      state.name = String(d.name || '')
      paintSources()
      paint()
    } catch (e) {
      if (st) st.textContent = friendly(e)
    }
  }

  function paintSources() {
    const chips = $('market-source-chips')
    if (!chips) return
    chips.innerHTML = ''
    if (!state.sources.length) {
      const hint = document.createElement('span')
      hint.className = 'hint ms-empty'
      hint.textContent = '还没加订阅源：上面那份「索引地址」拉进来的算一份，这里加的是额外的。'
      chips.appendChild(hint)
      return
    }
    for (const url of state.sources) {
      const chip = document.createElement('span')
      chip.className = 'ms-chip'
      chip.title = url
      const name = document.createElement('span')
      name.textContent = url.replace(/^https?:\/\//, '').slice(0, 42)
      chip.appendChild(name)
      const x = document.createElement('button')
      x.type = 'button'
      x.className = 'ms-x'
      x.textContent = '✕'
      x.title = '取消订阅'
      x.onclick = async () => {
        try {
          await api.marketSourcesRemove(url)
          await render()
        } catch (e) {
          toast(friendly(e), 'error')
        }
      }
      chip.appendChild(x)
      chips.appendChild(chip)
    }
  }

  // ---------- 列表 ----------

  function currentList() {
    let list = state.items.slice()
    if (state.tab === 'fav') list = list.filter((it) => favs.has(it.id))
    else if (state.tab === 'installed') list = list.filter((it) => it.installed)
    // 「全部」列没装的 + 有更新的：可升级的藏在「已装」里，人根本不会去点它
    else list = list.filter((it) => !it.installed || it.upgradable)
    if (state.type) list = list.filter((it) => it.type === state.type)
    const q = state.q.trim().toLowerCase()
    if (q) {
      list = list.filter((it) =>
        [it.id, it.name, it.displayName, it.description, it.descriptionZh, it.author, it.source, ...(it.tags || [])]
          .join(' ')
          .toLowerCase()
          .includes(q))
    }
    const scoreOf = (it) => Number(it.score?.total || 0) + (it.curated ? 1000 : 0) + Number(it.stars || 0) / 1000
    return list.sort((a, b) => scoreOf(b) - scoreOf(a))
  }

  function paint() {
    const box = $('market-list')
    if (!box) return
    ensureTabs()
    for (const b of document.querySelectorAll('#market-tabs .mt-tab')) {
      b.classList.toggle('on', b.dataset.tab === state.tab)
    }
    const upgradable = state.items.filter((it) => it.upgradable).length
    const upBtn = $('btn-market-upgrade')
    if (upBtn) {
      upBtn.disabled = !upgradable || Boolean(state.busy)
      upBtn.textContent = state.busy === 'upgrade' ? '升级中…' : (upgradable ? `一键升级（${upgradable}）` : '一键升级')
    }

    // 状态行
    const st = $('market-status')
    if (st) {
      const parts = []
      if (state.error) parts.push(state.error)
      parts.push(state.name ? `索引：${state.name}` : '索引')
      if (state.sources.length) parts.push(`订阅源 ${state.sources.length} 个`)
      const installedN = state.items.filter((it) => it.installed).length
      parts.push(`可装 ${currentList().length} 个`)
      if (installedN) parts.push(`已装 ${installedN} 个`)
      if (upgradable) parts.push(`可升级 ${upgradable} 个`)
      st.textContent = parts.join(' · ')
    }

    // 类型 chips
    const chips = $('market-types')
    if (chips) {
      chips.innerHTML = ''
      const mk = (label, type) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.className = 'mt-chip'
        b.textContent = label
        b.classList.toggle('on', state.type === type)
        b.onclick = () => { state.type = state.type === type ? '' : type; paint() }
        chips.appendChild(b)
      }
      mk('全部', '')
      for (const t of state.types) mk(TYPE_LABEL[t] || t, t)
    }

    box.innerHTML = ''
    const list = currentList()
    if (!list.length) {
      const empty = document.createElement('div')
      empty.className = 'market-empty'
      if (state.tab === 'fav') empty.textContent = '还没有收藏。卡片右下角点 ☆ 就收藏进来了。'
      else if (state.tab === 'installed') empty.textContent = '这个索引里还没有已安装的插件。'
      else if (!state.items.length) empty.textContent = '这份索引里没有插件。把插件仓库的索引地址粘到上面点「拉取索引」，或者加一个订阅源。'
      else empty.textContent = '没有匹配的插件。换个关键词，或者点「全部」清掉类型筛选。'
      box.appendChild(empty)
      return
    }
    for (const it of list) box.appendChild(card(it))
  }

  function badge(text, kind = '') {
    const s = document.createElement('span')
    s.className = `mk-badge${kind ? ` ${kind}` : ''}`
    s.textContent = text
    return s
  }

  function card(it) {
    const wrap = document.createElement('div')
    wrap.className = `market-card${it.installed ? ' installed' : ''}`

    // 左：图标（没有就退成类型首字）
    const icon = document.createElement('div')
    icon.className = 'mk-icon'
    if (it.icon) {
      const img = document.createElement('img')
      img.src = it.icon
      img.alt = ''
      img.loading = 'lazy'
      img.onerror = () => { img.remove(); icon.textContent = (TYPE_LABEL[it.type] || it.type).slice(0, 1) }
      icon.appendChild(img)
    } else {
      icon.textContent = (TYPE_LABEL[it.type] || it.type).slice(0, 1)
    }
    wrap.appendChild(icon)

    const body = document.createElement('div')
    body.className = 'mk-body'
    const head = document.createElement('div')
    head.className = 'mk-head'
    head.appendChild(badge(TYPE_LABEL[it.type] || it.type, 'type'))
    const nm = document.createElement('span')
    nm.className = 'mk-name'
    nm.textContent = it.displayName || it.name
    head.appendChild(nm)
    if (it.version) {
      const v = document.createElement('span')
      v.className = 'mk-ver'
      v.textContent = it.version
      head.appendChild(v)
    }
    if (it.curated) head.appendChild(badge('精选', 'good'))
    if (it.installed && !it.upgradable) head.appendChild(badge(`已装 ${it.installedVersion || ''}`.trim()))
    if (it.upgradable) head.appendChild(badge(`可升级 ${it.installedVersion} → ${it.version}`, 'up'))
    if (it.sha256) head.appendChild(badge('校验'))
    if (it.incompatible) head.appendChild(badge(it.incompatible, 'warn'))
    // 外部宿主的节点/扩展：装得上、配得了，但界面本体要对方的运行时
    if (it.needsRuntime) head.appendChild(badge('需外部运行时', 'warn'))
    body.appendChild(head)

    const desc = document.createElement('p')
    desc.className = 'mk-desc'
    desc.textContent = it.descriptionZh || it.description || ''
    body.appendChild(desc)

    const tagBits = []
    if (it.author) tagBits.push(`by ${it.author}`)
    // 索引里可能残留旧标签（带外部产品名），显示前统一滤掉 —— 界面上不该出现别人的名字
    for (const t of (it.tags || []).filter((x) => !/toonflow/i.test(String(x))).slice(0, 6)) tagBits.push(t)
    if (tagBits.length) {
      const tags = document.createElement('div')
      tags.className = 'mk-tags'
      for (const t of tagBits) {
        const s = document.createElement('span')
        s.className = 'mk-tag'
        s.textContent = t
        tags.appendChild(s)
      }
      body.appendChild(tags)
    }
    wrap.appendChild(body)

    const acts = document.createElement('div')
    acts.className = 'mk-actions'
    const detail = document.createElement('button')
    detail.type = 'button'
    detail.className = 'btn ghost mini'
    detail.textContent = '详情'
    detail.onclick = () => openDetail(it)
    acts.appendChild(detail)

    const fav = document.createElement('button')
    fav.type = 'button'
    fav.className = `btn ghost mini mk-fav${favs.has(it.id) ? ' on' : ''}`
    fav.textContent = favs.has(it.id) ? '★' : '☆'
    fav.title = favs.has(it.id) ? '取消收藏' : '收藏'
    fav.onclick = () => {
      if (favs.has(it.id)) favs.delete(it.id)
      else favs.add(it.id)
      writeFavs(favs)
      paint()
    }
    acts.appendChild(fav)

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn mini'
    btn.textContent = it.installed && !it.upgradable ? '重装' : (it.upgradable ? '升级' : '安装')
    if (it.needsRuntime) btn.title = '能装、能在插件页配置；画布/编辑器里的界面本体要外部运行时，装完暂时只当参数与说明'
    if (it.incompatible) {
      btn.disabled = true
      btn.textContent = '版本不够'
      btn.title = it.incompatible
    }
    btn.onclick = () => installOne(it, btn)
    acts.appendChild(btn)
    wrap.appendChild(acts)
    return wrap
  }

  async function installOne(it, btn) {
    const force = Boolean($('market-force')?.checked)
    const label = btn.textContent
    btn.disabled = true
    btn.textContent = '装…'
    try {
      const r = await api.marketInstall(it.id, { force })
      if (!r?.ok) throw new Error(r?.error || '装不上')
      toast(`装好了：${r.data?.displayName || r.data?.name || it.name} ${r.data?.version || ''}`)
    } catch (e) {
      toast(friendly(e), 'error')
    } finally {
      btn.disabled = false
      btn.textContent = label
      await render()
    }
  }

  async function upgradeAll() {
    const targets = state.items.filter((it) => it.upgradable)
    if (!targets.length) return toast('没有可升级的')
    if (askConfirm) {
      const ok = await askConfirm({
        title: `升级 ${targets.length} 个插件？`,
        desc: `${targets.map((t) => `${t.displayName || t.name} ${t.installedVersion} → ${t.version}`).join('\n')}\n\n升级走的是索引里的新地址，装之前会核对 sha256。`,
        okText: '全部升级',
      })
      if (!ok) return
    }
    state.busy = 'upgrade'
    paint()
    let okN = 0
    const bad = []
    for (const it of targets) {
      try {
        const r = await api.marketInstall(it.id, { force: true })
        if (r?.ok) okN += 1
        else bad.push(`${it.displayName || it.name}：${r?.error || '失败'}`)
      } catch (e) {
        bad.push(`${it.displayName || it.name}：${friendly(e)}`)
      }
    }
    state.busy = ''
    toast(bad.length ? `升级完成 ${okN} 个，失败 ${bad.length} 个：${bad.slice(0, 2).join('；')}` : `升级完成 ${okN} 个`, bad.length ? 'error' : 'ok')
    await render()
  }

  // ---------- 详情 ----------

  function openDetail(it) {
    const old = $('mk-detail-mask')
    if (old) old.remove()
    const mask = document.createElement('div')
    mask.id = 'mk-detail-mask'
    mask.className = 'mk-detail-mask'
    mask.onclick = (e) => { if (e.target === mask) mask.remove() }

    const box = document.createElement('div')
    box.className = 'mk-detail'

    const head = document.createElement('div')
    head.className = 'mk-detail-head'
    const title = document.createElement('div')
    title.className = 'mk-detail-title'
    title.textContent = `${it.displayName || it.name} ${it.version ? `· ${it.version}` : ''}`
    head.appendChild(title)
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'btn ghost mini'
    close.textContent = '关闭'
    close.onclick = () => mask.remove()
    head.appendChild(close)
    box.appendChild(head)

    const meta = document.createElement('div')
    meta.className = 'mk-detail-meta'
    const bits = [
      TYPE_LABEL[it.type] || it.type,
      it.author ? `by ${it.author}` : '',
      it.installed ? `已装 ${it.installedVersion || ''}` : '',
      it.curated ? '精选' : '',
    ].filter(Boolean)
    meta.textContent = bits.join(' · ')
    box.appendChild(meta)

    const desc = document.createElement('p')
    desc.className = 'mk-detail-desc'
    desc.textContent = it.descriptionZh || it.description || '（作者没写说明）'
    box.appendChild(desc)

    if (Array.isArray(it.screenshots) && it.screenshots.length) {
      const shots = document.createElement('div')
      shots.className = 'mk-detail-shots'
      for (const src of it.screenshots) {
        const img = document.createElement('img')
        img.src = src
        img.loading = 'lazy'
        img.alt = ''
        shots.appendChild(img)
      }
      box.appendChild(shots)
    }

    const table = document.createElement('dl')
    table.className = 'mk-detail-facts'
    const fact = (k, v) => {
      if (!v) return
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = v
      table.append(dt, dd)
    }
    fact('来源', it.sourceUrl ? it.sourceUrl.replace(/^https?:\/\//, '') : (it.source || ''))
    // 旧索引里可能带着外部产品的主页地址，显示前滤掉，别把人家名字露出来
    fact('主页', /toonflow/i.test(String(it.homepage || '')) ? '' : (it.homepage || ''))
    fact('要求版本', it.minApp ? `${it.minApp} 或更新` : '')
    fact('sha256', it.sha256 ? `${it.sha256.slice(0, 32)}…` : '索引没给哈希（装的时候无法核对内容）')
    fact('更新时间', it.updatedAt || '')
    box.appendChild(table)

    if (it.tags?.length) {
      const tags = document.createElement('div')
      tags.className = 'mk-tags'
      for (const t of it.tags) {
        const s = document.createElement('span')
        s.className = 'mk-tag'
        s.textContent = t
        tags.appendChild(s)
      }
      box.appendChild(tags)
    }

    const foot = document.createElement('div')
    foot.className = 'mk-detail-foot'
    const home = /toonflow/i.test(String(it.homepage || '')) ? '' : String(it.homepage || '')
    if (home) {
      const link = document.createElement('a')
      link.className = 'btn ghost mini'
      link.href = home
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = '打开主页'
      foot.appendChild(link)
    }
    const install = document.createElement('button')
    install.type = 'button'
    install.className = 'btn mini'
    install.textContent = it.installed && !it.upgradable ? '重装' : (it.upgradable ? '升级' : '安装')
    if (it.needsRuntime) install.title = '能装、能在插件页配置；画布/编辑器里的界面本体要外部运行时，装完暂时只当参数与说明'
    if (it.incompatible) {
      install.disabled = true
      install.textContent = '版本不够'
      install.title = it.incompatible
    }
    install.onclick = async () => {
      install.disabled = true
      install.textContent = '装…'
      try {
        const force = Boolean($('market-force')?.checked)
        const r = await api.marketInstall(it.id, { force })
        if (!r?.ok) throw new Error(r?.error || '装不上')
        toast(`装好了：${r.data?.displayName || r.data?.name || it.name}`)
        mask.remove()
        await render()
      } catch (e) {
        toast(friendly(e), 'error')
        install.disabled = false
        install.textContent = '重试'
      }
    }
    foot.appendChild(install)
    box.appendChild(foot)

    mask.appendChild(box)
    document.body.appendChild(mask)
    close.focus()
  }

  // ---------- 绑定 ----------

  function bind() {
    if (bound) return
    bound = true
    ensureTabs()
    ensureSources()
    const search = $('market-search')
    if (search) {
      search.oninput = () => { state.q = search.value; paint() }
      if (state.q) search.value = state.q
    }
    const refresh = $('btn-market-refresh')
    if (refresh) refresh.onclick = () => render().catch(() => {})
    const reset = $('btn-market-reset')
    if (reset) {
      reset.onclick = async () => {
        if (!askConfirm) return
        const ok = await askConfirm({
          title: '恢复内置索引',
          desc: '会删掉你换过的那份 market.json，回到内置的空索引。订阅源和已装插件都不受影响。',
          okText: '恢复',
        })
        if (!ok) return
        try {
          await api.marketReset()
          await render()
          toast('已回到内置索引')
        } catch (e) {
          toast(friendly(e), 'error')
        }
      }
    }
    const pull = $('btn-market-pull')
    if (pull) {
      pull.onclick = async () => {
        const url = ($('market-index-url')?.value || '').trim()
        if (!url) return toast('先填一个索引地址', 'error')
        try {
          const r = await api.marketSetIndex({ url })
          if (!r?.ok) throw new Error(r?.error || '拉不下来')
          await render()
          toast('索引换好了')
        } catch (e) {
          toast(friendly(e), 'error')
        }
      }
    }
    const paste = $('btn-market-paste')
    if (paste) {
      paste.onclick = async () => {
        const r = await api.marketSetIndex({}).catch(() => null)
        // 粘贴走 askText？两个模式的 askText 签名不一样，这里统一用浏览器 prompt 会破坏观感，
        // 所以只提示走文件：真正的粘贴入口由各自的设置页保留（它们是同一套 IPC）。
        if (!r) toast('这个模式里请用「索引地址」拉取，或到短剧模式设置里粘贴 JSON', 'error')
      }
    }
  }

  return { render, bind, get state() { return state } }
}
