/**
 * 出站代理策略（纯函数，不碰 undici、不碰网络）。
 *
 * 为什么单独一层：策略要能被单元测试逐条钉住 —— 「127.0.0.1 必须直连」
 * 「HTTPS 代理没配时可以回落到 HTTP 代理，但用户显式配了个错的 HTTPS 代理时不许回落」
 * 这类判断写错，表现是「软件能上网但豆包 CDP 全连不上」或者「代理形同虚设」，
 * 而且都不会报错，只能靠测试发现。
 *
 * 结构对齐 DSH 的 @deepseek-ai/dsh-http-proxy/src/policy.ts，
 * 差别只在来源：DSH 从环境变量取，这里从 config.net 取（也支持 system 模式读环境变量）。
 */

/** 本机地址永远直连，不看 no_proxy。 */
//
// '::1' 和 '[::1]' 两个都列，是因为 undici 的 no_proxy 匹配器把裸 '::1'
// 读成 host=':' port='1'，那样永远匹配不上，等于没写。
export const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]']

/** 每个字段拥有的大小写两个名字。undici 先读小写，所以两套必须同写同清。 */
export const POLICY_ENV_NAMES = {
  httpProxy: ['http_proxy', 'HTTP_PROXY'],
  httpsProxy: ['https_proxy', 'HTTPS_PROXY'],
  noProxy: ['no_proxy', 'NO_PROXY'],
}

export const PROXY_ENV_NAMES = [
  ...Object.values(POLICY_ENV_NAMES).flat(),
  'all_proxy',
  'ALL_PROXY',
]

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:'])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])

/** 什么都不走代理。source='none' 是判断「当前是不是直连」的唯一依据。 */
export const DIRECT_POLICY = { noProxy: '', source: 'none' }

/** @typedef {{httpProxy?:string, httpsProxy?:string, noProxy:string, source:'config'|'env'|'none'}} ProxyPolicy */

// ---------------------------------------------------------------- 本机判定

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`)

/**
 * 这个主机名是不是本机。
 *
 * 必须比 no_proxy 更硬：豆包 CDP 探测、ComfyUI、Ollama、星图、edge-tts
 * 全是 127.0.0.1 端口，一旦被塞进代理隧道，整条链路立刻全崩，而且报错
 * 是「连不上」而不是「代理配置有问题」，极难排查。
 */
export function isLoopbackHost(hostname) {
  let h = String(hostname || '').trim().toLowerCase()
  if (h.startsWith('[')) h = h.slice(1)
  if (h.endsWith(']')) h = h.slice(0, -1)
  if (h.endsWith('.')) h = h.slice(0, -1)
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true
  if (LOOPBACK_IPV4.test(h)) return true
  // IPv4-mapped IPv6 两种写法都认：::ffff:127.0.0.1 与 ::ffff:7f00:1
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(h)
  if (mapped && Number.parseInt(mapped[1], 16) >>> 8 === 127) return true
  if (h.startsWith('::ffff:') && LOOPBACK_IPV4.test(h.slice(7))) return true
  return false
}

// ---------------------------------------------------------------- no_proxy

/** 拆 host[:port]。裸 IPv6 有多个冒号，不能当分隔符。 */
function splitHostPort(entry) {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close === -1) return { host: entry, port: '' }
    const rest = entry.slice(close + 1)
    return { host: entry.slice(1, close), port: rest.startsWith(':') ? rest.slice(1) : '' }
  }
  const first = entry.indexOf(':')
  if (first === -1 || first !== entry.lastIndexOf(':')) return { host: entry, port: '' }
  return { host: entry.slice(0, first), port: entry.slice(first + 1) }
}

/**
 * no_proxy 命中判定。
 *
 * 不支持 CIDR —— 系统代理设置里常带 10.0.0.0/8 这种写法，这里按「后缀」处理
 * 会误放行，所以直接当成不匹配（宁可走代理也不要错放行内网）。
 */
export function bypassesProxy(noProxy, url) {
  const list = String(noProxy || '').split(/[,\s]+/).filter(Boolean)
  if (!list.length) return false
  let host = String(url.hostname || '').toLowerCase()
  if (host.startsWith('[')) host = host.slice(1)
  if (host.endsWith(']')) host = host.slice(0, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  for (const raw of list) {
    if (raw === '*') return true
    const { host: entryHost, port: entryPort } = splitHostPort(raw.toLowerCase())
    if (entryPort && entryPort !== port) continue
    const candidate = entryHost.replace(/^\*?\./, '').replace(/\.$/, '')
    if (!candidate) continue
    if (host === candidate || host.endsWith('.' + candidate)) return true
  }
  return false
}

/**
 * 这个 URL 该不该走代理，走哪个。
 * 返回 undefined = 直连。
 */
export function proxyForUrl(policy, url) {
  if (!policy || policy.source === 'none') return undefined
  const proxy =
    url.protocol === 'https:' ? policy.httpsProxy
      : url.protocol === 'http:' ? policy.httpProxy
        : undefined
  if (proxy === undefined) return undefined
  if (isLoopbackHost(url.hostname)) return undefined
  return bypassesProxy(policy.noProxy, url) ? undefined : proxy
}

// ---------------------------------------------------------------- 取代理地址

/** 校验一个代理 URL 能不能用。 */
export function isSupportedProxyUrl(value) {
  try {
    return SUPPORTED_PROTOCOLS.has(new URL(String(value)).protocol)
  } catch {
    return false
  }
}

function acceptProxyUrl(raw, origin, diagnostics) {
  const value = String(raw || '').trim()
  if (!value) return { kind: 'absent' }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    diagnostics.push({
      kind: 'invalid',
      origin,
      message: `${origin} 不是合法的代理地址，这一路直连`,
    })
    return { kind: 'rejected' }
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol)) {
    diagnostics.push({
      kind: 'socks',
      origin,
      message: `${origin} 填的是 SOCKS 代理，这里只认 http:// 和 https://，这一路直连`,
    })
    return { kind: 'rejected' }
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    diagnostics.push({
      kind: 'invalid',
      origin,
      message: `${origin} 的协议 ${parsed.protocol}// 不支持，这一路直连`,
    })
    return { kind: 'rejected' }
  }
  return { kind: 'accepted', value }
}

/**
 * 同一 scheme 有多级来源时的取舍。
 *
 * rejected 直接返回 undefined（**不回落**）—— 用户明确给 https 配了个 SOCKS 地址，
 * 说明他就是要 https 走那个代理；悄悄改成走 http 代理等于猜错了他的意图。
 */
function resolveScheme(own, ...fallbacks) {
  if (own.kind === 'accepted') return own.value
  if (own.kind === 'rejected') return undefined
  return fallbacks.find((v) => v !== undefined)
}

/**
 * 把本机地址并进 no_proxy。已经有 * 就直接 *。
 *
 * 保留用户条目和它们的顺序，只把缺的本机条目追加在后面（与 DSH 的 withLoopback 一致）；
 * 去重比对用小写，因为 `NO_PROXY=LOCALHOST` 和 `localhost` 是同一个意思，
 * 大小写敏感会让列表里多出一条永远用不上的重复项。
 */
function withLoopback(noProxy) {
  const list = String(noProxy || '').split(/[,\s]+/).filter(Boolean)
  if (list.includes('*')) return '*'
  const present = new Set(list.map((entry) => entry.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY) {
    if (!present.has(host.toLowerCase())) {
      list.push(host)
      present.add(host.toLowerCase())
    }
  }
  return list.join(',')
}

function readEnv(env, lower) {
  for (const name of [lower, lower.toUpperCase()]) {
    const raw = env?.get?.(name)
    const value = raw && typeof raw === 'object' ? raw.value : raw
    if (typeof value === 'string' && value.trim()) return { value: value.trim(), name }
  }
  return undefined
}

/**
 * system 模式：按系统环境变量解析（和 DSH 完全一致）。
 * @param {{get:(name:string)=>({value:string}|string|undefined)}} env
 */
export function resolveProxyPolicyFromEnv(env) {
  const diagnostics = []
  const all = acceptProxyUrl(readEnv(env, 'all_proxy')?.value, 'all_proxy', diagnostics)
  const allValue = all.kind === 'accepted' ? all.value : undefined
  const envHttp = acceptProxyUrl(readEnv(env, 'http_proxy')?.value, 'http_proxy', diagnostics)
  const envHttps = acceptProxyUrl(readEnv(env, 'https_proxy')?.value, 'https_proxy', diagnostics)
  const httpProxy = resolveScheme(envHttp, allValue)
  const httpsProxy = resolveScheme(envHttps, allValue, httpProxy)
  if (httpProxy === undefined && httpsProxy === undefined) {
    return { policy: DIRECT_POLICY, diagnostics }
  }
  const policy = { noProxy: withLoopback(readEnv(env, 'no_proxy')?.value), source: 'env' }
  if (httpProxy !== undefined) policy.httpProxy = httpProxy
  if (httpsProxy !== undefined) policy.httpsProxy = httpsProxy
  return { policy, diagnostics }
}

/**
 * 从 config.net 解析策略。这是许愿台真正的入口。
 *
 * mode:
 *   none   → 直连
 *   system → 读系统环境变量（Windows 的「Internet 选项」不会同步到环境变量，
 *            但 Clash/v2ray 一类工具会设，够用）
 *   custom → 用 config.net.proxy
 */
export function policyFromNet(net, env) {
  const mode = ['none', 'system', 'custom'].includes(net?.mode) ? net.mode : 'none'
  if (mode === 'none') return { policy: DIRECT_POLICY, diagnostics: [] }
  if (mode === 'system') return resolveProxyPolicyFromEnv(env)

  const diagnostics = []
  const accepted = acceptProxyUrl(net?.proxy, 'net.proxy', diagnostics)
  if (accepted.kind !== 'accepted') {
    return { policy: DIRECT_POLICY, diagnostics }
  }
  // 自定义代理对 http 与 https 一视同仁（用户只填一个框，不该逼他分两路）
  const policy = {
    httpProxy: accepted.value,
    httpsProxy: accepted.value,
    noProxy: withLoopback(net?.noProxy),
    source: 'config',
  }
  return { policy, diagnostics }
}

/** 给人看的一句话。设置页、日志、错误提示共用。 */
export function describePolicy(policy) {
  if (!policy || policy.source === 'none') return '直连（不走代理）'
  const parts = []
  if (policy.httpProxy) parts.push(`http → ${policy.httpProxy}`)
  if (policy.httpsProxy) parts.push(`https → ${policy.httpsProxy}`)
  if (!parts.length) return '直连（不走代理）'
  return `${policy.source === 'env' ? '系统环境变量' : '自定义'}：${parts.join('，')}`
}
