/**
 * 通用 MCP 客户端 —— 任何一个「说 MCP 的本地程序或常驻服务」都能接上来。
 *
 * ## 为什么要有这一层
 *
 * 我们手上要接的外壳长得完全不一样：
 *   · Concat      Rust 程序，`concat --mcp`，stdio，AGPL-3.0
 *   · Toonflow    Bun 程序，两种形态：stdio 桥 或 HTTP Streamable，MIT
 * 但它们对外说的是**同一种话**：JSON-RPC 2.0，方法就那五个
 * （initialize / tools/list / tools/call / resources/list / resources/read）。
 *
 * 所以别写两遍。写成一层通用的，之后接第三个、第四个外壳都不加代码 ——
 * 只加一份「叫什么名字、怎么连、工具名怎么映射」的配置。
 *
 * ## 两种传输
 *
 * ① **stdio**：spawn 一个子进程，stdin/stdout 上 newline-delimited JSON-RPC。
 *    Concat 只能用这条（它没有 HTTP 口）。
 * ② **HTTP Streamable**：POST 一个 JSON-RPC 到某个 URL，回包可能是
 *    `application/json`（一条）或 `text/event-stream`（SSE，多条）。
 *    这是 2025 版规范的标准传输。Toonflow 的常驻服务走这条。
 *
 * 两条共用同一套「发请求 → 等 id → 回包」的逻辑，只是底下怎么送出去不一样。
 *
 * ## 为什么不用官方 MCP SDK
 *
 * SDK 会把 tool 的 schema 全拉进内存做校验，还会自己管 session 生命周期。
 * 我们这边是**主进程里的一条本地管道**，不是通用 MCP 宿主：
 *   · 不装 SDK 就少一个依赖树（Electron 打包体积敏感）
 *   · schema 校验交给我们自己的工具表做，那边已经按「模型能看懂」的口径
 *     写了中文说明，再叠一层英文 schema 只会打架
 *
 * ## 一条硬规矩：超时必须有
 *
 * 没有超时的 Promise 在 Electron 主进程里会一直挂着，占着 listener，
 * 用户看到的是「界面卡住但没报错」。所以每个 call 都带 timeout。
 */

import { spawn } from 'node:child_process'
import readline from 'node:readline'

/** 按新到旧试。老 server 会拒新版本，那时退一档。 */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/**
 * 一条 MCP 连接（stdio 或 HTTP 都能是它）。
 *
 * 用法：
 *   const c = await McpClient.open({ command: 'concat', args: ['--mcp'], name: 'Concat' })
 *   const c2 = await McpClient.open({ url: 'http://127.0.0.1:10588/mcp', token: 'xx' })
 *   const tools = await c.listTools()
 *   const r = await c.callTool('project.create', { location, name })
 *   c.close()
 */
export class McpClient {
  #child = null
  #transport = 'stdio'
  #url = ''
  #token = ''
  #headers = {}
  #seq = 0
  #waiters = new Map()
  #toolsCache = null
  #closed = false
  #stderrTail = ''

  constructor(opts = {}) {
    this.meta = { name: opts.name || '', command: opts.command || '', args: opts.args || [], url: opts.url || '' }
    this.serverInfo = null
    this.protocolVersion = ''
    /** 最后一条 notification（没有 id 的那些）：{ method, params } */
    this.lastEvent = null
    /** 所有收到的 notification，按时间序（最多留 200 条，别把内存撑爆） */
    this.events = []

    if (opts.transport === 'http') {
      this.#transport = 'http'
      this.#url = opts.url
      this.#token = opts.token || ''
      this.#headers = opts.headers || {}
      return
    }

    // stdio
    const child = spawn(opts.command, opts.args || [], {
      cwd: opts.cwd || undefined,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.#child = child

    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => this.#onMessage(line))

    child.stderr.on('data', (d) => {
      // 只留尾巴：这类程序日志挺啰嗦，全留着只会占内存
      this.#stderrTail = (this.#stderrTail + String(d)).slice(-6000)
    })
    child.on('exit', (code) => {
      this.#closed = true
      const tail = this.#stderrTail ? `：${this.#stderrTail.slice(-500)}` : ''
      const err = new Error(`${this.meta.name || 'MCP 进程'} 退出了（code ${code}）${tail}`)
      for (const [, w] of this.#waiters) w.reject(err)
      this.#waiters.clear()
    })
    child.on('error', (e) => {
      this.#closed = true
      const err = new Error(`启动不了 ${this.meta.name || 'MCP 进程'}：${e.message}`)
      for (const [, w] of this.#waiters) w.reject(err)
      this.#waiters.clear()
    })
  }

  /** 当前进程的 stderr 尾巴（排障用）。HTTP 传输永远是空串。 */
  get stderr() {
    return this.#stderrTail
  }

  get closed() {
    return this.#closed
  }

  get transport() {
    return this.#transport
  }

  /**
   * 起一条连接并握手。
   *
   * @param {object} o
   * @param {string} [o.command]          stdio：可执行文件
   * @param {string[]} [o.args]           stdio：参数
   * @param {string} [o.url]              http：完整 URL（含 /mcp 路径）
   * @param {string} [o.token]            http：Bearer 令牌
   * @param {string} [o.cwd]              stdio：工作目录
   * @param {object} [o.env]              stdio：额外环境变量（合并进 process.env）
   * @param {string} [o.name]             显示名（报错时用）
   * @param {number} [o.timeoutMs=20000]  握手超时
   */
  static async open({ command, args = [], url, token, cwd, env, headers, name = '', timeoutMs = 20000 } = {}) {
    const useHttp = Boolean(url)
    if (!useHttp && !command) throw new Error('McpClient.open 要么给 command（stdio），要么给 url（http）')

    const c = new McpClient({
      transport: useHttp ? 'http' : 'stdio',
      command,
      args,
      url,
      token,
      headers,
      cwd,
      env,
      name,
    })

    try {
      await c.#handshake(timeoutMs)
    } catch (e) {
      const where = useHttp ? url : `${command} ${(args || []).join(' ')}`.trim()
      const tail = c.stderr ? `\n它的输出：${c.stderr.slice(-600)}` : ''
      c.close()
      throw new Error(`连不上 ${name || where}（${where}）：${e.message}${tail}`)
    }
    return c
  }

  async #handshake(timeoutMs) {
    let lastErr = null
    for (const v of PROTOCOL_VERSIONS) {
      try {
        const r = await this.call(
          'initialize',
          {
            protocolVersion: v,
            capabilities: {},
            clientInfo: { name: 'manju-studio', version: '0.1.0' },
          },
          timeoutMs,
        )
        this.serverInfo = r?.serverInfo ?? null
        this.protocolVersion = r?.protocolVersion || v
        // 握手成功后补一条通知。规范要求，但有些 server 不认也无所谓 —— 不抛就行。
        this.notify('notifications/initialized', {})
        return r
      } catch (e) {
        lastErr = e
        // HTTP 的 401/403 试版本没用，直接抛（不然会连试四遍还报「版本不对」）
        if (/^\s*(40[13]|unauthorized|forbidden)/i.test(String(e?.message || ''))) throw e
      }
    }
    throw lastErr || new Error('握手失败')
  }

  /** 工具清单。缓存一份 —— 一条连接里它不会变。 */
  async listTools() {
    if (this.#toolsCache) return this.#toolsCache
    const r = await this.call('tools/list', {})
    this.#toolsCache = r?.tools ?? []
    return this.#toolsCache
  }

  /** 只取工具名。 */
  async toolNames() {
    return (await this.listTools()).map((t) => String(t?.name ?? '')).filter(Boolean)
  }

  /**
   * 按候选名找一个真实存在的工具。
   *
   * 为什么要这样：不同实现对同一个方法的命名不一样（`.` 换 `_`、或者干脆改了名）。
   * 硬编码一个名字，换个版本就整条链哑掉。候选顺序试，全不中才报错并列出真名。
   */
  async resolveTool(candidates = []) {
    const names = await this.toolNames()
    for (const c of candidates) {
      if (names.includes(c)) return c
    }
    throw new Error(
      `${this.meta.name || '这个 MCP'}（v${this.serverInfo?.version || '?'}）里没有 ` +
        `${candidates.join(' / ')} 中的任何一个。它提供：${names.slice(0, 40).join('、')}`,
    )
  }

  /**
   * 调一个工具。
   *
   * @returns {Promise<any>} MCP 的返回是 {content:[...], isError?}。
   *   这里把 text 段拼起来，能 JSON.parse 就 parse，否则原样给字符串。
   *   **isError 会抛**，调用方用 try/catch 接。
   */
  async callTool(name, args = {}, timeoutMs = 120000) {
    const r = await this.call('tools/call', { name, arguments: args }, timeoutMs)
    const text = (r?.content ?? [])
      .filter((c) => c?.type === 'text')
      .map((c) => c.text)
      .join('\n')

    let parsed = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (r?.isError) {
      throw new Error(parsed?.message || text || `${name} 失败`)
    }
    return parsed ?? text
  }

  /** 列资源（MCP resources）。有些 server 不实现，返回空数组。 */
  async listResources() {
    try {
      const r = await this.call('resources/list', {})
      return r?.resources ?? []
    } catch {
      return []
    }
  }

  /** 读一个资源（按 URI）。 */
  async readResource(uri) {
    const r = await this.call('resources/read', { uri })
    const parts = (r?.contents ?? []).map((c) => c?.text ?? '')
    return parts.join('\n')
  }

  /** 发一条 JSON-RPC，等它的回包。 */
  call(method, params = {}, timeoutMs = 60000) {
    if (this.#closed) return Promise.reject(new Error(`${this.meta.name || 'MCP'} 已经关了`))
    const id = ++this.#seq
    const payload = { jsonrpc: '2.0', id, method, params }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id)
        reject(new Error(`${method} 超时（${Math.round(timeoutMs / 1000)}s 没有回音）`))
      }, timeoutMs)
      this.#waiters.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })

      if (this.#transport === 'http') {
        this.#post(payload).catch((e) => {
          const w = this.#waiters.get(id)
          this.#waiters.delete(id)
          clearTimeout(timer)
          w?.reject(e)
        })
      } else {
        try {
          this.#child.stdin.write(JSON.stringify(payload) + '\n')
        } catch (e) {
          this.#waiters.delete(id)
          clearTimeout(timer)
          reject(e)
        }
      }
    })
  }

  /** 发一条通知（不要回包）。 */
  notify(method, params = {}) {
    const payload = { jsonrpc: '2.0', method, params }
    if (this.#transport === 'http') {
      // 通知也要 POST，但不等结果
      this.#post(payload, { expectReply: false }).catch(() => {})
      return
    }
    try {
      this.#child.stdin.write(JSON.stringify(payload) + '\n')
    } catch {
      /* 进程没了就算了 */
    }
  }

  // ---------------------------------------------------------------- HTTP 传输

  async #post(payload, { expectReply = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.#headers,
    }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`

    const res = await fetch(this.#url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const tag = res.status === 401 || res.status === 403 ? 'unauthorized ' : ''
      throw new Error(`${tag}${res.status} ${res.statusText}：${body.slice(0, 300)}`)
    }
    if (!expectReply) return

    // MCP 的 HTTP 传输有 session 概念：server 可能回一个 id，后续请求要带上
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.#headers['mcp-session-id'] = sid

    const ctype = String(res.headers.get('content-type') || '')
    if (ctype.includes('text/event-stream')) {
      // SSE：逐行读，data: 后面才是 JSON。可能一条也可能多条。
      const text = await res.text()
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim()
        if (!t.startsWith('data:')) continue
        const body = t.slice(5).trim()
        if (!body || body === '[DONE]') continue
        this.#onMessage(body)
      }
      return
    }

    // 普通 JSON：一条
    const text = await res.text()
    if (text.trim()) this.#onMessage(text)
  }

  // ---------------------------------------------------------------- 收包

  /** 两种传输都把「一条 JSON-RPC 报文的原文」送进来，统一在这里解析分流。 */
  #onMessage(raw) {
    const s = String(raw || '').trim()
    if (!s) return
    let msg
    try {
      msg = JSON.parse(s)
    } catch {
      return // 非 JSON 的行（日志漏出来的）直接扔
    }
    if (!msg || typeof msg !== 'object') return

    // notification：没有 id。存着，谁要看谁取。
    if (msg.id === undefined || msg.id === null) {
      if (msg.method) {
        const ev = { method: msg.method, params: msg.params, at: Date.now() }
        this.lastEvent = ev
        this.events.push(ev)
        if (this.events.length > 200) this.events.shift()
      }
      return
    }

    const w = this.#waiters.get(msg.id)
    if (!w) return
    this.#waiters.delete(msg.id)
    if (msg.error) {
      const code = msg.error?.data?.code || ''
      w.reject(new Error(`${code ? `[${code}] ` : ''}${msg.error.message || '调用失败'}`))
    } else {
      w.resolve(msg.result)
    }
  }

  close() {
    if (this.#closed) return
    if (this.#child) {
      try {
        this.#child.stdin.end()
      } catch {
        /* ignore */
      }
      try {
        this.#child.kill()
      } catch {
        /* ignore */
      }
    }
    this.#closed = true
  }
}

/**
 * 用完就关。外面用 withMcp(opts, async (c) => {...}) 包着，异常也能关干净。
 */
export async function withMcp(opts, fn) {
  const c = await McpClient.open(opts)
  try {
    return await fn(c)
  } finally {
    c.close()
  }
}
