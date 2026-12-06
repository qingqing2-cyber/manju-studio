#!/usr/bin/env node
/**
 * doubao-canvas skill 的可移植入口：定位 AI短剧 项目根，转交给 projects/scripts/canvas-gen.mjs。
 * 项目根解析顺序：--root <dir> / env DSH_PROJECT_ROOT / 从 cwd 向上找含 core/doubao-canvas.js 的目录 /
 * 从脚本自己所在的位置往上找仓库根，不假设装在哪。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function findRoot() {
  const i = process.argv.indexOf('--root')
  if (i > 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1])
  if (process.env.DSH_PROJECT_ROOT) return path.resolve(process.env.DSH_PROJECT_ROOT)
  let d = process.cwd()
  for (let n = 0; n < 8; n++) {
    if (fs.existsSync(path.join(d, 'core', 'doubao-canvas.js'))) return d
    const up = path.dirname(d); if (up === d) break; d = up
  }
  // 兜底：从脚本自己所在的位置往上找（<repo>/skills/doubao-canvas/scripts/x.mjs），
  // 这样在别的目录里调用也能找到仓库根，不依赖装在哪台机器的哪个盘。
  let s = import.meta.dirname || path.dirname(process.argv[1] || '')
  for (let n = 0; n < 6 && s; n++) {
    if (fs.existsSync(path.join(s, 'core', 'doubao-canvas.js'))) return s
    const up = path.dirname(s); if (up === s) break; s = up
  }
  return ''
}

const root = findRoot()
if (!root) { console.error('✗ 找不到项目根（需要含 core/doubao-canvas.js）。用 --root <项目目录> 指定。'); process.exit(2) }
const cli = path.join(root, 'scripts', 'canvas-gen.mjs')
if (!fs.existsSync(cli)) { console.error('✗ 项目里没有 scripts/canvas-gen.mjs：' + cli); process.exit(2) }

const args = process.argv.slice(2).filter((a, k, arr) => !(a === '--root' || (k > 0 && arr[k - 1] === '--root')))
const r = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', cwd: root })
process.exit(r.status ?? 1)
