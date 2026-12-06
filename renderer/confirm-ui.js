/**
 * 独立的「做不做」确认框。
 *
 * 为什么不直接用 window.confirm：Electron 里它是原生模态 —— 白底、带 file:// 源、
 * 挡住整个窗口、样式不可控，跟这套界面完全不搭。主窗口有 #modal-ask 那套弹层，
 * 但画布 / 白模预演台 / 工作台是各自独立的小窗口，有的连 style.css 都不引，
 * 所以这里自带全部样式，只依赖 DOM，不依赖任何页面里的类名。
 *
 * 返回 Promise<boolean>：确定 → true，取消 / 点遮罩 / Esc → false。
 */
const STYLE_ID = 'mju-confirm-style'

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return
  const st = document.createElement('style')
  st.id = STYLE_ID
  st.textContent = `
  .mju-cf-layer{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;
    background:rgba(24,20,16,.34);backdrop-filter:blur(2px);animation:mju-cf-in .12s ease}
  .mju-cf{width:min(460px,calc(100vw - 40px));box-sizing:border-box;padding:20px 22px 16px;
    border:1px solid #E3DACB;border-radius:14px;background:#FFFDF8;color:#2B2620;
    box-shadow:0 18px 50px rgba(0,0,0,.22);font:13px/1.7 "Microsoft YaHei",system-ui,sans-serif}
  .mju-cf h2{margin:0 0 8px;font-size:15px;font-weight:600;color:#1F1B16}
  .mju-cf p{margin:0 0 16px;font-size:12.5px;color:#6B6257;white-space:pre-wrap}
  .mju-cf .acts{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
  .mju-cf button{font:inherit;font-size:12.5px;padding:6px 14px;border-radius:999px;cursor:pointer;
    border:1px solid #E3DACB;background:#F6F1E7;color:#4A4239}
  .mju-cf button.ghost:hover{background:#EFE8DB}
  .mju-cf button.go{border-color:#3B6353;background:#3B6353;color:#FFFDF8}
  .mju-cf button.go:hover{background:#33574A}
  .mju-cf button.go.danger{border-color:#BF5A4F;background:#BF5A4F}
  .mju-cf button.go.danger:hover{background:#A94A40}
  @keyframes mju-cf-in{from{opacity:0}to{opacity:1}}
  @media (prefers-color-scheme: dark){
    .mju-cf{background:#1E1C19;color:#D8D2C8;border-color:#3A352E}
    .mju-cf h2{color:#EFE9DF}
    .mju-cf p{color:#A79E92}
    .mju-cf button.ghost{background:#2A2723;border-color:#3A352E;color:#C9C1B5}
    .mju-cf button.ghost:hover{background:#332F2A}
  }`
  document.head.appendChild(st)
}

export function askConfirmUi({ title = '确认', body = '', okText = '确定', cancelText = '算了', danger = false } = {}) {
  return new Promise((resolve) => {
    ensureStyle()
    const layer = document.createElement('div')
    layer.className = 'mju-cf-layer'
    const box = document.createElement('div')
    box.className = 'mju-cf'
    box.innerHTML = `<h2></h2><p></p><div class="acts"><button class="ghost"></button><button class="go"></button></div>`
    box.querySelector('h2').textContent = title
    const p = box.querySelector('p')
    p.textContent = body || ''
    if (!body) p.style.display = 'none'
    const acts = box.querySelector('.acts')
    const cancel = box.querySelector('button.ghost')
    const ok = box.querySelector('button.go')
    cancel.textContent = cancelText
    ok.textContent = okText
    ok.classList.toggle('danger', Boolean(danger))
    acts.appendChild(cancel)
    acts.appendChild(ok)
    layer.appendChild(box)
    document.body.appendChild(layer)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      document.removeEventListener('keydown', onKey, true)
      layer.remove()
      resolve(v)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); finish(false) }
      else if (e.key === 'Enter') { e.stopPropagation(); finish(true) }
    }
    document.addEventListener('keydown', onKey, true)
    cancel.onclick = () => finish(false)
    ok.onclick = () => finish(true)
    layer.onclick = (e) => { if (e.target === layer) finish(false) }
    setTimeout(() => ok.focus(), 30)
  })
}

export default askConfirmUi