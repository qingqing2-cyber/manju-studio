/**
 * MOSS-Image Layout 提示词编译器（Node 版，对齐官方 compile_prompt.py）。
 *
 * 为什么要在 Node 里再实现一遍：官方那套是 Python 脚本，软件是 Electron/Node，
 * 不能为了编译一个提示词就去 spawn python（本机 python 环境还不一定有）。
 * 坐标换算必须是**确定性**的 —— 让文本模型自己算，它必错。
 *
 * 规则与官方逐条对齐：
 *   · caption 草稿：直接返回原文
 *   · Layout 草稿：根字段恰好 6 个、width/height 是 16 的正整数倍、
 *     bbox_coord_space=abs、bbox_format=xyxy
 *   · 每个 item 的 bbox 先 round 到 9 位小数，再 floor/ceil，最后减去画布中心
 *   · 输出 yxyx + abs_centralized，紧凑 JSON（无空格），不含 width/height
 *
 * 参考：<本机权重目录>/MOSS/skills/moss-image-prompt-enhancer/scripts/compile_prompt.py
 */

/** 对齐 Python 的 round(x, 9)（十进制四舍六入五取偶）。 */
function round9(v) {
  if (!Number.isFinite(v)) return v
  const p = 1e9
  const scaled = v * p
  const trunc = Math.trunc(scaled)
  const frac = scaled - trunc
  // 恰好 .5 时取偶（Python 的 banker's rounding）
  if (Math.abs(frac) === 0.5) {
    const even = trunc % 2 === 0 ? trunc : trunc + 1
    return even / p
  }
  return Math.round(scaled) / p
}

function require(cond, message) {
  if (!cond) throw new Error(message)
}

function fields(value, allowed, required, location) {
  require(value && typeof value === 'object' && !Array.isArray(value), `${location} must be an object`)
  const keys = Object.keys(value)
  const unknown = keys.filter((k) => !allowed.includes(k))
  const missing = required.filter((k) => !keys.includes(k))
  require(unknown.length === 0, `${location}: unknown fields ${JSON.stringify(unknown.sort())}`)
  require(missing.length === 0, `${location}: missing fields ${JSON.stringify(missing.sort())}`)
}

function text(value, location) {
  require(typeof value === 'string' && value.trim().length > 0, `${location} must be nonempty text`)
}

function strings(value, location) {
  require(Array.isArray(value), `${location} must be an array`)
  value.forEach((item, i) => text(item, `${location}[${i}]`))
}

/**
 * 把 abs/xyxy 的框转成 abs_centralized/yxyx。
 * 先在像素边缘上取整（floor 左上、ceil 右下），再减画布中心。
 */
export function centeredBox(box, width, height, location = 'bbox') {
  require(Array.isArray(box) && box.length === 4, `${location} must be [x1,y1,x2,y2]`)
  require(
    box.every((v) => typeof v === 'number' && Number.isFinite(v)),
    `${location} must contain four finite numbers`,
  )
  const [x1, y1, x2, y2] = box
  require(x1 < x2 && y1 < y2, `${location} must have positive width and height`)
  require(
    0 <= x1 && x1 < x2 && x2 <= width && 0 <= y1 && y1 < y2 && y2 <= height,
    `${location} exceeds the ${width}x${height} canvas`,
  )
  const halfW = Math.floor(width / 2)
  const halfH = Math.floor(height / 2)
  const result = [
    Math.floor(round9(y1)) - halfH,
    Math.floor(round9(x1)) - halfW,
    Math.ceil(round9(y2)) - halfH,
    Math.ceil(round9(x2)) - halfW,
  ]
  require(
    result[0] < result[2] && result[1] < result[3],
    `${location} is too small at export precision`,
  )
  return result
}

/**
 * 编译一份草稿。
 *
 * @param {object} draft  { caption } 或 { width,height,bbox_coord_space,bbox_format,summary,items }
 * @returns {string} 可直接粘贴的提示词（caption 原文，或紧凑 JSON 字符串）
 */
export function compileLayout(draft) {
  require(draft && typeof draft === 'object' && !Array.isArray(draft), 'Draft must be a JSON object')

  // ---- caption 草稿
  if (Object.prototype.hasOwnProperty.call(draft, 'caption')) {
    fields(draft, ['caption'], ['caption'], 'Caption draft')
    text(draft.caption, 'caption')
    return draft.caption
  }

  // ---- Layout 草稿
  const rootFields = ['width', 'height', 'bbox_coord_space', 'bbox_format', 'summary', 'items']
  fields(draft, rootFields, rootFields, 'Layout draft')

  const { width, height } = draft
  for (const [name, value] of [['width', width], ['height', height]]) {
    require(
      Number.isInteger(value) && value > 0 && value % 16 === 0,
      `${name} must be a positive integer multiple of 16`,
    )
  }
  require(draft.bbox_coord_space === 'abs', 'Draft bbox_coord_space must be abs')
  require(draft.bbox_format === 'xyxy', 'Draft bbox_format must be xyxy')

  const summary = draft.summary
  fields(summary, ['caption', 'meta', 'canvas', 'palette'], ['caption'], 'summary')
  text(summary.caption, 'summary.caption')
  if ('canvas' in summary) {
    require(
      ['single', 'multi_panel', 'collage'].includes(summary.canvas),
      'summary.canvas must be single, multi_panel or collage',
    )
  }
  for (const key of ['meta', 'palette']) {
    if (key in summary) strings(summary[key], `summary.${key}`)
  }

  const items = draft.items
  require(Array.isArray(items) && items.length > 0, 'items must be a nonempty flat array')

  const compiledItems = items.map((item, index) => {
    const location = `items[${index}]`
    fields(
      item,
      ['label', 'caption', 'bbox', 'text', 'tags', 'palette'],
      ['label', 'caption', 'bbox'],
      location,
    )
    require(
      ['object', 'character', 'text'].includes(item.label),
      `${location}.label must be object, character or text`,
    )
    text(item.caption, `${location}.caption`)
    if (item.label === 'text') {
      require('text' in item, `${location}: text items require literal text`)
    }
    if ('text' in item) text(item.text, `${location}.text`)
    for (const key of ['tags', 'palette']) {
      if (key in item) strings(item[key], `${location}.${key}`)
    }
    const out = {}
    for (const [key, value] of Object.entries(item)) {
      out[key] = key === 'bbox' ? centeredBox(value, width, height, `${location}.bbox`) : value
    }
    return out
  })

  return JSON.stringify({
    summary,
    items: compiledItems,
    bbox_coord_space: 'abs_centralized',
    bbox_format: 'yxyx',
  })
}

/**
 * 判断一份草稿是 caption 还是 layout（给上层选分支用）。
 */
export function draftKind(draft) {
  if (!draft || typeof draft !== 'object') return 'none'
  if (Object.prototype.hasOwnProperty.call(draft, 'caption')) return 'caption'
  if (Object.prototype.hasOwnProperty.call(draft, 'items')) return 'layout'
  return 'none'
}
