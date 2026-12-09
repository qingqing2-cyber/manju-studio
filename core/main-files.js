/**
 * 文件进出：导出这一章、导出台词、挑文件夹、下载单个文件。
 *
 * 2026-12-08 从 main.js 拆出来（外部审查报告「拆领域模块」，第二步：下载/导出）。
 *
 * 这一组是「把项目里的东西搬出去」，共同的安全前提只有一条：
 * **只允许碰项目目录里的文件**。三个通道各自把这条守了一遍 ——
 *   - export:chapter / export:linesSelected：源头是 project.json 里登记的相对路径；
 *   - card:download：渲染层传什么路径都可能，所以先 resolve 再判边界，
 *     文件名也只取最后一段（否则 suggestedName = "..\..\x.dll" 能写出目标目录）。
 *
 * 拆出来的规矩：本模块不认识 BrowserWindow 变量，弹框用的父窗口由调用方给 `getWin()`。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { dialog } from 'electron'
import * as store from './store.js'

/** 把角色名变成安全的文件名片段（去掉非法字符）。 */
export function safeName(text, fallback = 'role') {
  const t = String(text || '').trim().replace(/[\\/:*?"<>|]/g, '_')
  return t.slice(0, 24) || fallback
}

/**
 * @param {object} o
 * @param {(channel: string, fn: Function) => void} o.handle 主进程的 IPC 注册器
 * @param {() => import('electron').BrowserWindow | null} o.getWin 弹框的父窗口
 */
export function installFileHandlers({ handle, getWin }) {
  // ------------------------------------------------------------ 导出这一章
  /**
   * B2：把当前章的所有产物按 S01 规范命名导到一个文件夹。
   * 产出：S01.png / S01.mp4 / S01.mp3 / S01.srt / 提示词.txt
   */
  handle('export:chapter', async (id, chapterId, opts) => {
    const p = await store.readProject(id)
    const root = store.projectPath(p.id)
    const ch = (p.chapters || []).find((c) => c.id === chapterId) || p.chapters[0]
    if (!ch) throw new Error('没有这一章')

    // dryRun 必须在弹框**之前**返回：以前这一句写在下边，于是「只想先算一下要导多少文件」
    // 的调用方也会先被弹一个选文件夹的对话框，不点就永远挂着（自动化 / 批量预检全卡死）。
    if (opts?.dryRun) return { canceled: false, dir: '', count: 0, dryRun: true }

    const r = await dialog.showOpenDialog(getWin(), {
      title: '选一个文件夹导出这一章',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }

    // 章节标题里常有 「第1集：…」 这种带冒号的，直接 join 会建出一个非法名字的目录
    // （Windows 上 mkdir 会抛 EINVAL，整章导出直接失败）
    const folder = `${p.title || p.id}-${ch.id}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || ch.id
    const dir = path.join(r.filePaths[0], folder)
    await fs.mkdir(dir, { recursive: true })

    const shots = (p.shots || []).filter((s) => s.chapterId === ch.id)
    const cur = (card) => (card?.versions || []).find((v) => v.n === card.current)?.file || ''
    const copy = async (relFile, name) => {
      if (!relFile) return null
      const src = path.join(root, relFile)
      try {
        await fs.access(src)
      } catch {
        return null
      }
      const dest = path.join(dir, name)
      await fs.copyFile(src, dest)
      return dest
    }

    const saved = []
    const promptLines = [`《${p.title || p.id}》　${ch.name}　共 ${shots.length} 镜
`]

    // 角色全身图：不管属于哪一章，都带进导出（角色跨章复用，不按章过滤）
    // 2026-11-09 起一个角色只保留一张全身图（full）；正脸 / 45 度侧脸 / 表情视图已整套删除。
    for (const c of p.characters || []) {
      const f = cur(c.views?.full)
      if (!f) continue
      const ext = f.slice(f.lastIndexOf('.')) || '.png'
      const dest = await copy(f, `${c.id}-${safeName(c.name)}-全身${ext}`)
      if (dest) saved.push(dest)
    }

    for (const s of shots) {
      const n = s.id
      const img = await copy(cur(s.image), `${n}.png`)
      const vid = await copy(cur(s.video), `${n}.mp4`)
      const aud = await copy(cur(s.audio), `${n}.mp3`)
      const v = (s.video?.versions || []).find((x) => x.n === s.video.current)
      const srt = await copy(v?.srt, `${n}.srt`)
      if (img) saved.push(img)
      if (vid) saved.push(vid)
      if (aud) saved.push(aud)
      if (srt) saved.push(srt)

      promptLines.push(
        `${n} ｜ ${s.duration}s ｜ ${s.shotSize || ''} ｜ ${s.cameraMove || ''}`,
        `画面：${s.visualZh || ''}`,
        `台词：${(s.lines || []).map((l) => `${l.who}：${l.text}`).join(' / ') || '（无）'}`,
        `视频提示词：${s.videoPromptZh || ''}`,
        '',
      )
    }
    const txtPath = path.join(dir, '提示词.txt')
    await fs.writeFile(txtPath, promptLines.join('\n'), 'utf8')
    saved.push(txtPath)

    return { canceled: false, dir, count: saved.length }
  })

  /**
   * 台词页「导出这一章」：只导勾中卡片的**音频 + 字幕 .srt** 到用户自选文件夹。
   * 和 export:chapter 分开 —— 那个是整章全产物（图/视频/提示词），别的标签页还在用。
   */
  handle('export:linesSelected', async (id, shotIds) => {
    const p = await store.readProject(id)
    const root = store.projectPath(p.id)
    const ids = new Set(Array.isArray(shotIds) ? shotIds : [])
    const shots = (p.shots || []).filter((s) => ids.has(s.id))
    if (!shots.length) return { canceled: false, dir: '', count: 0, empty: true }

    const r = await dialog.showOpenDialog(getWin(), {
      title: '选一个文件夹，导出勾中卡片的音频和字幕',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }

    const dir = r.filePaths[0]
    const cur = (card) => (card?.versions || []).find((v) => v.n === card.current)?.file || ''
    const saved = []
    const copy = async (relFile, name) => {
      if (!relFile) return null
      const src = path.join(root, relFile)
      try { await fs.access(src) } catch { return null }
      const dest = path.join(dir, name)
      await fs.copyFile(src, dest)
      return dest
    }
    for (const s of shots) {
      const af = cur(s.audio)
      // 音频保留原扩展名（现在固定 .mp3，但别把未来 .wav 硬改成 .mp3）
      const ext = af ? (path.extname(af) || '.mp3') : '.mp3'
      const aud = await copy(af, `${s.id}${ext}`)
      if (aud) saved.push(aud)
      const srt = await copy(s.subtitleSrt, `${s.id}.srt`)
      if (srt) saved.push(srt)
    }
    return { canceled: false, dir, count: saved.length }
  })

  // ------------------------------------------------------------ 下载
  handle('card:pickFolder', async () => {
    const r = await dialog.showOpenDialog(getWin(), {
      title: '选一个文件夹',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    return { canceled: false, path: r.filePaths[0] }
  })

  handle('card:download', async (id, relPath, suggestedName, targetDir) => {
    const p = await store.readProject(id)
    const root = store.projectPath(p.id)
    // 只允许取项目目录里的文件：绝对路径 / ..\..\ 这种等于「把本机任意文件复制出去」。
    const src = path.isAbsolute(relPath) ? path.normalize(relPath) : path.resolve(root, relPath)
    const rootAbs = path.resolve(root)
    if (src !== rootAbs && !src.startsWith(rootAbs + path.sep)) {
      throw new Error('这个文件不在项目目录里，不能导出')
    }
    await fs.access(src)
    // 传了 targetDir 就不再弹框（批量存多张时只让用户选一次目录）
    let dir = targetDir
    if (!dir) {
      const r = await dialog.showOpenDialog(getWin(), {
        title: '选一个文件夹存进去',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (r.canceled || !r.filePaths.length) return { canceled: true }
      dir = r.filePaths[0]
    }
    const rawName = suggestedName || path.basename(src)
    // 名字只取最后一段并去掉非法字符：suggestedName = "..\..\x.dll" 会把文件写出目标目录。
    const name = path.basename(String(rawName)).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || path.basename(src)
    let dest = path.join(dir, name)
    // 同名就加序号，不覆盖用户已有文件
    for (let i = 2; ; i++) {
      try {
        await fs.access(dest)
        const ext = path.extname(name)
        dest = path.join(dir, `${path.basename(name, ext)}-${i}${ext}`)
      } catch {
        break
      }
    }
    await fs.copyFile(src, dest)
    return { canceled: false, path: dest }
  })
}
