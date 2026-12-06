// 豆包桌面版「工作区画布」——账号池驱动层
// 目标：不写死端口、自动挑有额度的号、用完换号、自动确保画布就绪、
//       支持文生图 / 参考图出图（ref_images，含本地图先上传）、批量分镜出图。
//
// 关键事实（2026-11-25 实测）：
//  1. 豆包桌面版多开不稳定：同时开两个账号窗口，先开的能活、后开的约 20–30 秒被踢死
//     （2026-11-25 实测 _t_multi：q13 先起幸存、q2 后起 30s 掉）。安全做法仍是
//     「切号前先关掉当前那个」（stopOthers），别指望多开。
//  2. 窗口重开后 cookie 需要 restoreSession()，startAccount() 内部已做（含重试 + 探测）。
//  3. 画布 doc/get 只要 {req:{conversation_id}}，不需要任何签名；tool/exec 同 URL 换路径。
//  4. 画布内生成的图是 type:101（asset_key 含 rc_gen_image），上传素材是 type:1。
//  5. 画布可以纯 HTTP 建：POST doc/create 带 {req:{conversation_id}} 返回 200 并给出
//     canvas_workspace_id（2026-11-25 实测）。前提是这个会话本身允许建画布；
//     主对话会返回 11907「cannot be created in this conversation」，换一个普通会话即可。

import fs from 'node:fs';
import path from 'node:path';
import * as acct from './doubao-accounts.js';
import * as cv from './doubao-canvas.js';
import * as hostMod from './doubao-host.js';
import { APP_ROOT } from './store.js';
import { dataRoot } from './data-root.js';

// 用 APP_ROOT（= 本文件所在目录的上一级），不能用 process.cwd()：
// 打包成 exe 后 cwd 是快捷方式的工作目录，不是程序目录，相对路径会解析到用户目录去。
const CWD = APP_ROOT;

function root(p) {
  return path.isAbsolute(p) ? p : path.join(CWD, p);
}

function accountsFile() {
  // 与 doubao-accounts.js 用同一份（都在可写数据根下）
  return path.join(dataRoot(), 'doubao-accounts.json');
}

function readAccounts() {
  try {
    const raw = JSON.parse(fs.readFileSync(accountsFile(), 'utf8'));
    return Array.isArray(raw) ? raw : raw.accounts || [];
  } catch {
    return [];
  }
}

function writeAccounts(list) {
  const f = accountsFile();
  const cur = (() => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } })();
  const out = Array.isArray(cur) ? list : { ...cur, accounts: list };
  fs.writeFileSync(f, JSON.stringify(out, null, 2), 'utf8');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 账号挑选

/** 额度是否可用：remaining 为数字且 > 0；null/undefined 视为未知（可试） */
function quotaUsable(a) {
  if (a.exhaustUntil && Date.now() < a.exhaustUntil) return false;
  const rem = a.quota?.remaining;
  if (rem === null || rem === undefined) return true; // 未知，值得一试
  return Number(rem) > 0;
}

/** 列出账号池概览（含额度、登录、是否在用） */
export function poolView() {
  return readAccounts().map((a, i) => ({
    idx: i + 1,
    id: a.id,
    label: a.label || a.name || `q${i + 1}`,
    port: a.cdpPort,
    loggedIn: !!a.loggedIn,
    state: a.state,
    remaining: a.quota?.remaining ?? null,
    usable: quotaUsable(a) && !!a.loggedIn,
    exhaustUntil: a.exhaustUntil || 0,
  }));
}

/** 挑一个可用账号：有额度 → 已登录（优先）→ 未冷却；排除 exclude 里的 id */
export function pickBestAccount({ exclude = [] } = {}) {
  const ex = new Set(exclude);
  const list = readAccounts();
  const ranked = list
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => !ex.has(a.id))
    .filter(({ a }) => quotaUsable(a))
    // loggedIn 字段不可全信（cookie 失效时它照样是 true），所以不硬过滤，
    // 只把它当排序权重：先试标记为已登录的，全都不行再由 generateRotating 换号
    .sort((x, y) => {
      const lx = x.a.loggedIn ? 1 : 0;
      const ly = y.a.loggedIn ? 1 : 0;
      if (lx !== ly) return ly - lx;
      const rx = x.a.quota?.remaining;
      const ry = y.a.quota?.remaining;
      const nx = rx === null || rx === undefined ? -1 : Number(rx);
      const ny = ry === null || ry === undefined ? -1 : Number(ry);
      return ny - nx;
    });
  if (!ranked.length) return null;
  const { a, i } = ranked[0];
  return { id: a.id, label: a.label || `q${i + 1}`, port: a.cdpPort, remaining: a.quota?.remaining ?? null };
}

// ---------------------------------------------------------------- 实例/画布就绪

export async function portAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 关掉除 keepId 以外的所有豆包实例（单实例互踢，必须做） */
export async function stopOthers(keepId) {
  const list = readAccounts();
  for (const a of list) {
    if (a.id === keepId) continue;
    if (await portAlive(a.cdpPort)) {
      try { await acct.stopAccount(a.id); } catch { /* 关不掉不阻塞 */ }
    }
  }
}

/** 真实登录判定：页面上没有「登录」按钮 = 已登录（比 cdp 的 readLogin 可靠） */
export async function isLoggedIn(port) {
  const n = await acct.cdpEval(port, `(()=>[...document.querySelectorAll('*')].filter(e=>e.children.length===0&&(e.innerText||'').trim()==='登录').length)()`, 10000).catch(() => -1);
  return n === 0;
}

/**
 * 权威登录/可用性判据：直接用 doc/get 打一发。
 *   code 710012000「用户不合法」 → 这个号的 cookie 已失效（页面不显示「登录」按钮也会这样）
 *   code 11902 / 11907 / 0        → 号是好的（只是这个会话还没有画布 / 不允许建画布）
 *   Failed to fetch               → 页面还在 chrome:// 或没进聊天页，探不出，返回 unknown
 * 返回 { ok:boolean|null, code:number|string, msg:string }
 */
export async function probeAccount(port) {
  let txt;
  try {
    txt = await acct.cdpEval(port, `(async()=>{
      try {
        const r = await fetch(${JSON.stringify(
          'https://www.doubao.com/creativity/canvas_workspace/doc/get?version_code=20800&aid=582478&device_platform=web&doubao_device_platform=desktop&pc_version=2.37.16'
        )}, { method:'POST', headers:{'Content-Type':'application/json'}, credentials:'include',
              body: JSON.stringify({ req: { conversation_id: '1', canvas_workspace_id: '', need_idgen_session: false } }) });
        return await r.text();
      } catch (e) { return 'FETCH_ERR ' + (e && e.message || e) }
    })()`, 20000);
  } catch (e) {
    return { ok: null, code: 'EVAL', msg: String(e?.message || e).slice(0, 120) };
  }
  const s = String(txt || '');
  if (s.startsWith('FETCH_ERR')) return { ok: null, code: 'FETCH', msg: s.slice(0, 120) };
  try {
    const j = JSON.parse(s);
    const code = Number(j.code);
    if (code === 710012000) return { ok: false, code, msg: j.msg || '用户不合法' };
    if (code === 0 || code === 11902 || code === 11907) return { ok: true, code, msg: j.msg || '' };
    return { ok: null, code, msg: j.msg || '' };
  } catch {
    return { ok: null, code: 'BADJSON', msg: s.slice(0, 120) };
  }
}

/**
 * 账号是否真的能用：先 probeAccount（doc/get 的 code 是唯一权威判据），
 * 探不出来（页面还在 chrome:// / 没进聊天页 / target 刚崩）才退回「页面上没有登录按钮」。
 *
 * 2026-11-25: probe 返回 null（FETCH/EVAL/BADJSON）时不能直接当成「探不出、信页面」——
 * 之前 q8 明明可用却报 `fetch failed`，真因是窗口刚起、页面还没进聊天页就 probe 了。
 * 这里先 reload 聊天页 + 等 3s 再探一次，仍探不出才退回页面判据。
 */
async function usable(port, { retryReload = true } = {}) {
  let p = await probeAccount(port);
  if (p.ok === true) return { ok: true, how: 'probe', code: p.code };
  if (p.ok === false) return { ok: false, how: 'probe', code: p.code, msg: p.msg };
  if (retryReload) {
    try {
      await acct.reloadChatPage(port);
      await sleep(3000);
      p = await probeAccount(port);
      if (p.ok === true) return { ok: true, how: 'probe-after-reload', code: p.code };
      if (p.ok === false) return { ok: false, how: 'probe-after-reload', code: p.code, msg: p.msg };
    } catch { /* ignore */ }
  }
  const pageOk = await isLoggedIn(port);
  return { ok: pageOk, how: 'page', code: p.code, msg: p.msg };
}

/** 确保某个账号已启动且已登录，返回 { id, port } */
export async function ensureAccount({ id, allowRelogin = true } = {}) {
  let target = id;
  if (!target) {
    const best = pickBestAccount();
    if (!best) throw new Error('账号池里没有可用账号（需要有额度且已登录的号）');
    target = best.id;
  }
  const acc0 = acct.getAccount(target);
  if (!acc0) throw new Error(`找不到豆包账号：${target}`);
  const port = acc0.cdpPort;

  // 已在自己端口上跑着且真的能用 → 直接复用
  if (await portAlive(port)) {
    const u0 = await usable(port);
    if (u0.ok) {
      acct.updateAccount(target, { state: 'running', loggedIn: true });
      return { id: target, port, reused: true };
    }
  }

  await stopOthers(target);
  const pub = await acct.startAccount(target);
  let u = await usable(port);
  if (!u.ok && allowRelogin) {
    // startAccount 内部已重试过 restore + reload，这里再补一次
    try {
      await acct.restoreSession(target);
      await acct.reloadChatPage(port);
      await sleep(5000);
      u = await usable(port);
    } catch { /* ignore */ }
  }
  if (!u.ok) {
    acct.updateAccount(target, { loggedIn: false });
    const why = u.code === 710012000 ? '接口返回「用户不合法」（cookie 已失效）' : (u.msg || u.code || '页面未登录');
    throw new Error(`账号 ${target}（${acc0.label || target}）不可用：${why}。请在它的豆包窗口里重新登录一次。`);
  }
  acct.updateAccount(target, { state: 'running', loggedIn: true });
  try {
    const q = await acct.readQuota(port);
    if (q) acct.updateAccount(target, { quota: q });
  } catch { /* ignore */ }
  return { id: target, port, reused: false, pid: pub?.pid };
}

/** 在页面里按可见文本找一个叶子元素并真实点击，返回是否点到 */
async function clickText(port, text, { nth = 0, minWidth = 10 } = {}) {
  const pick = await acct.cdpEval(port, `(()=>{
    const t=${JSON.stringify(text)};
    const cands=[...document.querySelectorAll('*')].filter(e=>e.children.length===0 && (e.innerText||'').trim()===t && e.getBoundingClientRect().width>${minWidth});
    return JSON.stringify(cands.map(e=>{const r=e.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),w:Math.round(r.width),h:Math.round(r.height)}}));
  })()`, 10000).catch(() => '[]');
  const arr = JSON.parse(pick || '[]');
  const el = arr[nth];
  if (!el) return false;
  await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: el.x, y: el.y, button: 'left', clickCount: 1 });
  await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: el.x, y: el.y, button: 'left', clickCount: 1 });
  return true;
}

const curPath = (port) => acct.cdpEval(port, 'location.pathname', 8000).catch(() => '');
async function waitCanvasPath(port, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const p = String(await curPath(port) || '');
    if (/\/chat\/\d+/.test(p)) return p;
    await sleep(800);
  }
  return String(await curPath(port) || '');
}

// 端口 → 已确认的画布会话（避免每次都要靠 URL / UI 重新发现）
const canvasCache = new Map();

const DOC_URL = () =>
  'https://www.doubao.com/creativity/canvas_workspace/doc/get?version_code=20800&aid=582478&device_platform=web&doubao_device_platform=desktop&pc_version=2.37.16';
const CREATE_URL = () =>
  'https://www.doubao.com/creativity/canvas_workspace/doc/create?version_code=20800&aid=582478&device_platform=web&doubao_device_platform=desktop&pc_version=2.37.16';

async function httpJson(port, url, body) {
  const txt = await acct.cdpEval(port, `(async()=>{const r=await fetch(${JSON.stringify(url)},{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:${JSON.stringify(JSON.stringify(body))}});return r.status+'|'+await r.text()})()`, 45000);
  const s = String(txt || '');
  const i = s.indexOf('|');
  return { status: Number(s.slice(0, i)), text: s.slice(i + 1) };
}

/** 只用 conversation_id 查画布（不要求页面 URL 带 id） */
async function canvasFromConversation(port, conversationId) {
  const { status, text } = await httpJson(port, DOC_URL(), { req: { conversation_id: conversationId, canvas_workspace_id: '', need_idgen_session: false } });
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('doc/get 非 JSON: ' + String(text).slice(0, 160)); }
  if (j.code !== 0) throw new Error('doc/get 失败 code=' + j.code + ' ' + (j.msg || ''));
  const snap = j.data?.snapshot;
  if (!snap) throw new Error('doc/get 没有 snapshot');
  const workspaceId = snap.canvas_workspace_id || snap.doc?.canvas_workspace_id || '';
  if (!workspaceId) throw new Error('画布返回里没有 canvas_workspace_id');
  const docUrl = DOC_URL();
  return {
    execUrl: cv.execUrlFromDocUrl(docUrl),
    docUrl,
    conversationId,
    workspaceId,
    version: String(snap.version || ''),
    items: snap.doc?.items || {},
  };
}

/** 在当前账号里找一个会话 id：当前路径 → 侧栏「最近」第一条 → 新建对话 */
async function pickConversationId(port) {
  let p = String(await curPath(port) || '');
  let m = p.match(/\/chat\/(\d+)/);
  if (m) return m[1];
  // 侧栏「最近」列表里的第一个会话
  const j = await acct.cdpEval(port, `(()=>{
    const c=[...document.querySelectorAll('*')].filter(e=>{
      const b=e.getBoundingClientRect();
      return e.children.length===0 && b.width>120 && b.left<340 && b.top>180 && b.top<640 && (e.innerText||'').trim().length>0;
    });
    return JSON.stringify(c.map(e=>{const b=e.getBoundingClientRect();return {t:(e.innerText||'').trim().slice(0,16),x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}}));
  })()`, 10000).catch(() => '[]');
  const arr = JSON.parse(j || '[]');
  if (arr.length) {
    const el = arr[0];
    await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: el.x, y: el.y, button: 'left', clickCount: 1 });
    await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: el.x, y: el.y, button: 'left', clickCount: 1 });
    p = String(await waitCanvasPath(port, 10000) || '');
    m = p.match(/\/chat\/(\d+)/);
    if (m) return m[1];
  }
  return '';
}

/** 用 HTTP 给某个会话创建画布（实测 200，返回 canvas_workspace_id） */
export async function createCanvasForConversation(port, conversationId) {
  const { status, text } = await httpJson(port, CREATE_URL(), { req: { conversation_id: conversationId } });
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('doc/create 非 JSON: ' + String(text).slice(0, 160)); }
  if (j.code !== 0) throw new Error(`doc/create 失败 code=${j.code} ${j.msg || ''}（status ${status}）`);
  return j.data?.snapshot?.canvas_workspace_id || '';
}

/** 确保画布就绪，返回 readCanvas 结果。依次尝试：
 *  ① 当前页已是画布会话（URL 带 /chat/<id>）
 *  ② 端口缓存 / 侧栏最近会话 → 直接 doc/get 查画布
 *  ③ 点侧栏历史里的「新画布」
 *  ④ HTTP doc/create 给现有会话建画布（新号没有历史画布时最可靠）
 */
export async function ensureCanvas(port, { retries = 2 } = {}) {
  // ① 页面已是画布会话
  let r = await cv.readCanvas(port).catch(() => null);
  if (r && r.conversationId && r.workspaceId) { canvasCache.set(port, r); return r; }

  // ② 端口缓存 / 现有会话直接查
  const cached = canvasCache.get(port);
  if (cached) {
    const rr = await canvasFromConversation(port, cached.conversationId).catch(() => null);
    if (rr) { canvasCache.set(port, rr); return rr; }
  }
  let cid = await pickConversationId(port);
  // 刚起来的窗口侧栏列表可能还没渲染，多试几轮
  for (let k = 0; k < 4 && !cid; k++) {
    await sleep(2500);
    cid = await pickConversationId(port);
  }
  // ⑤ 没有任何历史会话 → 点「新对话」，发一句占位消息建立会话，再读 URL
  if (!cid) {
    if (await clickText(port, '新对话')) {
      await sleep(3000);
      const box = await acct.cdpEval(port, `(()=>{const c=[...document.querySelectorAll('div[contenteditable=true],div.tiptap')].map(e=>{const b=e.getBoundingClientRect();return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),w:Math.round(b.width),h:Math.round(b.height)}});return JSON.stringify(c)})()`, 10000).catch(() => '[]');
      const arr = JSON.parse(box || '[]');
      if (arr.length) {
        const el = arr[0];
        await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: el.x, y: el.y, button: 'left', clickCount: 1 });
        await acct.cdpCommand(port, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: el.x, y: el.y, button: 'left', clickCount: 1 });
        await acct.cdpEval(port, `document.execCommand('insertText', false, '画布出图占位消息')`, 5000).catch(() => '');
        await acct.cdpCommand(port, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await acct.cdpCommand(port, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await waitCanvasPath(port, 20000);
      }
      cid = (await curPath(port)).match(/\/chat\/(\d+)/)?.[1] || '';
    }
  }
  if (cid) {
    let rr = await canvasFromConversation(port, cid).catch(() => null);
    if (!rr || !rr.workspaceId) {
      // ④ 该会话还没有画布 → HTTP 建一个
      await createCanvasForConversation(port, cid).catch(() => '');
      rr = await canvasFromConversation(port, cid).catch(() => null);
    }
    if (rr && rr.workspaceId) { canvasCache.set(port, rr); return rr; }
  }

  // ④b 当前会话是「主对话」时 doc/create 会返回 11907（cannot be created in this conversation），
  // 这时需要换一个普通会话建画布。逐个试侧栏会话，谁建得出来就用谁。
  {
    const tried = new Set(cid ? [String(cid)] : []);
    let linksRaw = '[]';
    for (let k = 0; k < 3; k++) {
      linksRaw = await acct.cdpEval(port, `JSON.stringify([...document.querySelectorAll('a[href*="/chat/"]')].map(a=>a.getAttribute('href')))`, 8000).catch(() => '[]');
      if (linksRaw && linksRaw !== '[]' && linksRaw !== 'null') break;
      await sleep(2500);
    }
    let list = [];
    try { list = JSON.parse(linksRaw || '[]'); } catch { }
    const cands = [...new Set(list.map((h) => (/\/chat\/(\d+)/.exec(String(h)) || [])[1]).filter(Boolean))].slice(0, 15);
    for (const c of cands) {
      if (tried.has(String(c))) continue;
      tried.add(String(c));
      let rr2 = await canvasFromConversation(port, c).catch(() => null);
      if (!rr2 || !rr2.workspaceId) {
        await createCanvasForConversation(port, c).catch(() => '');
        rr2 = await canvasFromConversation(port, c).catch(() => null);
      }
      if (rr2 && rr2.workspaceId) { canvasCache.set(port, rr2); return rr2; }
    }
  }

  for (let k = 0; k < retries; k++) {
    // ③ 侧栏历史里的「新画布」
    if (await clickText(port, '新画布', { minWidth: 40 })) {
      await waitCanvasPath(port, 8000);
      r = await cv.readCanvas(port).catch(() => null);
      if (r && r.conversationId && r.workspaceId) { canvasCache.set(port, r); return r; }
    }
    await sleep(800);
  }
  const last = await cv.readCanvas(port).catch((e) => { throw e; });
  return last;
}

// ---------------------------------------------------------------- 出图

/**
 * 用指定账号（或账号池自动挑号）出一张图。
 * @returns {Promise<{ok:boolean,file?:string,uri?:string,account:string,ms:number,error?:string}>}
 */
export async function generate({
  prompt,
  refs = [],
  ratio = 'auto',
  model = 'Seedream 5.0 Flash',
  accountId,
  port: portIn,
  uid,
  outPath,
  timeoutMs = 240000,
} = {}) {
  if (!prompt) throw new Error('generate 需要 prompt');
  const t0 = Date.now();

  // 两种模式：
  //   ① 指定 accountId（旧行为，一个号一个窗口）
  //   ② 不指定 → 走「主窗口」：一个客户端窗口里装了全部账号，靠 uid 决定当前身份
  //      用户 2026-11-25 定的规矩就是 ②。
  let port = portIn;
  let who = uid || null;
  if (!port && !accountId) {
    const host = await hostMod.resolveHost();
    if (!host.ok) throw new Error(host.error);
    port = host.port;
    who = who || host.current;
  } else if (accountId) {
    const r = await ensureAccount({ id: accountId });
    port = r.port;
  }

  const c = await ensureCanvas(port);
  const sub = await cv.submitCanvasImage(port, {
    workspaceId: c.workspaceId,
    conversationId: c.conversationId,
    execUrl: c.execUrl,
    docUrl: c.docUrl,
    workspaceVersion: c.version,
    prompt,
    refs,
    ratio,
    model,
  });
  const done = await cv.waitCanvasImage(port, {
    workspaceId: c.workspaceId,
    conversationId: c.conversationId,
    docUrl: c.docUrl,
    itemId: sub.itemId,
    timeoutMs,
    intervalMs: 5000,
  });
  let file = null;
  if (done.url) {
    const save = outPath || path.join(dataRoot(), 'canvas-out', `${sub.itemId}.png`);
    fs.mkdirSync(path.dirname(save), { recursive: true });
    const d = await cv.downloadCanvasImage(port, done.url, save);
    file = d.path;
  }
  if (who) hostMod.markUidOk(port, who);
  else if (accountId) acct.markOk(accountId);
  try {
    const q = await acct.readQuota(port);
    if (q) {
      if (who) hostMod.patchUid(port, who, { remaining: q.remaining ?? null });
      else if (accountId) acct.updateAccount(accountId, { quota: q });
    }
  } catch { /* ignore */ }
  return { ok: true, file, uri: done.uri, width: done.width, height: done.height, account: accountId || null, uid: who, port, ms: Date.now() - t0 };
}

/**
 * 出图，失败自动换号。
 *
 * 2026-11-25 起默认走「主窗口内换 sid」：不再关窗换账号（那套会把 cookie 搞丢），
 * 而是在同一个客户端窗口里把 sessionid 换成下一个号的。
 *
 * @param {object} opts 同 generate，另加 maxTry
 */
export async function generateRotating(opts = {}) {
  const maxTry = opts.maxTry || 5;

  // 指定了 accountId → 沿用旧的单号路径（脚本还在用）
  if (opts.accountId) {
    const tried = [];
    let lastErr = null;
    for (let i = 0; i < maxTry; i++) {
      tried.push(opts.accountId);
      try {
        const r = await generate({ ...opts });
        return { ...r, tried };
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (/额度|quota|limit|次数|用完|exhaust/i.test(msg)) acct.markExhausted(opts.accountId, msg.slice(0, 120), 30);
        else acct.markFail(opts.accountId, msg.slice(0, 120));
        break;
      }
    }
    return { ok: false, error: String(lastErr?.message || lastErr || '出图失败'), tried };
  }

  // 主窗口模式
  const host = await hostMod.resolveHost();
  if (!host.ok) return { ok: false, error: host.error, tried: [] };

  const port = opts.port || host.port;
  let tried = [];
  let lastErr = null;
  let curUid = host.current;

  for (let i = 0; i < maxTry; i++) {
    if (curUid) tried.push(curUid);
    try {
      const r = await generate({ ...opts, port, uid: curUid });
      return { ...r, tried };
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      const isQuota = /额度|quota|limit|次数|用完|exhaust/i.test(msg);
      const isLogin = /未登录|用户不合法|login/i.test(msg);
      if (curUid) {
        if (isQuota) hostMod.markUidExhausted(port, curUid, msg.slice(0, 120), 30);
        else hostMod.markUidFail(port, curUid, msg.slice(0, 120));
      }
      // 只换身份，不关窗、不动 profile —— 关窗才会丢 cookie
      const next = await hostMod.switchToNextUsable(port, tried, { verify: true });
      if (!next.ok) {
        return { ok: false, error: `${String(lastErr?.message || lastErr)}（${next.error}）`, tried };
      }
      tried = next.tried;
      curUid = next.uid;
    }
  }
  return { ok: false, error: String(lastErr?.message || lastErr || '所有账号都失败了'), tried };
}

/** 本地图片上传到画布，返回它的 type:1 素材 uri（可当 refs 用） */
export async function uploadLocalImage(port, filePath) {
  const abs = root(filePath);
  if (!fs.existsSync(abs)) throw new Error(`本地文件不存在：${abs}`);
  await ensureCanvas(port);
  // uploadCanvasAsset 内部装钩子抓 get_file_url / resource/register 的请求体拿 uri；
  // 画布 items 不会因为拖拽而多出 type:1 节点（实测），所以这里不再按 items 轮询。
  const up = await cv.uploadCanvasAsset(port, abs);
  if (!up || !up.uri) throw new Error('上传后没抓到素材 uri：' + JSON.stringify(up));
  // 页面里 probeSize 经常取不到（byteimg 签名 URL 403）→ 直接从本地文件头读宽高，
  // 否则参考图会按 768×1344 的默认值送进去，比例跟实际素材对不上。
  let w = up.width || 0, h = up.height || 0, fmt = up.format || 'png';
  if (!w || !h) {
    try {
      const d = localImageDims(abs);
      if (d.w && d.h) { w = d.w; h = d.h; }
      if (d.fmt) fmt = d.fmt;
    } catch { /* 读不出来就用默认值 */ }
  }
  return { uri: up.uri, width: w, height: h, format: fmt, file: abs };
}

/** 从本地文件头读图片宽高（PNG / JPEG），读不出来返回 0。 */
function localImageDims(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), fmt: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (len <= 0) break;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), fmt: 'jpeg' };
      }
      i += 2 + len;
    }
  }
  return { w: 0, h: 0, fmt: 'png' };
}

export default { poolView, pickBestAccount, ensureAccount, ensureCanvas, generate, generateRotating, uploadLocalImage };
