/**
 * 模型清单的「探活」——问服务商现在到底还认哪些模型。
 *
 * 为什么要有这个文件：
 *   内置清单是写死在代码里的，服务商下架模型的速度比我们发版快得多。
 *   用户点开设置，选中的还是三个月前就 404 的 id，报错文案却是
 *   「服务商那边没有这个模型」—— 这不该由用户去猜。
 *
 * 做法：
 *   进设置/启动时后台探一次（只打 /models，不花 token），把实时清单存进
 *   config.modelLive。界面取清单时按「实时 → 内置」的顺序取。
 *
 * 两条纪律：
 *   ① 探不到就退回内置清单，绝不因为一次网络失败把选项清空；
 *   ② 只自动切换「内置清单里有、服务商现在没有了」的模型 ——
 *      用户手填的那种（两边清单里都没有）一律不动，那是他自己的选择。
 */

import { loadConfig, patchConfig } from './store.js'
import { fetchModels, builtinModels } from './models.js'
import { chat } from './llm.js'
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const KINDS = ['llm', 'image', 'video', 'tts']
/** 同一个通道 10 分钟内不重复探：换 tab、重开设置页都不该猛打服务商。 */
const MIN_GAP = 10 * 60 * 1000

/**
 * 本机网关（magpie）的缓存只有 2 秒。
 *
 * 用户 2026-11-21 报「路由不全，而且不能自动更新 —— 我创建了新路由、
 * 把路由里的模型顺序调了，软件里一点变化都没有」：根因就是这条 10 分钟闸。
 * magpie 的 group/* 是**用户自己在网关里编的**，不是服务商下发的固定清单，
 * 它随时会变；对本地网关来说缓存不是省事，是撒谎。2 秒只用来挡连续两次
 * 渲染打同一枪。
 */
const MIN_GAP_LOCAL_GW = 2000
const LOCAL_GATEWAY = /^magpie($|-)/i

function gapFor(providerId) {
  return LOCAL_GATEWAY.test(providerId) ? MIN_GAP_LOCAL_GW : MIN_GAP
}
/** 单通道探测超时。本地通道（ollama/comfyui）没起时不能把整轮拖死。 */
const TIMEOUT = 12000

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: `探测超时（${ms / 1000}s）` }), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function blockOf(cfg, kind) {
  return cfg[kind]
}

/** 读缓存里某个通道的实时清单（没探过就是 undefined）。 */
export function liveFor(kind, providerId) {
  const cfg = loadConfig()
  return cfg.modelLive?.[`${kind}:${providerId}`]
}

/** 缓存新鲜度：同一次会话里别重复探（本机网关只给 2 秒，见 gapFor）。 */
export function liveIsFresh(entry, now = Date.now(), gap = MIN_GAP) {
  return Boolean(entry?.ok && now - Number(entry.at || 0) < gap)
}

/**
 * 探一轮。
 *
 * @param {object} opts
 * @param {boolean} opts.force  忽略 10 分钟缓存，强制重探
 * @param {string}  opts.kind   只探这一类通道（缺省四类全探）
 * @param {string}  opts.providerId 只探这一家（需同时给 kind）
 * @param {boolean} opts.fixActive 当前选中的模型已下线时自动切（默认 true）
 */
export async function probeModels({ force = false, kind = null, providerId = null, fixActive = true } = {}) {
  const cfg = loadConfig()
  const now = Date.now()
  const patchLive = {}
  const probed = []
  const switched = []

  for (const k of KINDS) {
    if (kind && k !== kind) continue
    const block = blockOf(cfg, k)
    if (!block?.providers) continue
    for (const [pid, p] of Object.entries(block.providers)) {
      if (providerId && pid !== providerId) continue
      const key = `${k}:${pid}`
      const cached = cfg.modelLive?.[key]
      if (!force && liveIsFresh(cached, now, gapFor(pid))) {
        probed.push({ kind: k, providerId: pid, ok: true, count: cached.ids?.length ?? 0, cached: true })
        continue
      }
      // 本地 Ollama：服务没起也要知道「下载了哪些」。直接扫磁盘，
      // 比等 /models 超时快得多，也不会因为服务没开就把下拉退回预置名。
      if (k === 'llm' && pid === 'ollama') {
        const local = localOllamaModels()
        if (local.length) {
          patchLive[key] = { ids: local, meta: { local: true }, at: now, ok: true }
          probed.push({ kind: k, providerId: pid, ok: true, count: local.length, local: true })
          if (fixActive && p.model && !local.includes(p.model)) {
            const cur = String(p.model)
            const next = pickReplacement(cur, local) || local[0]
            if (next && next !== cur) {
              cfg.llm.providers[pid].model = next
              switched.push({ kind: k, providerId: pid, from: cur, to: next })
            }
          }
          continue
        }
      }

      // 本地通道没起时 fetch 会等到超时；先用短超时挡一层
      const res = await withTimeout(
        fetchModels(k, pid, p.apiKey, p.baseUrl, p.launchPath).catch((e) => ({ ok: false, reason: String(e?.message || e) })),
        TIMEOUT,
      ).catch((e) => ({ ok: false, reason: String(e?.message || e) }))

      if (res?.ok && Array.isArray(res.models) && res.models.length) {
        patchLive[key] = {
          ids: res.models,
          meta: res.meta || {},
          // magpie 的路由组有「自己起的名字」（display_name，如「免费小说」），
          // id 只有 group/group，光看 id 认不出哪条路由 —— 一起存下来给下拉当标签。
          ...(res.labels ? { labels: res.labels } : {}),
          at: now,
          ok: true,
        }
        probed.push({ kind: k, providerId: pid, ok: true, count: res.models.length, free: res.freeCount || 0 })

        // 只收拾「内置清单里有、服务商现在没有了」的那种。
        // 用户手填的 id 两边都不在，属于他自己的选择，不动。
        if (fixActive && p.model) {
          const builtin = new Set(builtinModels(k, pid))
          const alive = new Set(res.models)
          const cur = String(p.model)
          if (builtin.has(cur) && !alive.has(cur)) {
            // 不在 /models 里**不等于**已经下线：实测 deepseek 的 /models 只列
            // deepseek-flash / deepseek-v4-pro，但 deepseek-chat 照样能调通，
            // 而它恰好是最稳的那个。所以先真问一句，能回话就留着，
            // 顺手把它补回实时清单，免得下次打开设置自己的模型从下拉里消失。
            const stillWorks = k === 'llm' ? await pingLlm(pid, cur, p) : true
            if (stillWorks) {
              if (!res.models.includes(cur)) res.models.push(cur)
              patchLive[key] = {
          ids: res.models,
          meta: res.meta || {},
          // magpie 的路由组有「自己起的名字」（display_name，如「免费小说」），
          // id 只有 group/group，光看 id 认不出哪条路由 —— 一起存下来给下拉当标签。
          ...(res.labels ? { labels: res.labels } : {}),
          at: now,
          ok: true,
        }
              probed.push({ kind: k, providerId: pid, ok: true, count: res.models.length, keptModel: cur })
            } else {
              // 挑替代品不能闭眼取第一个：服务商清单里常混着 TTS/ASR/重排这类
              // 根本不能聊天的 id（stepfun 的清单前几个全是语音模型，实测被选中过）。
              // 先按「原模型名的前缀」找同族，找不到再取第一个看着能用的。
              const next = pickReplacement(cur, res.models)
              if (next && next !== cur) {
                if (k === 'llm') cfg.llm.providers[pid].model = next
                else if (k === 'image') cfg.image.providers[pid].model = next
                else if (k === 'video') cfg.video.providers[pid].model = next
                else if (k === 'tts') cfg.tts.providers[pid].model = next
                // from 必须在改之前取：p 是 cfg 里的同一个对象，改完再读就成了新值。
                switched.push({ kind: k, providerId: pid, from: cur, to: next })
              }
            }
          }
        }
      } else {
        // 探不到就**什么都不写**：缓存里留着上一轮的结论（如果有），
        // 界面继续用内置清单。一次网络抖动不该让下拉变空。
        probed.push({ kind: k, providerId: pid, ok: false, reason: String(res?.reason || '未知原因').slice(0, 120) })
      }
    }
  }

  const patch = {}
  if (Object.keys(patchLive).length) patch.modelLive = patchLive
  if (switched.length) {
    // 「哪个模型被换掉了」要留下来给界面说一声 —— 用户得知道自己选的模型
    // 已经不在了，而不是某天突然发现模型名变了。
    const notes = { ...(cfg.modelLiveNotes || {}) }
    for (const sw of switched) {
      notes[`${sw.kind}:${sw.providerId}`] = { from: sw.from, to: sw.to, at: now }
    }
    // 只留最近 20 条，别把 config 撑大
    const trimmed = Object.entries(notes).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, 20)
    patch.modelLiveNotes = Object.fromEntries(trimmed)

    for (const sw of switched) {
      const k = sw.kind
      patch[k] = patch[k] || { providers: {} }
      patch[k].providers[sw.providerId] = { ...(patch[k].providers[sw.providerId] || {}), model: sw.to }
    }
  }
  if (Object.keys(patch).length) patchConfig(patch)

  return { ok: true, probed, switched, at: now }
}

/**
 * 真发一句话问「这个模型还能不能聊」。
 *
 * 存在的理由：/models 列表和「能不能调用」不是一回事。deepseek 的列表里
 * 没有 deepseek-chat，但它是这家最好用的一个 —— 只看列表就会把能用的换掉。
 * 只花几个 token，换掉一次误判。
 */
async function pingLlm(providerId, model, provider) {
  try {
    const res = await withTimeout(
      chat({
        llm: {
          providerId,
          model,
          apiKey: provider?.apiKey,
          baseUrl: provider?.baseUrl,
          maxTokens: 8,
          thinkingOff: true,
        },
        messages: [{ role: 'user', content: 'ping' }],
      }),
      15000,
    )
    // chat() 成功返回 {text, raw, usage, model}；超时那条走的是 {ok:false}
    return Boolean(res && res.ok !== false)
  } catch {
    return false
  }
}

/** 给界面用的：整份缓存（按 `kind:providerId` 存，形状很小）。 */
export function liveSnapshot() {
  const cfg = loadConfig()
  return cfg.modelLive || {}
}/** 不可能是「能聊天的模型」的那些 id（语音、识图以外的旁路服务）。 */
/** 识图/多模态型号：能聊天但不该拿它做纯文字活。 */
/** 专用型模型：能回话，但它的本职不是「聊天、写东西」。 */
const SPECIAL_PURPOSE = /gui|agent|router|coder|code-|math|search|browse/i

/** 识图/多模态型号：能聊天但不该拿它做纯文字活。 */
const VISION_MODEL = /vision|vl|-4v|multimodal|omni/i

const NOT_A_CHAT_MODEL = /tts|asr|speech|audio|voice|whisper|embed|rerank|bge-|m3e-|^dr-|ocr|moderation|image|video/i

/**
 * 本地 Ollama 到底下了哪些模型 —— 直接读磁盘，不用等它启动。
 *
 * 「已下线」在本地没有意义，对应的是「没下载」。而 Ollama 没跑的时候
 * 它的 /models 打不通，用户点开设置看到的还是一串没下过的预置名
 * （qwen3:14b、deepseek-r1:32b 这种），选了就报错。
 *
 * 清单目录：$OLLAMA_MODELS/manifests/registry.ollama.ai/library/<模型名>/<tag>
 * 一个空文件一个 tag，所以扫目录就够了，几毫秒。
 */
function localOllamaModels() {
  const roots = [
    process.env.OLLAMA_MODELS,
    join(homedir(), '.ollama', 'models'),
  ].filter(Boolean)
  const base = roots.map((r) => join(r, 'manifests', 'registry.ollama.ai', 'library')).find((d) => existsSync(d))
  if (!base) return []
  const out = []
  let names = []
  try { names = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] }
  for (const name of names) {
    let tags = []
    try { tags = readdirSync(join(base, name), { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name) } catch { continue }
    for (const tag of tags) {
      const id = tag === 'latest' ? name : `${name}:${tag}`
      // 嵌入/重排模型下下来了也聊不了天，别让它们进下拉
      if (!NOT_A_CHAT_MODEL.test(name)) out.push(id)
    }
  }
  return out.sort()
}

/**
 * 原模型下线了，从实时清单里挑一个顶上。
 *
 * 不是闭眼取第一个 —— 服务商的 /models 里混着 TTS/ASR/重排，
 * stepfun 实测就被自动换成了 `step-asr`（一个语音识别模型）。
 * 顺序：同族前缀 → 去掉明显不能聊天的 → 原样第一个。
 */
function pickReplacement(oldId, ids) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : []
  if (!list.length) return ''
  const usable = list.filter((id) => !NOT_A_CHAT_MODEL.test(id))
  const pool = usable.length ? usable : list
  // 识图模型能聊天，但拆镜/写台词这种纯文字活用它既贵又没必要。
  // 只有实在没有纯文本模型时才退一步选它。
  const textOnly = pool.filter((id) => !VISION_MODEL.test(id))
  // 再把「专用干活的」排后面：step-gui 是操作界面的、router 是分流的，
  // 拿它们拆镜写台词属于用错工具（实测 step-gui 会把「ping」解释成 ping 命令教程）。
  const general = textOnly.filter((id) => !SPECIAL_PURPOSE.test(id))
  const pref = general.length ? general : textOnly.length ? textOnly : pool
  // 「同族」：deepseek-flash 下线 → 优先 deepseek-*；glm-4.6 → glm-*
  const family = String(oldId).split(/[-.:/]/)[0].toLowerCase()
  const same = pref.find((id) => String(id).toLowerCase().startsWith(family))
  return same || pref[0] || ''
}
