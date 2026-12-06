/**
 * 画布快捷键引擎 —— 纯函数，不碰 DOM，`node --test` 能直接跑。
 *
 * 为什么要单独一层：设置页那张表原来是**纯展示**的。24 行键位录进
 * `ui.hotkeys` 之后没有任何人读它，改键位等于改注释。用户 m13052 的原话是
 * 「这快捷键一个真实的功能都没有做吗，设置里加进去的那些不只是看的，还要做
 * 真实功能的」——所以真正缺的不是那 24 个动作，是「事件 → 动作名」这一步。
 *
 * 这里只管三件事：
 *   1. 把 KeyboardEvent 归一成组合键（Ctrl+Shift+Z 这种）
 *   2. 把「默认键位 + 用户覆盖」合成查找表
 *   3. 拿事件去查表，回一个动作名
 * 具体动作做什么在 board.js，这里不知道画布是什么。
 */

/** 修饰键按这个顺序拼，保证同一个组合只有一种写法。 */
export const MODS = Object.freeze(['Ctrl', 'Alt', 'Shift'])

/**
 * 显示用的符号 → 真实 key 名。
 *
 * 默认表里「删除」写的是 `⌫`、「缩小」写的是 `−`（U+2212 减号）—— 那是给人看的
 * 键帽，真按下去 `ev.key` 是 `Backspace` 和 `-`。不翻这一层，这两条永远匹配不上。
 */
const GLYPH = Object.freeze({
  '⌫': 'Backspace',
  '⌦': 'Delete',
  '−': '-',
  '–': '-',
  '—': '-',
  '↵': 'Enter',
  '⎋': 'Escape',
  '⇥': 'Tab',
  '␣': 'Space',
  '＋': '+',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
  '←': 'ArrowLeft',
  '→': 'ArrowRight',
})

/** 修饰键本体：按住它们不构成一次按键。 */
const BARE_MOD = Object.freeze(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'OS'])

/** 单个 key 名归一：符号翻真实名、单字符转大写、别名收口。 */
export function normKey(raw) {
  let k = String(raw ?? '')
  if (!k) return ''
  if (GLYPH[k]) return GLYPH[k]
  if (k === ' ') return 'Space'
  if (k.length === 1) return k.toUpperCase()
  const low = k.toLowerCase()
  if (low === 'space' || low === 'spacebar') return 'Space'
  if (low === 'esc') return 'Escape'
  if (low === 'del') return 'Delete'
  if (low === 'return') return 'Enter'
  if (low === 'cmd' || low === 'command' || low === 'meta') return 'Ctrl'
  return k
}

/**
 * 把 `['Ctrl','Shift','Z']` 这种拆成 `{ mods:Set, key:'Z' }`。
 * 字符串也收（`'Ctrl+Shift+Z'`），并且认 `Ctrl++` 这种「键本身就是加号」的写法。
 */
export function split(list) {
  let parts
  if (Array.isArray(list)) parts = list.map((x) => String(x))
  else {
    // 末尾的 `++` 表示「键是 +」，先换掉再切，否则会被切成两个空串
    const raw = String(list ?? '')
    parts = (raw.endsWith('++') ? `${raw.slice(0, -2)}+\u0001` : raw).split('+').map((x) => x.replace('\u0001', '+'))
  }
  const mods = new Set()
  let key = ''
  for (const one of parts) {
    const t = String(one).trim()
    if (!t) continue
    const n = normKey(t)
    if (MODS.includes(n)) mods.add(n)
    else key = n
  }
  return { mods, key }
}

/**
 * 组合键的规范签名。用 `|` 分隔修饰键和主键 ——
 * 不能用 `+`，否则 `Ctrl++`（Ctrl 加号）和 `Ctrl+`（没主键）分不开。
 */
export function sig(list) {
  const { mods, key } = split(list)
  const head = MODS.filter((m) => mods.has(m)).join('+')
  return key ? `${head}|${key}` : ''
}

/** 一次真实按键 → 组合键数组；按住修饰键不放时返回 null（那不算一次按键）。 */
export function comboOf(ev) {
  if (!ev) return null
  if (BARE_MOD.includes(String(ev.key))) return null
  const key = normKey(ev.key)
  if (!key) return null
  const out = []
  if (ev.ctrlKey || ev.metaKey) out.push('Ctrl')
  if (ev.altKey) out.push('Alt')
  if (ev.shiftKey) out.push('Shift')
  out.push(key)
  return out
}

/** 这次按键带没带修饰键（用来判断「裸键」该不该在输入框里生效）。 */
export function hasMod(ev) {
  return Boolean(ev && (ev.ctrlKey || ev.metaKey || ev.altKey))
}

/**
 * 默认键位 + 用户覆盖 → 查找表。
 *
 * 覆盖规则（和设置页那套一致）：
 *   · `ui.hotkeys[key]` 是数组 → 用用户录的
 *   · `ui.hotkeys[key] === ''` → 用户右键解绑了，这条彻底不生效
 *   · 没有这个键 → 用默认 `keys`
 *
 * 返回值：
 *   byCombo  Map<'Ctrl+Shift|Z', 动作名>
 *   modWheel Map<'Ctrl', 动作名>       —— 只带修饰键的组合（滚轮缩放那种）
 *   hold     Map<'Space', 动作名>      —— 按住生效的键（画布平移）
 *   unbound  Set<动作名>
 *   conflict Array<{sig, keep, drop}>  —— 同一组合被两条抢了，先到先得
 */
export function resolveBindings(defaults, overrides) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {}
  const byCombo = new Map()
  const modWheel = new Map()
  const hold = new Map()
  const unbound = new Set()
  const conflict = []
  for (const d of Array.isArray(defaults) ? defaults : []) {
    const key = String(d?.key || '')
    if (!key) continue
    const mine = ov[key]
    if (mine === '') { unbound.add(key); continue }
    const keys = Array.isArray(mine) ? [mine] : (Array.isArray(d.keys) ? d.keys : [])
    for (const one of keys) {
      const { mods, key: main } = split(one)
      if (!main) {
        // 只写了修饰键：Ctrl+滚轮 这类「按住某个键改行为」
        const only = MODS.filter((m) => mods.has(m))
        if (only.length === 1) modWheel.set(only[0], key)
        continue
      }
      if (main === 'Space' && !mods.size) { hold.set('Space', key); continue }
      const s1 = sig(one)
      if (!s1) continue
      if (byCombo.has(s1)) {
        const keep = byCombo.get(s1)
        if (keep !== key) conflict.push({ sig: s1, keep, drop: key })
        continue
      }
      byCombo.set(s1, key)
    }
  }
  return { byCombo, modWheel, hold, unbound, conflict }
}

/** 事件 → 动作名。查不到回空串。 */
export function matchAction(ev, table) {
  const combo = comboOf(ev)
  if (!combo) return ''
  const s1 = sig(combo)
  if (!s1) return ''
  return table?.byCombo?.get(s1) || ''
}

/**
 * 滚轮事件该走哪个动作。Ctrl+滚轮 是缩放，其余按 bindings 里的裸滚轮配置。
 * 返回 'zoom' | 'scroll' | ''（'' = 别管，交给默认行为）。
 */
export function wheelAction(ev, table, opts = {}) {
  const zoomMod = opts.zoomMod || 'Ctrl'
  if (ev && (ev.ctrlKey || ev.metaKey) && table?.modWheel?.has(zoomMod)) return 'zoom'
  // 触摸板双指捏合在 Chromium 里就是 ctrlKey=true 的 wheel，上面那条已经覆盖
  return 'scroll'
}

/** 给设置页用：把绑定表里实际生效的键位反查出来（一条动作可能绑了多个）。 */
export function combosOf(table, actionKey) {
  const out = []
  // 不能用 `s1.replace('|', '+')`：无修饰键的签名是 `|Backspace`，
  // 那样会拼成 `+Backspace`（多一个加号），设置页上就显示成「+ Backspace」。
  const show = (s1) => describe(s1).join('+')
  for (const [s1, k] of table?.byCombo || []) if (k === actionKey) out.push(show(s1))
  for (const [m, k] of table?.modWheel || []) if (k === actionKey) out.push(m)
  for (const [m, k] of table?.hold || []) if (k === actionKey) out.push(m)
  return out
}

/**
 * 画布快捷键默认表 —— **这张表是真生效的**。
 *
 * 每条 `key` 是动作名，`keys` 是默认键位（`keys` 里每个元素是一个组合键）。
 * 设置页只负责把它画出来 + 录用户覆盖；真正「按下去做那件事」在
 * `renderer/board.js` 的 `runHotkey()`。两边共用这一份定义，改动作名只改这里。
 *
 * `gesture: true` 表示它不是「敲一下」的键：是按住某个修饰键拖、或者双指手势。
 * 这类条目照样参与解绑与冲突检测，但界面上要说明它是什么手势，别让人以为敲不出来。
 */
export const HOTKEY_DEFAULTS = Object.freeze([
  { key: 'group', label: '成组', desc: '把选中的卡打成一组', keys: [['Ctrl', 'G']] },
  { key: 'groupMerge', label: '合并分组', desc: '选中卡所在的几个组合成一个', keys: [['Ctrl', 'Alt', 'G']] },
  { key: 'ungroup', label: '解组', desc: '拆掉选中卡所在的组', keys: [['Ctrl', 'Shift', 'G']] },
  { key: 'newNode', label: '新建节点', desc: '在板上加一张空白图片卡（同工具条那个按钮）', keys: [['Tab']] },
  { key: 'nodeClone', label: '节点复制', desc: '按住 Alt 拖卡片 = 拖出一份副本，原卡不动', keys: [], note: 'Alt + 拖动', gesture: true },
  { key: 'duplicate', label: '创建副本', desc: '复制选中的生成卡', keys: [['Ctrl', 'D']] },
  { key: 'zoomIn', label: '放大', keys: [['Ctrl', '+'], ['Ctrl', 'Shift', '+']] },
  { key: 'zoomOut', label: '缩小', keys: [['Ctrl', '−']] },
  { key: 'fitView', label: '适应画布', desc: '把整章卡都装进视野', keys: [['Ctrl', '0']] },
  { key: 'wheelZoom', label: '滚轮缩放', desc: '解绑之后滚轮就不缩放了', keys: [['Ctrl']], gesture: true },
  { key: 'pan', label: '画布平移', desc: '按住空格再拖空白处', keys: [['Space']], gesture: true },
  { key: 'boxSelect', label: '框选节点', desc: '按住 Shift 在空白处拖出选框', keys: [], note: 'Shift + 拖动', gesture: true },
  { key: 'addSelect', label: '追加选择', desc: 'Ctrl / Shift 点卡片加进已选', keys: [], note: 'Ctrl / Shift + 点击', gesture: true },
  { key: 'move', label: '移动工具', desc: '默认工具：拖卡片摆位', keys: [['V']] },
  { key: 'hand', label: '平移工具', desc: '平移模式下按住拖，画面跟着动', keys: [['H']] },
  { key: 'tidy', label: '整理画布', desc: '素材靠左、产物靠右重排一遍', keys: [['Alt', 'Shift', 'F']] },
  { key: 'undo', label: '撤销', keys: [['Ctrl', 'Z']] },
  { key: 'redo', label: '重做', keys: [['Ctrl', 'Shift', 'Z']] },
  { key: 'search', label: '画布节点搜索', desc: '按标题 / 编号找卡并跳过去', keys: [['Ctrl', 'F']] },
  { key: 'delete', label: '删除', desc: '删掉选中的生成卡', keys: [['⌫'], ['⌦']] },
  { key: 'copy', label: '复制到剪贴板', keys: [['Ctrl', 'C']] },
  { key: 'paste', label: '粘贴', keys: [['Ctrl', 'V']] },
  { key: 'trackpadZoom', label: '触摸板缩放', desc: '双指捏合（浏览器给成 Ctrl + 滚轮）', keys: [], note: '双指捏合', gesture: true },
  { key: 'trackpadScroll', label: '触摸板双指滑动', desc: '等同滚轮；按住 Shift 变横向平移', keys: [], note: '两指滑动', gesture: true },
  { key: 'mousePan', label: '鼠标平移', desc: '中键拖动', keys: [], note: '中键拖动', gesture: true },
])

/** 签名 `'Ctrl+Shift|Z'` → 展示用的键帽数组 `['Ctrl','Shift','Z']`。 */
export function describe(sigStr) {
  const s = String(sigStr || '')
  const i = s.indexOf('|')
  const head = i < 0 ? '' : s.slice(0, i)
  const main = i < 0 ? s : s.slice(i + 1)
  return [...(head ? head.split('+') : []), ...(main ? [main] : [])]
}

export default { MODS, normKey, split, sig, comboOf, hasMod, resolveBindings, matchAction, wheelAction, combosOf, HOTKEY_DEFAULTS, describe }
