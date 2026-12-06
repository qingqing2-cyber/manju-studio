/**
 * 账号型渠道的多媒体能力 —— 生图 / 视频 / 语音。
 *
 * 目前实测确认的：
 *   Loomy（讯飞）  ✅ 生图：POST /api/v1/images/generations
 *                       模型 Hy-Image-3.5-preview / doubao-seedream-5-lite / qwen-image-3.0-pro
 *                        返回 { created, data: [{ url: <COS 直链> }] }
 *
 * 这就是「按模型定位接入各通道」的落点：Loomy 的 13 个模型里
 *   文本 9 个 → 文本通道
 *   生图 3 个 → 生图通道
 *   自动 1 个 → 文本通道
 * 同一份登录态，按能力分到不同类目里去。
 */
import { readFileSync } from 'node:fs'
import { newestAccount } from './credentials.js'
import { imageAccountsOf, coolDownAccount, markAccountOk } from './account-channels.js'

/** 本地图 → data URI。和 core/image.js 里那个是同名两份——故意的：
 *  image.js 已经 import 了本文件，这里再反向 import 会成环。 */
function toDataUri(filePath) {
  const buf = readFileSync(filePath)
  const ext = String(filePath).split('.').pop().toLowerCase()
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png'
  return `data:${mime};base64,${buf.toString('base64')}`
}

/**
 * Loomy 的生图模型（实测能出图的，别凭模型名猜）。
 *
 * refInput = 这个模型**实测确认**能吃参考图（请求体里的 `image` 字段）。
 * 2026-11-09 实测 Hy-Image-3.5-preview：
 *   · `image` 塞一坨非图片 → HTTP 400，说明这字段是真被解析的（不是被忽略）
 *   · 塞真实 data URI + 一句不描述形状的提示词 → 输出的图几乎就是参考图本身
 *   · 同一句提示词不传图 → 出来一个完全无关的 3D 小女孩场景（对照组）
 * 另两个模型**没有实测过**，所以先不给 refInput；要开的话照上面方法测一遍再标。
 */
export const LOOMY_IMAGE_MODELS = [
  { id: 'Hy-Image-3.5-preview', name: '混元图像 3.5（免费额度）', refInput: true },
  { id: 'doubao-seedream-5-lite', name: '豆包 Seedream 5 轻量' },
  { id: 'qwen-image-3.0-pro', name: '千问图像 3.0 Pro' },
]

/** Loomy 的文本模型。 */
export const LOOMY_TEXT_MODELS = [
  { id: 'spark-x2.6', name: 'Spark-X2.6（限时免费）' },
  { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash' },
  { id: 'GLM-5.3-Flash', name: 'GLM 5.3 Flash' },
  { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash' },
  { id: 'MiniMax-M3', name: 'MiniMax M3' },
  { id: 'Kimi-k2.6', name: 'Kimi k2.6' },
  { id: 'qwen-3.8-max', name: 'Qwen 3.8 Max' },
  { id: 'mimo-v2.5', name: 'MiMo V2.5' },
  { id: 'auto', name: '自动 · 均衡' },
]

/**
 * 「额度耗尽」类错误的判定。命中就换下一个号，而不是把这个任务判死。
 *
 * 文案来源：
 *   · 用户截图里那条 —— 这个账号没有可用额度了（余额不足 / 免费额度或资源包用完了）
 *   · Loomy 业务码 —— code != 000000 且 desc 里带「额度 / 余额 / 不足 / 积分」
 */
const LOOMY_EXHAUST = /额度|余额不足|不足|积分用完|资源包|免费额度|exhaust|quota|insufficient|limit/i

/**
 * 挑选出图用的 Loomy 账号，**按余额从多到少**排，并排除冷却中的。
 *
 * 历史（2026-11-12）：这里原来只有 newestAccount() ——「过期时间最晚的那个」。
 * 用户有 2 个号，余额 5000 的过期早、余额 0 的过期晚，于是永远选中那个 0 的，
 * 任务一撞额度就停住，另一个号一次都用不上。现在改成真看余额。
 *
 * 查不到余额（接口临时挂了）时仍会保留该账号（balance=null），排在"有余额"之后，
 * 因为"查不到"不等于"没有"。
 */
async function loomyAccountsForImage() {
  let list = []
  try {
    list = await imageAccountsOf('loomy')
  } catch {
    list = []
  }
  if (!list.length) {
    // 兜底：至少还能按老办法拿一个，不要因为排序逻辑坏了就完全出不了图
    const a = newestAccount('LOOMY_ACCOUNT')
    if (a && a.access_token) list = [{ ...a, ref: 'LOOMY_ACCOUNT:fallback', balance: null, cooling: null }]
  }
  if (!list.length) throw new Error('Loomy 还没登录（去 Our Free Model 里登录一次）')
  return list
}

/**
 * Loomy 生图。返回 { buffer, ext, meta }，和 core/image.js 的其它通道一个形状。
 *
 * 图文生图（2026-11-09 接入）：
 *   底图或者参考图 → 塞进请求体的 `image` 字段（data URI）。
 *   优先级 initImage > refImages[0]：
 *     · initImage  转视角时的「底图」就是这个视图的源图，意图最明确
 *     · refImages  纯文生图路径上的参考图（跨形态基准图 / 本卡 full）
 *   只能传一张 —— 多的会被静默丢掉，所以这里只取一张。
 *   模型不吃图时**不再静默失效**：meta.warnings 会带一条，界面能提示。
 */
export async function loomyImage({ prompt, model, width, height, signal, onProgress, refImages = [], initImage }) {
  // 多账号：按余额从多到少试，撞额度就换下一个（2026-11-12 用户要求）。
  //
  // 关键点：**信号一旦被外部取消就别再试下一个**。批量任务里用户点「放弃」后
  // 还会继续拿下一个号去撞，那就是白花额度还停不下来。
  const accounts = await loomyAccountsForImage()
  const useModel = model || LOOMY_IMAGE_MODELS[0].id
  const spec = LOOMY_IMAGE_MODELS.find((m) => m.id === useModel)
  const warnings = []

  const body = { model: useModel, prompt, n: 1 }
  // 尺寸：Loomy 用 size 字段（"1024x1024" 这种），能传就传
  if (width && height) body.size = `${width}x${height}`

  const baseImage = initImage || refImages[0] || null
  if (baseImage) {
    if (spec?.refInput) {
      try {
        body.image = toDataUri(baseImage)
      } catch (e) {
        // 读不到图不至于让整次出图失败，退回纯文字画，但要说清楚
        warnings.push(`参考图读不出来（${e.message}），这张按纯文字描述出图`)
      }
    } else {
      warnings.push(`${spec?.name || useModel} 还没实测过参考图，这张按纯文字描述出图`)
    }
  }

  let lastErr = ''
  for (const a of accounts) {
    if (a.cooling) continue
    const who = a.nickname || a.ref.slice(-8)
    const balHint = a.balance === null ? '' : `（余额 ${a.balance}）`
    onProgress?.({
      message: body.image
        ? `已带上参考图提交给 ${who}${balHint}，等 Loomy 返回…`
        : `已提交出图请求给 ${who}${balHint}，等 Loomy 返回…`,
    })
    try {
      const r = await fetch('https://loomyad.xunfei.cn/api/v1/images/generations', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${a.access_token}`,
          token: a.access_token,
          'content-type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(180000),
      })
      const t = await r.text()
      let j = null
      try { j = JSON.parse(t) } catch {
        // 不是 JSON：可能是网关错误页，换号再试比直接判死更合理
        lastErr = `Loomy 返回不是 JSON：${t.slice(0, 120)}`
        coolDownAccount(a.ref, 1, lastErr)
        continue
      }

      // 鉴权失败也回 200，必须看业务码
      const badCode = j?.code && String(j.code) !== '000000' && !j?.data
      if (badCode) {
        const desc = String(j.desc || j.code || '')
        lastErr = `Loomy：${desc}`
        if (LOOMY_EXHAUST.test(desc)) {
          // 额度用光：这个号歇 10 分钟，**换下一个号继续**（这就是用户要的"切换账号"）
          coolDownAccount(a.ref, 10, desc)
          onProgress?.({ message: `${who} 没额度了，换下一个账号重试…` })
          continue
        }
        // token 过期 / 被停用：歇久一点再换号
        coolDownAccount(a.ref, 30, desc)
        onProgress?.({ message: `${who} 登录态可能失效，换下一个账号重试…` })
        continue
      }
      if (!r.ok) {
        lastErr = `Loomy HTTP ${r.status}：${t.slice(0, 120)}`
        // 429 / 5xx 是瞬时问题，歇一分钟换号
        if (r.status === 429 || r.status >= 500) { coolDownAccount(a.ref, 1, lastErr); continue }
        throw new Error(lastErr)
      }

      const url = j?.data?.[0]?.url
      if (!url) {
        lastErr = `Loomy 说出图成功但没给 URL：${t.slice(0, 200)}`
        coolDownAccount(a.ref, 1, lastErr)
        continue
      }

      onProgress?.({ message: '图出好了，正在下载…' })
      const img = await fetch(url, { signal: AbortSignal.timeout(120000) })
      if (!img.ok) throw new Error(`图片下载失败：HTTP ${img.status}`)
      const buffer = Buffer.from(await img.arrayBuffer())
      const ext = url.includes('.png') ? 'png' : 'jpg'
      // 这个号真出成图了 → 清冷却，并在轮换里排到后面，别老用它
      markAccountOk(a.ref)
      return {
        buffer,
        ext,
        meta: {
          provider: 'Loomy（讯飞）',
          model: useModel,
          url: url.slice(0, 120),
          // 用的哪个号，出问题时界面上能对得上
          account: who,
          // 有没有真把参考图传上去 —— 界面上要能看出来，别再静默失效
          refUsed: Boolean(body.image),
          ...(warnings.length ? { warnings } : {}),
        },
      }
    } catch (e) {
      // 用户取消：立刻抛，不要拿下一个号再花一次额度
      if (e?.name === 'AbortError' || signal?.aborted) throw e
      const msg = String(e?.message || e)
      lastErr = msg
      // 网络类错误换号再试一次是值得的（本机网络抖动 / 该号被限流）
      if (/timeout|fetch failed|ECONN|ETIMEDOUT|abort/i.test(msg)) {
        coolDownAccount(a.ref, 2, msg)
        continue
      }
      throw e
    }
  }

  // 全试完了还没成：把话说清楚，并指出是"全都没额度"还是"都失败了"
  const allZero = accounts.every((a) => a.balance === 0)
  if (allZero) {
    throw new Error(
      `Loomy 的 ${accounts.length} 个账号余额都见底了（${accounts.map((a) => `${a.nickname || a.ref.slice(-8)}: 0`).join('、')}）。`
      + ' 去讯飞后台充值，或者在设置里换成别的出图通道，换好点「继续」。',
    )
  }
  throw new Error(`Loomy 所有账号都失败了（共 ${accounts.length} 个）。最后一次错误：${String(lastErr).slice(0, 200)}`)
}

/** Loomy 能用哪些生图模型（给界面列清单）。 */
export function loomyImageModels() {
  return LOOMY_IMAGE_MODELS.map((m) => ({ ...m }))
}
