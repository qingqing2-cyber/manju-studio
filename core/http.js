/**
 * 带退避重试的 fetch。
 *
 * 为什么要单独一层：各家都有速率限制，而且**报错文案五花八门**——
 *   Kimi  ：429 {"error":{"message":"... reached organization max RPM: 3, please try again after 1 seconds"}}
 *   硅基   ：429 {"code":50507,...}
 *   智谱   ：429 表示账户没额度（这种重试没用，得让它直接抛）
 *
 * 所以这里做两件事：
 *   1. 429 / 5xx / 网络抖动 → 等一会儿再试（优先解析服务端给的「after N seconds」）
 *   2. 试够次数还不行 → 抛一条人话错误，告诉用户到底是限速还是没额度
 */

/** 从错误响应体里抠出「等几秒」。抠不到返回 0。 */
export function parseWaitSeconds(text) {
  const s = String(text || '')
  const patterns = [
    /after\s+(\d+(?:\.\d+)?)\s*seconds?/i, // Kimi: please try again after 1 seconds
    /retry[- ]after[":\s]+(\d+(?:\.\d+)?)/i, // 通用 Retry-After
    /\b(\d+)\s*(?:ms|毫秒)\b/i,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) {
      // 「毫秒」那条要除以 1000
      const n = Number(m[1])
      return /ms|毫秒/i.test(m[0]) ? n / 1000 : n
    }
  }
  return 0
}

/** 429 到底是不是「没额度」——这类重试多少次都没用。 */
export function isQuotaError(text) {
  const s = String(text || '')
  return /insufficient|quota|余额|额度|欠费|balance|no available|arrears|resource[_ ]?pack/i.test(s)
}

/**
 * 造一条「带状态码」的错误。
 *
 * 为什么要把状态码挂在 Error 上：上层要做「实测报告」（200 / 401 / 403 / 404 / 429 / 0
 * + 耗时 + 时间），光有 message 抠不出来 —— 从文案里正则抠状态码，改一次文案就断一次。
 * status=0 表示根本没拿到响应（网络不通 / 被拦）。
 */
function httpError(msg, status = 0, body = '') {
  const e = new Error(msg)
  e.status = Number(status) || 0
  if (body) e.body = String(body)
  return e
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      reject(new Error('已取消'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })

// ---------------------------------------------------------------- 主动限速
//
// 有些账号的配额低得离谱（实测 Kimi 这个账号 org max RPM = 3），
// 光靠「撞墙了再退避」会把一次出 20 章的活儿拖成半小时。
// 这里按 baseUrl 记一个「上次打过去的时间」，两次之间至少隔开 60000/rpm 毫秒。

const lastHit = new Map()

async function pace(key, rpm, signal) {
  if (!key || !rpm || rpm <= 0) return
  const gap = Math.ceil(60000 / rpm)
  const prev = lastHit.get(key) ?? 0
  const wait = prev + gap - Date.now()
  lastHit.set(key, Date.now() + Math.max(0, wait))
  if (wait > 0) await sleep(wait, signal)
}

/**
 * @param {string} url
 * @param {RequestInit} init
 * @param {{attempts?:number, label?:string, baseDelayMs?:number, maxDelayMs?:number, onWait?:(info)=>void, signal?:AbortSignal, rpm?:number, paceKey?:string, timeoutMs?:number}} opts
 * @returns {Promise<Response>} 只在「重试用尽」或「不该重试」时才抛
 */
export async function fetchRetry(url, init, opts = {}) {
  const {
    attempts = 5,
    label = '接口',
    baseDelayMs = 1500,
    maxDelayMs = 30000,
    onWait,
    signal,
    rpm = 0,
    paceKey = '',
    // 单次请求的硬超时。**没有它，一次卡住的请求会让整个 Agent 永远停在「正在思考」**
    // —— 用户 m37655：网关显示在调模型，界面几十分钟没有下一步，也没有报错。
    // fetch 本身不会超时，只有我们自己掐才算数。给 5 分钟：够慢模型出长回答，
    // 又不至于一次卡死就把整轮吊住。
    timeoutMs = 300000,
  } = opts

  let lastText = ''
  let lastStatus = 0

  for (let i = 0; i < attempts; i++) {
    // 已知这家限速很紧时，先自己排个队，别等撞墙
    await pace(paceKey, rpm, signal)

    let res
    // 两个来源都能掐断这一次请求：用户点暂停（外层 signal）、或者它自己超时。
    // 用 reason 区分，别把「超时」当成「用户取消」—— 那会让人以为是自己点错了。
    const ctl = new AbortController()
    const onUserAbort = () => ctl.abort(new Error('已取消'))
    if (signal?.aborted) throw new Error('已取消')
    signal?.addEventListener?.('abort', onUserAbort, { once: true })
    const timer = setTimeout(() => ctl.abort(new Error('TIMEOUT')), timeoutMs)
    try {
      res = await fetch(url, { ...init, signal: ctl.signal })
    } catch (e) {
      if (signal?.aborted) throw new Error('已取消')
      if (ctl.signal.aborted) {
        // 超时：值得重试一次（很多是上游偶发挂住），但要说清是超时
        if (i === attempts - 1) {
          throw httpError(`${label} 超时：${Math.round(timeoutMs / 1000)} 秒没有回应`, 0)
        }
        onWait?.({ attempt: i + 1, attempts, waitMs: baseDelayMs, reason: `${Math.round(timeoutMs / 1000)}s 超时` })
        await sleep(Math.min(maxDelayMs, baseDelayMs), signal)
        continue
      }
      if (e.name === 'AbortError' || /已取消/.test(e.message)) throw e
      if (i === attempts - 1) throw httpError(`${label} 连不上：${e.message}`, 0)
      const wait = Math.min(maxDelayMs, baseDelayMs * 2 ** i)
      onWait?.({ attempt: i + 1, attempts, waitMs: wait, reason: e.message })
      await sleep(wait, signal)
      continue
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onUserAbort)
    }

    if (res.ok) return res

    lastStatus = res.status
    lastText = await res.text().catch(() => '')

    // 只有限速和 5xx 值得重试
    const retryable = res.status === 429 || res.status === 503 || res.status === 502 || res.status === 504
    if (!retryable) {
      throw httpError(`${label} 返回 ${res.status}：${lastText.slice(0, 400)}`, res.status, lastText)
    }

    // 「没额度」的 429 重试没意义，直接给可执行的提示
    if (res.status === 429 && isQuotaError(lastText)) {
      throw httpError(
        `${label} 没有可用额度了：${lastText.slice(0, 200)}。去服务商后台充额度或换一家通道。`,
        429,
        lastText,
      )
    }

    if (i === attempts - 1) break

    const hinted = parseWaitSeconds(lastText)
    // 服务端给了秒数就照做（多等 0.6s 防止刚好卡在边界），否则指数退避
    const wait = Math.min(maxDelayMs, hinted ? hinted * 1000 + 600 : baseDelayMs * 2 ** i)
    onWait?.({ attempt: i + 1, attempts, waitMs: wait, reason: `HTTP ${res.status}` })
    await sleep(wait, signal)
  }

  throw httpError(
    `${label} 一直返回 ${lastStatus}（限速）：${lastText.slice(0, 200)}。` +
      `等一分钟再试，或者到设置里换一家文本模型。`,
    lastStatus,
    lastText,
  )
}
