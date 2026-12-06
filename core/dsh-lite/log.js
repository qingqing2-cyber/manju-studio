/**
 * 能力层流水 —— 一份只追加的日志，记「谁在什么时候干了什么」。
 *
 * 为什么要单开一份，而不是 console.log：
 *   1. 用户要在设置页「诊断」里看到最近发生的事，console 里的东西他看不到；
 *   2. 出问题时要能倒查「是哪个能力在什么时候动的」；
 *   3. 这份日志同时也是 ralph 的轮间记忆的一部分 —— 新一轮对话看不到旧对话，
 *      但能读到流水，知道上一轮试过什么。
 *
 * 落点：<dataRoot>/capability-events.log
 * 轮转：超过 5 MB 转成 .1，最多留 3 份（.1/.2/.3），再老的删掉。
 * 为什么轮转：天天跑 Agent 的话，一行一条事件能长到几十兆，读日志会卡住界面。
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_BYTES = 5 * 1024 * 1024
const KEEP = 3

let logPathCache = ''

/** 日志路径跟着 dataRoot 走（测试会用 MANJU_STUDIO_HOME 指到临时目录）。 */
export function logPath(dataRoot) {
  return path.join(dataRoot, 'capability-events.log')
}

function rotate(file) {
  try {
    const st = fs.statSync(file)
    if (st.size < MAX_BYTES) return
  } catch {
    return // 文件不存在，不用转
  }
  try {
    // .2 → .3，.1 → .2，本体 → .1；最老的那份被覆盖掉
    for (let i = KEEP - 1; i >= 1; i--) {
      const from = `${file}.${i}`
      const to = `${file}.${i + 1}`
      if (fs.existsSync(from)) {
        if (fs.existsSync(to)) fs.unlinkSync(to)
        fs.renameSync(from, to)
      }
    }
    if (fs.existsSync(`${file}.${KEEP}`)) fs.unlinkSync(`${file}.${KEEP}`)
    fs.renameSync(file, `${file}.1`)
  } catch (e) {
    console.error('[dsh-lite] 日志轮转失败', e)
  }
}

/**
 * 追加一条事件。
 *
 * @param {string} dataRoot 数据根
 * @param {string} kind     事件类型：bundle-on / bundle-off / tool / hook / error / migrate
 * @param {object} data     细节，会被 JSON 化（太长的值由调用方自己裁）
 */
export function append(dataRoot, kind, data = {}) {
  const file = logPath(dataRoot)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    rotate(file)
    // 展开放在 kind 之前：调用方常在 data 里带一个同名 kind（比如工具自己的
    // 声明类型 gen/text/read），展开在后面会把事件类型覆盖掉，流水里就全是
    // "kind":"text"，按事件类型筛什么也筛不出来。
    const line = JSON.stringify({ at: new Date().toISOString(), ...data, kind })
    fs.appendFileSync(file, line + '\n', 'utf8')
    logPathCache = file
  } catch (e) {
    // 日志写不进去不能把主流程带崩 —— 这是诊断用的旁路，不是业务数据
    console.error('[dsh-lite] 写日志失败', e)
  }
}

/** 读最近 n 条（倒序取，再翻回正序，读起来顺）。 */
export function tail(dataRoot, n = 200) {
  const file = logPath(dataRoot)
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const lines = raw.split('\n').filter(Boolean)
  const slice = lines.slice(-Math.max(1, n))
  const out = []
  for (const l of slice) {
    try {
      out.push(JSON.parse(l))
    } catch {
      /* 半行（写到一半被打断）直接跳过 */
    }
  }
  return out
}

/** 清空（设置页「清空流水」按钮用）。 */
export function clear(dataRoot) {
  const file = logPath(dataRoot)
  try {
    fs.writeFileSync(file, '', 'utf8')
  } catch (e) {
    console.error('[dsh-lite] 清空日志失败', e)
  }
}

export function currentLogPath() {
  return logPathCache
}
