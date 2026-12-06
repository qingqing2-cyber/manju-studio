/**
 * 纯逻辑测试：按章铺白模。
 *
 * 拿真实项目跑，再逐条对 validateScene / validateDirectorPlan 的硬约束 ——
 * 这两个是台子能不能渲染、能不能出片的前置闸门，生成器自己算得再漂亮，
 * 过不了闸门就是白搭。
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readProject } from '../store.js'
import { stageFromChapter, SHOT_DISTANCE, distanceOfShotSize, moveOfCamera } from './from-chapter.js'
import { validateScene, validateDirectorPlan, MAX_OBJECTS, MAX_CAMERA_FRAMES } from './validate.js'

const lines = []
let pass = 0
let fail = 0
function ok(name, extra) {
  pass++
  lines.push(`OK   ${name}${extra ? `  ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`)
}
function bad(name, why) {
  fail++
  lines.push(`FAIL ${name}  ${why}`)
}
function check(name, cond, extra) {
  if (cond) ok(name, extra)
  else bad(name, typeof extra === 'string' ? extra : JSON.stringify(extra))
}

// ── 1. 纯函数：景别与运镜 ──────────────────────────────────────────────
check('大远景不被「远景」吃掉', distanceOfShotSize('大远景') === 34, String(distanceOfShotSize('大远景')))
check('大特写不被「特写」吃掉', distanceOfShotSize('大特写') === 1.2, String(distanceOfShotSize('大特写')))
check('中景 = 7', distanceOfShotSize('中景') === 7)
check('认不出的景别当中景', distanceOfShotSize('不知道什么景') === 7)
check('空景别当中景', distanceOfShotSize('') === 7)
check('表可覆盖', distanceOfShotSize('中景', [['中景', 99]]) === 99)
check('推 → push', moveOfCamera('缓慢推近').kind === 'push')
check('拉 → pull', moveOfCamera('缓慢拉远').kind === 'pull')
check('左摇 → pan -20', moveOfCamera('左摇').az === -20)
check('右摇 → pan +20', moveOfCamera('右摇').az === 20)
check('俯拍下降 → tilt', moveOfCamera('俯拍下降').kind === 'tilt')
check('固定 → fixed', moveOfCamera('固定').kind === 'fixed')
check('空运镜 → fixed', moveOfCamera('').kind === 'fixed')
check('跟 → track', moveOfCamera('跟拍').kind === 'track')
check('SHOT_DISTANCE 是冻结的', Object.isFrozen(SHOT_DISTANCE))

// ── 2. 错误路径 ───────────────────────────────────────────────────────
check('没有章节 id 报错', stageFromChapter({ chapters: [], shots: [] }, '').ok === false)
{
  const r = stageFromChapter({ chapters: [{ id: 'C01', name: '一' }], shots: [] }, 'C99')
  check('章节不存在报错', r.ok === false && /没有这一章/.test(r.error), r.error)
}
{
  const r = stageFromChapter({ chapters: [{ id: 'C01', name: '空的章', shotIds: [] }], shots: [] }, 'C01')
  check('没有镜头报错且提到章名', r.ok === false && r.error.includes('空的章'), r.error)
}

// ── 3. 真实项目 ───────────────────────────────────────────────────────
const PID = '_eval_006'
let project
try {
  project = readProject(PID)
  ok('读到真实项目', `${project.title} · ${project.chapters.length} 章 · ${project.shots.length} 镜`)
} catch (e) {
  bad('读到真实项目', String(e?.message || e))
}

if (project) {
  const c1 = project.chapters[0]
  const r = stageFromChapter(project, c1.id)
  check('大章能铺出来', r.ok === true, r.ok ? '' : r.error)

  if (r.ok) {
    const st = r.stats
    ok('铺台统计', st)
    check('人偶数 = 出场角色数', st.objects === st.cast.length, `${st.objects} vs ${st.cast.length}`)
    check('人偶不超上限', st.objects <= MAX_OBJECTS)
    check('机位帧不超上限', st.frames <= MAX_CAMERA_FRAMES, `${st.frames} / ${MAX_CAMERA_FRAMES}`)
    check('镜数不超总数', st.shots <= st.shotsTotal)
    check('时长 > 0 且 ≤ 300', st.seconds > 0 && st.seconds <= 300, String(st.seconds))

    // 闸门 1：场景
    const vs = validateScene(r.scene)
    check('场景过 validateScene', vs.ok === true, vs.ok ? '' : vs.error)

    // 闸门 2：导演方案
    const vp = validateDirectorPlan(r.plan)
    check('方案过 validateDirectorPlan', vp.ok === true, vp.ok ? '' : vp.error)

    if (vp.ok) {
      const frames = vp.plan.cameraFrames
      check('第一帧时间 = 0', frames[0].time === 0, String(frames[0].time))
      check('时间严格递增', frames.every((f, i) => i === 0 || f.time > frames[i - 1].time))
      check('最后一帧不超时长', frames[frames.length - 1].time <= vp.plan.duration,
        `${frames[frames.length - 1].time} <= ${vp.plan.duration}`)
      check('镜间是硬切（除首帧外都用 cut 或 linear）',
        frames.every((f, i) => i === 0 || f.easing === 'cut' || f.easing === 'linear'))
      check('每镜至少一帧（帧数 ≥ 镜数）', frames.length >= st.shots, `${frames.length} vs ${st.shots}`)
      // 至少有一些镜给了运镜第二帧
      const linearCount = frames.filter((f) => f.easing === 'linear').length
      ok('带运镜的镜数', String(linearCount))
    }

    if (vs.ok) {
      check('场景物体数对得上', vs.doc.objectList.length === st.objects,
        `${vs.doc.objectList.length} vs ${st.objects}`)
      check('每个物体都是人偶', vs.doc.objectList.every((o) => o.objType === 'mannequin'))
      check('人偶沿 X 轴铺开不重叠', (() => {
        const xs = vs.doc.objectList.map((o) => o.position.x).sort((a, b) => a - b)
        for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] < 1.0) return false
        return true
      })())
      check('人偶都站在地面上', vs.doc.objectList.every((o) => o.position.y === 0))
      check('场景有相机', Boolean(vs.doc.sceneConfig.camera))
      check('场景有灯', vs.doc.sceneConfig.lights.length >= 2)
    }

    // 小章也要能铺（第 2 章 33 镜）
    const c2 = project.chapters[1]
    if (c2) {
      const r2 = stageFromChapter(project, c2.id)
      check(`第 2 章（${c2.name}）能铺`, r2.ok === true, r2.ok ? `统计 ${JSON.stringify(r2.stats)}` : r2.error)
      if (r2.ok) {
        check('第 2 章场景过闸门', validateScene(r2.scene).ok === true)
        check('第 2 章方案过闸门', validateDirectorPlan(r2.plan).ok === true)
      }
    }

    // 上限压测：把 maxShots 压到 3，看镜数被卡住、运镜第二帧仍然给
    const tiny = stageFromChapter(project, c1.id, { maxShots: 3 })
    check('maxShots=3 时只铺 3 镜', tiny.ok && tiny.stats.shots === 3, tiny.ok ? String(tiny.stats.shots) : tiny.error)
    check('maxShots=3 时帧数在 3..6 之间', tiny.ok && tiny.stats.frames >= 3 && tiny.stats.frames <= 6,
      tiny.ok ? String(tiny.stats.frames) : tiny.error)
    check('maxShots=3 时 skipped 记了数', tiny.ok && tiny.stats.skipped > 0, tiny.ok ? String(tiny.stats.skipped) : '')

    // withMove:false 全部单帧
    const noMove = stageFromChapter(project, c1.id, { withMove: false })
    check('withMove:false 时帧数 = 镜数', noMove.ok && noMove.stats.frames === noMove.stats.shots,
      noMove.ok ? `${noMove.stats.frames} vs ${noMove.stats.shots}` : noMove.error)

    // 时间预算压到 12 秒：镜数被时长卡住，且方案仍过闸门
    const short = stageFromChapter(project, c1.id, { maxSeconds: 12 })
    check('maxSeconds=12 时镜数变少', short.ok && short.stats.shots < 62, short.ok ? String(short.stats.shots) : short.error)
    check('maxSeconds=12 时方案仍过闸门', short.ok && validateDirectorPlan(short.plan).ok === true,
      short.ok && !validateDirectorPlan(short.plan).ok ? validateDirectorPlan(short.plan).error : '')
  }
}

lines.push('')
lines.push(`${pass}/${pass + fail} 通过`)
const text = lines.join('\n')
// 以前写死项目根下的 _wk/，别人机器上没有那个目录；改写到脚本旁边的 .diag/
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '.diag')
mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(join(OUT_DIR, 'test-from-chapter.txt'), text, 'utf8')
console.log(text)
process.exit(fail ? 1 : 0)
