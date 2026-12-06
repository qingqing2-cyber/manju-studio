/**
 * 许愿台 —— 双模式定义（短剧 / 小说）。
 *
 * 为什么要有这一层：这个软件原来只做漫剧（短剧），现在要同时承载
 * 「从零写小说」和「把小说拍成短剧」。两个模式共用一套项目/卡片/Agent
 * 底座，但**不能互相串台**：
 *
 *   · 短剧模式看到的 tab 是章节/角色/剧本/台词/图片/视频/剪辑/建议；
 *     小说模式只有正文/大纲/人物/设定/伏笔。
 *   · 短剧模式读 skills/（分镜、出图、运镜那套）；
 *     小说模式读 skills-novel/（结构、人物、场景、语感那套）。
 *   · 两个模式各有一套 Agent 预设，人设文件也不同。
 *
 * 这里只放**纯数据**：不读文件、不碰 Electron。谁要判断"现在是哪个模式、
 * 该用哪个目录、该显示哪些 tab"，都从这张表取，不要在各处写死字符串。
 */

/** 两个模式的 id。项目上存的就是这两个值之一。 */
export const MODE_IDS = Object.freeze(['drama', 'novel'])

/** 老项目没有 mode 字段时的默认值 —— 这个软件本来就是短剧起家的。 */
export const DEFAULT_MODE = 'drama'

/**
 * 每种模式的完整定义。
 *
 * tabs 的顺序就是界面上标签的从左到右顺序。
 * 短剧那份和 renderer/app.js 里的 TABS 常量必须一致（那里是渲染侧的唯一真源，
 * 这里给主进程和测试用）。
 */
export const MODES = Object.freeze({
  drama: Object.freeze({
    id: 'drama',
    name: '短剧模式',
    tagline: '把一句话，写成一场戏',
    blurb: '导入小说或从零起意，拆角色、拆镜头、出图出视频、配音剪辑，一路做到成片。',
    icon: 'drama',
    // 短剧模式沿用现有的主界面
    page: 'index.html',
    // skill 目录名（相对项目根）。短剧读 skills/，这是历史目录，不动它。
    skillsDir: 'skills',
    // Agent 预设的 runner 标识，对应 core/agent-presets.js 的 RUNNERS
    runner: 'maker',
    // 项目卡片上显示的阶段名词
    stageNoun: '镜头',
    // 主页模式卡上的计数单位（「4 个作品 · 195 个镜头」）
    countUnit: '个镜头',
    tabs: ['chapters', 'characters', 'script', 'lines', 'image', 'video', 'edit', 'suggest'],
    // 只有这个模式才有的设置分组（设置页据此隐藏另一模式专属项）
    settingsGroups: ['image', 'video', 'voice', 'edit', 'subtitle', 'stage', 'comfy'],
    // 导入小说后要不要立刻拆镜头
    importTarget: 'shots',
  }),
  novel: Object.freeze({
    id: 'novel',
    name: '小说模式',
    tagline: '从第一个字，写到最后一句',
    blurb: '起设定、拉大纲、写正文、管人物与伏笔。写完可以直接交给短剧模式去拍。',
    icon: 'novel',
    page: 'novel-mode.html',
    skillsDir: 'skills-novel',
    runner: 'novel',
    stageNoun: '章节',
    // 「个章节」读着别扭，单给一个量词
    countUnit: '章',
    // 跟 renderer/novel-mode.html 里的 data-view 一一对应（自检会核对，改一边忘改另一边会红）
    // 顺序就是左侧导航从上到下的顺序：先看清这本书是什么，再规划，再人物与设定，最后落笔。
    tabs: ['detail', 'outline', 'characters', 'other', 'manuscript'],
    settingsGroups: ['writing', 'model'],
    importTarget: 'manuscript',
  }),
})

/** 归一化一个模式值；认不出来就退回默认。 */
export function normalizeMode(raw) {
  const m = String(raw ?? '').trim().toLowerCase()
  return MODE_IDS.includes(m) ? m : DEFAULT_MODE
}

/** 取模式定义。永远返回一个对象，不会 undefined。 */
export function modeDef(raw) {
  return MODES[normalizeMode(raw)]
}

/** 这个项目属于哪个模式。老项目（没有 mode 字段）一律当短剧。 */
export function modeOfProject(project) {
  return normalizeMode(project?.mode)
}

/** 两个模式的简短清单，给主页画卡片用。 */
export function listModes() {
  return MODE_IDS.map((id) => {
    const m = MODES[id]
    return {
      id: m.id,
      name: m.name,
      tagline: m.tagline,
      blurb: m.blurb,
      icon: m.icon,
      tabs: [...m.tabs],
      stageNoun: m.stageNoun,
      countUnit: m.countUnit,
      page: m.page,
      runner: m.runner,
    }
  })
}

/**
 * 某个模式该显示哪些 tab。
 *
 * 传进来的 tabs 可能是"项目里实际有数据的 tab"，这里只负责**过滤**：
 * 不属于这个模式的一律剔掉，顺序按模式定义走。
 */
export function tabsForMode(raw, available = null) {
  const def = modeDef(raw)
  if (!Array.isArray(available) || !available.length) return [...def.tabs]
  const has = new Set(available)
  return def.tabs.filter((t) => has.has(t))
}

/**
 * 这个 tab 属不属于这个模式。
 * 用于「切模式时把当前 tab 拨回该模式的第一个」这种判断。
 */
export function tabBelongsToMode(tab, raw) {
  return modeDef(raw).tabs.includes(String(tab ?? '').trim())
}

/** 设置页里，某个分组该不该在指定模式下显示。 */
export function settingsGroupVisible(group, raw) {
  const g = String(group ?? '').trim()
  if (!g) return true
  // 通用分组（外观/快捷键/网络/数据）两个模式都显示
  const COMMON = new Set(['general', 'appearance', 'hotkeys', 'network', 'data', 'about', 'agent', 'account'])
  if (COMMON.has(g)) return true
  return modeDef(raw).settingsGroups.includes(g)
}

/**
 * 跨模式的交接说明：小说写完搬去短剧模式时，界面要告诉用户什么。
 * 这不是数据变换，只是文案 —— 真正的搬运走 importNovelFile。
 */
export function handoffNote(fromMode, toMode) {
  const a = modeDef(fromMode)
  const b = modeDef(toMode)
  if (a.id === b.id) return ''
  if (a.id === 'novel' && b.id === 'drama') {
    return `把「${a.name}」里的作品交给「${b.name}」：正文会按章节切开，然后照常拆角色、拆分镜。原文一个字都不会改。`
  }
  return `从「${a.name}」切到「${b.name}」，两边的数据和 skill 各管各的。`
}
