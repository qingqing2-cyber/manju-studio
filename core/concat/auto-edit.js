/**
 * 自动排剪 —— 「按配音的实际长度把每一镜收短」。
 *
 * 这是 OpenMontage 那套「静音跳切」在许愿台里的正确落法。
 *
 * 为什么不能照搬它的做法（重要，别改回去）：
 *   OpenMontage 剪的是**一条长素材**（访谈、口播录屏），里面有大量空白，
 *   所以它按静音切成很多段、把静音删掉再拼起来。
 *   许愿台这边不一样：素材是几十个 5 秒的 AI 镜头，配音是另轨贴上去的
 *   （core/jianying/planner.js:274 `start: t.start` —— 配音永远从这一镜的
 *   第 0 秒开始落）。所以：
 *
 *     ① 不能剪镜头的**开头**。剪了画面会往前跳，而配音还在原处，
 *        观众看到的是「嘴没动声音先出来」—— 这不是节奏，是事故。
 *     ② 能剪的只有**尾巴**：一镜 5 秒，配音 3.2 秒说完，剩下 1.8 秒是
 *        画面在空转。把它收掉，整章立刻紧一截，而且声画完全不动。
 *
 * 所以这个文件做的事就一句话：
 *   **逐镜测配音，把 out 收到「最后一句说完 + 一点余韵」，in 永远是 0。**
 *
 * 这就是「按配音自动收镜」，是静音检测在短剧流水线里真正能挣钱的那一半。
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { readProject, projectPath } from '../store.js'
import { chapterShots } from './render.js'
import { currentAudio } from '../jianying/planner.js'
import { detectSilence } from './silence.js'
import { EDL_VERSION, validateEdl } from './edl.js'

/**
 * 叠化时长按镜长收一下：短镜挂长叠化会糊成一团。
 * 上限是调用方给的 fadeSeconds，下限 0.12s（再短就看不出来是叠化了）。
 */
function fadeFor(shotSeconds, want) {
  const cap = Math.max(0.12, Number(shotSeconds || 0) * 0.25)
  return Number(Math.min(Number(want) || 0.4, cap).toFixed(2))
}

/** 一镜最短留多长。跟 edl.js 的 MIN_KEEP 对齐，低于它 validateEdl 会直接报错。 */
const MIN_KEEP = 0.8

/** 慢放的下限。跟 edl.js 的 SPEED_MIN 对齐（那边没导出，这里写一份，改要一起改）。 */
const SPEED_MIN = 0.5

/**
 * 取消开关（模块级，一次只跑一个收镜任务）。
 *
 * 为什么不用 AbortSignal：这条链路是 IPC —— 渲染层拿不到主进程的 signal 对象，
 * 结构化克隆也过不去。所以用一个「喊停」的布尔量：界面点取消 → 主进程置 true →
 * 循环下一镜开头看见就停。见 main.js 的 handle('edit:cancelAutoEdl')。
 */
let canceled = false

/** 界面点「取消」时调。下一镜开头生效（手上这一镜会跑完，一镜只要几百毫秒）。 */
export function cancelAutoTrim() {
  canceled = true
}

/**
 * 逐镜测配音，产出一份「收尾巴」的 EDL。
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {object} [o]
 * @param {number} [o.tailPad=0.3]   最后一句说完后再留多少秒（留一点余韵，别切在气口上）
 * @param {number} [o.minSave=0.15]  一镜至少能省这么多才动它（省 0.05 秒不值得引入一次重排）
 * @param {'cut'|'fade'|'dip'} [o.transition='fade']
 * @param {number} [o.fadeSeconds=0.4]
 * @param {number} [o.thresholdDb]   透传给静音检测
 * @param {number} [o.minSilence]
 * @param {(e:object)=>void} [o.onProgress]
 * @returns {Promise<{edl:object, report:object}>}
 */
export async function trimToVoiceEdl(projectId, chapterId, {
  tailPad = 0.3,
  minSave = 0.15,
  transition = 'fade',
  fadeSeconds = 0.4,
  thresholdDb,
  minSilence,
  onProgress,
} = {}) {
  // 在最早的入口复位：用户在上一次跑完之后点的「取消」不能算到这一次头上。
  canceled = false
  const p = await readProject(projectId)
  if (!p) throw new Error('项目不存在')
  const ch = (p.chapters ?? []).find((c) => c.id === chapterId) || (p.chapters ?? [])[0]
  if (!ch) throw new Error('这个项目还没有章节')

  const shots = chapterShots(p, ch.id)
  if (!shots.length) throw new Error('这一章还没有出好的视频，先把镜头出成片再剪')

  const root = projectPath(p.id)
  const rows = []
  const edlShots = []
  let before = 0
  let after = 0

  for (const [i, s] of shots.entries()) {
    // 每镜开头看一眼有没有人喊停。一镜几百毫秒，所以最迟一镜之后就能停。
    // 取消就整份作废（不返回半份）—— 半份 EDL 少几镜，导出去成片会缺一段。
    if (canceled) throw new Error(`已取消（测到第 ${i + 1} 镜，共 ${shots.length} 镜；这次的结果没有保存）`)
    const src = Number(s.duration) || 0
    before += src
    const row = {
      id: s.id,
      src: Number(src.toFixed(3)),
      voice: 0,
      speechEnd: 0,
      out: src,
      saved: 0,
      note: '',
    }

    const rel = currentAudio(s)
    const abs = rel ? path.join(root, rel) : ''
    let hasVoice = false
    if (abs) {
      try {
        await fs.access(abs)
        hasVoice = true
      } catch { hasVoice = false }
    }

    if (!hasVoice) {
      row.note = '没配音，整镜保留'
    } else if (!(src > 0)) {
      row.note = '这一镜没有时长记录，整镜保留'
    } else {
      onProgress?.({ phase: 'silence', message: `测静音 ${i + 1}/${shots.length}：${s.id}`, index: i, total: shots.length })
      let det
      try {
        det = await detectSilence(abs, { thresholdDb, minSilence })
      } catch (e) {
        det = { ok: false, reason: e?.message || String(e) }
      }
      if (!det?.ok) {
        row.note = `配音读不出来（${det?.reason || '未知原因'}），整镜保留`
      } else {
        row.voice = Number((det.total || 0).toFixed(3))
        const last = det.speech?.length ? det.speech[det.speech.length - 1].end : 0
        row.speechEnd = Number(last.toFixed(3))
        // 收尾：说完 + 余韵，但不能超过这一镜本身
        const need = last + Number(tailPad)
        const want = Math.min(src, need)
        const saved = src - want
        if (need > src + 0.02) {
          // 配音比画面长 —— 这一镜的台词装不下。
          //
          // 不处理的话剪映那边会把配音截到镜长（core/jianying/planner.js:271
          // `Math.min(natural, t.seconds)`），也就是**台词被切断，而且一句提示都没有**。
          // 这里把画面慢放到刚好装下配音：speed = src / need，成片时长 = src / speed = need。
          // 画面慢 20% 比「话没说完」好得多，而且声画仍然同步（配音不动，画面等它）。
          const speed = Math.max(SPEED_MIN, Math.min(1, src / need))
          const fits = src / speed
          row.out = Number(src.toFixed(3))
          row.speed = Number(speed.toFixed(3))
          row.need = Number(need.toFixed(3))
          row.note = fits + 0.05 >= need
            ? `配音 ${need.toFixed(1)}s 比画面 ${src.toFixed(1)}s 长，画面慢放到 ${speed.toFixed(2)}× 装下它`
            : `配音 ${need.toFixed(1)}s，慢到 ${speed.toFixed(2)}× 还差 ${(need - fits).toFixed(1)}s —— 这段台词会被截掉一点`
        } else if (want < MIN_KEEP) {
          row.note = `配音只有 ${row.speechEnd}s，收不到 ${MIN_KEEP}s 以上，整镜保留`
        } else if (saved < Number(minSave)) {
          row.note = '尾巴本来就没多少，整镜保留'
        } else {
          row.out = Number(want.toFixed(3))
          row.saved = Number(saved.toFixed(3))
          row.note = `省 ${row.saved.toFixed(2)}s`
        }
      }
    }

    // 成片时长要按倍速折算：慢放到 0.83× 的镜，5 秒素材占 6 秒时间轴
    after += row.out / (row.speed || 1)
    rows.push(row)
    edlShots.push({
      id: s.id,
      keep: 'keep',
      in: 0,
      out: row.out,
      speed: row.speed || 1,
      transition: i === shots.length - 1 ? 'cut' : transition,
      // 叠化不能长过这一镜本身：收尾之后有些镜只剩 0.8s，
      // 0.4s 的叠化等于一半时间在过渡，看着糊。按镜长收一下。
      ...(i === shots.length - 1 ? {} : { fadeSeconds: fadeFor(row.out / (row.speed || 1), fadeSeconds) }),
      reason: row.saved > 0
        ? `按配音收尾（${row.speechEnd}s 说完，留 ${Number(tailPad)}s）`
        : (row.note || '整镜保留'),
    })
  }

  const slowed = rows.filter((r) => (r.speed || 1) < 1)
  const trimN = rows.filter((r) => r.saved > 0).length
  const net = before - after
  const edl = {
    v: EDL_VERSION,
    chapterId: ch.id,
    targetSeconds: 0,
    notes: `按配音自动收镜：${trimN}/${rows.length} 镜收短`
      + (slowed.length ? `、${slowed.length} 镜慢放装下长配音` : '')
      + `，${before.toFixed(1)}s → ${after.toFixed(1)}s（`
      + (net >= 0 ? `省 ${net.toFixed(1)}s` : `长 ${(-net).toFixed(1)}s`) + '）',
    shots: edlShots,
  }

  // 自己先校验一遍再交出去。界面那条路（edit:autoEdl）不校验，
  // 拿到一份 out=0 的决定书会一路存到 state.autoEdl，直到点「导草稿」才炸，
  // 报错还指不到是哪一镜。缺时长记录的镜就是这种：src=0，out 也只能是 0。
  const check = validateEdl(edl, shots)
  if (!check.ok) {
    throw new Error('收镜结果没通过校验（多半是某几镜没有时长记录）：\n- ' + check.errs.join('\n- '))
  }

  return {
    edl,
    report: {
      chapterId: ch.id,
      chapterName: ch.name || ch.title || ch.id,
      before: Number(before.toFixed(3)),
      after: Number(after.toFixed(3)),
      saved: Number((before - after).toFixed(3)),
      trimmed: trimN,
      slowed: slowed.length,
      total: rows.length,
      rows,
    },
  }
}
