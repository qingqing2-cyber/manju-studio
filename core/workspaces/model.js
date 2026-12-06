/**
 * 内置工作区的纯数据层。
 *
 * 这里不碰 Electron、不读文件、不联网 —— 只回答三件事：
 *   ① 用户点的是哪一种工作区（章节结构 / 剪辑决定书）
 *   ② 该开哪个标题、哪个 query 的本地窗口
 *   ③ 这一路是不是离线、零余额
 *
 * 真正开窗在 main.js；窗口里的操作只走已有的本地 IPC。
 */

/**
 * 内置工作区清单。
 *
 * novel / drama 两个工作台（2026-11-29 的 oh-story 平替）已于 2026-12-05 删除
 * （用户 m04379 判定没什么用：只读快览窗与主界面/小说模式自己的视图 100% 重叠，
 * 页面注释也自述「坏了很久没人点开」）。入口与 renderer/novel.html、drama.html、
 * workbench.js、workbench.css 一起撤了。
 */
export const WORKSPACE_KINDS = Object.freeze(['toonflow', 'concat', 'canvas', 'stage'])

const WORKSPACE_LABELS = Object.freeze({
  toonflow: '章节结构工作区',
  concat: '剪辑决定书工作区',
  canvas: '项目画布',
  stage: '白模预演台',
})

/**
 * 每种工作区加载哪个页面。
 *
 * 为什么要有这张表：openWorkspaceWindow 原本把 loadFile 的页面写死成
 * workspace.html（main.js:246）。往 WORKSPACE_KINDS 里加 kind 之后，
 * 不加分派的话 canvas / stage 两个窗口都会去加载那个「章节结构 /
 * 剪辑决定书」的按钮页。
 *
 * 画布与导演台各有独立的 html + js，不复用 renderer/workspace.js
 * （那个文件里 kind 是 `=== 'concat' ? 'concat' : 'toonflow'` 的二元判断）。
 */
export const WORKSPACE_PAGES = Object.freeze({
  toonflow: 'workspace.html',
  concat: 'workspace.html',
  canvas: 'canvas.html',
  stage: 'stage.html',
})

export function workspacePage(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return WORKSPACE_PAGES[k] || 'workspace.html'
}

/** 五项离线口径：任何工作区描述都必须带上，界面据此明说零余额。 */
export function workspaceOfflineFlags() {
  return {
    offline: true,
    external: false,
    modelCalled: false,
    networkCalled: false,
    balanceUsed: false,
  }
}

export function workspaceTitle(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return WORKSPACE_LABELS[k] || '工作区'
}

/**
 * 只带 kind / project / chapter 三个 query 字段。
 * 顺序固定，方便测试与窗口标题稳定。
 */
export function workspaceQuery(kind, projectId, chapterId = '') {
  return {
    kind: String(kind || '').trim().toLowerCase(),
    project: String(projectId || '').trim(),
    chapter: String(chapterId || '').trim(),
  }
}

/**
 * 校验并规范化一次「打开工作区」请求。
 * 未知 kind 不静默放行，直接把可用清单交回界面。
 */
export function normalizeWorkspaceRequest(kind, projectId, opts = {}) {
  const k = String(kind || '').trim().toLowerCase()
  if (!WORKSPACE_KINDS.includes(k)) {
    return {
      ok: false,
      kind: k,
      error: `不认的工作区：${k || '(空)'}`,
      available: [...WORKSPACE_KINDS],
    }
  }
  const o = opts && typeof opts === 'object' ? opts : {}
  const pid = String(projectId || '').trim()
  const chapterId = String(o.chapterId ?? o.chapter ?? '').trim()
  const title = workspaceTitle(k)
  // 2026-12-06 审计：原来空 projectId 也返回 ok:true，于是窗口照开、页面里
  // 每个按钮都是灰的、连「关闭」都没绑上（canvas.js 的 bindEvents 在早退之后），
  // 用户面对一个死窗口，只能按 Alt+F4。这里当场拒绝，界面会弹一句人话。
  if (!pid) {
    return {
      ok: false,
      kind: k,
      error: `没带项目 id：先回主界面打开一个项目，再开${title}`,
      available: [...WORKSPACE_KINDS],
    }
  }
  return {
    ok: true,
    kind: k,
    projectId: pid,
    chapterId,
    title,
    windowMode: 'inside-app',
    requiresExternalToken: false,
    requiresDownload: false,
    note: `${title} 是软件内的新窗口工作区：不需要外部 Token、不下载、不联网、不启模型、不动余额，零余额。`,
    query: workspaceQuery(k, pid, chapterId),
    ...workspaceOfflineFlags(),
  }
}

/**
 * 给界面/IPC 用的完整描述。窗口真正开出来以后，主进程会再补 windowId / reused。
 */
export function workspaceDescriptor(kind, info = {}) {
  const k = String(kind || '').trim().toLowerCase()
  if (!WORKSPACE_KINDS.includes(k)) {
    return {
      ok: false,
      kind: k,
      title: '工作区',
      error: `不认的工作区：${k || '(空)'}`,
      available: [...WORKSPACE_KINDS],
      ...workspaceOfflineFlags(),
    }
  }
  const i = info && typeof info === 'object' ? info : {}
  const title = workspaceTitle(k)
  return {
    ok: true,
    kind: k,
    title,
    projectId: String(i.projectId || '').trim(),
    chapterId: String(i.chapterId || '').trim(),
    windowMode: 'inside-app',
    requiresExternalToken: false,
    requiresDownload: false,
    note: `${title} 是软件内的新窗口工作区：不需要外部 Token、不下载、不联网、不启模型、不动余额，零余额。`,
    ...workspaceOfflineFlags(),
  }
}

export default {
  WORKSPACE_KINDS,
  WORKSPACE_PAGES,
  workspaceOfflineFlags,
  workspaceTitle,
  workspacePage,
  workspaceQuery,
  normalizeWorkspaceRequest,
  workspaceDescriptor,
}
