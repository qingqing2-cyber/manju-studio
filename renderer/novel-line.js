/**
 * 文本模型线的前端：四个按钮 + 一块结果面板。
 *
 * 为什么和 Agent 那条线分开：Agent 能自己翻文件、自己决定下一步，但每轮都要带
 * 工具表、带历史、带记忆，一轮几十秒。书架上真正高频的四件事 —— 压简报、照章纲
 * 写、查矛盾、按意见改 —— 一次调用就够，不需要循环，所以单独一条路。
 *
 * 约定：
 *   · 这里不读 state、不碰 project，一切从 host 回调拿（和 novel-writing.js 同一套写法）；
 *   · 提示词全在主进程拼（core/novel-line.js），这里只发 action 名和几个参数；
 *   · 面板自己建 DOM，不往 novel-mode.html 里塞一堆只有这条线用的节点。
 */
const api = window.manju

function $(sel) {
  return document.querySelector(sel)
}

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

function unwrap(res) {
  if (!res || res.ok === false) {
    const e = new Error(res?.error || '操作失败')
    if (res?.code) e.code = res.code
    if (res?.detail) e.detail = res.detail
    throw e
  }
  return res.data
}

/**
 * @param {{
 *   getProjectId:()=>string,
 *   getChapter:()=>({id?:string,name?:string,text?:string}),
 *   toast:(m:string,k?:string)=>void,
 *   confirm:(o:{title:string,body?:string,okText?:string,danger?:boolean})=>Promise<boolean>,
 *   reloadChapter:()=>Promise<void>|void,
 *   refreshBook:()=>Promise<void>|void,
 * }} host
 */
export function bindTextLine(host) {
  const pid = () => host.getProjectId()
  const chapter = () => host.getChapter() || {}

  /** 上一次检查出来的问题清单。照意见改的时候直接用它，不用重新跑一次检查。 */
  let lastIssues = []
  let lastChapterId = ''
  let busy = false

  /* ---------------------------------------------------------- 结果面板 */

  const pop = el('div', 'line-pop')
  pop.hidden = true
  const head = el('div', 'line-pop-head')
  const title = el('div', 'line-pop-title', '')
  const close = el('button', 'line-pop-x', '×')
  close.type = 'button'
  close.title = '关掉'
  head.append(title, close)
  const body = el('div', 'line-pop-body')
  const foot = el('div', 'line-pop-foot')
  pop.append(head, body, foot)
  document.body.appendChild(pop)

  close.onclick = () => {
    pop.hidden = true
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.hidden) pop.hidden = true
  })

  function openPanel(t, nodes, actions = []) {
    title.textContent = t
    body.innerHTML = ''
    for (const n of nodes) body.appendChild(n)
    foot.innerHTML = ''
    for (const a of actions) {
      const b = el('button', `btn mini ${a.kind || 'ghost'}`, a.text)
      b.type = 'button'
      b.onclick = () => {
        if (a.keepOpen === false) pop.hidden = true
        a.run()
      }
      foot.appendChild(b)
    }
    pop.hidden = false
    body.scrollTop = 0
  }

  function para(text, cls = 'line-p') {
    return el('div', cls, text)
  }

  /* ---------------------------------------------------------- 忙碌态 */

  const busyEl = $('#line-busy')

  function setBusy(on, label = '') {
    busy = on
    for (const id of ['#btn-line-draft', '#btn-line-check', '#btn-line-refine', '#btn-line-brief']) {
      const b = $(id)
      if (b) b.disabled = on
    }
    if (busyEl) {
      busyEl.hidden = !on
      busyEl.textContent = on ? label : ''
    }
  }

  /* ---------------------------------------------------------- 五个动作 */

  async function runAction(action, opts, label) {
    if (!pid()) return host.toast('先选一本书', 'error')
    if (busy) return host.toast('上一个还在跑，等它回来', 'error')
    setBusy(true, label)
    try {
      const r = unwrap(await api.novelLineRun(pid(), action, opts))
      return r
    } finally {
      setBusy(false)
    }
  }

  /* ---- 立项简报 ---- */
  const briefBtn = $('#btn-line-brief')
  if (briefBtn) {
    briefBtn.onclick = async () => {
      try {
        const r = await runAction('brief', {}, '整理简报中…')
        const text = String(r?.text || '')
        const nodes = [para(text || '（模型没返回内容）', 'line-doc')]
        if (r?.file) nodes.push(para(`已存到：${r.file}`, 'line-hint'))
        openPanel('立项简报', nodes, [
          { text: '关掉', run: () => {}, keepOpen: false },
        ])
        if (r?.warning) host.toast(r.warning, 'error')
        else host.toast('简报出来了，看一遍再决定要不要用')
      } catch (e) {
        host.toast(e.message, 'error')
      }
    }
  }

  /* ---- 直写本章 ---- */
  const draftBtn = $('#btn-line-draft')
  if (draftBtn) {
    draftBtn.onclick = async () => {
      const ch = chapter()
      if (!ch.id) return host.toast('先选一章', 'error')
      const hasText = String(ch.text || '').trim().length > 0
      if (hasText) {
        const ok = await host.confirm({
          title: '这一章已经有正文了',
          body: '直写会整章覆盖掉现在的内容。要保留就先复制一份，或者取消。',
          okText: '覆盖',
          danger: true,
        })
        if (!ok) return
      }
      try {
        const r = await runAction('draft', { chapterId: ch.id, overwrite: hasText }, '写正文中…')
        await host.reloadChapter()
        await host.refreshBook()
        const s = r?.stats || {}
        host.toast(`写好 ${s.chars ?? 0} 字 · ${s.paragraphs ?? 0} 段`)
        if (r?.warning) host.toast(r.warning, 'error')
      } catch (e) {
        host.toast(e.message, 'error')
      }
    }
  }

  /* ---- 查矛盾 ---- */
  const checkBtn = $('#btn-line-check')
  if (checkBtn) {
    checkBtn.onclick = async () => {
      const ch = chapter()
      if (!ch.id) return host.toast('先选一章', 'error')
      if (!String(ch.text || '').trim()) return host.toast('这一章还没有正文，没什么可查的', 'error')
      try {
        const r = await runAction('check', { chapterId: ch.id }, '查矛盾中…')
        const issues = Array.isArray(r?.issues) ? r.issues : []
        lastIssues = issues
        lastChapterId = ch.id
        const nodes = []
        if (!issues.length) {
          nodes.push(para('没查出与已定设定、前文打架的地方。', 'line-p'))
        } else {
          const c = r?.counts || {}
          nodes.push(
            para(
              `共 ${issues.length} 处：P0 ${c.P0 || 0}｜P1 ${c.P1 || 0}｜P2 ${c.P2 || 0}`,
              'line-hint',
            ),
          )
          for (const it of issues) {
            const card = el('div', 'line-issue')
            const sev = String(it?.severity || 'P1').toUpperCase()
            const tag = el('span', `line-sev sev-${sev.toLowerCase()}`, sev)
            card.appendChild(tag)
            card.appendChild(el('span', 'line-dim', String(it?.dimension || '')))
            if (it?.quote) card.appendChild(el('div', 'line-quote', `「${it.quote}」`))
            if (it?.reason) card.appendChild(el('div', 'line-reason', String(it.reason)))
            if (it?.suggestion) card.appendChild(el('div', 'line-fix', `改法：${it.suggestion}`))
            nodes.push(card)
          }
        }
        const actions = [{ text: '关掉', run: () => {}, keepOpen: false }]
        if (issues.length) {
          actions.unshift({
            text: `按这 ${issues.length} 条改`,
            kind: '',
            run: () => refineWith(issues, ch.id),
          })
        }
        openPanel('查矛盾', nodes, actions)
        if (r?.warning) host.toast(r.warning, 'error')
      } catch (e) {
        host.toast(e.message, 'error')
      }
    }
  }

  /* ---- 照意见改 ---- */
  const refineBtn = $('#btn-line-refine')
  if (refineBtn) {
    refineBtn.onclick = async () => {
      const ch = chapter()
      if (!ch.id) return host.toast('先选一章', 'error')
      if (!String(ch.text || '').trim()) return host.toast('这一章还没有正文，先写再改', 'error')
      // 刚查过、而且查的还是这一章 → 直接问「用刚才那份清单吗」
      if (lastIssues.length && lastChapterId === ch.id) {
        const useIt = await host.confirm({
          title: `用刚才查出的 ${lastIssues.length} 条改？`,
          body: '选「换一份」会把面板让给你，自己写意见。',
          okText: '用这些改',
        })
        if (useIt) return refineWith(lastIssues, ch.id)
      }
      const text = await askReview()
      if (text == null) return
      if (!String(text).trim()) return host.toast('意见是空的，没法改', 'error')
      await refineWithReport(String(text), ch.id)
    }
  }

  async function refineWith(issues, chapterId) {
    try {
      const r = await runAction('refine', { chapterId, issues }, '按清单改…')
      await host.reloadChapter()
      await host.refreshBook()
      pop.hidden = true
      host.toast(`改完了 ${r?.stats?.chars ?? 0} 字，看一遍再存`)
    } catch (e) {
      host.toast(e.message, 'error')
    }
  }

  async function refineWithReport(report, chapterId) {
    try {
      const r = await runAction('refine', { chapterId, report }, '按意见改…')
      await host.reloadChapter()
      await host.refreshBook()
      host.toast(`改完了 ${r?.stats?.chars ?? 0} 字，看一遍再存`)
    } catch (e) {
      host.toast(e.message, 'error')
    }
  }

  /**
   * 让用户写一段意见。
   *
   * 这里自己建一个小框而不是复用 novel-mode.js 的 askLongText：那条线在另一个
   * 模块里、没导出，为了一句输入把它的内部结构暴露出来不划算。样式跟着
   * .modal 那一套走，看起来是同一个东西。
   */
  function askReview() {
    return new Promise((resolve) => {
      const box = el('div', 'modal')
      const inner = el('div', 'modal-box')
      inner.appendChild(el('h2', '', '这一章要怎么改'))
      inner.appendChild(
        para('写清楚改哪儿、改成什么样。比如「第三段太顺了，让师父先拒绝一次」。', 'hint-sm'),
      )
      const ta = el('textarea', 'field-area')
      ta.style.minHeight = '180px'
      ta.style.marginTop = '10px'
      ta.placeholder = '例：把结尾的钩子改成她推门看见母亲坐在屋里'
      inner.appendChild(ta)
      const acts = el('div', 'modal-actions')
      const cancel = el('button', 'btn ghost', '算了')
      const ok = el('button', 'btn primary', '开始改')
      cancel.type = 'button'
      ok.type = 'button'
      acts.append(cancel, ok)
      inner.appendChild(acts)
      box.appendChild(inner)
      document.body.appendChild(box)
      box.classList.add('show')

      const done = (v) => {
        box.remove()
        resolve(v)
      }
      cancel.onclick = () => done(null)
      ok.onclick = () => done(ta.value)
      box.onclick = (e) => {
        if (e.target === box) done(null)
      }
      document.addEventListener(
        'keydown',
        function onKey(e) {
          if (e.key === 'Escape') {
            document.removeEventListener('keydown', onKey)
            done(null)
          }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            document.removeEventListener('keydown', onKey)
            done(ta.value)
          }
        },
        { once: false },
      )
      ta.focus()
    })
  }
}
