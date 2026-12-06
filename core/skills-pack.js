/**
 * Skill 包导入导出 —— 借 DramaClaw「导入外部 SKILL.md / ZIP 转原生 Skill」。
 *
 * 不手写 zip 解析（没依赖、跨平台易碎），用 JSON 容器 .mjsp：
 *   { format:'manju-skills-pack', skills:[{name, files:[{path,content}]}] }
 * 每个 skill 就是 skills/<name>/ 下的一个目录，SKILL.md 必带，其余 .md / 附件走 files。
 *
 * 2026-12-01 双模式：落点不再写死。传 mode 就装到对应模式那一侧
 * （短剧 skills/、小说 skills-novel/），不传仍是短剧侧 —— 老调用一个字都不用改。
 * 装完即被 listSkills(mode) 发现，另一个模式看不见它。
 *
 * 硬规矩：路径穿越防护（绝对路径 / ../ / 盘符 / 反斜杠 / 空字节一律拒）、
 * 单文件 10MB、单包 50MB、同名默认不覆盖（overwrite:true 才覆盖）。
 * 纯本地、零模型、零网络。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import { SKILL_DIRS, installDirFor } from './agent/skills.js'
import { setEnabled, setMany, listDisabled } from './agent/skill-switch.js'
import { dataRoot } from './store.js'

const PACK_FORMAT = 'manju-skills-pack'
const MAX_FILE = 10 * 1024 * 1024
const MAX_PACK = 50 * 1024 * 1024
const SKILLS_ROOT = (Array.isArray(SKILL_DIRS) && SKILL_DIRS[0]) ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills')

/** 这一模式的 skill 装在哪。mode 不认识就当短剧。 */
export function installDir(mode) {
  return rootOf(mode)
}

/** 这一模式的 skill 装在哪。mode 不认识就当短剧。 */
function rootOf(mode) {
  try {
    return installDirFor(mode)
  } catch {
    return SKILLS_ROOT
  }
}

const s = (v) => (v == null ? '' : String(v))
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

/** 校验并规范化包内相对路径。返回安全相对路径，坏的直接抛。 */
export function safeRel(raw) {
  const p = s(raw).replace(/\\/g, '/').trim()
  if (!p) throw new Error('包里有空路径')
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\0')) throw new Error(`非法路径：${p}`)
  const parts = p.split('/')
  if (parts.some((x) => x === '..' || x === '.' || x === '')) throw new Error(`路径穿越被挡：${p}`)
  return parts.join('/')
}

/** 校验 skill 名：目录名，不许跳出去。 */
export function safeName(raw) {
  const n = path.basename(s(raw).replace(/\\/g, '/')).trim()
  if (!n || n === '.' || n === '..' || /[^\w\u4e00-\u9fa5.-]/.test(n)) throw new Error(`非法 skill 名：${n}`)
  return n
}

/** 列出已装 skill（复用 skills.js 的发现逻辑，不重复造）。 */
export async function listInstalledSkills(mode = 'drama') {
  const mod = await import('./agent/skills.js')
  return mod.listSkills(mode)
}

/**
 * 开 / 关一个 skill。dir 是目录名。
 *
 * 只是「不读它」——文件一个字不动，导出的包里照旧带着它。
 * 想彻底删掉走卸载，那是另一件事。
 */
export function setSkillEnabled(dir, enabled, mode = 'drama') {
  return setEnabled(dir, enabled, mode)
}

/** 批量开 / 关（界面上「全部打开 / 全部停用」）。 */
export function setManySkillsEnabled(dirs, enabled, mode = 'drama') {
  return setMany(dirs, enabled, mode)
}

/** 这个模式下被关掉的目录名。 */
export function listDisabledSkills(mode = 'drama') {
  return listDisabled(mode)
}

/** 读一个已装 skill 的所有文件，打包成 JSON 结构。 */
export function readSkillFiles(name, root = SKILLS_ROOT) {
  const base = path.join(root, safeName(name))
  const out = []
  const walk = (dir, rel) => {
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const abs = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(abs, r)
      else if (e.isFile()) {
        const buf = fs.readFileSync(abs)
        if (buf.length > MAX_FILE) continue
        // 编码只判一次，import 时按同一个字段还原，避免「声明 base64 却存了 utf8」
        const texty = /\.md$|\.txt$|\.json$|\.css$|\.js$|\.svg$/i.test(r) && !/[\u0000]/.test(buf.subarray(0, 4096).toString('latin1'))
        const encoding = texty ? 'utf8' : 'base64'
        out.push({ path: r, encoding, content: buf.toString(encoding) })
      }
    }
  }
  walk(base, '')
  return out
}

/** exportSkillPack(names?) —— 不传就打包全部已装 skill。 */
export async function exportSkillPack(names = null, { root = null, mode = 'drama' } = {}) {
  const base = root || rootOf(mode)
  // 通用 skill 可能躺在另一边的目录里，导它时要回落到那边去读
  const other = rootOf(mode === 'novel' ? 'drama' : 'novel')
  const rootFor = (nm) => (readSkillFiles(nm, base).length ? base : other)
  const installed = await listInstalledSkills(mode)
  // listSkills() 给的是 {name:frontmatter名, dir:目录名}；落盘用的是目录名，
  // frontmatter 的 name 可能跟目录名不同（shuohao 那批就是），别拿它去拼路径。
  const pick = (Array.isArray(names) && names.length ? names : installed.map((x) => x.dir ?? x.name ?? x)).map((x) => s(x)).filter(Boolean)
  const skills = []
  // 跳过的东西要记下来。以前这里是 continue 了事，界面上照样弹「已导出」，
  // 用户以为全打进去了，换台机器导入才发现少了一个（R131）。
  const skipped = []
  let bytes = 0
  for (const nm of pick) {
    const files = readSkillFiles(nm, rootFor(nm))
    if (!files.length) {
      skipped.push({ name: nm, reason: '目录里没有可读文件（可能已经被删了）' })
      continue
    }
    if (!files.some((f) => f.path === 'SKILL.md')) {
      skipped.push({ name: nm, reason: '缺 SKILL.md，不算一个 Skill' })
      continue
    }
    const size = files.reduce((a, f) => a + Buffer.byteLength(f.content, 'utf8'), 0)
    bytes += size
    if (bytes > MAX_PACK) throw new Error(`Skill 包超过 ${MAX_PACK / 1024 / 1024}MB 上限`)
    skills.push({ name: safeName(nm), files })
  }
  return JSON.stringify(
    {
      format: PACK_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      skills,
      ...(skipped.length ? { skipped } : {}),
    },
    null,
    2
  )
}

/** inspectSkillPack(text|obj) —— 导入前先看内容与风险，不写盘。 */
export function inspectSkillPack(text) {
  let o = text
  if (typeof text === 'string') { try { o = JSON.parse(text) } catch { throw new Error('Skill 包不是合法 JSON') } }
  if (!o || typeof o !== 'object') throw new Error('Skill 包格式不对')
  if (o.format && o.format !== PACK_FORMAT) throw new Error(`不认的 Skill 包格式：${o.format}`)
  if (!Array.isArray(o.skills)) throw new Error('Skill 包缺 skills 数组')
  const skills = [], errors = []
  let bytes = 0
  for (const raw of o.skills) {
    try {
      const name = safeName(raw?.name)
      const files = (Array.isArray(raw?.files) ? raw.files : []).map((f) => {
        const rp = safeRel(f?.path)
        const content = s(f?.content)
        if (Buffer.byteLength(content, 'utf8') > MAX_FILE) throw new Error(`文件 ${rp} 超过 10MB`)
        bytes += Buffer.byteLength(content, 'utf8')
        return { path: rp, encoding: f?.encoding === 'base64' ? 'base64' : 'utf8', content }
      })
      if (!files.some((f) => f.path === 'SKILL.md')) throw new Error('缺 SKILL.md')
      if (bytes > MAX_PACK) throw new Error('Skill 包总大小超过 50MB')
      skills.push({ name, files })
    } catch (e) { errors.push({ name: s(raw?.name), error: String(e?.message || e) }) }
  }
  return { format: PACK_FORMAT, count: skills.length, skills: skills.map((x) => ({ name: x.name, files: x.files.map((f) => f.path), bytes: x.files.reduce((a, f) => a + Buffer.byteLength(f.content, 'utf8'), 0) })), errors, valid: errors.length === 0 && skills.length > 0 }
}

/** importSkillPack(text, {overwrite}) —— 校验过才逐文件落盘。 */
export function importSkillPack(text, { overwrite = false, root = null, mode = 'drama' } = {}) {
  const base = root || rootOf(mode)
  const pack = inspectSkillPack(text)
  if (!pack.valid && !pack.count) throw new Error(`Skill 包无可用内容：${JSON.stringify(pack.errors)}`)
  const installed = []
  const skipped = []
  // inspect 只回摘要，这里重新拿完整结构
  let full = text
  if (typeof text === 'string') full = JSON.parse(text)
  for (const sk of (Array.isArray(full?.skills) ? full.skills : [])) {
    let name, files
    try {
      name = safeName(sk?.name)
      files = (Array.isArray(sk?.files) ? sk.files : []).map((f) => ({ path: safeRel(f?.path), encoding: f?.encoding === 'base64' ? 'base64' : 'utf8', content: s(f?.content) }))
      if (!files.some((f) => f.path === 'SKILL.md')) throw new Error('缺 SKILL.md')
    } catch { continue }
    const dest = path.join(base, name)
    if (fs.existsSync(dest) && !overwrite) { skipped.push(name); continue }
    fs.mkdirSync(dest, { recursive: true })
    for (const f of files) {
      const abs = path.join(dest, f.path)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      const buf = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8')
      fs.writeFileSync(abs, buf)
    }
    installed.push(name)
  }
  return { installed, skipped, errors: pack.errors, root: base }
}

/**
 * 删掉一个已装 skill。
 *
 * **默认真删**（2026-12-03 用户要求：卸载就是卸载，不留回收站）。
 * 直接 `rm -rf` 那个目录，没有 skill-trash、没有反悔余地。
 *
 * 传 `opts.trash === true` 才走老路径：把整个目录挪进
 * `<dataRoot>/skill-trash/<时间戳>/<名字>`。留给将来「删错了想找回」的入口，
 * 目前界面不用它。
 *
 * 只认带 SKILL.md 的目录：没 SKILL.md 的本来就不是 skill，不该被这里误删。
 * 找的时候按 skillDirs(mode) + 另一边模式的目录一起找 —— 通用 skill 可能躺在对面。
 */
export async function uninstallSkill(dir, mode = 'drama', opts = {}) {
  const name = safeName(dir)
  const mod = await import('./agent/skills.js')
  const other = String(mode).toLowerCase().startsWith('novel') ? 'drama' : 'novel'
  const roots = []
  for (const d of [...mod.skillDirs(mode), ...mod.skillDirs(other)]) {
    const abs = path.resolve(d)
    if (d && !roots.some((x) => path.resolve(x) === abs)) roots.push(d)
  }
  let from = ''
  for (const root of roots) {
    const abs = path.join(root, name)
    if (fs.existsSync(path.join(abs, 'SKILL.md'))) { from = abs; break }
  }
  if (!from) throw new Error(`找不到「${name}」的 SKILL.md —— 可能已经被删了`)

  // 默认真删（2026-12-03 用户要求：卸载就是卸载，不留回收站）。
  // opts.trash=true 才走老的「挪进 skill-trash」路径，留给设置页里想反悔的入口。
  if (opts.trash === true) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dest = path.join(dataRoot(), 'skill-trash', stamp, name)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    try {
      // 同一个盘：rename 是原子的、也不复制几百 MB
      fs.renameSync(from, dest)
    } catch {
      // 跨盘（比如 ~/.dsh 在 C:、数据根在 E:）：先复制，确认过去了再删原目录
      fs.cpSync(from, dest, { recursive: true })
      fs.rmSync(from, { recursive: true, force: true })
    }
    return { dir: name, from, trash: dest, deleted: false }
  }

  fs.rmSync(from, { recursive: true, force: true })
  return { dir: name, from, trash: '', deleted: true }
}
