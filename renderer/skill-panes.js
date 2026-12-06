/**
 * Skill 页的「通用 / 专用」两栏。
 *
 * 短剧和小说各有一份设置页（app.js 与 novel-settings.js），但这一块两边一模一样，
 * 所以只写一次，两边都 import 它。参数是「这一侧能用的那几个助手」而不是 import，
 * 是因为两个页面的 toast / askText / 开关组件本来就是各自一份实现。
 *
 * 交互只有一件事：**拖**。把卡片拖到上面对应的标签上，它就换栏了。
 * 拖到「通用」= 两个模式都看得见；拖到「专用」= 只有当前这个模式看得见。
 *
 * 为什么还留一个「移入…」按钮：
 * 纯拖拽在触摸板/触屏上不总是好使，而且第一次用的人不会知道卡片能拖。
 * 按钮不是第二套逻辑 —— 它和 drop 走同一个 move()。
 */

const TAB_LABEL = { drama: '短剧专用', novel: '小说专用' }

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

// 有中文名就按中文排（中文在前、英文在后），没有就按原名。
// 中文排序用 zh 排序规则；不这样就变成按码位排，人看着是乱序。
const byName = (a, b) => {
  const key = (x) => String(x.zhName || x.name || x.dir || '')
  const cmp = key(a).localeCompare(key(b), 'zh-Hans', { sensitivity: 'base', numeric: true })
  if (cmp) return cmp
  return String(a.dir || '').localeCompare(String(b.dir || ''), 'en', { sensitivity: 'base', numeric: true })
}

/**
 * 渲染两栏。
 *
 * o.box       容器（设置页里的 #skill-list）
 * o.list      后端 skill:list 的结果，每项带 scope（common / drama / novel）
 * o.mode      'drama' | 'novel'
 * o.api       window.manju（要用 skillSetScope / skillRead / skillExport）
 * o.reload    改完之后重新拉一遍列表（各页面自己的 render 函数）
 * o.hooks     { toast, skillSwitch, askText, downloadText, showTools }
 */
export function renderSkillPanes(o) {
  const { box, list = [], mode, api, reload } = o
  const hooks = o.hooks || {}
  if (!box) return null
  box.innerHTML = ''

  // 删除模式：进入之后点卡片 = 选中（独立一套 Set，跟启用/停用的开关互不干扰）。
  // 选中状态不放进 s.enabled —— 那是「Agent 读不读得到」，选了不代表要停用。
  let delMode = false
  const picked = new Set()

  const mine = mode === 'novel' ? 'novel' : 'drama'
  const common = list.filter((s) => (s.scope || 'common') === 'common').sort(byName)
  const specific = list.filter((s) => (s.scope || 'common') !== 'common').sort(byName)

  if (!common.length && !specific.length) {
    box.appendChild(el('div', hooks.emptyClass || 'ls-empty', hooks.emptyText || '一个 Skill 都没有。'))
    return
  }

  // 上次停在哪一栏：同一台机器上多数时候是想看同一栏
  const storeKey = `manju.skillPane.${mine}`
  let active = 'common'
  try {
    const v = localStorage.getItem(storeKey)
    if (v === 'common' || v === 'specific') active = v
  } catch {}
  // 专用那栏空了就别停在空栏上
  if (!specific.length) active = 'common'
  if (!common.length) active = 'specific'

  const bar = el('div', 'skill-scope-bar')
  const panes = {}

  const mkTab = (key, label, count) => {
    const b = el('button', 'skill-scope-tab')
    b.type = 'button'
    b.dataset.scope = key
    b.appendChild(el('span', 'st-label', label))
    b.appendChild(el('b', 'st-count', String(count)))
    b.onclick = () => {
      active = key
      try { localStorage.setItem(storeKey, key) } catch {}
      paint()
    }
    // 拖到这里 = 换到这一栏
    b.addEventListener('dragover', (e) => {
      if (!dragPayload) return
      e.preventDefault()
      b.classList.add('drop-on')
    })
    b.addEventListener('dragleave', () => b.classList.remove('drop-on'))
    b.addEventListener('drop', (e) => {
      e.preventDefault()
      b.classList.remove('drop-on')
      const p = dragPayload || readDrag(e)
      dragPayload = null
      if (p) move(p.dir, key)
    })
    return b
  }

  bar.appendChild(mkTab('common', '通用', common.length))
  bar.appendChild(mkTab('specific', TAB_LABEL[mine], specific.length))
  bar.appendChild(
    el('span', 'skill-scope-hint', '把卡片拖到上面的标签上就能改栏：拖到「通用」= 两个模式都用'),
  )
  box.appendChild(bar)

  const paint = () => {
    for (const b of bar.querySelectorAll('.skill-scope-tab')) {
      b.classList.toggle('on', b.dataset.scope === active)
    }
    // 用 display 而不是 hidden：.skill-list 自带 display:flex，[hidden] 会被它盖掉
    for (const [k, pane] of Object.entries(panes)) pane.style.display = k === active ? '' : 'none'
  }

  const move = async (dir, target) => {
    const scope = target === 'common' ? 'common' : mine
    try {
      const r = await api.skillSetScope(dir, scope)
      if (!r?.ok) return hooks.toast?.(r?.error || '改归属失败', 'error')
      hooks.toast?.(target === 'common' ? '已设为通用，两个模式都能用' : `已设为${TAB_LABEL[mine]}，只在当前模式出现`)
      await reload?.()
    } catch (e) {
      hooks.toast?.(String(e?.message || e), 'error')
    }
  }

  const mkPane = (key, rows, emptyText) => {
    const pane = el('div', 'skill-list skill-pane')
    pane.dataset.pane = key
    panes[key] = pane
    if (!rows.length) {
      pane.appendChild(el('div', 'skill-scope-empty', emptyText))
      return pane
    }
    for (const s of rows) pane.appendChild(mkRow(s, key))
    return pane
  }

  const mkRow = (s, paneKey) => {
    const row = el('div', 'skill-row')
    const key = s.dir || s.name
    if (s.enabled === false) row.classList.add('is-off')
    row.draggable = true
    row.dataset.dir = key
    row.title = `${s.dir || s.name}${s.description ? ` — ${s.description}` : ''}`
    // 删除模式下：点一下 = 选中 / 取消选中。拖拽和开关在这时候都让位（见 setDeleteMode）。
    row.addEventListener('click', (e) => {
      if (!delMode) return
      if (e.target.closest('.sk-switch')) return
      e.preventDefault()
      if (picked.has(key)) {
        picked.delete(key)
        row.classList.remove('picked')
      } else {
        picked.add(key)
        row.classList.add('picked')
      }
      hooks.onPick?.(picked.size)
    })
    row.addEventListener('dragstart', (e) => {
      if (delMode) { e.preventDefault(); return }
      dragPayload = { dir: s.dir || s.name }
      row.classList.add('dragging')
      try {
        e.dataTransfer.setData('text/plain', String(s.dir || s.name))
        e.dataTransfer.effectAllowed = 'move'
      } catch {}
    })
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging')
      dragPayload = null
      for (const b of bar.querySelectorAll('.skill-scope-tab')) b.classList.remove('drop-on')
    })

    row.appendChild(el('span', 'sk-name', s.zhName || s.name || s.dir))
    // 中文名下面挂原名 —— 用户要对照文件、或者想按目录名搜的时候得看得见。
    // 没有中文表的时候不挂，不然每一行都是「名字 = 名字」。
    if (s.zhName) row.appendChild(el('span', 'sk-dir', s.dir || s.name))
    // 简介优先中文；英文原文塞进 title，鼠标停一下还在。
    const desc = el('span', 'sk-desc', s.zhDescription || s.description || '（没有描述）')
    if (s.zhDescription) desc.title = s.zhDescription
    row.appendChild(desc)
    row.appendChild(el('span', 'sk-meta', s.chars ? `${s.chars} 字` : ''))
    if (hooks.skillSwitch) row.appendChild(hooks.skillSwitch(s, mine, () => reload?.()))

    const tools = el('div', 'sk-tools')
    // 查看 / 导出 各自看有没有对应的助手：小说侧没有 downloadText 就不给它一个
    // 点了只弹「已导出」却什么都没发生的按钮。
    if (hooks.showTools !== false && api && hooks.askText) {
      const view = el('button', 'btn ghost mini', '查看')
      view.onclick = async () => {
        const rr = await api.skillRead(s.dir, mine).catch(() => null)
        const files = rr?.ok ? rr.data || [] : []
        const main = files.find((f) => f.path === 'SKILL.md') || files[0]
        if (!main) return hooks.toast?.('这个 Skill 没有可读的文本文件', 'warn')
        await hooks.askText?.({
          title: `Skill · ${s.name || s.dir}`,
          desc: `${main.path}（只读预览，改内容请直接改文件）`,
          value: String(main.content || '').slice(0, 8000),
        })
      }
      tools.appendChild(view)
    }
    if (hooks.showTools !== false && api && hooks.downloadText) {
      const exp = el('button', 'btn ghost mini', '导出')
      exp.onclick = async () => {
        const rr = await api.skillExport([s.dir], mine).catch(() => null)
        if (!rr?.ok) return hooks.toast?.(rr?.error || '导出失败', 'error')
        // 导出可能一个都没装进去（比如这个目录缺 SKILL.md）。以前不管结果都弹
        // 「已导出」，用户以为备份好了，换台机器导入才发现少了东西（R131）。
        let pack = null
        try { pack = JSON.parse(String(rr.data || '{}')) } catch { pack = null }
        const n = Array.isArray(pack?.skills) ? pack.skills.length : 0
        const why = String(pack?.skipped?.[0]?.reason || '')
        if (!n) return hooks.toast?.(why ? `没导出：${why}` : '没导出：这个 Skill 里没有可打包的文件', 'warn')
        hooks.downloadText?.(`${s.dir}.skills.json`, rr.data)
        hooks.toast?.(n > 1 ? `Skill 包已导出（${n} 个）` : 'Skill 包已导出')
      }
      tools.appendChild(exp)
    }
    // 按钮不是第二套逻辑：和拖拽走同一个 move()
    const mv = el('button', 'btn ghost mini sk-move')
    if (paneKey === 'common') {
      mv.textContent = `移入${TAB_LABEL[mine]}`
      mv.title = `只在${mine === 'novel' ? '小说' : '短剧'}模式出现`
    } else {
      mv.textContent = '移入通用'
      mv.title = '两个模式都出现'
    }
    mv.onclick = () => move(s.dir || s.name, paneKey === 'common' ? 'specific' : 'common')
    tools.appendChild(mv)
    row.appendChild(tools)
    return row
  }

  box.appendChild(mkPane('common', common, '通用栏里一个都没有 —— 把下面的卡片拖上来'))
  box.appendChild(mkPane('specific', specific, `${TAB_LABEL[mine]}栏里一个都没有 —— 把上面的卡片拖下来`))
  paint()

  // 给页面一个抓手：进出删除模式、读当前选中、清空。
  return {
    setDeleteMode(on) {
      delMode = Boolean(on)
      box.classList.toggle('skill-del-mode', delMode)
      picked.clear()
      for (const row of box.querySelectorAll('.skill-row')) {
        row.classList.remove('picked')
        row.draggable = !delMode
      }
      hooks.onPick?.(0)
    },
    getSelected: () => [...picked],
    isDeleteMode: () => delMode,
  }
}

/** 拖拽中的数据。放模块级而不是每行一份：dragstart 和 drop 在两个元素上。 */
let dragPayload = null

function readDrag(e) {
  try {
    const t = e.dataTransfer?.getData('text/plain')
    return t ? { dir: t } : null
  } catch {
    return null
  }
}