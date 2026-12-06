/**
 * 「按这一章的镜头摆一台白模」—— 从分镜表推出一份预演台。
 *
 * 为什么要这个：预演台原来只是个空台子，进去永远「0 个物体 · 还没有东西」，
 * 用户得自己一个个加人偶、一个个摆机位。可分镜表里本来就写着这一章有多少镜、
 * 每镜有谁、什么景别、怎么运镜 —— 这些信息足够把台子先搭出个八九不离十。
 *
 * 三条取舍：
 *   ① **一个角色一个人偶**，沿 X 轴一字排开。同一镜里的人靠得近，机位瞄准这一镜的
 *      人偶中心。不按「每镜一套人偶」摆 —— 那样 140 镜就是 500 多个物体，超上限也没法看。
 *   ② **一镜一帧机位**（运镜需要两帧的给两帧）。镜与镜之间用 `cut` 硬切，镜内运镜用
 *      `linear`。这样「走一遍」出来就是分镜的节奏，不是一条匀速滑轨。
 *   ③ **景别决定机位距离**（特写 1.8m / 中景 7m / 全景 13m）。这是唯一能把
 *      「中景」这种中文词变成三维参数的桥 —— 项目里没有现成的映射表，只能写在这儿，
 *      并且允许 `SHOT_DISTANCE` 被调用方覆盖。
 *
 * 纯函数：不写盘、不碰模型、不读文件。
 */
import { MAX_CAMERA_FRAMES, MAX_OBJECTS, MAX_TIME } from './validate.js'

const s = (v) => (v == null ? '' : String(v))
const arr = (v) => (Array.isArray(v) ? v : [])
const round = (n, d = 3) => {
  const f = 10 ** d
  return Math.round(Number(n) * f) / f
}

/**
 * 景别 → 机位到主体的距离（米）。
 * 长词先匹配：大远景不能先被「远景」吃掉，大特写不能先被「特写」吃掉。
 */
export const SHOT_DISTANCE = Object.freeze([
  ['大远景', 34],
  ['远景', 22],
  ['全景', 13],
  ['中景', 7],
  ['近景', 3.6],
  ['大特写', 1.2],
  ['特写', 1.8],
])

/** 人偶肩高，机位瞄准的高度。 */
const AIM_Y = 1.1
/** 人偶间距（米）。 */
const SPACING = 1.6
/** 默认机位角度。 */
const AZ_DEFAULT = 32
const EL_DEFAULT = 12

/** 把中文景别读成一个距离。认不出就当中景。 */
export function distanceOfShotSize(zh, table = SHOT_DISTANCE) {
  const text = s(zh)
  for (const [word, d] of table) if (text.includes(word)) return d
  return 7
}

/** 把运镜读成「要不要第二帧、第二帧往哪偏」。 */
export function moveOfCamera(zh) {
  const text = s(zh)
  if (!text || text.includes('固定') || text.includes('静止')) return { kind: 'fixed' }
  if (text.includes('推')) return { kind: 'push', scale: 0.62 }
  if (text.includes('拉')) return { kind: 'pull', scale: 1.55 }
  if (text.includes('右摇') || text.includes('右移') || text.includes('右横')) return { kind: 'pan', az: 20 }
  if (text.includes('左摇') || text.includes('左移') || text.includes('左横')) return { kind: 'pan', az: -20 }
  if (text.includes('俯')) return { kind: 'tilt', el: 26 }
  if (text.includes('仰')) return { kind: 'tilt', el: -14 }
  if (text.includes('跟') || text.includes('移')) return { kind: 'track', dx: 1.1 }
  return { kind: 'fixed' }
}

/** 球坐标 → 世界坐标。az/el 用度。 */
function placeCamera(target, distance, az, el) {
  const a = (az * Math.PI) / 180
  const e = (el * Math.PI) / 180
  const flat = distance * Math.cos(e)
  return {
    x: round(target.x + flat * Math.sin(a)),
    y: round(Math.max(0.25, target.y + distance * Math.sin(e))),
    z: round(target.z + flat * Math.cos(a)),
  }
}

/** 这一章有哪些镜头（按 chapter.shotIds 顺序；缺失时退回按 chapterId 过滤）。 */
export function shotsOfChapter(project, chapterId) {
  const cid = s(chapterId)
  const ch = arr(project?.chapters).find((c) => s(c.id) === cid)
  const byId = new Map(arr(project?.shots).map((sh) => [s(sh?.id), sh]))
  const ordered = arr(ch?.shotIds).map((id) => byId.get(s(id))).filter(Boolean)
  if (ordered.length) return ordered
  return arr(project?.shots).filter((sh) => s(sh?.chapterId) === cid)
}

/** 这一章出场的角色名（按出现顺序去重）。 */
export function castOfChapter(project, chapterId) {
  const out = []
  const seen = new Set()
  for (const sh of shotsOfChapter(project, chapterId)) {
    const names = arr(sh?.people).length ? arr(sh.people) : arr(sh?.refCharacters)
    for (const n of names) {
      const name = s(n).trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

function mannequinColor(index) {
  // 一组好分辨又不刺眼的颜色；超出就循环
  const palette = ['#c7a77b', '#8fa8c8', '#c89a9a', '#9ec89a', '#b39ec8', '#c8bd8f']
  return palette[index % palette.length]
}

function shotDuration(sh) {
  const n = Number(sh?.duration)
  if (!Number.isFinite(n) || n <= 0) return 3
  return Math.min(15, Math.max(0.5, n))
}

function shotLabel(sh, index) {
  const name = s(sh?.name).trim()
  if (name) return name
  const visual = s(sh?.visualZh).trim()
  if (visual) return visual.length > 24 ? `${visual.slice(0, 24)}…` : visual
  return `第 ${index + 1} 镜`
}

/**
 * 从一章的分镜表推一份预演台。
 *
 * @param {object} project   readProject 的结果
 * @param {string} chapterId
 * @param {object} [opts]
 * @param {number} [opts.maxShots]   最多摆多少镜（默认 MAX_CAMERA_FRAMES）
 * @param {number} [opts.maxSeconds] 总时长上限（默认 MAX_TIME）
 * @param {boolean} [opts.withMove]  是否按运镜给第二帧（默认 true）
 * @returns {{ok:true, scene:object, plan:object, stats:object}|{ok:false, error:string}}
 */
export function stageFromChapter(project, chapterId, opts = {}) {
  const cid = s(chapterId).trim()
  if (!cid) return { ok: false, error: '没有章节 id，摆不了台子。' }
  const chapter = arr(project?.chapters).find((c) => s(c.id) === cid)
  if (!chapter) return { ok: false, error: '这个项目里没有这一章。' }

  const all = shotsOfChapter(project, cid)
  if (!all.length) return { ok: false, error: `「${s(chapter.name) || cid}」还没有镜头，先拆镜再来。` }

  const maxShots = Math.min(MAX_CAMERA_FRAMES, Math.max(1, Number(opts.maxShots) || MAX_CAMERA_FRAMES))
  const maxSeconds = Math.min(MAX_TIME, Math.max(1, Number(opts.maxSeconds) || MAX_TIME))
  const withMove = opts.withMove !== false
  /** 机位帧硬上限（每镜一帧 + 运镜第二帧共用这个额度）。 */
  const maxFrames = MAX_CAMERA_FRAMES

  // 每镜至少要一帧，所以镜数先被机位上限卡一次。
  const shots = all.slice(0, maxShots)
  /**
   * 时长按镜数均摊。
   *
   * 不这么分的话，分镜自带的时长累加起来很容易超 300 秒 —— 140 镜的章只能铺前
   * 62 镜，用户看到的是「半章」，而不是「这一章走一遍」。均摊之后所有镜都进得来，
   * 单镜不超过它自己的时长（短镜不拉长），只把长镜压到额度内。
   *
   * 下限 0.4 秒：均摊额度低于这个数就宁可少铺几镜 —— 每镜 0.1 秒的预演片
   * 看不出任何东西，铺进去也没意义。
   */
  const budgetPerShot = Math.max(0.4, Math.min(MAX_TIME, maxSeconds) / Math.max(1, shots.length))

  // ---------- 人偶 ----------
  const cast = castOfChapter(project, cid)
  const castIndex = new Map(cast.map((n, i) => [n, i]))
  const objectList = []
  const xOf = (i) => round((i - (cast.length - 1) / 2) * SPACING)
  for (let i = 0; i < cast.length && objectList.length < MAX_OBJECTS; i++) {
    objectList.push({
      threeJsonId: `actor${i + 1}`,
      name: cast[i],
      objType: 'mannequin',
      geometry: {},
      position: { x: xOf(i), y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      material: { type: 'standard', color: mannequinColor(i), roughness: 0.75 },
    })
  }

  // ---------- 机位帧 ----------
  // 每镜至少要一帧，先把「首帧额度」占满：maxFrames - 镜数 才是能留给运镜第二帧的余量。
  // 140 镜的章一帧不剩，就全给单帧；33 镜的章余量充足，运镜都能给上。
  const cameraFrames = []
  const spareFrames = Math.max(0, maxFrames - shots.length)
  /** 已经用掉几个「运镜第二帧」的额度。 */
  let spareUsed = 0
  let t = 0
  /** 真的铺进去几镜（受时间预算限制，可能少于 shots.length） */
  let laidShots = 0
  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i]
    // 长镜压到均摊额度内，短镜保留自己的时长（不拉长）
    const dur = Math.min(shotDuration(sh), budgetPerShot)
    // 时间预算到了就停，但至少留第一镜
    if (cameraFrames.length && t + 0.2 > maxSeconds) break
    const span = Math.min(dur, Math.max(0.4, maxSeconds - t))

    const names = arr(sh?.people).length ? arr(sh.people) : arr(sh?.refCharacters)
    const idx = names.map((n) => castIndex.get(s(n).trim())).filter((v) => Number.isInteger(v))
    const target = idx.length
      ? { x: round(idx.reduce((a, b) => a + xOf(b), 0) / idx.length), y: AIM_Y, z: 0 }
      : { x: 0, y: AIM_Y, z: 0 }

    const dist = distanceOfShotSize(sh?.shotSize)
    const startView = {
      camera: { position: placeCamera(target, dist, AZ_DEFAULT, EL_DEFAULT), fov: 45, near: 0.1, far: 1000 },
      controls: { target: { ...target } },
    }
    cameraFrames.push({ time: round(t), easing: 'cut', view: startView })

    const move = withMove ? moveOfCamera(sh?.cameraMove) : { kind: 'fixed' }
    // 第二帧吃的是「首帧之外」的余量：余量用完就只给单帧，不会顶破 120 帧上限。
    const roomForSecond = spareUsed < spareFrames
    if (move.kind !== 'fixed' && roomForSecond) {
      spareUsed++
      let endView
      if (move.kind === 'push' || move.kind === 'pull') {
        endView = {
          camera: { position: placeCamera(target, round(dist * move.scale), AZ_DEFAULT, EL_DEFAULT), fov: 45, near: 0.1, far: 1000 },
          controls: { target: { ...target } },
        }
      } else if (move.kind === 'pan') {
        endView = {
          camera: { position: placeCamera(target, dist, AZ_DEFAULT + move.az, EL_DEFAULT), fov: 45, near: 0.1, far: 1000 },
          controls: { target: { ...target } },
        }
      } else if (move.kind === 'tilt') {
        endView = {
          camera: { position: placeCamera(target, dist, AZ_DEFAULT, Math.min(78, Math.max(-8, EL_DEFAULT + move.el))), fov: 45, near: 0.1, far: 1000 },
          controls: { target: { ...target } },
        }
      } else {
        endView = {
          camera: { position: placeCamera({ ...target, x: target.x + move.dx }, dist, AZ_DEFAULT, EL_DEFAULT), fov: 45, near: 0.1, far: 1000 },
          controls: { target: { ...target, x: target.x + move.dx } },
        }
      }
      // 运镜第二帧收在这一镜的 70% 处，剩下的 30% 让镜头停在终点 ——
      // 不能放在 t+span，那正好是下一镜首帧的时间，时间就不再递增了。
      const endTime = round(t + Math.max(0.05, span * 0.7))
      cameraFrames.push({ time: endTime, easing: 'linear', view: endView })
    }
    t = round(t + span)
    laidShots++
  }

  const duration = Math.max(0.2, Math.min(maxSeconds, round(t) || 3))
  const scene = {
    version: 'next',
    sceneConfig: {
      scene: { background: '#202024' },
      camera: {
        position: cameraFrames[0]?.view?.camera?.position || { x: 10, y: 8, z: 12 },
        fov: 45,
        near: 0.1,
        far: 1000,
      },
      controls: { target: cameraFrames[0]?.view?.controls?.target || { x: 0, y: AIM_Y, z: 0 } },
      lights: [
        { type: 'ambient', color: '#ffffff', intensity: 0.9 },
        { type: 'directional', color: '#ffffff', intensity: 2.2, position: { x: 10, y: 16, z: 12 } },
      ],
    },
    objectList,
  }

  const plan = {
    name: `${s(chapter.name) || cid} · 白模`.slice(0, 80),
    duration,
    tracks: [],
    cameraFrames,
  }

  return {
    ok: true,
    scene,
    plan,
    stats: {
      chapterId: cid,
      chapterName: s(chapter.name),
      // shots 是「真的铺进方案里的镜数」，受机位上限与时长上限双重截断
      shots: laidShots,
      shotsTotal: all.length,
      skipped: Math.max(0, all.length - laidShots),
      objects: objectList.length,
      frames: cameraFrames.length,
      seconds: duration,
      cast: cast.slice(),
    },
  }
}

export default { SHOT_DISTANCE, distanceOfShotSize, moveOfCamera, shotsOfChapter, castOfChapter, stageFromChapter }
