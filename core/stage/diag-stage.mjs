// 诊断：C02 的方案为什么过不了 validateDirectorPlan
//
// 注意：这是开发期的一次性诊断脚本，会被打进安装包（core/** 在 build.files 里）。
// 它原来把结果写死到项目根下的 _wk/ —— 别人机器上没那个目录，跑起来直接抛。
// 现在写到脚本自己旁边的 `.diag/` 下（目录不存在就建）。
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readProject } from '../store.js'
import { stageFromChapter } from './from-chapter.js'
import { validateDirectorPlan, validateCameraFrames } from './validate.js'

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '.diag')
const p = readProject('_eval_006')
const out = {}
for (const ch of p.chapters.slice(0, 3)) {
  const r = stageFromChapter(p, ch.id)
  if (!r.ok) { out[ch.id] = { ok: false, error: r.error }; continue }
  const vp = validateDirectorPlan(r.plan)
  const vf = validateCameraFrames(r.plan.cameraFrames)
  const frames = r.plan.cameraFrames
  out[ch.id] = {
    ok: vp.ok,
    error: vp.error,
    framesOk: vf.ok,
    framesError: vf.error,
    planName: r.plan.name,
    duration: r.plan.duration,
    frames: frames.length,
    first: frames[0],
    last: frames[frames.length - 1],
    stats: r.stats,
    // 找出时间异常的那一帧
    times: frames.map((f) => f.time).slice(0, 60),
    badTime: frames.findIndex((f, i) => i > 0 && !(f.time > frames[i - 1].time)),
    overDuration: frames.findIndex((f) => f.time > r.plan.duration),
  }
}
mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(join(OUT_DIR, 'diag-stage.json'), JSON.stringify(out, null, 2), 'utf8')
console.log('done →', join(OUT_DIR, 'diag-stage.json'))
