/**
 * 漫剧 Agent —— 云端（AMD Radeon Cloud）通道工具。
 *
 * 这三件事在界面上本来就是三个按钮：点「测试」看通不通、点生成自动拉起实例、
 * 不用了就关掉省钱。Agent 要能自己走完同一条路，所以把同样的入口摆成工具。
 *
 * kind：
 *   read —— cloud_status / cloud_keepalive，随时可跑
 *   gen  —— cloud_start / cloud_stop，会占云端额度（建实例 1 积分），跑之前必须问人
 */
import {
  cloudProbe,
  cloudEndpoint,
  cloudProxyError,
  idleMinutes,
  idleWatchState,
  touchHeartbeat,
  ensureIdleWatch,
} from '../cloudt4.js'
import { loadConfig } from '../store.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

/** 从配置里拿 amd 通道的当前模型名，让 Agent 报得出「这次用的是什么」。 */
function amdModels() {
  try {
    const c = loadConfig()
    const img = c?.image?.providers?.['cloud-t4-amd'] || {}
    const vid = c?.video?.providers?.['cloud-t4-video-amd'] || {}
    return { image: String(img.model || ''), video: String(vid.model || vid.unet || '') }
  } catch {
    return { image: '', video: '' }
  }
}

export const CLOUD_TOOLS = [
  {
    name: 'cloud_status',
    kind: 'read',
    label: '看云端状态',
    desc: '看 AMD 云端通道现在通不通、实例在不在、空闲多久了（空闲 15 分钟会被自动关机）。出图出视频前先看一眼，比直接开跑省事。',
    params: {},
    run: async () => {
      const p = await cloudProbe('amd')
      const idle = idleMinutes()
      const w = idleWatchState()
      const m = amdModels()
      const bits = [
        p.online ? `在线 ${p.url}` : '离线',
        w.running ? '看门狗在跑' : '看门狗未启动',
        Number.isFinite(idle) ? `空闲 ${idle.toFixed(1)} 分钟` : '还没心跳',
        m.image ? `生图 ${m.image}` : '',
        m.video ? `生视频 ${m.video}` : '',
      ].filter(Boolean)
      const err = cloudProxyError('amd')
      if (err) bits.push('代理错误 ' + err)
      return ok('云端（amd）：' + bits.join(' / '), { online: Boolean(p.online), url: p.url || '', idleMinutes: Number.isFinite(idle) ? idle : null })
    },
  },
  {
    name: 'cloud_start',
    kind: 'gen',
    label: '拉起云端',
    desc: '一键把 AMD 云端拉起来：没有实例就建一个（1 积分 / 24 小时），有实例就复用，然后等 ComfyUI 与 MiniMax-H3 就绪。首次要下 40GB 权重，可能要 20-40 分钟；之后复用同一实例是秒级。返回的是本地桥地址，工坊的云端通道已经指向它。',
    params: { timeoutMin: '最多等多少分钟（默认 45）' },
    run: async (ctx, a) => {
      const mins = Math.max(1, Math.min(120, Number(a.timeoutMin) || 45))
      const t0 = Date.now()
      const timer = setTimeout(() => { try { ctx?.onProgress?.({ stage: '云端仍在部署（模型下载中）', pct: 30 }) } catch { /* 界面不在也别炸 */ } }, 5000)
      let url = ''
      try {
        url = await cloudEndpoint('amd')
      } finally {
        clearTimeout(timer)
      }
      const secs = Math.round((Date.now() - t0) / 1000)
      if (!url) return bad(`云端没拉起来（等了 ${secs} 秒，上限 ${mins} 分钟）。可以先 cloud_status 看卡在哪。`)
      touchHeartbeat('amd')
      ensureIdleWatch(15)
      const m = amdModels()
      return ok(`云端就绪：${url}（${secs} 秒）生图 ${m.image || '?'} / 生视频 ${m.video || '?'}`, { url })
    },
  },
  {
    name: 'cloud_stop',
    kind: 'gen',
    label: '关掉云端',
    desc: '立刻把 AMD 云端实例关掉，不再计费。不关的话空闲 15 分钟也会被看门狗自动关，所以只在「这一轮彻底做完了」时才需要手动调。',
    params: {},
    run: async () => {
      const { stopCloud } = await import('../cloud-control.js')
      const r = await stopCloud('amd')
      return r?.ok ? ok('云端实例已关闭') : bad('关闭失败：' + (r?.detail || '未知原因'))
    },
  },
  {
    name: 'cloud_keepalive',
    kind: 'read',
    label: '续命云端',
    desc: '给云端续一次心跳，告诉看门狗「还在用」。批量出图出视频中途如果本机卡了很久（比如在做别的重活），调一次避免实例被自动关掉。',
    params: {},
    run: async () => {
      touchHeartbeat('amd')
      ensureIdleWatch(15)
      const idle = idleMinutes()
      return ok('已续命，空闲计时归零' + (Number.isFinite(idle) ? `（之前 ${idle.toFixed(1)} 分钟）` : ''))
    },
  },
]
