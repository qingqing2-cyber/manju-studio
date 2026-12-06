/**
 * 体检的「真探针」。
 *
 * 为什么要有这个文件：
 *   原来的体检只是把步数、卡住计数、工具失败数汇总一下 —— 这些数字回答的是
 *   「刚才跑得顺不顺」，回答不了「现在还能不能跑」。真正让人卡住的是四件事：
 *   模型不可达、端口被占、密钥是空的、磁盘写不进去。这四件都能在 3 秒内问出来。
 *
 * 为什么所有 IO 都从参数传进来：
 *   探针天生要碰网络和磁盘，直接调 fetch / fs 的写法只能靠「真的断网」去测，
 *   而真断网又会把别的测试一起带红。所以这里把 fetch / connect / fs 全做成依赖，
 *   测试时传假的，跑起来是零网络、零副作用的。
 *
 * 失败不抛：任何一个探针炸了都折成 {ok:false, why}，体检不该因为探针自己出错而崩。
 */

import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const SKIP = (why) => ({ ok: true, skipped: true, why })

/**
 * 模型可达性。
 *
 * 打的是 /models 这种最便宜的只读端点（不产生 token 费用），
 * 401/403 说明「地址通、密钥不对」，比笼统的「连不上」有用得多。
 */
export async function probeModel({ url, key, fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (!url) return SKIP('没有配置模型地址')
  if (typeof fetchImpl !== 'function') return { ok: false, why: '这个环境没有 fetch，测不了' }
  const started = Date.now()
  const ac = typeof AbortController === 'function' ? new AbortController() : null
  const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null
  try {
    const res = await fetchImpl(String(url), {
      method: 'GET',
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: ac?.signal,
    })
    const ms = Date.now() - started
    const code = Number(res?.status ?? 0)
    if (code === 401 || code === 403) return { ok: false, ms, why: `密钥被拒（HTTP ${code}）` }
    if (code >= 500) return { ok: false, ms, why: `服务端出错（HTTP ${code}）` }
    if (code === 404) return { ok: false, ms, why: '地址不对（HTTP 404）' }
    return { ok: true, ms, why: `HTTP ${code} · ${ms}ms` }
  } catch (e) {
    const msg = String(e?.name === 'AbortError' ? `超时（>${timeoutMs}ms）` : e?.message || e)
    return { ok: false, why: msg }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 本地端口能不能连上。
 *
 * 用途：观察窗、本地服务、以及「上一轮是不是还有个进程占着 63125」。
 * 连上 = 有人在那听着（可能是别人的进程，所以只报事实不判断好坏）。
 */
export function probePort({ port, host = '127.0.0.1', connectImpl, timeoutMs = 1200 } = {}) {
  const n = Number(port)
  if (!Number.isFinite(n) || n <= 0) return Promise.resolve(SKIP('没有指定端口'))
  const connect =
    connectImpl ||
    (() => {
      // 懒加载 net：浏览器侧没有这个模块，但探针只在主进程跑。
      const net = require('node:net')
      return net.connect.bind(net)
    })()
  return new Promise((resolve) => {
    let settled = false
    const done = (r) => {
      if (settled) return
      settled = true
      resolve(r)
    }
    let sock
    try {
      sock = connect({ port: n, host })
    } catch (e) {
      return done({ ok: false, why: String(e?.message || e) })
    }
    const timer = setTimeout(() => {
      try {
        sock.destroy()
      } catch {}
      done({ ok: false, why: `连不上（>${timeoutMs}ms）` })
    }, timeoutMs)
    sock?.once?.('connect', () => {
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {}
      done({ ok: true, why: `${host}:${n} 有服务在听` })
    })
    sock?.once?.('error', (e) => {
      clearTimeout(timer)
      done({ ok: false, why: `端口没人听（${e?.code || e?.message || 'error'}）` })
    })
  })
}

/**
 * 密钥是不是空的。
 *
 * 只报「哪个渠道没填」，绝不回显密钥本身 —— 体检结果会被贴进聊天框。
 */
export function probeKeys({ channels = [] } = {}) {
  if (!Array.isArray(channels) || !channels.length) return SKIP('没有渠道配置')
  const empty = channels.filter((c) => !c || c.hasKey === false).map((c) => c.name || c.id || '未命名')
  if (empty.length) return { ok: false, why: `这些渠道没填密钥：${empty.join('、')}`, empty }
  return { ok: true, why: `${channels.length} 个渠道都有密钥` }
}

/** 磁盘：真写一个临时文件再删掉。只读盘、满了、被占用，都能在这一步暴露。 */
export async function probeDisk({ dir, fsImpl, timeoutMs = 3000 } = {}) {
  if (!dir) return SKIP('没有可写目录')
  const fs = fsImpl || (await import('node:fs'))
  const file = `${dir}/.probe-${process.pid}-${Date.now()}.tmp`
  try {
    fs.writeFileSync(file, 'ok', 'utf8')
    const back = fs.readFileSync(file, 'utf8')
    fs.unlinkSync(file)
    return back === 'ok' ? { ok: true, why: '可写' } : { ok: false, why: '写进去读出来不一样' }
  } catch (e) {
    try {
      fs.unlinkSync(file)
    } catch {}
    return { ok: false, why: String(e?.message || e) }
  }
}

const LABEL = {
  model: '模型可达',
  port: '本地端口',
  keys: '密钥',
  disk: '磁盘可写',
}

/**
 * 四项一起跑。
 *
 * 返回的 checks 顺序固定，界面按顺序画 —— 顺序乱跳会让人以为每次查的不是同一批。
 * skipped 不算失败：没配模型地址不代表软件坏了，只代表这项没得查。
 */
export async function probeAll({ model, port, channels, dir, deps = {} } = {}) {
  const out = []
  const push = (id, r) => out.push({ id, label: LABEL[id], ...r })

  push('model', await probeModel({ ...model, ...deps.model }).catch((e) => ({ ok: false, why: String(e?.message || e) })))
  push('port', await probePort({ ...port, ...deps.port }).catch((e) => ({ ok: false, why: String(e?.message || e) })))
  push('keys', probeKeys({ channels }))
  push('disk', await probeDisk({ dir, ...deps.disk }).catch((e) => ({ ok: false, why: String(e?.message || e) })))

  const failed = out.filter((c) => !c.ok && !c.skipped)
  const skipped = out.filter((c) => c.skipped)
  return {
    ok: failed.length === 0,
    at: new Date().toISOString(),
    checks: out,
    summary: failed.length
      ? `${failed.length} 项不过：${failed.map((c) => c.label).join('、')}`
      : skipped.length
        ? `能查的都过了（${skipped.length} 项没配置，跳过）`
        : '四项全过',
  }
}
