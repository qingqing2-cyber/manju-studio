/**
 * Token 用量记录与聚合（2026-12-05）。
 *
 * 为什么要有这个文件：
 *   设置里的「用量」页要显示真实数据，而在此之前全库只有「单次调用返回里的
 *   usage 字段」，用完就丢，没有任何累计。用户原话：「用量不应该是像 DSH 的
 *   token 用量一样的可以显示用量的详细信息的吗」。
 *
 * 存哪：
 *   <数据根>/token-usage.jsonl，一行一次调用。JSONL 的好处是追加不用读全文件、
 *   坏了也只坏一行，不像 JSON 数组那样整份报废。
 *
 * 记什么：
 *   t  毫秒时间戳
 *   p  供应商 id（providerId）
 *   m  模型名
 *   i  输入 token（prompt_tokens / input_tokens）
 *   o  输出 token（completion_tokens / output_tokens）
 *   c  缓存命中 token（prompt_tokens_details.cached_tokens 等）
 *   k  调用类型（chat / stream / vision）
 *   j  项目 id（调用方能给就给，给不了留空）
 *   s  会话 id（同上）
 *
 * 为什么写失败不抛：
 *   埋点在每次 LLM 调用的返回路径上。统计写不进去是「少一条记录」，
 *   让它把一次正常的对话搞崩是「整轮失败」—— 前者可接受，后者不可接受。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 各家的 usage 字段名不统一，这里一次抹平。 */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return { input: 0, output: 0, cached: 0 }
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const input = n(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens)
  const output = n(u.completion_tokens ?? u.output_tokens ?? u.completionTokens)
  const cached = n(
    u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      u.cached_tokens ??
      u.prompt_cache_hit_tokens ??
      0
  )
  return { input, output, cached }
}

let currentFile = ''
let warned = false

function fileFor(dataRoot) {
  if (currentFile && currentFile.startsWith(dataRoot)) return currentFile
  currentFile = path.join(dataRoot, 'token-usage.jsonl')
  return currentFile
}

/**
 * 文件涨到多大就翻一份旧的。
 *
 * 为什么要有：这张表是「只追加」的，每调一次模型加一行。用上一年就是几十万行、
 * 几十 MB —— 而「用量」页每次打开都要把整个文件读进内存再逐行 parse。
 * 轮转之后页面只读当月的，翻过的旧账本留在旁边（token-usage.1.jsonl），
 * 想看历史还能翻，但不会拖慢日常打开。
 */
const MAX_BYTES = 20 * 1024 * 1024
const KEEP = 1
let sizeCache = 0
let sizeCheckedAt = 0

function rotateIfBig(file) {
  // 5 秒才 stat 一次：埋点在每次模型返回的路径上，不该每次都碰磁盘。
  const now = Date.now()
  if (now - sizeCheckedAt < 5000) {
    sizeCache += 0
  } else {
    sizeCheckedAt = now
    try {
      sizeCache = fs.statSync(file).size
    } catch {
      sizeCache = 0
    }
  }
  if (sizeCache < MAX_BYTES) return
  try {
    // .KEEP 那份先删，其余依次往后挪一格，本体变成 .1
    try {
      fs.unlinkSync(`${file}.${KEEP}`)
    } catch {}
    for (let i = KEEP - 1; i >= 1; i -= 1) {
      try {
        fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`)
      } catch {}
    }
    fs.renameSync(file, `${file}.1`)
  } catch (e) {
    // 轮转失败不影响记账：继续往大文件里追加，只是暂时不翻页。
    if (!warned) {
      warned = true
      console.warn('[token-usage] 轮转失败（不影响记账）:', e?.message || e)
    }
  }
  sizeCache = 0
}

/**
 * 记一次调用。字段缺失一律当 0 / 空串，不因为调用方没传就丢整条。
 * @param {string} dataRoot 数据根目录（userdata）
 * @param {object} rec {provider, model, usage, kind, projectId, sessionId}
 */
export function record(dataRoot, rec = {}) {
  try {
    if (!dataRoot) return
    const { input, output, cached } = normalizeUsage(rec.usage)
    // 全 0 的调用（比如探测连通性）也记 —— 请求数本身是用户关心的指标之一。
    const line = JSON.stringify({
      t: Date.now(),
      p: String(rec.provider || ''),
      m: String(rec.model || ''),
      i: input,
      o: output,
      c: cached,
      k: String(rec.kind || 'chat'),
      j: String(rec.projectId || ''),
      s: String(rec.sessionId || ''),
    })
    const file = fileFor(dataRoot)
    rotateIfBig(file)
    fs.appendFileSync(file, line + '\n', 'utf8')
    sizeCache += line.length + 1
  } catch (e) {
    if (!warned) {
      warned = true
      console.warn('[token-usage] 记录失败（不影响对话）:', e?.message || e)
    }
  }
}

/** 读全部记录。坏行跳过，不让一行脏数据把整页统计打空。 */
export function readAll(dataRoot) {
  const out = []
  try {
    const f = fileFor(dataRoot)
    // 轮转出来的旧账本（.1 .2 …）一起读：只读当前文件的话，翻页那天
    // 「近 30 天」和「全部」会突然归零，看着像记录被清空了。
    const files = [f]
    for (let i = 1; i <= KEEP; i += 1) files.push(`${f}.${i}`)
    for (const file of files) {
      if (!fs.existsSync(file)) continue
      let text = ""
      try {
        text = fs.readFileSync(file, "utf8")
      } catch {
        continue
      }
      for (const line of text.split("\n")) {
        const s = line.trim()
        if (!s) continue
        try {
          const o = JSON.parse(s)
          if (o && Number.isFinite(Number(o.t))) out.push(o)
        } catch {
          /* 坏行跳过 */
        }
      }
    }
  } catch {
    /* 读不到就当没有 */
  }
  return out
}

const DAY = 86400000

/**
 * 项目属于哪个模式（drama 短剧 / novel 小说）。
 *
 * 为什么不在 record 时写死：那要让调用链每一层都多传一个参数，而项目 id
 * 在 project.json 里本来就写着 mode —— 聚合时查一次即可，历史记录也不用迁移。
 * 缓存按「数据根 + 项目 id」存：同一个项目在进程生命周期里 mode 不会变。
 */
const modeCache = new Map()

export function modeOf(dataRoot, projectId) {
  if (!dataRoot || !projectId) return ''
  const key = dataRoot + '|' + projectId
  if (modeCache.has(key)) return modeCache.get(key)
  const probe = (dir) => {
    if (!dir) return ''
    try {
      const f = path.join(dir, 'project.json')
      if (fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, 'utf8'))
        // 老项目没有 mode 字段，按短剧算（那时只有短剧模式）
        return String(j.mode || 'drama')
      }
      if (fs.existsSync(path.join(dir, '本书详情'))) {
        // 小说书没有 project.json，靠这套目录认出来（用户 m36382）。
        // 这里写字面量而不是 import novel-fs 的 LAYOUT：token-usage 是底层模块，
        // 不想为了一个目录名把整条小说链路拉进来。
        return 'novel'
      }
    } catch {
      /* 这个位置读不到就算没找到 */
    }
    return ''
  }
  let mode = ''
  try {
    // 默认位置
    mode = probe(path.join(dataRoot, 'projects', projectId))
    // 用户给项目换过文件夹（userdata/project-roots.json 里是 id → 绝对路径）。
    // 不看这张表的话，放在 E:\AI小说文件 下的书永远归不到 novel，
    // 「用量」页就一直是 0（用户 m37076：agent 界面用了 28.1 万，设置里空着）。
    if (!mode) {
      const custom = customRootOf(dataRoot, projectId)
      if (custom) mode = probe(custom)
    }
  } catch {
    /* 读不到就当未知 */
  }
  modeCache.set(key, mode)
  return mode
}

/**
 * 自定义项目根：userdata/project-roots.json 里 id → 绝对路径。
 * 按 mtime 缓存 —— 用量页 4 秒轮询一次，不该每次都读盘解析。
 */
const rootsCache = new Map()
function customRootOf(dataRoot, projectId) {
  const f = path.join(dataRoot, 'project-roots.json')
  let mtime = 0
  try {
    mtime = fs.statSync(f).mtimeMs
  } catch {
    return ''
  }
  let entry = rootsCache.get(f)
  if (!entry || entry.mtime !== mtime) {
    try {
      entry = { mtime, map: JSON.parse(fs.readFileSync(f, 'utf8')) || {} }
    } catch {
      entry = { mtime, map: {} }
    }
    rootsCache.set(f, entry)
  }
  const v = entry.map && entry.map[projectId]
  return typeof v === 'string' ? v : ''
}

/**
 * 聚合。返回结构与「用量」页一一对应。
 *
 * @param {string} dataRoot
 * @param {object} opts {days: 1|7|30|0(全部), model: ''|模型名, mode: ''|'drama'|'novel', now: 毫秒}
 *   mode 为空表示不按模式过滤（诊断用）；页面永远传当前模式 —— 用户要求两个模式分开算。
 */
export function summary(dataRoot, opts = {}) {
  const days = Number(opts.days ?? 1)
  const model = String(opts.model || '')
  const mode = String(opts.mode || '')
  const now = Number(opts.now) || Date.now()
  const since = days > 0 ? now - days * DAY : 0

  /**
   * 定价表：{ '<模型名>': {in: 元/百万输入, out: 元/百万输出}, __default: {...} }。
   * 没配任何单价时 costOf 返回 null —— 界面显示「—」，不是 0。
   */
  const pricing = opts.pricing && typeof opts.pricing === 'object' ? opts.pricing : {}
  const costOf = (m, i, o) => {
    const p = pricing[m] || pricing.__default
    if (!p) return null
    const pin = Number(p.in)
    const pout = Number(p.out)
    if (!Number.isFinite(pin) && !Number.isFinite(pout)) return null
    return ((i || 0) * (Number.isFinite(pin) ? pin : 0) + (o || 0) * (Number.isFinite(pout) ? pout : 0)) / 1e6
  }

  const rows = readAll(dataRoot).filter((r) => {
    if (r.t < since) return false
    if (model && r.m !== model) return false
    // 按模式过滤：没有项目上下文的记录（连通性探测之类）不属于任何模式，
    // 两个页面都不显示 —— 把它们算进任何一边都是错的。
    if (mode && modeOf(dataRoot, r.j) !== mode) return false
    return true
  })

  let input = 0
  let output = 0
  let cached = 0
  const byModel = new Map()
  const byProvider = new Map()
  const byProject = new Map()
  const bySession = new Map()
  const byHour = new Map()

  for (const r of rows) {
    input += r.i || 0
    output += r.o || 0
    cached += r.c || 0
    const add = (map, key, label) => {
      if (!key) return
      const cur = map.get(key) || { key, label, input: 0, output: 0, cached: 0, requests: 0 }
      cur.input += r.i || 0
      cur.output += r.o || 0
      cur.cached += r.c || 0
      cur.requests += 1
      map.set(key, cur)
    }
    add(byModel, r.m, r.m)
    add(byProvider, r.p, r.p)
    add(byProject, r.j, r.j)
    add(bySession, r.s, r.s)
    // 趋势按小时分桶（1d 看小时，更长看天）
    // 桶的粒度跟着时间范围走：1 天内按 10 分钟、一周内按小时、再长按天。
    // 原来 1 天也按小时分桶，两次调用落在同一小时就只剩一个点，趋势图等于没有（用户 m35911）。
    const bucketMs = days <= 1 ? 600000 : days <= 7 ? 3600000 : DAY
    const b = Math.floor(r.t / bucketMs) * bucketMs
    byHour.set(b, (byHour.get(b) || 0) + (r.i || 0) + (r.o || 0))
  }

  const total = input + output
  const list = (map) =>
    [...map.values()]
      .map((x) => ({
        ...x,
        total: x.input + x.output,
        cacheRate: x.input > 0 ? Math.round((x.cached / x.input) * 1000) / 10 : 0,
        // 费用按模型单价算（元 / 百万 token）。没配单价的模型返回 null，
        // 界面显示「—」而不是 0 —— 0 会被误读成「免费」。
        cost: costOf(x.key, x.input, x.output),
      }))
      .sort((a, b) => b.total - a.total)

  const hourly = [...byHour.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, v]) => ({ t, total: v }))

  // 总费用：只要有任何一个模型没配单价，就标记为「不完整」——
  // 把部分模型的价格加起来当总数会误导人。
  let cost = 0
  let costComplete = true
  let costPriced = 0
  for (const r of rows) {
    const c = costOf(r.m, r.i || 0, r.o || 0)
    if (c == null) costComplete = false
    else {
      cost += c
      costPriced += 1
    }
  }

  return {
    range: { days, since, until: now },
    totals: {
      requests: rows.length,
      input,
      output,
      cached,
      total,
      // 命中率 = 缓存命中 / 输入。没有输入就没有意义，返回 null 让界面显示「—」。
      hitRate: input > 0 ? Math.round((cached / input) * 1000) / 10 : null,
      cost: costPriced > 0 ? Math.round(cost * 10000) / 10000 : null,
      costComplete,
    },
    hourly,
    byModel: list(byModel),
    byProvider: list(byProvider),
    byProject: list(byProject),
    bySession: list(bySession),
  }
}
