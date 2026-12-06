/**
 * 能力页（设置 → 能力）。
 *
 * 为什么单独一个文件，而不是塞进 app.js：
 *   这个软件有两个界面壳 —— 短剧的 app.js 和小说模式的 novel-settings.js，两者互不
 *   import（各自带一套 el/toast/api）。把这一页写进任何一个壳里，另一个就得抄一份，
 *   抄完改一边忘一边。所以这里只写一份纯 DOM 逻辑，壳把 el / toast / api 传进来
 *   （跟 memory-ui.js 同一套写法）。
 *
 * 2026-12-04 用户实测后重写（v2），修的是三件「点了没用」的事：
 *   ① 详情原来画在页面最底下的一个独立块（#cap-detail）里 —— 点第 9 行，内容出现在
 *      第 13 行下面，中间隔着一屏，用户以为没反应。现在详情**挂在它自己那一行下面**，
 *      点谁展开谁，同时只开一个。
 *   ② 13 项里有 9 项行内一个按钮都没有（goal / ralph / subagent / tool-todo /
 *      recommendations / auto-review / plan-mode / token-meter / approval）。现在每一项
 *      都有「详情」，详情里有「当前状态 + 能点的操作 + 可改的设置」。
 *   ③ 用量、审批没有入口 —— 顶部加了两个直达按钮，点了自动展开对应分组并打开那一项。
 *
 * 这一页跟「插件」页的区别（用户最容易混淆的地方，界面上必须说清）：
 *   · 插件 = 文件型的，装在 userdata/plugins/<类型>/ 下，随时能卸；
 *   · 能力 = 写死在 core/dsh-lite/bundles/ 里的 15 个包，随软件发布，只能开/关。
 *   两者混在一页时，用户点开一个能力发现没有「卸载」按钮，会以为软件坏了。
 *   老插件那一档 2026-12-04 已从这一页摘掉（见 registry.groupOrder 的注释）。
 */

/** 分组顺序由主进程给（registry.GROUPS），这里只负责显示名以外的东西。 */
const GROUP_NOTE = {
  基础能力: 'Agent 主循环靠这些跑，不能关。',
  'Agent 核心': '决定 Agent 能干多大的活。关掉后对应工具下一轮就从工具表里消失。',
  界面与推荐: '只在界面上起作用，不影响 Agent 的能力边界。',
}

/** 顶部直达按钮 → 要打开哪一项。 */
const JUMP = {
  usage: 'token-meter',
  approval: 'approval',
}

/**
 * 每一项的「操作」按钮。
 *
 * 为什么写在前端而不是让每个 bundle 声明：
 *   这些按钮调的是 bundle 的 api（capCall），声明式的写法要多一层协议；
 *   而现在只有十来项、每项两三个按钮，直接写清楚更好读也更好改。
 *   加新能力时如果它有可点的操作，在这里加一条就行 —— 没有就只显示「详情」。
 *
 * 每项返回 [{ label, run(api, id, ctx) }]。
 */
function opsOf(id, page) {
  const call = (method, ...args) => page.api.capCall(id, method, ...args)
  const done = (text) => page.toast(text)
  const pick = (r) => (r?.ok ? r.data : (page.toast(r?.error || '没成功', 'error'), null))

  if (id === 'goal') {
    return [
      {
        label: '设目标',
        run: async () => {
          const text = await page.askText({
            title: '设一个目标',
            desc: '写成「什么算做完」，不是「去做什么」。例如：把前 20 章拆完并写出分集大纲。',
            placeholder: '什么算做完？',
            okText: '设为目标',
          })
          if (!text) return
          const r = await call('setObjective', text)
          if (!pick(r)) return
          done('目标已设定')
          await page.refresh()
        },
      },
      {
        label: '标记完成',
        run: async () => {
          const r = await call('markDone')
          if (!pick(r)) return
          done('目标已完成')
          await page.refresh()
        },
      },
      {
        label: '暂停 / 继续',
        run: async () => {
          const r = await call('togglePause')
          if (!pick(r)) return
          done('已切换')
          await page.refresh()
        },
      },
    ]
  }

  if (id === 'ralph') {
    return [
      {
        label: '停掉当前轮',
        run: async () => {
          const r = await call('cancel')
          if (!pick(r)) return
          done('已停')
          await page.refresh()
        },
      },
    ]
  }

  if (id === 'plan-mode') {
    return [
      {
        label: '打开 / 关闭方案模式',
        run: async () => {
          const st = pick(await call('status'))
          const r = await call('setOn', !(st?.on === true))
          if (!pick(r)) return
          done(st?.on ? '方案模式已关' : '方案模式已开：写操作会被挡，直到你批准')
          await page.refresh()
        },
      },
    ]
  }

  if (id === 'approval') {
    return [
      {
        label: '切审批档位',
        run: async () => {
          const st = pick(await call('detail'))
          const order = ['inherit', 'step', 'auto', 'never']
          const cur = order.includes(st?.level) ? st.level : 'inherit'
          const next = order[(order.indexOf(cur) + 1) % order.length]
          const r = pick(await call('setLevel', next))
          if (!r) return
          done(
            next === 'inherit'
              ? '审批档位：跟项目（默认）'
              : next === 'never'
                ? '审批档位：全自动，不再问'
                : next === 'auto'
                  ? '审批档位：只有出片才停'
                  : '审批档位：每步都停',
          )
          await page.refresh()
        },
      },
      {
        label: '开关补强',
        run: async () => {
          const st = pick(await call('detail'))
          const r = await call('setEnabled', !(st?.enabled === true))
          if (!pick(r)) return
          done(st?.enabled ? '审批补强已关' : '审批补强已开')
          await page.refresh()
        },
      },
      {
        label: '开关危险片段拦截',
        run: async () => {
          const st = pick(await call('detail'))
          const r = await call('setRisky', !(st?.risky === true))
          if (!pick(r)) return
          done(st?.risky ? '危险片段拦截已关' : '危险片段拦截已开')
          await page.refresh()
        },
      },
    ]
  }

  if (id === 'token-meter') {
    return [{ label: '刷新用量', run: async () => page.refresh() }]
  }

  if (id === 'session-search') {
    return [
      {
        label: '重建索引（增量）',
        run: async () => {
          const r = pick(await page.api.capRowAction('cap:rebuild-index'))
          if (!r) return
          done(`索引已重建：${r.docs ?? 0} 条文档`)
          await page.refresh()
        },
      },
      {
        label: '全量重建',
        run: async () => {
          const r = pick(await call('rebuild', { full: true }))
          if (!r) return
          done(`全量重建完成：${r.docs ?? 0} 条文档`)
          await page.refresh()
        },
      },
    ]
  }

  if (id === 'web-app') {
    return [
      {
        label: '开 / 关观察窗',
        run: async () => {
          const r = pick(await page.api.capRowAction('cap:web-toggle'))
          if (!r) return
          if (r.url) page.copyable(r.url)
          else done(r.running === false ? '观察窗已关' : '观察窗已开')
          await page.refresh()
        },
      },
    ]
  }

  // 下面几项没有可写的状态，但也不能只剩一个「详情」—— 至少给一个能按的键。
  // 一律走 bundle 自己的只读 api，读不到就照实说，不编结果。
  if (id === 'tool-todo') {
    return [
      {
        label: '看当前清单',
        run: async () => {
          const r = pick(await call('detail', page.projectId))
          if (!r) return
          if (r.ok === false) return done(r.why || '读不到清单', 'warn')
          const n = Array.isArray(r.todo?.items) ? r.todo.items.length : 0
          done(n ? `清单 ${n} 项，详情里看全文` : '清单是空的')
        },
      },
    ]
  }

  if (id === 'inspector-profile') {
    return [
      {
        label: '导出体检快照',
        run: async () => {
          const r = pick(await call('exportAll'))
          if (!r) return
          const n = Array.isArray(r.projects) ? r.projects.length : 0
          done(`快照已生成：${n} 个项目`)
        },
      },
    ]
  }

  if (id === 'recommendations') {
    return [
      {
        label: '重算下一步',
        run: async () => {
          await page.refresh()
          done('已按项目当前状态重算')
        },
      },
    ]
  }

  if (id === 'subagent') {
    return [
      {
        label: '刷新在跑的子任务',
        run: async () => {
          await page.refresh()
          done('已刷新')
        },
      },
    ]
  }

  if (id === 'auto-review') {
    return [
      {
        label: '刷新',
        run: async () => {
          await page.refresh()
          done('已刷新')
        },
      },
    ]
  }

  if (id === 'base') {
    return [
      {
        label: '跑体检探针',
        run: async () => {
          done('在查模型 / 端口 / 密钥 / 磁盘…')
          const r = pick(await call('probe'))
          if (!r) return
          const bad = (r.checks || []).filter((c) => !c.ok && !c.skipped)
          if (bad.length) done(bad.map((c) => `${c.label}：${c.why}`).join('；'), 'warn')
          else done(r.summary || '四项全过')
        },
      },
      {
        label: '刷新清单',
        run: async () => {
          await page.refresh()
          done('已刷新')
        },
      },
    ]
  }

  /**
   * 两个清单类能力（skill / MCP）的操作是同一件事：把**本软件自己的**当前清单拉一次报数。
   *
   * 为什么不给「打开目录」之类：这一页是开关页，用户点一下想知道的是
   * 「我这个模式下到底有几个能用」，不是去资源管理器里翻。真要翻，详情里已经列了名字。
   *
   * 为什么不传 mode：api.detail 只收 ctx，IPC 那条路（main.js:5038 → registry.callApi）
   * 是 `...args` 原样转交，renderer 这边没有项目模式的可靠来源；bundle 自己会回落到
   * skillMode(ctx) / realMode(ctx) 的缺省值。宁可报「默认模式下的数」，也不要在这里
   * 猜一个模式传下去 —— 猜错了数字就是错的，还看不出来。
   */
  if (id === 'skill-catalog' || id === 'mcp-catalog') {
    const what = id === 'skill-catalog' ? 'skill' : 'MCP'
    return [
      {
        label: '看当前清单',
        run: async () => {
          const r = pick(await call('detail'))
          if (!r) return
          const n = Array.isArray(r.hit) ? r.hit.length : 0
          const mode = r.mode === 'novel' ? '小说' : '短剧'
          done(n ? `${mode}模式 ${n} 个 ${what}，名字在详情里` : `${mode}模式下一个 ${what} 都没有`)
        },
      },
    ]
  }

  return []
}

/**
 * 每一项的「当前状态」读法。返回 { lines: [string], extra?: HTMLElement }。
 *
 * 只读、失败不抛：一项读不出来不该让整块详情变空白，所以每条都单独兜住。
 */
function statusOf(id, page) {
  const call = (method, ...args) => page.api.capCall(id, method, ...args).catch(() => null)
  const pick = (r) => (r?.ok ? r.data : null)

  if (id === 'base') {
    return async () => {
      const d = pick(await call('diagnose'))
      if (!d) return { lines: ['读不到能力层总览'] }
      const gaps = Array.isArray(d.gaps) ? d.gaps : []
      const risk = gaps.filter((g) => g.risk)
      return {
        lines: [
          `${d.on}/${d.total} 项开着${d.removed ? `，${d.removed} 项已卸载` : ''}`,
          gaps.length
            ? `和 DSH 还有 ${gaps.length} 项语义差异${risk.length ? `（${risk.length} 项危险）` : ''}`
            : '和 DSH 没有语义差异',
          d.unmapped?.length ? `没写进对照表：${d.unmapped.join('、')}` : '',
        ].filter(Boolean),
      }
    }
  }

  if (id === 'approval') {
    return async () => {
      const d = pick(await call('detail'))
      if (!d) return { lines: ['读不到审批规则'] }
      return {
        lines: [
          `档位：${d.levelText || d.level || '跟项目'}`,
          `补强：${d.enabled ? '开' : '关'} · 危险片段拦截：${d.risky ? '开' : '关'}`,
          `${d.rules?.length ?? 0} 条危险片段规则${d.extra?.length ? ` · ${d.extra.length} 个工具每次问` : ''}${d.deny?.length ? ` · ${d.deny.length} 个硬拦` : ''}`,
        ].filter(Boolean),
      }
    }
  }

  if (id === 'goal') {
    return async () => {
      const d = pick(await call('status'))
      if (!d) return { lines: ['读不到目标状态'] }
      const tag = { active: '进行中', paused: '已暂停', done: '已完成', blocked: '卡住了', idle: '未设定' }[d.state] || d.state
      return {
        lines: [
          `状态：${tag}`,
          `目标：${d.objective || '（还没设）'}`,
          `进度：第 ${d.rounds}/${d.maxRounds} 轮`,
          d.note ? `备注：${d.note}` : '',
        ].filter(Boolean),
      }
    }
  }

  if (id === 'ralph') {
    return async () => {
      const d = pick(await call('status'))
      if (!d) return { lines: ['读不到换人重跑状态'] }
      return {
        lines: [
          `状态：${d.state || 'idle'}`,
          `目标：${d.objective || '（还没开过）'}`,
          `进度：第 ${d.round}/${d.maxRounds} 轮`,
          d.lastError ? `上次出错：${d.lastError}` : '',
        ].filter(Boolean),
      }
    }
  }

  if (id === 'plan-mode') {
    return async () => {
      const d = pick(await call('detail'))
      if (!d) return { lines: ['读不到方案模式状态'] }
      return {
        lines: [d.on ? '方案模式：开着（写操作被挡）' : '方案模式：关着', d.plan ? `方案：${d.plan}` : '', d.since ? `已开 ${d.since}` : ''].filter(
          Boolean,
        ),
      }
    }
  }

  if (id === 'approval') {
    return async () => {
      const d = pick(await call('detail'))
      if (!d) return { lines: ['读不到审批规则'] }
      const rules = Array.isArray(d.rules) ? d.rules : []
      return {
        lines: [
          `总开关：${d.enabled ? '开' : '关'}`,
          `危险片段拦截：${d.risky ? '开' : '关'}（${rules.length} 条规则）`,
          `每次都要问：${(d.extra || []).length ? d.extra.join('、') : '（无）'}`,
          `硬拦：${(d.deny || []).length ? d.deny.join('、') : '（无）'}`,
        ],
      }
    }
  }

  if (id === 'token-meter') {
    return async () => {
      const d = pick(await call('snapshot'))
      if (!d) return { lines: ['还没有用量记录'] }
      if (!d.calls) return { lines: ['还没有用量记录 —— 跑一轮 Agent 之后再看'] }
      const f = (n) => {
        const v = Number(n) || 0
        if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
        if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
        return String(v)
      }
      const lines = [
        `累计：${f(d.total)} token（输入 ${f(d.prompt)} / 输出 ${f(d.completion)}）`,
        `${d.calls} 次调用${d.estimated ? `，其中 ${d.estimated} 次是估算` : ''}`,
      ]
      // 缓存命中：这是「这一轮为什么便宜」的唯一线索。端点不回这个字段时
      // 明说看不出来，不拿 0 冒充「一次没命中」。
      if (d.cached) lines.push(`输入里 ${f(d.cached)}（${d.hitRate ?? 0}%）是缓存命中，这部分便宜得多`)
      else lines.push('端点没回缓存命中字段，看不出「这一轮为什么便宜」')
      for (const p of d.topProjects || []) lines.push(`· ${p.key}：${f(p.total)} token，${p.calls} 次`)
      return { lines }
    }
  }

  if (id === 'subagent') {
    return async () => {
      const d = pick(await call('stats'))
      const list = pick(await call('list')) || []
      const lines = []
      if (d) lines.push(`进行中 ${d.running ?? 0} 个，排队 ${d.queued ?? 0} 个；每轮 ${d.maxSteps} 步，最多 ${d.maxDepth} 层`)
      const recent = [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 6)
      if (!recent.length) lines.push('还没有派过子任务')
      for (const t of recent) lines.push(`· ${t.id} ${t.state}${t.summary ? `：${String(t.summary).slice(0, 60)}` : ''}`)
      return { lines }
    }
  }

  if (id === 'tool-todo') {
    return async () => {
      const pid = page.projectId()
      if (!pid) return { lines: ['当前没有打开的项目 —— 清单是跟着项目走的'] }
      const d = pick(await call('detail', pid))
      if (!d?.ok) return { lines: ['读不到清单'] }
      const list = Array.isArray(d.todo) ? d.todo : []
      if (!list.length) return { lines: ['清单是空的'] }
      const mark = { todo: '☐', doing: '▶', done: '☑' }
      return { lines: list.map((it) => `${mark[it.state] || '☐'} ${it.id} ${it.text}`) }
    }
  }

  if (id === 'recommendations') {
    return async () => {
      const d = pick(await call('detail'))
      if (!d) return { lines: ['读不到建议'] }
      if (d.blocked) return { lines: [`卡在：${d.blocked.what || ''} —— ${d.blocked.why || ''}`] }
      const items = Array.isArray(d.items) ? d.items : []
      if (!items.length) return { lines: ['还没有项目'] }
      return { lines: items.slice(0, 6).map((x) => `· ${x.title}：${x.next}`) }
    }
  }

  if (id === 'auto-review') {
    return async () => {
      const d = pick(await call('detail'))
      if (!d) return { lines: ['读不到自查设置'] }
      return { lines: [`状态：${d.on ? '开着' : '关着'}`, `每 ${d.every} 步审一次，每轮最多 ${d.maxPerRound} 次`] }
    }
  }

  if (id === 'session-search') {
    return async () => {
      const d = pick(await call('status'))
      if (!d) return { lines: ['索引不可用'] }
      if (!d.ok) return { lines: [`索引不可用：${d.why || '还没建过'}`] }
      return { lines: [`索引：${d.docs} 条文档`, `建于：${d.builtAt || '（未知）'}`] }
    }
  }

  if (id === 'web-app') {
    return async () => {
      const d = pick(await call('info'))
      if (!d) return { lines: ['读不到观察窗状态'] }
      return { lines: [d.port ? `开着：${d.url}` : '关着', d.lan ? '局域网可访问' : '只本机可访问'] }
    }
  }

  return null
}

/**
 * 绑定这一页。返回 { open, render, dispose } —— open() 是切到这一页时被调的那一个。
 *
 * @param {object} ctx
 * @param {object} ctx.api    window.manju（preload 桥）
 * @param {Function} ctx.el   (tag, cls, text) => HTMLElement
 * @param {Function} ctx.toast (text, kind) => void
 * @param {Function} ctx.friendly (err) => string
 * @param {Function} [ctx.projectId] () => 当前项目 id（清单那一项要用）
 * @param {Function} [ctx.askText] ({title,desc,placeholder,okText}) => Promise<string>
 */
export function bindCapabilityCat(ctx) {
  const { api, el, toast, friendly } = ctx
  const projectId = typeof ctx.projectId === 'function' ? ctx.projectId : () => ''

  let bound = false
  /** 最近一次 list 的结果；详情/开关重画时不必再拉一遍。 */
  let cache = null
  /** 现在展开的是哪一项（bundle id），空串表示全收起。 */
  let openId = ''
  /**
   * 折起来的组。默认只展开「基础能力」—— 全部摊开时，用户要滑一屏才看得到
   * 自己想找的那个包，而他要找的多半在下面两组里。
   */
  const collapsed = new Set(['Agent 核心', '界面与推荐'])
  /** 搜索词。只活在这一页的内存里：关掉设置页再进来应该是完整清单，不是上次的过滤结果。 */
  let keyword = ''
  /** onCapChanged 的退订函数（bind 时拿到）。 */
  let unsubCap = null
  /** 每行的详情容器：id → HTMLElement。renderList 重画时一起重建。 */
  const detailBoxes = new Map()

  const fail = (e) => ({ ok: false, error: friendly ? friendly(e) : String(e?.message || e) })
  const pick = (r, fallback) => (r?.ok ? r.data : (toast(r?.error || fallback, 'error'), null))

  /** 这一页给 opsOf/statusOf 用的小工具集合。 */
  const page = {
    api,
    toast,
    projectId,
    /** 重画整页并保持当前展开项。 */
    async refresh() {
      await renderList()
    },
    /** 复制一段文字，失败不吵。 */
    copyable(text) {
      const s = String(text || '')
      if (!s) return
      navigator.clipboard?.writeText(s).then(
        () => toast('地址已复制'),
        () => toast('复制不了，手动选中吧', 'warn'),
      )
    },
    /** 要用户输入一段文字：壳给了 askText 就用壳的，没给就退回 prompt。 */
    async askText(o) {
      if (typeof ctx.askText === 'function') {
        try {
          return String((await ctx.askText(o)) || '')
        } catch {
          return ''
        }
      }
      // eslint-disable-next-line no-alert
      const v = typeof window !== 'undefined' && window.prompt ? window.prompt(`${o.title || ''}\n${o.desc || ''}`) : ''
      return String(v || '')
    },
  }

  // ─────────────────────────────────────────────────────────── 列表
  async function renderList() {
    const box = document.querySelector('#cap-list')
    const st = document.querySelector('#cap-status')
    if (!box) return
    if (st) st.textContent = '读取中…'
    box.innerHTML = ''
    detailBoxes.clear()

    const r = await api.capList().catch(fail)
    if (!r?.ok) {
      if (st) st.textContent = r?.error || '读不到能力清单'
      return
    }
    cache = r.data || {}
    const { groups = [], bundles = [], summary = {} } = cache

    if (st) {
      const off = bundles.filter((b) => !b.enabled && !b.removed).length
      const gone = bundles.filter((b) => b.removed).length
      st.textContent =
        `${summary.on ?? bundles.filter((b) => b.enabled).length}/${summary.total ?? bundles.length} 个能力在跑` +
        (off ? ` · ${off} 个关着` : '') +
        (gone ? ` · ${gone} 个已卸载（源码还在）` : '')
    }

    if (!bundles.length) {
      box.appendChild(el('div', 'ls-empty', '一个能力包都没注册上 —— 这不是正常状态，点上面的「诊断」看流水。'))
      return
    }

    box.appendChild(toolbar(groups, bundles))

    const kw = keyword.trim().toLowerCase()
    const hit = (b) => {
      if (!kw) return true
      const hay = [b.id, b.name, b.note || '', ...(b.toolNames || []), ...(b.rows || []).map((x) => x.label || x.id)]
        .join(' ')
        .toLowerCase()
      return hay.includes(kw)
    }

    let shown = 0
    for (const g of groups) {
      const all = bundles.filter((b) => b.group === g)
      if (!all.length) continue
      const list = all.filter(hit)
      // 搜索时把命中的组强制展开，否则用户搜了字却看不见东西
      const open = kw ? true : !collapsed.has(g)
      const onN = all.filter((b) => b.enabled).length

      const head = el('div', 'plugin-group cap-group-head')
      head.appendChild(el('span', 'cap-caret', open ? '▾' : '▸'))
      head.appendChild(el('span', '', `${g} · ${all.length} 个`))
      head.appendChild(el('span', 'hint cap-group-n', kw ? `命中 ${list.length}` : `开 ${onN}/${all.length}`))
      if (GROUP_NOTE[g]) head.title = GROUP_NOTE[g]
      if (!kw) {
        head.style.cursor = 'pointer'
        head.onclick = () => {
          if (collapsed.has(g)) collapsed.delete(g)
          else collapsed.add(g)
          renderList()
        }
      }
      box.appendChild(head)
      if (!open) continue
      for (const b of list) {
        box.appendChild(rowOf(b))
        shown++
      }
    }
    if (!shown) box.appendChild(el('div', 'ls-empty', `没有匹配「${keyword}」的能力。`))

    // 展开项跟着重画（开关一变，里面的状态和按钮也跟着变）
    if (openId) await renderDetail(openId)
  }

  /**
   * 清单顶上那条工具条：搜索 + 折叠 + 全部启用。
   *
   * 为什么要有搜索：十几个包看着不多，但用户真正想找的是「哪个包给了我某个工具」，
   * 他记得的是 dsh_todo_write 这种工具名，不是包名。搜索同时匹配包名、说明、
   * 工具名和 row 标签，才找得到。
   */
  function toolbar(groups, bundles) {
    const bar = el('div', 'cap-toolbar')
    const inp = document.createElement('input')
    inp.type = 'search'
    inp.className = 'cap-search'
    inp.placeholder = '搜能力名 / 工具名，例如 dsh_todo_write'
    inp.value = keyword
    let t = 0
    inp.oninput = () => {
      // 每敲一个字就整页重画会把输入框焦点弄丢，所以延迟一拍再重画，重画后把焦点放回去
      clearTimeout(t)
      t = setTimeout(() => {
        keyword = inp.value
        renderList().then(() => {
          const again = document.querySelector('#cap-list .cap-search')
          if (again && document.activeElement !== again) {
            again.focus()
            again.setSelectionRange(again.value.length, again.value.length)
          }
        })
      }, 180)
    }
    bar.appendChild(inp)

    const fold = el('button', 'btn ghost mini', '全折叠')
    fold.onclick = () => {
      for (const g of groups) if (g !== '基础能力') collapsed.add(g)
      renderList()
    }
    bar.appendChild(fold)
    const unfold = el('button', 'btn ghost mini', '全展开')
    unfold.onclick = () => {
      collapsed.clear()
      renderList()
    }
    bar.appendChild(unfold)

    /**
     * 「全部启用」要两步。
     *
     * 为什么不是点一下就开：这 7 个默认关着的包里，ralph / subagent / goal /
     * plan-mode / auto-review / recommendations 都会**派生新对话或额外调模型**，
     * 也就是会花钱、会自己跑下去。一键全开而不说一句，用户第二天看到账单
     * 才知道自己点了什么。所以第一次点只把代价写出来，第二次点才真开。
     */
    const off = bundles.filter((b) => !b.enabled && !b.removed)
    const all = el('button', 'btn ghost mini', off.length ? `全部启用（${off.length}）` : '全部已启用')
    all.disabled = !off.length
    let armed = false
    all.onclick = async () => {
      if (!off.length) return
      if (!armed) {
        armed = true
        all.textContent = '确认启用？会花钱'
        all.title = '再点一次才生效'
        const tip = document.querySelector('#cap-status')
        if (tip) {
          tip.textContent =
            `即将开启 ${off.length} 项：${off.map((b) => b.name).join('、')}。` +
            '其中 ralph / subagent / goal / plan-mode / auto-review / recommendations 会派生对话或额外调模型 —— 会花钱。'
        }
        // 5 秒内不点第二下就退回原样，避免按钮一直停在「确认」
        setTimeout(() => {
          if (!armed) return
          armed = false
          all.textContent = `全部启用（${off.length}）`
          all.title = ''
        }, 5000)
        return
      }
      armed = false
      all.disabled = true
      all.textContent = '启用中…'
      for (const b of off) {
        const rr = await api.capSetEnabled(b.id, true).catch(fail)
        if (!rr?.ok) toast(`${b.name} 没开成：${rr?.error || '未知原因'}`, 'error')
      }
      toast(`已启用 ${off.length} 项`)
      renderList()
    }
    bar.appendChild(all)
    return bar
  }

  /**
   * 一行 + 它自己的详情容器。
   *
   * 详情挂在行下面（不是页面底部）：用户点第 9 行的「详情」，内容就该出现在第 9 行
   * 和第 10 行之间 —— 出现在页面底部等于「点了没反应」。
   */
  function rowOf(b) {
    const wrap = el('div', 'cap-item')
    wrap.dataset.cap = b.id

    const row = el('div', `plugin-row${b.enabled ? '' : ' off'}`)
    row.dataset.cap = b.id

    row.appendChild(el('span', 'pl-type', b.removable === false ? '基础' : '能力'))
    const name = el('span', 'pl-name pl-open', b.name)
    name.title = '点开看它现在什么状态、能点什么'
    name.onclick = () => renderDetail(b.id)
    row.appendChild(name)
    if (b.version) row.appendChild(el('span', 'pl-ver', b.version))

    const n = (b.toolNames || []).length
    row.appendChild(
      el('span', `pl-can${b.enabled ? ' on' : ''}`, b.removed ? '已卸载' : n ? `${n} 个工具` : '无工具'),
    )
    row.appendChild(el('span', 'pl-desc', b.note || ''))

    const tools = el('div', 'pl-tools')
    const cfg = el('button', 'btn ghost mini', '详情')
    cfg.onclick = () => renderDetail(b.id)
    tools.appendChild(cfg)

    if (b.removable === false) {
      const lock = el('button', 'btn ghost mini', '常开')
      lock.disabled = true
      lock.title = `${b.name} 是基础能力，关掉 Agent 主循环就停了`
      tools.appendChild(lock)
    } else if (b.removed) {
      const back = el('button', 'btn ghost mini', '恢复')
      back.onclick = async () => {
        back.disabled = true
        const rr = await api.capSetRemoved(b.id, false).catch(fail)
        back.disabled = false
        if (!rr?.ok) return toast(rr?.error || '恢复不了', 'error')
        toast(`${b.name} 已恢复`)
        await renderList()
      }
      tools.appendChild(back)
    } else {
      const tg = el('button', 'btn ghost mini', b.enabled ? '关掉' : '打开')
      tg.onclick = async () => {
        tg.disabled = true
        const rr = await api.capSetEnabled(b.id, !b.enabled).catch(fail)
        tg.disabled = false
        if (!rr?.ok) return toast(rr?.error || '改不了状态', 'error')
        toast(`${b.name} 已${b.enabled ? '关闭' : '打开'}${b.enabled ? '，它的工具下一轮就不在表里了' : ''}`)
        await renderList()
      }
      tools.appendChild(tg)
    }
    row.appendChild(tools)
    wrap.appendChild(row)

    const det = el('div', 'cap-detail-inline')
    det.hidden = true
    wrap.appendChild(det)
    detailBoxes.set(b.id, det)
    return wrap
  }

  // ─────────────────────────────────────────────────────────── 详情
  async function renderDetail(id) {
    const box = detailBoxes.get(id)
    if (!box) return
    // 再点一次 = 收起
    if (openId === id && !box.hidden) {
      box.hidden = true
      openId = ''
      return
    }
    // 同时只开一个：别的行先收起（否则点五下，页面上挂五个详情）
    for (const [k, n] of detailBoxes) {
      if (k !== id) n.hidden = true
    }
    openId = id
    box.hidden = false
    box.innerHTML = ''
    box.appendChild(el('p', 'hint', '读取中…'))

    const cached = (cache?.bundles || []).find((x) => x.id === id)
    const r = await api.capDetail(id).catch(fail)
    const d = pick(r, '读不到这个能力包的详情') || cached
    if (!d) {
      box.innerHTML = ''
      box.appendChild(el('p', 'hint', '读不到这一项的详情（能力层可能没起来，点上面的「诊断」看流水）'))
      return
    }
    box.innerHTML = ''

    const head = el('div', 'pd-head')
    head.appendChild(el('span', 'pd-type', d.group || '能力'))
    head.appendChild(el('span', 'pd-name', d.name))
    if (d.version) head.appendChild(el('span', 'pd-ver', d.version))
    const close = el('button', 'btn ghost mini pd-close', '收起')
    close.onclick = () => {
      box.hidden = true
      openId = ''
    }
    head.appendChild(close)
    box.appendChild(head)

    if (d.note) box.appendChild(el('p', 'hint pd-desc', d.note))

    // ① 现在是什么状态
    const stLoad = statusOf(id, page)
    if (stLoad) {
      const stBox = el('div', 'cap-state')
      stBox.appendChild(el('span', 'cap-state-k', '当前状态'))
      const body = el('div', 'cap-state-v')
      body.appendChild(el('p', 'hint', '…'))
      stBox.appendChild(body)
      box.appendChild(stBox)
      stLoad().then((s) => {
        body.innerHTML = ''
        const lines = (s?.lines || []).filter(Boolean)
        if (!lines.length) body.appendChild(el('p', 'hint', '（没有可显示的状态）'))
        for (const line of lines) {
          const p = el('p', 'cap-state-line', line)
          p.style.wordBreak = 'break-all'
          body.appendChild(p)
        }
      })
    }

    // ② 能点的操作
    const ops = opsOf(id, page)
    if (ops.length) {
      box.appendChild(el('div', 'plugin-group', `操作 · ${ops.length} 个`))
      const bar = el('div', 'row pd-actions')
      for (const op of ops) {
        const btn = el('button', 'btn mini', op.label)
        btn.onclick = async () => {
          btn.disabled = true
          try {
            await op.run()
          } catch (e) {
            toast(friendly ? friendly(e) : String(e?.message || e), 'error')
          }
          btn.disabled = false
        }
        bar.appendChild(btn)
      }
      box.appendChild(bar)
    }

    // ③ 设置（有 schema 的才摆表单；没有就不摆一个空框）
    const cfgR = await api.capConfig(id).catch(fail)
    const cfg = cfgR?.ok ? cfgR.data : null
    const schema = d.configSchema || null
    if (cfg && typeof cfg === 'object' && Object.keys(cfg).length) {
      box.appendChild(el('div', 'plugin-group', '设置'))
      const form = el('div', 'pd-form')
      const inputs = {}
      for (const [k, v] of Object.entries(cfg)) {
        const f = schema?.[k] || null
        const line = el('label', 'pd-line')
        line.dataset.key = k
        line.appendChild(el('span', 'pd-label', f?.label || k))
        let ctl
        const type = f?.type || (typeof v === 'boolean' ? 'bool' : typeof v === 'number' ? 'number' : 'text')
        if (type === 'bool') {
          ctl = el('input')
          ctl.type = 'checkbox'
          ctl.checked = Boolean(v)
        } else if (type === 'number') {
          ctl = el('input')
          ctl.type = 'number'
          ctl.value = String(v)
          if (f?.min != null) ctl.min = String(f.min)
          if (f?.max != null) ctl.max = String(f.max)
        } else if (type === 'list') {
          // 一行一条：比逗号分隔好填，也不会因为名字里带逗号被切错
          ctl = el('textarea')
          ctl.rows = 3
          ctl.value = Array.isArray(v) ? v.join('\n') : String(v ?? '')
        } else {
          ctl = el('input')
          ctl.type = 'text'
          ctl.value = v == null ? '' : String(v)
        }
        ctl.className = 'pd-input'
        if (f?.hint) ctl.title = f.hint
        inputs[k] = { ctl, v, type }
        line.appendChild(ctl)
        if (f?.hint) {
          const h = el('span', 'hint pd-hint', f.hint)
          line.appendChild(h)
        }
        form.appendChild(line)
      }
      box.appendChild(form)

      const bar = el('div', 'row pd-actions')
      const save = el('button', 'btn mini', '保存设置')
      save.onclick = async () => {
        const patch = {}
        for (const [k, { ctl, v, type }] of Object.entries(inputs)) {
          if (type === 'bool') patch[k] = Boolean(ctl.checked)
          else if (type === 'number') patch[k] = Number(ctl.value)
          else if (type === 'list')
            patch[k] = String(ctl.value || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)
          else patch[k] = ctl.value
        }
        save.disabled = true
        const rr = await api.capConfig(id, patch).catch(fail)
        save.disabled = false
        if (!rr?.ok) return toast(rr?.error || '存不下', 'error')
        toast('设置已保存')
        await renderList()
      }
      bar.appendChild(save)
      box.appendChild(bar)
    }

    // ④ 它提供的工具 / 钩子 / 接口 —— 关掉一个能力，实际失去的是这些名字
    const names = d.toolNames || []
    box.appendChild(el('div', 'plugin-group', `它提供的工具 · ${names.length} 个`))
    if (!names.length) {
      box.appendChild(el('div', 'ls-empty', '这个包没有给 Agent 加工具（它只做界面或钩子）。'))
    } else {
      for (const nm of names) {
        const line = el('div', 'plugin-row')
        line.appendChild(el('span', 'pl-type', 'tool'))
        line.appendChild(el('span', 'pl-name', nm))
        box.appendChild(line)
      }
    }

    const hooks = d.hooks || []
    if (hooks.length) {
      box.appendChild(el('div', 'plugin-group', `挂的钩子 · ${hooks.length} 个`))
      for (const h of hooks) {
        const line = el('div', 'plugin-row')
        line.appendChild(el('span', 'pl-type', 'hook'))
        line.appendChild(el('span', 'pl-name', h))
        box.appendChild(line)
      }
    }

    const apis = d.api || []
    if (apis.length) {
      box.appendChild(el('div', 'plugin-group', `可调接口 · ${apis.length} 个`))
      for (const a of apis) {
        const line = el('div', 'plugin-row')
        line.appendChild(el('span', 'pl-type', 'api'))
        line.appendChild(el('span', 'pl-name', a))
        box.appendChild(line)
      }
    }

    if (d.removable !== false) {
      const bar = el('div', 'row pd-actions')
      const un = el('button', 'btn ghost mini', d.removed ? '恢复这个能力' : '卸载（只标记，源码留着）')
      un.onclick = async () => {
        un.disabled = true
        const rr = await api.capSetRemoved(id, !d.removed).catch(fail)
        un.disabled = false
        if (!rr?.ok) return toast(rr?.error || '改不了', 'error')
        toast(d.removed ? `${d.name} 已恢复` : `${d.name} 已卸载`)
        await renderList()
      }
      bar.appendChild(un)
      box.appendChild(bar)
    }
  }

  /**
   * 从外面跳到某一项（顶部「用量」「审批」两个按钮用）。
   *
   * 要做三件事，少一件用户就觉得没反应：把它所在的分组展开、滚到它那儿、把详情打开。
   */
  async function jumpTo(bundleId) {
    const b = (cache?.bundles || []).find((x) => x.id === bundleId)
    if (b?.group && collapsed.has(b.group)) {
      collapsed.delete(b.group)
      await renderList()
    } else if (!detailBoxes.size) {
      await renderList()
    }
    const box = detailBoxes.get(bundleId)
    if (!box) {
      toast(`这一版里找不到「${bundleId}」这一项`, 'warn')
      return
    }
    await renderDetail(bundleId)
    // 滚过去：设置页是长列表，不滚的话用户还是看不到
    try {
      const wrap = box.parentNode
      wrap?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    } catch {
      /* 老壳没有 scrollIntoView，滚不动不算错 */
    }
  }

  // ─────────────────────────────────────────────────────────── 诊断
  async function runDiagnose() {
    const box = document.querySelector('#cap-diagnose')
    if (!box) return
    box.hidden = false
    box.innerHTML = ''
    box.appendChild(el('p', 'hint', '跑诊断…'))

    const r = await api.capDiagnose().catch(fail)
    const d = pick(r, '诊断跑不起来')
    if (!d) return
    box.innerHTML = ''

    const head = el('div', 'pd-head')
    head.appendChild(el('span', 'pd-name', '能力层诊断'))
    const close = el('button', 'btn ghost mini pd-close', '收起')
    close.onclick = () => {
      box.hidden = true
    }
    head.appendChild(close)
    box.appendChild(head)

    // 路径要能复制出来 —— 用户报问题时最常要的就是这两个文件。
    for (const [k, v] of [
      ['状态文件', d.statePath],
      ['流水文件', d.logPath],
    ]) {
      const line = el('div', 'plugin-row')
      line.appendChild(el('span', 'pl-type', k))
      const p = el('span', 'pl-name', String(v || ''))
      p.style.wordBreak = 'break-all'
      line.appendChild(p)
      const cp = el('button', 'btn ghost mini', '复制')
      cp.onclick = () => {
        navigator.clipboard?.writeText(String(v || '')).then(
          () => toast('已复制'),
          () => toast('复制不了，手动选中吧', 'warn'),
        )
      }
      line.appendChild(cp)
      box.appendChild(line)
    }

    const sum = el('div', 'plugin-row')
    sum.appendChild(el('span', 'pl-type', '汇总'))
    sum.appendChild(
      el('span', 'pl-desc', `共 ${d.total} 个，在跑 ${d.on} 个，已卸载 ${d.removed} 个，schema v${d.schemaVersion}`),
    )
    box.appendChild(sum)

    if (Array.isArray(d.bundles) && d.bundles.length) {
      box.appendChild(el('div', 'plugin-group', `每个包的状态 · ${d.bundles.length} 个`))
      for (const b of d.bundles) {
        const line = el('div', `plugin-row${b.enabled ? '' : ' off'}`)
        line.appendChild(el('span', 'pl-type', b.removed ? '卸载' : b.enabled ? '开' : '关'))
        line.appendChild(el('span', 'pl-name', b.name))
        line.appendChild(el('span', 'pl-desc', `${b.tools} 个工具 · ${b.rows} 行`))
        box.appendChild(line)
      }
    }

    if (Array.isArray(d.recent) && d.recent.length) {
      box.appendChild(el('div', 'plugin-group', `最近流水 · ${d.recent.length} 条`))
      for (const e of d.recent) {
        const line = el('div', 'plugin-row')
        line.appendChild(el('span', 'pl-type', String(e.kind || e.type || 'log')))
        line.appendChild(el('span', 'pl-name', String(e.at || e.time || '')))
        line.appendChild(el('span', 'pl-desc', JSON.stringify(e.bundle ?? e.data ?? e.payload ?? '')))
        box.appendChild(line)
      }
    } else {
      box.appendChild(el('div', 'ls-empty', '流水是空的（还没开关过任何能力）。'))
    }
  }

  async function exportDiagnostic() {
    const r = await api.capExportDiagnostic().catch(fail)
    if (!r?.ok) return toast(r?.error || '导出失败', 'error')
    const f = r.data?.file || ''
    toast(`已导出：${f}`)
    // 能直接打开所在文件夹就打开，省得用户自己去翻
    if (f && api.showItem) api.showItem(f).catch(() => {})
  }

  async function resetAll() {
    const r = await api.capReset().catch(fail)
    if (!r?.ok) return toast(r?.error || '恢复不了', 'error')
    toast('已恢复默认开关（旧状态存了快照）')
    openId = ''
    await renderList()
  }

  function bind() {
    if (bound) return
    bound = true
    const on = (sel, fn) => {
      const n = document.querySelector(sel)
      if (n) n.onclick = fn
    }
    on('#btn-cap-diagnose', () => runDiagnose())
    on('#btn-cap-export', () => exportDiagnostic())
    on('#btn-cap-reset', () => resetAll())
    // 2026-12-05：顶部那两个「用量」「审批」直达按钮已删。
    // 用量单开了一页（settings-cat=usage），审批改成顶栏的下拉选择 ——
    // 原来点它们只是「滚动到某一项并展开详情」，用户以为能看到用量，结果是空的。

    /**
     * 另一个窗口改了开关 → 这一页跟着重画（方案 §9.2-8）。
     *
     * 为什么要判页面是不是正显示着：两个设置页在同一个渲染进程的不同窗口里，
     * 收到的推送是一样的。不判的话，用户在短剧页改开关，小说页那边也在后台
     * 白重画一遍（还要再拉一次 IPC）。
     *
     * 为什么要 debounce：一次「全部启用」会连着发 7 个事件，逐个重画就是
     * 7 次 cap:list + 7 次 DOM 重建，界面会抖。
     */
    let timer = 0
    if (api.onCapChanged) {
      unsubCap = api.onCapChanged(() => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          const box = document.querySelector('#cap-list')
          if (!box || box.offsetParent === null) return
          renderList()
        }, 120)
      })
    }
  }

  return {
    async open() {
      bind()
      await renderList()
    },
    render: renderList,
    /** 外面要直接打开某一项时用（比如从侧栏「用量」点进来）。 */
    openItem: jumpTo,
    /** 壳要换页面时调一下，别让推送一直打到一个已经不在的 DOM 上。 */
    dispose() {
      if (unsubCap) unsubCap()
      unsubCap = null
      bound = false
    },
  }
}
