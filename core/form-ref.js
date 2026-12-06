/**
 * 「生成多形态角色全身图」用哪张图当参考 —— 纯数据，不碰文件、不调模型。
 *
 * 为什么要单独一层：以前参考图写死成「同名默认形态的 full」，用户没得选。
 * 但一个角色可能有好几张形态卡（青年期 / 中年期 / 术后…），默认形态不一定
 * 是最像的那张；而且有些形态本来就设成故意换脸（keepFace === false），
 * 拿它当参考会把「不保脸」的设计意图带跑。
 *
 * 所以：候选列出来、让用户挑、挑完记住（存在角色卡的 refFormId 上）。
 * 这里只负责「有哪些候选、默认选谁、能不能选」，真正的喂图在 project-flow。
 */
import { characterViewFile, defaultFormOf, formsOf } from './cards.js'

/** 默认形态没有 form 名，界面上统一这么叫。 */
export const DEFAULT_FORM_LABEL = '默认形态'

/**
 * 参考图候选里「这张卡自己的展示图」那一项的特殊 id。
 * 它不是任何角色卡的 id，后端见到它就改走 refShowcase 分支。
 * ⚠️ 必须与 core/project-flow.js 里的 SHOWCASE_REF_ID 字面量一致
 * （两边各自定义是为了避免 form-ref ← project-flow 的循环依赖）。
 */
export const SHOWCASE_REF_ID = '#showcase'

/** 一张形态卡在界面上怎么称呼自己。 */
export function formRefLabel(ch) {
  const f = String(ch?.form || ch?.formLabel || '').trim()
  return f || DEFAULT_FORM_LABEL
}

/**
 * 某个角色的参考图候选。
 * 返回 null 表示这个角色不存在。
 *
 * 排序：这张卡自己的展示图永远第一（2026-11-13 起是新的默认参考），
 * 其次默认形态（「诞生基准」），其余按卡的原顺序。
 * selected：优先用上次记住的 refFormId，其次展示图，再次「不参考图」。
 */
export function formRefOptions(characters, characterId) {
  const arr = Array.isArray(characters) ? characters : []
  const ch = arr.find((c) => c.id === characterId)
  if (!ch) return null

  const def = defaultFormOf(arr, ch.name)
  const same = formsOf(arr, ch.name)
  const ordered = [...(def ? [def] : []), ...same.filter((c) => c.id !== def?.id)]

  const savedId = String(ch.refFormId || '').trim()
  const options = ordered.map((c) => {
    const file = characterViewFile(c, 'full') || ''
    const hasFull = Boolean(file)
    const keepFace = c.keepFace !== false
    const notes = []
    if (!hasFull) notes.push('还没画全身图')
    if (!keepFace) notes.push('这个形态本来就不保脸')
    if (c.id === ch.id) notes.push('用这张重画')
    return {
      id: c.id,
      label: formRefLabel(c),
      form: String(c.form || c.formLabel || '').trim(),
      isDefault: Boolean(def && c.id === def.id),
      hasFull,
      keepFace,
      // 没图就没法当参考 —— 置灰，不静默降级成纯文生图。
      disabled: !hasFull,
      note: notes.join(' · '),
      file,
    }
  })

  // 「参考这张卡自己的展示图」（2026-11-13 用户要求）。
  // 他的原话：「全身图不好看也没事，展示图不好看就是不好看」——
  // 展示图才是身份与画风的基准，全身图跟着它的脸走。
  // 喂进去的是裁脸 + 去白底后的那张（.faceref-show-<id>.png），
  // 不是整张带场景的成品图（整张会把环境光和构图一起编码）。
  const showFile = characterViewFile(ch, 'showcase') || ''
  const showOpt = {
    id: SHOWCASE_REF_ID,
    label: '展示图（这张卡自己的）',
    note: showFile ? '脸和画风都跟着展示图走 · 推荐' : '还没生成展示图',
    isShowcase: true,
    hasShow: Boolean(showFile),
    disabled: !showFile,
    file: showFile,
  }
  options.unshift(showOpt)

  // 「不参考」也是合法选择（2026-11-12 实测出来的默认值）。
  // 吃了参考图会走 MOSS 编辑模式，整身立绘的暗部会被抬到 150 上下（正常 120），
  // 看着就是皮肤透光发光。所以在这条链路上它仍然保留，只是不再是默认。
  if (!options.some((o) => o.id === '')) {
    options.push({ id: '', label: '不参考图（只按文字描述）', note: '出图更干净，脸也更接近默认形态', isTextOnly: true })
  }

  // 空 id 是「不参考图」那条，不能被当成「记住过的选择」
  const saved = options.find((o) => !o.isTextOnly && o.id === savedId && !o.disabled)
  const fallback = options.find((o) => o.isDefault && !o.disabled) || options.find((o) => !o.disabled)
  // 只有「用户真的挑了另一张非默认形态的图」才沿用他的选择；
  // 记着的若是同名默认形态（那是出图时自动写上的，不是用户挑的），
  // 就回到「不参考图」—— 这条默认值是实测出来的，见上面那段说明。
  const explicitSaved = saved && !saved.isDefault && !saved.isTextOnly
  const textOnlyOpt = options.find((o) => o.isTextOnly && !o.disabled)
  const showcaseOpt = options.find((o) => o.isShowcase && !o.disabled)
  // 默认落到展示图：用户要的就是「全身图照着展示图画」。
  // 没生成过展示图的卡自动退到「不参考图」，不会硬喂一张不存在的图。
  // 没展示图的卡退回「上次记的 / 默认形态」（保脸优先），不是直接跳纯文字：
  // 只有用户显式选了「不参考图」才走纯文字。
  const picked = explicitSaved ? saved : (showcaseOpt || saved || fallback || textOnlyOpt)

  return {
    characterId: ch.id,
    name: ch.name,
    form: formRefLabel(ch),
    selected: picked ? picked.id : '',
    // 上次记住的那张还能用 → 界面可以写「上次用的是这张」
    saved: Boolean(saved),
    options,
  }
}

/**
 * 弹窗要展示的每一行：一个「要画的目标形态」一行。
 * 默认形态不在这里 —— 它不由这个按钮画，只作为别人的候选出现。
 */
export function formRefGroups(characters, characterIds) {
  const arr = Array.isArray(characters) ? characters : []
  const ids = Array.isArray(characterIds) ? characterIds : []
  const list = ids.length ? ids : arr.map((c) => c.id)
  const rows = []
  const seen = new Set()
  for (const id of list) {
    const ch = arr.find((c) => c.id === id)
    if (!ch) continue
    const def = defaultFormOf(arr, ch.name)
    if (def && def.id === ch.id) continue
    if (seen.has(ch.id)) continue
    seen.add(ch.id)
    const g = formRefOptions(arr, ch.id)
    if (g) rows.push(g)
  }
  return rows
}

/**
 * 后端把「用户选的那个 id」解析成一张真实的参考卡。
 * 只认同名的卡（跨角色串脸是比不保脸更严重的问题），
 * 选空 / 选到别人 / 选到不存在的 → 回落同名默认形态。
 */
export function resolveRefCharacter(characters, target, wantedId) {
  const arr = Array.isArray(characters) ? characters : []
  if (!target) return null
  const name = String(target.name || '').trim()
  const want = String(wantedId || '').trim()
  if (want) {
    const hit = arr.find((c) => c.id === want)
    if (hit && String(hit.name || '').trim() === name) return hit
  }
  return defaultFormOf(arr, name) || null
}
