/**
 * 模型下拉：带搜索的自绘下拉 + 每通道的「模型管理」面板。
 *
 * 为什么不直接给 <select> 加搜索框：
 * 原生 select 的选项列表由操作系统绘制，页面里塞不进任何元素，
 * 所以只能自己画一个「按钮 + 浮层」。为了不牵动已有的一堆
 * `$('#cfg-llm-model-select').value` 读写，这里保留原生 select 当
 * **唯一数据源**，只是把它藏起来（display:none），浮层读它、写它。
 * 于是 fillModelSelect / collectSettingsPatch / patchCfg 全都不用改。
 *
 * 用法：HTML 里给 select 加 `data-mp`，启动时 mountModelPickers() 扫一遍。
 * 之后原生 select 被重新填充（innerHTML=''）时，MutationObserver 会重建浮层。
 */

/* ------------------------------------------------------------------ 依赖 */

let DEPS = null

/**
 * @param {object} deps
 * @param {object} deps.api            window.manju
 * @param {() => object} deps.getConfig 取 state.config
 * @param {(patch, what) => Promise} deps.patchCfg
 * @param {(kind, providerId) => Promise} deps.refreshModelList 复用设置页那个刷新
 * @param {(text, kind) => void} deps.toast
 * @param {(kind, providerId) => string[]} deps.mergeSources 现有清单（实时→手刷→内置）
 * @param {(providerId, id) => string} deps.labelOf 显示名
 * @param {(providerId, list) => string[]} deps.orderModels 排序
 */
export function initModelPicker(deps) {
  DEPS = deps
}

/* ------------------------------------------------------------ 纯函数部分 */

/** 按关键词筛模型：空格分词，全都要命中；大小写不敏感。 */
export function filterModels(list, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return list.slice()
  const words = q.split(/\s+/).filter(Boolean)
  return list.filter((m) => {
    const s = String(m).toLowerCase()
    return words.every((w) => s.includes(w))
  })
}

/**
 * 当前这家「勾了要显示」的模型集合。
 * 没写过 modelsPicked 就是「全都要」——老配置升级上来不会突然空掉。
 * @returns {string[]|null} null = 不过滤
 */
export function pickedOf(cfg, kind, providerId) {
  const arr = cfg?.[kind]?.providers?.[providerId]?.modelsPicked
  return Array.isArray(arr) ? arr : null
}

/** 用户自己加进来的模型 id（内置清单里没有的那些）。 */
export function extraOf(cfg, kind, providerId) {
  const arr = cfg?.[kind]?.providers?.[providerId]?.modelsExtra
  return Array.isArray(arr) ? arr : []
}

/* -------------------------------------------------------------- DOM 小件 */

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/** 把匹配到的片段套一层 <mark>，其余照原样。 */
function highlight(text, query) {
  const frag = document.createDocumentFragment()
  const q = String(query || '').trim().toLowerCase()
  if (!q) {
    frag.appendChild(document.createTextNode(text))
    return frag
  }
  const low = String(text).toLowerCase()
  const words = q.split(/\s+/).filter(Boolean)
  // 只标第一处命中，多词时取最早出现的那个，够用且不会把整行打花
  let at = -1
  let len = 0
  for (const w of words) {
    const i = low.indexOf(w)
    if (i >= 0 && (at < 0 || i < at)) {
      at = i
      len = w.length
    }
  }
  if (at < 0) {
    frag.appendChild(document.createTextNode(text))
    return frag
  }
  frag.appendChild(document.createTextNode(text.slice(0, at)))
  frag.appendChild(el('mark', 'mp-hit', text.slice(at, at + len)))
  frag.appendChild(document.createTextNode(text.slice(at + len)))
  return frag
}

/* ---------------------------------------------------------------- 单个下拉 */

const mounted = new WeakSet()

/** 一个 select 的浮层状态 */
function mountOne(sel) {
  if (mounted.has(sel)) return
  mounted.add(sel)

  const kind = sel.dataset.mpKind || guessKind(sel.id)
  const providerIdOf = () => sel.dataset.mpProvider || currentProvider(kind)

  const wrap = el('span', 'mp-wrap')
  sel.parentNode.insertBefore(wrap, sel)
  wrap.appendChild(sel)
  sel.classList.add('mp-native')
  sel.setAttribute('tabindex', '-1')

  const btn = el('button', 'mp-btn')
  btn.type = 'button'
  const btnText = el('span', 'mp-btn-text')
  const caret = el('span', 'mp-caret', '▾')
  btn.append(btnText, caret)

  const panel = el('div', 'mp-panel')
  panel.hidden = true
  const head = el('div', 'mp-phead')
  const search = el('input', 'mp-search')
  search.type = 'search'
  search.placeholder = '搜索模型…'
  search.autocomplete = 'off'
  search.spellcheck = false
  const countTip = el('span', 'mp-count')
  head.append(search, countTip)
  const listBox = el('div', 'mp-list')
  panel.append(head, listBox)
  wrap.append(btn, panel)

  let cursor = -1
  let view = [] // 当前面板里显示的 id 顺序

  function syncBtn() {
    const v = sel.value
    const label = v ? labelFor(v) : ''
    btnText.textContent = v ? (optionLabel(v) || v) : '（这家没列模型）'
    btnText.title = label && label !== v ? label : v
    btn.classList.toggle('mp-empty', !v)
    btn.disabled = Boolean(sel.disabled)
    wrap.classList.toggle('mp-off', Boolean(sel.disabled))
  }

  function allIds() {
    return [...sel.options].map((o) => o.value).filter(Boolean)
  }

  /**
   * 这个 id 在原生 select 里的显示文字。
   *
   * 为什么需要：两个页面填 option 的方式不一样 —— 短剧页只写 id，小说页写的是
   * 「DS4.1F · 路由组」这种带服务商的人话标签（llmModelLabel）。DEPS.labelOf
   * 只能给短剧页那种名字，小说页就会丢掉「· 路由组」这一段。
   * 所以：labelOf 给不出东西、或给出来的就是 id 本身时，退回用 option 自己的文字。
   */
  function optionLabel(id) {
    const o = [...sel.options].find((x) => x.value === id)
    return String(o?.textContent || '').trim()
  }
  function labelFor(id) {
    const l = DEPS.labelOf(providerIdOf(), id)
    if (l && l !== id) return l
    const t = optionLabel(id)
    return t && t !== id ? t : id
  }

  function paintList() {
    const q = search.value
    const ids = allIds()
    // 搜索要同时认 id 和界面上显示的那串（小说页的 option 文字带「· 路由组」，
    // 只按 id 筛的话搜「路由组」一个都出不来）。
    const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    view = words.length
      ? ids.filter((id) => {
          const hay = `${id} ${labelFor(id)}`.toLowerCase()
          return words.every((w) => hay.includes(w))
        })
      : ids.slice()
    listBox.innerHTML = ''
    if (!view.length) {
      listBox.appendChild(el('div', 'mp-none', q ? `没有匹配「${q}」的模型` : '这家没有可选模型清单'))
      countTip.textContent = ids.length ? `0 / ${ids.length}` : ''
      return
    }
    view.forEach((id, i) => {
      const row = el('div', 'mp-row')
      row.dataset.id = id
      if (id === sel.value) row.classList.add('mp-on')
      if (i === cursor) row.classList.add('mp-cursor')
      const label = labelFor(id)
      const name = el('span', 'mp-row-name')
      name.appendChild(highlight(label || id, q))
      row.appendChild(name)
      if (label && label !== id) row.appendChild(el('span', 'mp-row-id', id))
      row.onmousedown = (e) => {
        // mousedown 而不是 click：click 之前 input 会先 blur，面板可能已经关了
        e.preventDefault()
        pick(id)
      }
      listBox.appendChild(row)
    })
    countTip.textContent = q ? `${view.length} / ${ids.length}` : `${ids.length} 个`
    const on = listBox.querySelector('.mp-on')
    if (on) on.scrollIntoView({ block: 'nearest' })
  }

  function pick(id) {
    if (!id) return
    sel.value = id
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    syncBtn()
    close()
  }

  function open() {
    if (sel.disabled) return
    closeAllPanels(wrap)
    panel.hidden = false
    wrap.classList.add('mp-open')
    search.value = ''
    cursor = Math.max(0, allIds().indexOf(sel.value))
    paintList()
    search.focus()
  }

  function close() {
    panel.hidden = true
    wrap.classList.remove('mp-open')
  }

  btn.onclick = (e) => {
    e.stopPropagation()
    if (panel.hidden) open()
    else close()
  }

  search.oninput = () => {
    cursor = 0
    paintList()
  }

  search.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
      btn.focus()
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const id = view[cursor] ?? view[0]
      if (id) pick(id)
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!view.length) return
      cursor = (cursor + (e.key === 'ArrowDown' ? 1 : -1) + view.length) % view.length
      paintList()
      const row = listBox.querySelector('.mp-cursor')
      if (row) row.scrollIntoView({ block: 'nearest' })
    }
  }

  // 原生 select 被重新填充（fillModelSelect / 手写 option 循环）时重建列表
  const mo = new MutationObserver(() => {
    syncBtn()
    if (!panel.hidden) paintList()
  })
  mo.observe(sel, { childList: true, attributes: true, attributeFilter: ['disabled'] })

  // 程序里直接写 .value（如 modelSel.value = p.models[0]）也要反映到按钮上。
  // 实例级 defineProperty，不影响别的 select。
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
  if (desc?.get && desc?.set) {
    Object.defineProperty(sel, 'value', {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        return desc.get.call(sel)
      },
      set(v) {
        desc.set.call(sel, v)
        syncBtn()
      },
    })
  }

  sel._mpSync = syncBtn
  syncBtn()
}

/** 点了别处就收起所有面板 */
function closeAllPanels(except) {
  for (const wrap of document.querySelectorAll('.mp-wrap.mp-open')) {
    if (wrap === except) continue
    wrap.classList.remove('mp-open')
    const p = wrap.querySelector('.mp-panel')
    if (p) p.hidden = true
  }
}

let outsideBound = false
function bindOutside() {
  if (outsideBound) return
  outsideBound = true
  document.addEventListener(
    'mousedown',
    (e) => {
      const t = e.target
      if (t instanceof Element && t.closest('.mp-wrap')) return
      closeAllPanels(null)
    },
    true,
  )
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllPanels(null)
  })
}

/* ---------------------------------------------------------------- 通道推断 */

const KIND_BY_SELECT = {
  'cfg-llm-model-select': 'llm',
  'cfg-image-model': 'image',
  'cfg-video-model': 'video',
  'cfg-tts-model': 'tts',
  'cfg-edit-model': 'edit',
  'set-llm-model-select': 'llm',
}

function guessKind(id) {
  if (KIND_BY_SELECT[id]) return KIND_BY_SELECT[id]
  const m = /^cfg-(\w+)-model$/.exec(id || '')
  return m ? m[1] : 'llm'
}

function currentProvider(kind) {
  const c = DEPS?.getConfig?.() || {}
  return c?.[kind]?.active || ''
}

/* ------------------------------------------------------------------ 挂载 */

export function mountModelPickers() {
  if (!DEPS) return
  bindOutside()
  for (const sel of document.querySelectorAll('select[data-mp]')) mountOne(sel)
}

/** 所有已挂载的下拉重读一次原生 select（外部改了 options 之后调用）。 */
export function syncModelPickers() {
  for (const sel of document.querySelectorAll('select[data-mp]')) {
    if (sel._mpSync) sel._mpSync()
  }
}

/* ------------------------------------------------------------ 模型管理面板 */

/**
 * 一家供应商的模型管理：全部列出来，勾着的才进下拉。
 * 存两个字段（都在 providers[id] 里，loadConfig 不会动它们）：
 *   modelsPicked: string[]  勾选集合；没写过 = 全选
 *   modelsExtra:  string[]  用户手加的模型 id
 */
export async function openModelManager(kind, providerId) {
  if (!DEPS) return
  const cfg = DEPS.getConfig() || {}
  const p = cfg?.[kind]?.providers?.[providerId] || {}
  const title = p.label || providerId || '当前通道'

  const box = el('div', 'modal show mp-modal')
  const card = el('div', 'modal-box mp-manager')
  box.appendChild(card)

  const h = el('h2', null, `模型管理 · ${title}`)
  const desc = el(
    'p',
    'hint',
    '点卡片就是选中 / 取消。选中的才会出现在「模型」下拉里，没选中的留着不删，随时能再点回来。',
  )
  card.append(h, desc)

  const bar = el('div', 'mp-mbar')
  const btnFetch = el('button', 'btn ghost mini', '获取模型')
  const btnAdd = el('button', 'btn ghost mini', '添加模型')
  const btnAll = el('button', 'btn ghost mini', '全选')
  const btnNone = el('button', 'btn ghost mini', '全不选')
  const search = el('input', 'mp-msearch')
  search.type = 'search'
  search.placeholder = '搜索…'
  search.autocomplete = 'off'
  for (const b of [btnFetch, btnAdd, btnAll, btnNone]) b.type = 'button'
  bar.append(btnFetch, btnAdd, btnAll, btnNone, search)
  card.appendChild(bar)

  // 添加模型：内联输入行（Electron 渲染进程没有 window.prompt，点了会毫无反应）
  const addRow = el('div', 'mp-addrow')
  addRow.hidden = true
  const addInput = el('input', 'mp-addinput')
  addInput.type = 'text'
  addInput.placeholder = '模型 id，要和这家接口里的名字一字不差'
  addInput.autocomplete = 'off'
  addInput.spellcheck = false
  const addOk = el('button', 'btn primary mini', '加入')
  const addCancel = el('button', 'btn ghost mini', '取消')
  addOk.type = 'button'
  addCancel.type = 'button'
  addRow.append(addInput, addOk, addCancel)
  card.appendChild(addRow)

  const status = el('div', 'hint mp-mstatus')
  card.appendChild(status)

  const listBox = el('div', 'mp-mlist')
  card.appendChild(listBox)

  const actions = el('div', 'modal-actions')
  const btnCancel = el('button', 'btn ghost', '取消')
  const btnSave = el('button', 'btn primary', '保存')
  btnCancel.type = 'button'
  btnSave.type = 'button'
  actions.append(btnCancel, btnSave)
  card.appendChild(actions)

  // 内存里的编辑态
  let all = [] // 当前可选的完整清单
  let extra = extraOf(cfg, kind, providerId).slice()
  const pickedCfg = pickedOf(cfg, kind, providerId)
  let picked = new Set(pickedCfg || [])
  let allOn = !pickedCfg // 没写过 = 全选

  const isOn = (id) => (allOn ? true : picked.has(id))

  function rebuild() {
    const base = DEPS.mergeSources(kind, providerId)
    all = [...new Set([...base, ...extra, ...(allOn ? [] : picked), p.model].filter(Boolean))]
    all = DEPS.orderModels(providerId, all)
    paint()
  }

  function paint() {
    const q = search.value
    const shown = filterModels(all, q)
    listBox.innerHTML = ''
    if (!shown.length) {
      listBox.appendChild(el('div', 'mp-none', q ? '没有匹配的模型' : '这家没有可选模型，点「添加模型」自己加'))
      return
    }
    const custom = new Set(extra)
    const grid = el('div', 'mp-grid')
    for (const id of shown) {
      const on = isOn(id)
      const label = DEPS.labelOf(providerId, id) || id
      // 胶囊标签：照 magpie 的模型管理 —— 每个模型一个药丸，整块就是开关。
      // 选中 = 绿框 + 绿字 + ✓ 前缀；未选中 = 灰框灰字。✓ 是状态标识，不是方形复选框。
      const row = el('span', 'mp-card')
      row.dataset.id = id
      row.setAttribute('role', 'button')
      row.setAttribute('aria-pressed', on ? 'true' : 'false')
      row.tabIndex = 0
      if (on) row.appendChild(el('span', 'mp-card-mark', '✓'))
      const body = el('span', 'mp-card-body')
      const name = el('span', 'mp-card-name')
      name.appendChild(highlight(label, q))
      body.appendChild(name)
      // id 当小标签挂在药丸里，位置对应 magpie 的倍率/上下文小胶囊
      if (label !== id) body.appendChild(el('span', 'mp-card-id', id))
      row.appendChild(body)
      if (custom.has(id)) {
        const rm = el('button', 'mp-x', '✕')
        rm.type = 'button'
        rm.title = '彻底移除这个模型'
        rm.onclick = (e) => {
          e.preventDefault()
          e.stopPropagation()
          extra = extra.filter((m) => m !== id)
          picked.delete(id)
          rebuild()
        }
        row.appendChild(rm)
      }
      const toggle = () => {
        if (isOn(id)) {
          // 全选态下第一次取消要先把当前全量固化下来，
          // 否则「全选」是个开关，取消一个会把所有人一起关掉。
          if (allOn) {
            allOn = false
            picked = new Set(all.filter((m) => m !== id))
          } else {
            picked.delete(id)
          }
        } else {
          picked.add(id)
        }
        paint()
      }
      row.onclick = toggle
      row.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          toggle()
        }
      }
      grid.appendChild(row)
    }
    listBox.appendChild(grid)
  }

  search.oninput = () => paint()

  btnAll.onclick = () => {
    allOn = true
    picked = new Set(all)
    paint()
  }
  btnNone.onclick = () => {
    allOn = false
    picked = new Set()
    paint()
  }

  btnFetch.onclick = async () => {
    btnFetch.disabled = true
    status.textContent = '正在向这家要模型清单…'
    try {
      const r = await DEPS.api.fetchModels(kind, providerId)
      if (r?.ok && r.data?.ok !== false) {
        // IPC 返回 { ok, models, meta }；旧形状才带 ids。两种都认。
        const got = Array.isArray(r.data?.models)
          ? r.data.models
          : Array.isArray(r.data?.ids)
            ? r.data.ids
            : []
        status.textContent = got.length
          ? `拿到了 ${got.length} 个模型`
          : `这家没返回模型清单（${r.data?.reason || '可能没填 API Key'}）`
        await DEPS.refreshModelList(kind, providerId)
        rebuild()
        if (got.length) status.textContent = `拿到了 ${got.length} 个模型，共 ${all.length} 个可选`
      } else {
        status.textContent = `获取失败：${r?.error || r?.data?.reason || '未知原因'}（继续用现有清单）`
      }
    } catch (e) {
      status.textContent = `获取失败：${e?.message || e}`
    } finally {
      btnFetch.disabled = false
    }
  }

  function showAddRow(on) {
    addRow.hidden = !on
    if (on) {
      addInput.value = ''
      setTimeout(() => addInput.focus(), 0)
    }
  }

  function commitAdd() {
    const v = String(addInput.value || '').trim()
    if (!v) {
      addInput.focus()
      return
    }
    if (!all.includes(v)) extra = [...extra, v]
    allOn = false
    picked.add(v)
    showAddRow(false)
    rebuild()
    status.textContent = `已加入「${v}」，记得保存`
  }

  btnAdd.onclick = () => showAddRow(addRow.hidden)
  addOk.onclick = () => commitAdd()
  addCancel.onclick = () => showAddRow(false)
  addInput.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commitAdd()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      showAddRow(false)
    }
  }

  btnCancel.onclick = () => box.remove()
  box.onclick = (e) => {
    if (e.target === box) box.remove()
  }

  btnSave.onclick = async () => {
    const patch = {
      [kind]: {
        providers: {
          [providerId]: {
            modelsPicked: allOn ? all.slice() : all.filter((m) => picked.has(m)),
            modelsExtra: extra,
          },
        },
      },
    }
    const ok = await DEPS.patchCfg(patch, '模型清单')
    if (!ok) {
      status.textContent = '保存失败，看上面的提示'
      return
    }
    box.remove()
    DEPS.toast('模型清单已保存')
  }

  document.body.appendChild(box)
  rebuild()
  status.textContent = all.length ? `${all.length} 个模型` : ''
  // 打开时把输入焦点给搜索框：一进来就能打字筛
  setTimeout(() => search.focus(), 0)
}
