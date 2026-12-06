/**
 * 云端实例的「关掉」入口。
 *
 * amd-idle.ps1 里的关机是它自己 spawn 的；Agent 与界面按钮需要同一个动作，
 * 所以抽在这里：只做一件事 —— 调 amd_auto.py stop --yes（DELETE /api/notebook/current），
 * 成功后把 tunnels_amd.json 删掉，让 cloudEndpoint 下次走「重新拉起」那条路。
 */
import { spawn } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { resolve as resolveLocal } from './local-paths.js'

// 部署脚本目录与 python 都由设置页管，不再写死 E:\agy-colab-plugin 与 D:\mcp-stack
const CLOUD_DIR = resolveLocal('cloud-t4', 'home')
const PY = (() => {
  const home = resolveLocal('python', 'home')
  return home ? join(home, 'python.exe') : 'python'
})()
const DRV = join(CLOUD_DIR, 'amd_auto.py')
const TUN = join(CLOUD_DIR, 'tunnels_amd.json')

export async function stopCloud(profile = 'amd') {
  if (profile !== 'amd') return { ok: false, detail: '只有 amd 支持手动关机（kaggle 是 kernel 跑完自然结束）' }
  const out = await new Promise((resolve) => {
    const child = spawn(PY, [DRV, 'stop', '--yes'], { windowsHide: true })
    let s = ''
    const timer = setTimeout(() => child.kill(), 120000)
    child.stdout.on('data', (d) => { s += d })
    child.stderr.on('data', (d) => { s += d })
    child.on('error', () => { clearTimeout(timer); resolve(s) })
    child.on('close', () => { clearTimeout(timer); resolve(s) })
  })
  const hit = /(STOPPED|deleted|ok|204)/i.test(out)
  try {
    if (existsSync(TUN)) unlinkSync(TUN)
  } catch { /* 删不掉就算了，下次探活会把它判过期 */ }
  return { ok: hit, detail: out.replace(/\s+/g, ' ').trim().slice(0, 300) }
}
