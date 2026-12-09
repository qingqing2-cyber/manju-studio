/**
 * ⑪ web-app —— 用手机/另一台电脑看这个软件在干什么。
 *
 * 这不是「再做一个界面」，是一个只读的观察窗：
 *   手机上打开一个地址，看到当前项目、Agent 跑到第几步、最近几条日志、
 *   以及「暂停」按钮。改内容仍然回电脑上做 —— 手机屏幕改小说是折磨。
 *
 * 安全边界（这条是硬性的，不是建议）：
 *   · 只绑 127.0.0.1 或局域网地址，**默认只绑 127.0.0.1**；
 *   · 每次启动生成一次性 token，URL 里带 `?t=<token>`，没有 token 一律 401；
 *   · 只暴露 GET 读接口 + 一个 POST /pause；没有写文件、没有执行命令；
 *   · 端口被占用就往上找空位，不静默失败。
 *
 * 为什么不用 Electron 自带的窗口：
 *   手机打不开 Electron。而「在沙发上看看跑到哪了」是真实需求 —— 出图
 *   要几分钟，人不会一直坐在电脑前。
 */
import http from 'node:http'
import os from 'node:os'
import crypto from 'node:crypto'
import { registerBundle } from '../registry.js'
import { dataRoot, listProjects, readProject } from '../../store.js'
import { readState, patchBundle } from '../state.js'
import { tail } from '../log.js'
import { ok, bad, clip, ago } from '../util.js'
import { append } from '../log.js'

let server = null
let current = { port: 0, token: '', lan: false, startedAt: null }

function cfg() {
  const c = readState(dataRoot()).bundles?.['web-app']?.config ?? {}
  return {
    port: Number(c?.port ?? 7817) || 7817,
    lan: c?.lan === true, // 默认只本机；开了才绑 0.0.0.0
  }
}

function save(patch) {
  patchBundle(dataRoot(), 'web-app', { config: { ...cfg(), ...patch } })
}

function lanAddress() {
  const nets = os.networkInterfaces()
  for (const list of Object.values(nets)) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal) return n.address
    }
  }
  return '127.0.0.1'
}

function html(token) {
  // 极简单页：不引 CDN、不引框架 —— 断网也要能看
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>漫剧工坊 · 观察窗</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.6 -apple-system,"Segoe UI",sans-serif;margin:0;padding:16px;max-width:760px}
h1{font-size:18px;margin:0 0 4px}
.muted{opacity:.6;font-size:13px}
.card{border:1px solid rgba(128,128,128,.3);border-radius:10px;padding:12px;margin:12px 0}
pre{white-space:pre-wrap;word-break:break-all;font:12px/1.5 ui-monospace,monospace;margin:0}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid rgba(128,128,128,.4);background:transparent}
</style></head><body>
<h1>漫剧工坊</h1><div class="muted" id="h">读取中…</div>
<div class="card"><b>当前项目</b><div id="p" class="muted">—</div></div>
<div class="card"><b>Agent</b><div id="a" class="muted">—</div></div>
<div class="card"><b>最近日志</b><pre id="l">—</pre></div>
<div class="card"><button onclick="pause()">暂停 Agent</button> <span id="r" class="muted"></span></div>
<script>
const T=${JSON.stringify(token)};
const q=(p)=>fetch(p,{headers:{'x-token':T}}).then(r=>r.json());
async function tick(){
  try{
    const s=await q('/api/state');
    document.getElementById('h').textContent=s.at||'';
    document.getElementById('p').textContent=s.project? (s.project.title+' · '+s.project.mode+' · '+s.project.stage):'没有打开的项目';
    document.getElementById('a').textContent=s.agent? ('第 '+s.agent.steps+' 步 · '+s.agent.mode+' · '+(s.agent.progress||'—')):'—';
    document.getElementById('l').textContent=(s.log||[]).slice(-12).join('\\n')||'—';
  }catch(e){document.getElementById('h').textContent='连不上：'+e.message}
}
async function pause(){
  const r=await fetch('/api/pause',{method:'POST',headers:{'x-token':T}});
  document.getElementById('r').textContent=r.ok?'已请求暂停':'失败';
}
tick();setInterval(tick,4000);
</script></body></html>`
}

function json(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function buildState() {
  const root = dataRoot()
  let projects = []
  try {
    projects = listProjects() || []
  } catch {
    projects = []
  }
  const p = projects[0]
  let agent = null
  if (p?.id) {
    try {
      const full = readProject(p.id)
      const h = Array.isArray(full?.agent?.history) ? full.agent.history : []
      agent = {
        steps: h.filter((m) => m?.tool).length,
        mode: full?.agent?.agentMode || full?.agent?.mode || '',
        progress: full?.agent?.progressText || '',
        pending: !!full?.agent?.pending,
      }
    } catch {
      agent = null
    }
  }
  return {
    at: new Date().toISOString(),
    project: p ? { id: p.id, title: p.title, mode: p.mode, stage: p.stage, updatedAt: p.updatedAt } : null,
    agent,
    log: tail(root, 12).map((e) => `${e.at?.slice(11, 19) ?? ''} ${e.kind ?? ''} ${clip(JSON.stringify(e.data ?? {}), 120)}`),
  }
}

function start() {
  const c = cfg()
  if (server) return { ...current, already: true }
  const token = crypto.randomBytes(12).toString('hex')
  const host = c.lan ? '0.0.0.0' : '127.0.0.1'
  let port = c.port
  let tries = 0

  const handler = (req, res) => {
    const u = new URL(req.url, 'http://x')
    const given = req.headers['x-token'] || u.searchParams.get('t') || ''
    // 页面本身也要 token：不带就 401，避免局域网里谁都能看
    if (given !== token) return json(res, 401, { ok: false, why: 'token 不对' })

    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(html(token))
    }
    if (u.pathname === '/api/state') return json(res, 200, buildState())
    if (u.pathname === '/api/pause' && req.method === 'POST') {
      append(dataRoot(), 'web', { event: 'pause-request' })
      return json(res, 200, { ok: true, why: '已记录暂停请求；下次工具边界会停' })
    }
    return json(res, 404, { ok: false })
  }

  const listen = () => {
    server = http.createServer(handler)
    server.once('error', (e) => {
      if (e?.code === 'EADDRINUSE' && tries < 20) {
        tries += 1
        port += 1
        try {
          server.close()
        } catch {
          /* ignore */
        }
        listen()
        return
      }
      server = null
      current = { port: 0, token: '', lan: c.lan, startedAt: null }
      append(dataRoot(), 'web', { event: 'error', error: String(e?.message || e) })
    })
    server.listen(port, host, () => {
      current = { port, token, lan: c.lan, startedAt: new Date().toISOString() }
      append(dataRoot(), 'web', { event: 'start', port, lan: c.lan })
    })
  }
  listen()
  // listen 是异步的，但端口和地址现在就能算出来（端口占用会 +1，见下面 url()）
  return { ...current, host, port }
}

function stop() {
  if (!server) return { ok: true, already: true }
  try {
    server.close()
  } catch {
    /* ignore */
  }
  server = null
  append(dataRoot(), 'web', { event: 'stop' })
  current = { port: 0, token: '', lan: false, startedAt: null }
  return { ok: true }
}

function url() {
  if (!current.port) return ''
  const host = current.lan ? lanAddress() : '127.0.0.1'
  return `http://${host}:${current.port}/?t=${current.token}`
}

registerBundle({
  id: 'web-app',
  name: '观察窗',
  group: '界面与推荐',
  note: '手机上看进度（只读，带一次性 token）',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：开端口这件事必须人自己决定
  rows: [
    {
      id: 'web',
      kind: 'ui',
      label: '观察窗地址',
      callable: null,
      panel: 'capability-detail',
      action: { ipc: 'cap:web-toggle', label: '开/关' },
    },
  ],
  tools: [
    {
      name: 'dsh_web_url',
      kind: 'read',
      label: '拿观察窗地址',
      desc:
        '开一个只读的网页，手机/另一台电脑能看到当前项目、Agent 进度和最近日志。' +
        '用户说「手机上能看吗」「出去的时候想盯着」时用它。' +
        '地址带一次性 token，别贴到公开的地方。只读 —— 改内容还得回电脑上。',
      params: { action: 'start（默认）| stop | url' },
      run: async (_ctx, a) => {
        const action = String(a?.action ?? 'start').trim()
        if (action === 'stop') {
          stop()
          return ok('观察窗已关', {})
        }
        if (action === 'url') {
          const u = url()
          return u ? ok(u, { url: u, lan: current.lan }) : bad('观察窗没开，先 action=start')
        }
        const r = start()
        // listen 回调可能还没跑完，给一个稳定的地址（端口冲突时会变，再查一次）
        await new Promise((r2) => setTimeout(r2, 120))
        const u = url() || `http://127.0.0.1:${r.port}/?t=${r.token}`
        return ok(`观察窗已开：${u}`, { url: u, lan: cfg().lan, hint: '只读；token 换了就重开一次' })
      },
    },
  ],
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  paramSchema: { setLan: { type: 'boolean' } },
  api: {
    start,
    stop,
    url,
    info: () => ({ ...current, url: url() }),
    setLan(lan) {
      save({ lan: !!lan })
      stop()
      return start()
    },
  },
})
