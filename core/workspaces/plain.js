/**
 * 工作区 / 任务中心的人话渲染。
 *
 * 用户 2026-11-15 的原话：「输出的文字不是大白话，都看不懂」。
 * 所以这里的原则只有一条：**给人看的是句子，不是 JSON**。
 * 原始数据一律不进这里，只把「多少章、多少镜、哪几镜没画、AI 准备怎么剪」讲清楚。
 *
 * 纯函数、零 IO、零模型、零网络。
 */

const s = (v) => (v == null ? '' : String(v))
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/** 把 S03 / C01-S03 / 3 镜 这几种写法统一成「S03」。 */
function normShotId(raw, chapterId = '') {
  const t = s(raw).trim().toUpperCase()
  if (!t) return ''
  const m = t.match(/S(\d+)/)
  if (!m) return ''
  const n = String(Number(m[1])).padStart(2, '0')
  const ch = (t.match(/C(\d+)/) || [])[1]
  return ch ? `C${String(Number(ch)).padStart(2, '0')}-S${n}` : `S${n}`
}

/** 读画布 → 一句段结构说明。 */
export function plainCanvas(report) {
  const r = report && typeof report === 'object' ? report : {}
  const c = r.counts || {}
  const nodes = Array.isArray(r.nodes) ? r.nodes : []
  const shots = nodes.filter((n) => n?.type === 'shot')
  const empty = shots.filter((n) => n?.data && n.data.hasVisual === false)
  const lines = []
  lines.push(`这个项目现在有 ${num(c.chapters)} 章、${num(c.shots)} 个镜头、${num(c.characters)} 个角色。`)
  if (shots.length) {
    lines.push(`这一页列了 ${shots.length} 个镜头。`)
  }
  if (empty.length) {
    lines.push(`其中 ${empty.length} 镜还没写画面描述：${empty.slice(0, 12).map((n) => s(n.label || n.id)).join('、')}${empty.length > 12 ? ` 等 ${empty.length} 镜` : ''}。这几镜现在去出图会直接报错，先补画面。`)
  } else if (shots.length) {
    lines.push('这一页的镜头都写了画面描述，可以往下走。')
  }
  if (r.hasMore) lines.push('（画布还有下一页，这里只讲了这一页。）')
  if (r.error) lines.push(`没读成：${s(r.error)}`)
  return lines.join('\n')
}

/** 本地工作流 → 人话结论。 */
export function plainWorkflow(report) {
  const r = report && typeof report === 'object' ? report : {}
  const steps = Array.isArray(r.steps) ? r.steps : []
  const lines = []
  const name = s(r.workflowId) || '结构体检'
  lines.push(`跑完了「${name}」，一共 ${steps.length} 步：`)
  for (const st of steps) {
    const res = st?.result && typeof st.result === 'object' ? st.result : {}
    const bits = []
    if (Array.isArray(res.chapters)) bits.push(`读到 ${res.chapters.length} 章`)
    if (res.shots != null) bits.push(`${num(res.shots)} 镜里有 ${num(res.withVisual)} 镜写了画面`)
    if (Array.isArray(res.characters)) bits.push(`${res.characters.length} 个角色，其中 ${num(res.withRefs)} 个有身份参考图`)
    if (Array.isArray(res.emptyVisualShots)) {
      bits.push(res.emptyVisualShots.length
        ? `${res.emptyVisualShots.length} 镜没写画面：${res.emptyVisualShots.slice(0, 10).join('、')}`
        : '没有空画面的镜头')
    }
    if (Array.isArray(res.missing)) {
      bits.push(res.missing.length
        ? `${res.missing.length} 个角色上了分镜但没建卡：${res.missing.join('、')}`
        : '上分镜的角色都建了卡')
    }
    if (res.note) bits.push(s(res.note))
    lines.push(`· ${s(st?.label || st?.id)}：${bits.length ? bits.join('；') : '完成'}`)
  }
  if (r.error) lines.push(`没跑成：${s(r.error)}`)
  return lines.join('\n')
}

/** 方法论清单 → 人话。 */
export function plainMethods(report) {
  const r = report && typeof report === 'object' ? report : {}
  const list = Array.isArray(r.methods) ? r.methods : []
  const lines = [`随软件带了 ${num(r.total) || list.length} 篇方法论。`]
  if (list.length) {
    lines.push(`前几篇：${list.slice(0, 8).map((m) => (typeof m === 'string' ? m : s(m?.path || m?.label))).join('、')}`)
    if (list.length > 8) lines.push(`还有 ${list.length - 8} 篇，可以让 Agent 直接读全文。`)
  }
  return lines.join('\n')
}

/** 能力清单 → 人话。 */
export function plainDescribe(report) {
  const r = report && typeof report === 'object' ? report : {}
  const list = Array.isArray(r.capabilities) ? r.capabilities : []
  const lines = [`这个工作区内置 ${list.length} 项能力：`]
  for (const c of list) {
    lines.push(`· ${s(c?.label || c?.name)}${c?.description ? `：${s(c.description)}` : ''}`)
  }
  return lines.join('\n')
}

/** 引擎状态 → 人话。 */
export function plainEngine(report) {
  const r = report && typeof report === 'object' ? report : {}
  if (r.ok === false) {
    return `剪辑引擎状态读不出来。${s(r.hint) || '这版剪片走内置 ffmpeg，不需要另外装东西；如果一直报这个，去设置里看「剪辑引擎」。'}`
  }
  const lines = [
    '剪辑引擎可用。',
    r.bundled ? '用的是随软件一起发的那份，不用你另外装。' : `用的是这一份：${s(r.path)}`,
    '它能做多轨、转场、倍速、蒙版；没装它也能剪，会退成本地 ffmpeg（只能顺序拼 + 叠化）。',
    '这里只查文件，不启动外部程序。',
  ]
  return lines.join('\n')
}

/**
 * 这一章有哪些镜能剪 → 人话。
 *
 * 数据来自剪辑师那支 edit_timeline（同一个函数、同一份事实），
 * 这里只负责把它讲成人话，不重复算一遍。
 */
export function plainTimeline(report) {
  const r = report && typeof report === 'object' ? report : {}
  const count = num(r.count)
  if (!count) {
    return `这一章还没有出好的视频，剪不了空的东西。先把镜头出完（主界面「视频」那栏），再来剪。`
  }
  const lines = [`这一章有 ${count} 镜能剪，加起来大约 ${num(r.totalSeconds).toFixed(1)} 秒。`]
  const rows = Array.isArray(r.shots) ? r.shots : []
  if (rows.length) {
    lines.push('前几镜：')
    for (const row of rows.slice(0, 10)) lines.push(`· ${s(row)}`)
    if (rows.length > 10) lines.push(`（还有 ${rows.length - 10} 镜，展开原始返回看全部）`)
  }
  lines.push('这份清单和剪辑师看到的完全一样 —— 它就是用同一个函数算的。')
  return lines.join('\n')
}

/**
 * 把「人话的剪辑要求」拆成能执行的动作。
 *
 * 这是本地的规则解析，不调模型：用户说「砍第 3 镜 / 压到 90 秒 / 过场压短」，
 * 直接映射成 cutShots / targetSeconds / tightenPassing，马上能拿去排 EDL。
 */
export function parseEditIntent(text) {
  const raw = s(text)
  const cutShots = []
  // 「第 3 镜」「S03」「C01-S03」都认
  const patterns = [
    /第\s*(\d+)\s*镜/g,
    /\bS(\d+)\b/gi,
    /\bC(\d+)\s*-\s*S(\d+)\b/gi,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(raw))) {
      const id = m[2] ? normShotId(`C${m[1]}-S${m[2]}`) : normShotId(`S${m[1]}`)
      if (id && !cutShots.includes(id)) cutShots.push(id)
    }
  }
  // 只有说了「砍 / 删 / 去掉」才真的算砍；「保留第 3 镜」不该被当成砍
  const wantsCut = /砍|删|去掉|不要|拿掉/.test(raw)
  const keepOnly = /保留|留着|别动/.test(raw)
  const finalCuts = wantsCut && !keepOnly ? cutShots : []

  let targetSeconds = 0
  const dur = raw.match(/(?:压到|剪到|总长|总共|控制在|变成)\s*(\d+(?:\.\d+)?)\s*秒/)
  if (dur) targetSeconds = Math.round(Number(dur[1]))

  return {
    cutShots: finalCuts,
    targetSeconds,
    tightenPassing: /过场|空镜|拖|冗|压短|紧凑/.test(raw),
    raw,
  }
}

/** 把解析结果说回给用户听，确认它理解对了。 */
export function plainEditIntent(intent, ctx = {}) {
  const i = intent && typeof intent === 'object' ? intent : {}
  const lines = []
  const chapter = s(ctx.chapterId) || '这一章'
  lines.push(`我按这个理解来剪${chapter}：`)
  if (i.cutShots?.length) lines.push(`· 砍掉 ${i.cutShots.join('、')}`)
  else lines.push('· 不砍任何镜头，全部保留')
  if (i.tightenPassing) lines.push('· 把过场和空镜压短一些')
  if (i.targetSeconds) lines.push(`· 总长压到大约 ${i.targetSeconds} 秒`)
  lines.push('（这是本地按你说的拆出来的执行清单，没有调模型；真要出片还得回主界面点成片。）')
  return lines.join('\n')
}
