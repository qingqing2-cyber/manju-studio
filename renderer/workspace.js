/**
 * 内置工作区页面。
 *
 * 只做两件事：把当前项目的本地数据摆出来、把本地编辑写回去。
 * 不调出图/出视频/配音/成片，不连外部应用，不启外部程序，
 * 不联网、不启模型、不动余额。所有按钮都走已有的 preload 本地 IPC。
 *
 * 输出一律走 plain.js 讲成人话 —— 用户原话：「输出的文字不是大白话，都看不懂」。
 */

import {
  plainCanvas,
  plainWorkflow,
  plainMethods,
  plainDescribe,
  plainEngine,
  plainTimeline,
} from '../core/workspaces/plain.js'

const api = window.manju
const $ = (sel) => document.querySelector(sel)
const params = new URLSearchParams(location.search)

const state = {
  kind: params.get('kind') === 'concat' ? 'concat' : 'toonflow',
  project: params.get('project') || '',
  chapter: params.get('chapter') || '',
}
const isConcat = state.kind === 'concat'

const OFFLINE_LINE = '本次只读 / 只写本地数据；没有调用出图、出视频、配音、成片，也没有联网、启模型或启动外部程序。'

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function clip(text, max = 400000) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}\n…（后面还有 ${s.length - max} 字，已截断）` : s
}

function unwrap(res) {
  if (res && res.ok === false) {
    const e = new Error(res.error || res.message || '调用失败')
    if (res.code) e.code = res.code
    throw e
  }
  const data = res && Object.prototype.hasOwnProperty.call(res, 'data') ? res.data : res
  if (data && data.ok === false) {
    const e = new Error(data.error || data.message || '本地能力返回失败')
    if (data.code) e.code = data.code
    throw e
  }
  return data
}

function setBusy(busy) {
  for (const b of document.querySelectorAll('#ws-actions .btn')) b.disabled = busy
  document.body.style.cursor = busy ? 'progress' : ''
}

function show(title, value, ok = true) {
  const box = $('#ws-output')
  if (!box) return
  const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  box.innerHTML = `<div class="${ok ? 'ws-ok' : 'ws-bad'}">${esc(title)}</div>\n` +
    `<div>${esc(clip(body))}</div>\n` +
    `<div class="ws-empty">${esc(OFFLINE_LINE)}</div>`
}

function showRaw(title, value) {
  show(title, value, true)
}

async function run(label, fn) {
  setBusy(true)
  show(`${label}…`, '正在读取本地数据，不联网。')
  try {
    const data = await fn()
    if (isConcat && label === '读取这一章的剪辑决定书') {
      const edl = unwrap(data)
      const area = $('#ws-edl')
      if (area) area.value = edl ? JSON.stringify(edl, null, 2) : ''
      show('读取完成', edl ?? '这一章还没有剪辑决定书。点「保存剪辑决定书」会新建一份。')
      return
    }
    if (isConcat && label === '看剪辑引擎能不能用') {
      show('剪辑引擎状态', plainEngine(unwrap(data) || {}), true)
      return
    }
    const data2 = unwrap(data)
    if (isConcat && label === '保存剪辑决定书') {
      show('保存完成', data2 ? '已经写进这个项目，下次剪时会按它来。' : '已写入本地项目。')
      return
    }
    showRaw(`${label} 完成`, plainOf(label, data2))
  } catch (e) {
    show(`${label} 没成`, String(e?.message || e), false)
  } finally {
    setBusy(false)
  }
}

/** 按动作挑对应的人话渲染；认不出的就退成一句简短说明，绝不直接吐 JSON。 */
function plainOf(label, data) {
  const d = data && typeof data === 'object' ? data : {}
  if (d.capability === 'canvas' || label.includes('画布')) return plainCanvas(d)
  if (d.capability === 'workflow' || label.includes('体检') || label.includes('工作流')) return plainWorkflow(d)
  if (Array.isArray(d.methods) || label.includes('方法论')) return plainMethods(d)
  if (Array.isArray(d.capabilities)) return plainDescribe(d)
  if (label.includes('能剪') || (d.count !== undefined && Array.isArray(d.shots))) return plainTimeline(d)
  if (d.path !== undefined && (d.bundled !== undefined || d.hint !== undefined)) return plainEngine(d)
  if (typeof data === 'string' && data.trim()) return data
  if (d.content) return String(d.content).slice(0, 30000)
  return '完成了，但这条没有可读的结论。'
}

function addButton(label, fn, disabled = false) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'btn ghost'
  b.textContent = label
  b.disabled = disabled
  b.onclick = () => run(label, fn)
  $('#ws-actions').appendChild(b)
  return b
}

function metaChip(text, cls = '') {
  const span = document.createElement('span')
  span.className = `ws-chip ${cls}`.trim()
  span.textContent = text
  $('#ws-meta').appendChild(span)
}

function initHeader() {
  const title = isConcat ? '剪辑决定书工作区' : '章节结构工作区'
  document.title = `${title} · 许愿台`
  $('#ws-title').textContent = title
  $('#ws-sub').textContent = isConcat
    ? '看剪辑引擎、看这一章有哪些镜能剪、读和存剪辑决定书。要让 AI 动手剪，回主界面找剪辑师；这里不下载额外程序，也不启动外部程序。'
    : '在软件内看这一章的结构、体检结构、翻方法论；不需要外部 Token，也不连接外部应用。'
  metaChip('软件内新窗口', 'ok')
  metaChip('不联网')
  metaChip('不启模型')
  metaChip('零余额')
  if (state.project) metaChip(`项目 ${state.project}`)
  if (state.chapter) metaChip(`章节 ${state.chapter}`)
  if (!state.project) metaChip('没有项目：先回主界面打开一个项目', 'bad')
}

function initToonflow() {
  const hasProject = Boolean(state.project)
  addButton('这一章整体什么样', () => api.toonflow(state.project, { action: 'readCanvas', limit: 200 }), !hasProject)
  addButton('体检这一章结构', () => api.toonflow(state.project, { action: 'runWorkflow', workflowId: 'canvas-audit' }), !hasProject)
  addButton('看看有哪些方法论', () => api.toonflow(state.project, { action: 'listMethods' }))
  addButton('读画布那篇方法', () => api.toonflow(state.project, { action: 'readMethod', path: 'canvas/SKILL.md' }))
  addButton('这个工作区能干什么', () => api.toonflow(state.project, { action: 'describe' }))
  if (!hasProject) show('提示', '没有项目也能翻方法论和看能力；看结构、体检结构要先回主界面打开项目。', false)
}

/**
 * 剪辑决定书工作区 = 剪辑决定书的**查看器 + 编辑器**，不是第二个剪辑 Agent。
 *
 * 用户 2026-11-15 的判断：这里原来那个「用一句话让本地排一版」的按钮，
 * 和主界面剪辑师 Agent 功能重合，而且是残废版（不分镜、不看画面、不审片、不能出片）。
 * 两个按钮干同一件事、能力差一大截，界面还并列摆着，只会让人困惑。
 *
 * 所以这里只留「看 / 改」：看这一章有哪些镜能剪、读决定书、存决定书。
 * 要 AI 动手剪，回主界面找剪辑师。
 *
 * 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
 * 原来这里的「看剪辑引擎能不能用」按钮查的是 Concat 引擎（core/concat/engine.js），
 * 那条路连同 engine.js 一起删掉了，按钮和 api.concatStatus 也跟着删 —— 别再加回来。
 */
function initConcat() {
  const canRead = Boolean(state.project && state.chapter)
  addButton('这一章有哪些镜能剪', () => api.editTimeline(state.project, state.chapter), !canRead)
  addButton('读取这一章的剪辑决定书', () => api.readEdl(state.project, state.chapter), !canRead)
  addButton('保存剪辑决定书', async () => {
    const area = $('#ws-edl')
    let edl
    try {
      edl = JSON.parse(area?.value || 'null')
    } catch (e) {
      throw new Error(`这份剪辑决定书不是合法 JSON：${e?.message || e}`)
    }
    if (!edl || typeof edl !== 'object') throw new Error('还是空的：先点「读取这一章的剪辑决定书」，或写一份进去。')
    return api.writeEdl(state.project, state.chapter, edl)
  }, !canRead)

  const slot = $('#ws-editor-slot')
  slot.innerHTML = `
    <div class="ws-editor ws-pointer">
      <p style="margin:0 0 6px"><strong>要让 AI 动手剪，回主界面找剪辑师。</strong></p>
      <p style="margin:0">
        剪辑师会自己看画面、读 BGM 节拍、判哪镜有硬伤、算时长，再写决定书、算一遍、真剪、剪完自己审一遍。
        这里是给剪辑师剪完之后用的：查看它写的决定书、微调两处、再存回去。
        两边看的是同一份决定书，改哪边都算数。
      </p>
    </div>
    <div class="ws-editor">
      <label for="ws-edl">这一章的剪辑决定书（技术细节，一般不用手改）</label>
      <textarea id="ws-edl" spellcheck="false" placeholder="点「读取这一章的剪辑决定书」载入；也可以直接把上一版粘进来再保存。"></textarea>
    </div>`
  if (!canRead) show('提示', '读 / 存剪辑决定书需要项目和章节；先回主界面打开项目、选好章节再启动这个工作区。', false)
}

function initTheme() {
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  const apply = () => { document.documentElement.dataset.theme = mq.matches ? 'dark' : 'light' }
  apply()
  if (mq.addEventListener) mq.addEventListener('change', apply)
}

function init() {
  initTheme()
  initHeader()
  if (!api) {
    show('启动失败', 'preload 没有加载；关掉这个窗口，回到主界面重新启动工作区。', false)
    return
  }
  if (isConcat) initConcat()
  else initToonflow()
  const close = $('#btn-close-workspace')
  if (close) close.onclick = () => window.close()
}

// 同步启动：跑完就算起来了；抛错就不标记，让 error-guard 把说明卡放出来。
init()
window.__markBooted?.()
