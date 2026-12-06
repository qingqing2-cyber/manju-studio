/**
 * 漫剧工坊 —— 小说模式：分工模型
 *
 * 写一本书有四种活，对模型的要求完全不同：
 *   定结构 —— 理解力强，要想得清（定卷纲、生成蓝图）
 *   写正文 —— 文笔好、能写长（写这一章 3000 字）
 *   改错   —— 快、准、看得细（查错别字、查前后矛盾、去 AI 味）
 *   判结构 —— 稳定、结构化输出（校验蓝图、抽取线索）
 *
 * 一个模型全包当然行，但一本 200 章的书，开销大头在「写」和「改」上。分工的意思是
 * 把便宜快的那个派给检查与抽取，正文依旧用好模型 —— 质量不掉，账单掉一大截。
 *
 * 这一版只负责「存 + 让人选」：值存在 <书>/模型分工.json，空串表示跟随默认。
 * 真正按槽位选模型的是本文件的 resolveStageLlm()。
 *
 * 两条硬规矩（2026-12-04）：
 *   两级，只有两级 —— 槽位配了就按槽位，没配就跟当前默认通道。没有第三级。
 *   没有 fallback 链 —— 槽位指到一条不存在的通道，或者问了一个不认识的 stage，
 *   直接抛错让人看见。静默降级最坏：用户只会觉得「今天模型变笨了」，而实际上
 *   系统悄悄换了个小模型在写他的书。
 */

import fs from 'node:fs'
import path from 'node:path'
import { novelRoot } from './novel-fs.js'
import * as store from './store.js'

const FILE = '模型分工.json'

/** 四个槽。label 与 hint 就是设置界面上那一行字，别在界面里另写一遍。 */
export const STAGES = Object.freeze([
  {
    key: 'structure',
    label: '定结构',
    hint: '定卷纲、生成章纲与蓝图。要理解力强、想得清楚。',
  },
  {
    key: 'draft',
    label: '写正文',
    hint: '一章一章往下写。要文笔好、能写长，通常用最贵的那个。',
  },
  {
    key: 'check',
    label: '查与改',
    hint: '查错别字、查前后矛盾、去 AI 味。要快，答案要短。',
  },
  {
    key: 'judge',
    label: '判结构',
    hint: '校验蓝图、从正文里抽线索。要稳定、按格式输出，不需要文采。',
  },
])

const KEYS = STAGES.map((s) => s.key)

export function emptyRouting() {
  const o = {}
  for (const k of KEYS) o[k] = ''
  return o
}

export function normalizeRouting(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const o = emptyRouting()
  for (const k of KEYS) o[k] = String(src[k] ?? '').trim().slice(0, 200)
  return o
}

function file(projectId) {
  return path.join(novelRoot(projectId), FILE)
}

/** 读。读不出来返回空（全部跟随默认），不写盘。 */
export function readRouting(projectId) {
  try {
    return normalizeRouting(JSON.parse(fs.readFileSync(file(projectId), 'utf8')))
  } catch {
    return emptyRouting()
  }
}

export function writeRouting(projectId, patch = {}) {
  const next = normalizeRouting({ ...readRouting(projectId), ...patch })
  const f = file(projectId)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  fs.renameSync(tmp, f)
  return next
}

function routingError(code, message, extra = {}) {
  const e = new Error(message)
  e.code = code
  Object.assign(e, extra)
  return e
}

function labelOf(stage) {
  return STAGES.find((s) => s.key === stage)?.label ?? stage
}

/**
 * 某一类活该用哪个模型。**两级，没有第三级**：
 *
 *   槽位配了   → 按槽位（通道 + 可选模型名）
 *   槽位没配   → 跟当前默认通道
 *
 * 失败就失败，不兜底：
 *   - 不认识的 stage   → ROUTING_STAGE_UNKNOWN
 *   - 槽位指向已不存在的通道 → ROUTING_PROVIDER_UNKNOWN
 *   - 一条通道都没配     → ROUTING_NO_PROVIDER
 *
 * 为什么不静默降级：用户看到的是「今天写出来的东西变差了」，而不是「系统偷偷换了个
 * 小模型」。让错误在这里炸出来，界面上写清是哪一槽、去哪改，比让他猜三天强。
 *
 * @returns {{level:'stage'|'default', stage:string, stageLabel:string, ref:string, llm:object}}
 */
export function resolveStageLlm(projectId, stage, cfg = store.loadConfig()) {
  if (!KEYS.includes(stage)) {
    throw routingError(
      'ROUTING_STAGE_UNKNOWN',
      `不认识的模型分工槽位「${stage}」。现有的只有：${KEYS.map((k) => `${k}（${labelOf(k)}）`).join('、')}。`,
      { stage },
    )
  }
  const providers = cfg?.llm?.providers ?? {}
  if (!Object.keys(providers).length) {
    throw routingError(
      'ROUTING_NO_PROVIDER',
      '还没有配任何模型通道：请到「设置 → 模型」里先加一条，再回来分工。',
      { stage },
    )
  }

  const raw = String(readRouting(projectId)[stage] || '').trim()
  const ref = splitModelRef(raw)

  // 槽位指到一条不存在的通道：说清是哪一槽、哪个 id，别让它退化成本地空配置。
  if (ref?.providerId && !providers[ref.providerId]) {
    throw routingError(
      'ROUTING_PROVIDER_UNKNOWN',
      `「${labelOf(stage)}」这一槽配的通道「${ref.providerId}」已经不在设置里了（被删了或改过 id）。` +
        '请到「设置 → 模型分工」重新选一次，或把它清空改用默认通道。',
      { stage, providerId: ref.providerId },
    )
  }

  const base = store.resolveLlm(cfg, ref?.providerId || '')
  if (!providers[base.providerId]) {
    throw routingError(
      'ROUTING_PROVIDER_UNKNOWN',
      `默认通道「${base.providerId || '(空)'}」已经不在设置里了。请到「设置 → 模型」重新选一条默认通道。`,
      { stage, providerId: base.providerId },
    )
  }

  const llm = ref?.model ? { ...base, model: ref.model } : base
  return { level: raw ? 'stage' : 'default', stage, stageLabel: labelOf(stage), ref: raw, llm }
}

/**
 * 把「某一步在干哪种活」认出来。
 *
 * 没有哪个调用会自己声明 stage —— 那等于让每个调用点抄一遍业务分类，抄错一次就
 * 静默用错模型。这里按**上一次真的做了什么**推：刚写完一章，这一轮还是写；
 * 刚校验完蓝图，这一轮是判结构。认不出就按「写正文」算：小说模式的默认活就是写。
 */
const TOOL_STAGE = Object.freeze([
  // 顺序即优先级：先认得动的「写」，再认「定结构」「查改」。
  // 注意这里**不用行首锚定** —— 工具名是「动词_宾语」（save_blueprint、read_blueprint、
  // plant_thread），锚了 ^ 之后 save_/read_ 开头的全落到默认的 draft，分工就成了摆设。
  [/write_chapter|append_text|chapter_write|manuscript_write|write_manuscript|save_chapter/i, 'draft'],
  [
    /blueprint|outline|volume|chapter_plan|threads_plan|plan_[a-z]|structure|thread|search_library|library/i,
    'structure',
  ],
  [/check|review|continuity|polish|proof|deslop|style_check|audit/i, 'check'],
  [/judge|decide|score|validate|extract_[a-z]/i, 'judge'],
])

export function stageForTool(name = '') {
  const n = String(name || '')
  if (!n) return 'draft'
  for (const [re, stage] of TOOL_STAGE) if (re.test(n)) return stage
  return 'draft'
}

/**
 * 这一轮该按哪个 stage 挑模型。
 *
 * 看 agent 状态里最后一条工具记录，而不是看用户这句说了什么：用户说「接着写」和
 * 「把这段改通顺」在字面上都像写，但上一轮的工具已经说明了上一轮在干哪种活。
 */
export function pickStage(st = {}) {
  const hist = Array.isArray(st?.history) ? st.history : []
  for (let i = hist.length - 1; i >= 0; i--) {
    const t = hist[i]
    if (t?.role === 'tool' && t?.tool) return stageForTool(t.tool)
  }
  return 'draft'
}

/**
 * `providerId|model` → `{ providerId, model }`。
 *
 * 设置界面的下拉存的就是这个格式（同一个模型名在两家通道上不是同一个东西）。
 * 只有一段时当模型名处理，通道沿用默认。
 */
export function splitModelRef(ref = '') {
  const s = String(ref || '').trim()
  if (!s) return null
  const i = s.indexOf('|')
  if (i < 0) return { providerId: '', model: s }
  return { providerId: s.slice(0, i).trim(), model: s.slice(i + 1).trim() }
}