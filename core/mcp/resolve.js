/**
 * MCP 启动命令的可移植解析 —— 配置里只存「相对名」，真跑的时候才翻成绝对路径。
 *
 * ## 为什么要有这一层
 *
 * 以前的配置长这样：
 *
 *   command: 'D:\\mcp-stack\\node\\node.exe'
 *   args:    ['D:\\mcp-stack\\npm-global\\node_modules\\@modelcontextprotocol\\server-memory\\dist\\index.js']
 *
 * 这两行把软件钉死在这一台机器上：换台电脑、或者只是把 mcp-stack 挪个盘，
 * 所有服务一起失效，而且报错只会说「spawn ENOENT」，人根本看不出是路径问题。
 *
 * 现在配置写成：
 *
 *   command: 'node'
 *   args:    ['npm:@modelcontextprotocol/server-memory']
 *
 * 启动时按下面的顺序找：
 *   ① 解释器别名（node / python / uvx / npx）→ 环境变量 → 软件自带 → 应用私有目录 → PATH
 *   ② `npm:<包名>` → 在若干个 node_modules 根里找这个包，翻出它的入口 js
 *   ③ `py:<模块名>` → 展开成 `-m <模块名>`，交给同一个 python 解释器
 *
 * 找不到不静默失败：`resolveServer()` 把「哪一项没解析出来、试过哪些地方」
 * 一起带回去，界面上能直接显示成人话，而不是一个 ENOENT。
 *
 * ## 绝对路径仍然认
 *
 * 老配置（或用户手填的 .exe）继续原样用 —— 这条通道不能断，
 * 它是「这台机器上就这样」的合法表达。只是不再是默认写法。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot, loadConfig } from '../store.js'

/** 应用根目录（core/mcp/ 往上两级）。打包后 resources/app.asar 同级会有 resources/。 */
const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const isWin = process.platform === 'win32'

/** PATH 里按扩展名补全用的后缀。 */
const EXTS = isWin
  ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
  : ['']

function exists(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** 一个名字像不像「已经带了路径」—— 带了就不再当别名解释。 */
function looksLikePath(s) {
  return /[\\/]/.test(s) || /^[a-zA-Z]:/.test(s) || s.startsWith('~') || s.startsWith('.')
}

function expandHome(p) {
  if (!p.startsWith('~')) return p
  const home = process.env.USERPROFILE || process.env.HOME || ''
  return path.join(home, p.slice(1).replace(/^[\\/]/, ''))
}

/** 在 PATH 里找可执行文件，自己扫目录，不 spawn `where`（那要 ~40ms 还带窗口闪烁）。 */
function whichInPath(name) {
  const dirs = String(process.env.PATH || '').split(isWin ? ';' : ':').filter(Boolean)
  for (const d of dirs) {
    for (const ext of EXTS) {
      const p = path.join(d, name + ext)
      if (exists(p)) return p
    }
    // 名字本身已经带扩展名的情况
    if (/\.(exe|cmd|bat|com)$/i.test(name)) {
      const p = path.join(d, name)
      if (exists(p)) return p
    }
  }
  return ''
}

/**
 * 扫一个目录下的 `Python3*` / `Python*` 子目录，返回里面的 python.exe。
 *
 * 为什么要专门找：PATH 里常常有个「别人的」python3（gdb、git、某个 IDE 自带的），
 * 排在真 Python 前面。按 PATH 找会选中它，然后 `py:mcp_server_fetch` 装不上 —— 
 * 报错是「找不到模块」，看起来像软件坏了，其实是选错了解释器。
 */
function pythonUnder(base) {
  const out = []
  let names = []
  try {
    names = fs.readdirSync(base)
  } catch {
    return out
  }
  // 版本号大的排前面：Python312 比 Python310 新
  names = names
    .filter((n) => /^python/i.test(n))
    .sort((a, b) => {
      const na = Number((a.match(/(\d)(\d+)$/) || [])[0] || 0)
      const nb = Number((b.match(/(\d)(\d+)$/) || [])[0] || 0)
      return nb - na
    })
  for (const n of names) {
    const p = path.join(base, n, isWin ? 'python.exe' : path.join('bin', 'python3'))
    if (exists(p)) out.push(p)
  }
  return out
}

/** npm 的全局安装前缀（读 .npmrc 的 prefix，不 spawn npm）。 */
function npmPrefix() {
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const files = [path.join(home, '.npmrc')]
  if (process.env.APPDATA) files.push(path.join(process.env.APPDATA, 'npm', 'etc', 'npmrc'))
  if (!isWin) files.push('/etc/npmrc', '/usr/local/etc/npmrc')
  for (const f of files) {
    try {
      const txt = fs.readFileSync(f, 'utf8')
      const m = txt.match(/^\s*prefix\s*=\s*(.+)$/m)
      if (m) return m[1].trim().replace(/^["']|["']$/g, '')
    } catch {
      /* 没这个文件就跳过 */
    }
  }
  return ''
}

/**
 * 这个 python 里装没装某个模块 —— 只看 site-packages 目录，不 spawn 解释器。
 *
 * 为什么要查：机器上往往有三四个 python（系统装的、gdb 捎带的、某个 venv 的），
 * 只有其中一个装了 `mcp_server_fetch`。按 PATH 随便挑一个，结果就是
 * 「No module named mcp_server_fetch」——看起来像软件坏了，其实只是选错了。
 *
 * venv 的布局是 `<venv>/Scripts/python.exe` + `<venv>/Lib/site-packages`，
 * 系统安装是 `<Python312>/python.exe` + `<Python312>/Lib/site-packages`，
 * 两种都用「python 所在目录」和「它的上一级」试一遍就够。
 */
function pythonHasModule(pyPath, mod) {
  if (!mod) return true
  const name = String(mod).split('.')[0]
  const dir = path.dirname(pyPath)
  const bases = [dir, path.join(dir, '..')]
  const libNames = isWin ? ['Lib'] : ['lib']
  for (const base of bases) {
    for (const lib of libNames) {
      const sp = path.join(base, lib, 'site-packages')
      if (!isDir(sp)) continue
      if (isDir(path.join(sp, name))) return true
      if (exists(path.join(sp, name + '.py'))) return true
      // 有的包是 .pth / 命名空间包，退一步看 dist-info
      try {
        const hits = fs.readdirSync(sp).filter((n) => n.startsWith(name + '-') || n.startsWith(name + '_'))
        if (hits.some((n) => /\.(dist-info|egg-info)$/.test(n))) return true
      } catch {
        /* 读不了就当没有 */
      }
    }
    // Unix 的 lib/python3.X/site-packages
    if (!isWin) {
      try {
        for (const v of fs.readdirSync(path.join(base, 'lib'))) {
          if (!/^python\d/.test(v)) continue
          const sp = path.join(base, 'lib', v, 'site-packages')
          if (isDir(path.join(sp, name))) return true
          if (exists(path.join(sp, name + '.py'))) return true
        }
      } catch {
        /* 没有 lib 目录 */
      }
    }
  }
  return false
}

/** 配置里额外指定的 python（`mcp.pythonCandidates`）—— 应用私有 venv 就是靠它挂上去的。 */
function configuredPythons() {
  try {
    const cfg = loadConfig()
    const list = cfg?.mcp?.pythonCandidates
    return Array.isArray(list) ? list.map((x) => String(x)).filter(Boolean) : []
  } catch {
    return []
  }
}

/**
 * 配置里登记的「命令搜索目录」（`mcp.binDirs`）。
 *
 * 为什么需要：venv 里的那些 exe（comfy-mcp.exe / mcp-video.exe / mcp-server-fetch.exe）
 * 不在 PATH 上，也不在任何标准位置。它们住在某个 venv 的 Scripts 下，
 * 路径因机器而异。把这个目录登记一次，配置里就只写 `bin:comfy-mcp.exe` ——
 * 换台机器只要把新目录加进来，11 条配置一个字都不用改。
 */
function configuredBinDirs() {
  const out = []
  const push = (p) => {
    const s = String(p || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  // 应用自己的目录永远排第一：安装器/用户手工放的都在这儿
  push(path.join(dataRoot(), 'mcp', 'bin'))
  try {
    const cfg = loadConfig()
    const list = cfg?.mcp?.binDirs
    if (Array.isArray(list)) for (const p of list) push(expandHome(String(p)))
  } catch {
    /* 读不到配置就只用默认目录 */
  }
  for (const p of String(process.env.MANJU_MCP_BIN || '').split(isWin ? ';' : ':')) push(p)
  return out
}

/** 在一组目录里找一个文件（带不带扩展名都试）。 */
function findInDirs(dirs, name) {
  for (const d of dirs) {
    if (!d) continue
    const direct = path.join(d, name)
    if (exists(direct)) return direct
    for (const ext of EXTS) {
      const p = path.join(d, name + ext)
      if (exists(p)) return p
    }
  }
  return ''
}

/** 软件自带 / 应用私有目录里的候选位置。 */
function appCandidates(name) {
  const root = dataRoot()
  const out = [
    path.join(root, 'mcp', 'bin', name),
    path.join(root, 'mcp', 'bin', name + '.exe'),
    // 随包带的那份（extraResources 把 bin 拷到 resources/bin）—— 打包后 APP_ROOT 在 asar 里，拼不到它
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'bin', name), path.join(process.resourcesPath, 'bin', name + '.exe')]
      : []),
    path.join(APP_ROOT, 'bin', name),
    path.join(APP_ROOT, 'bin', name + '.exe'),
    path.join(APP_ROOT, 'resources', 'node', name),
    path.join(APP_ROOT, 'resources', 'node', name + '.exe'),
    path.join(APP_ROOT, 'node', name),
    path.join(APP_ROOT, 'node', name + '.exe'),
  ]
  return out
}

/**
 * 解释器别名表。key 是小写别名，value 是「按优先级排列的候选」。
 *
 * 环境变量排第一：那是用户/运维明确指定的，比任何猜测都权威。
 */
function interpreterCandidates(alias) {
  const a = alias.toLowerCase()
  const env = (k) => String(process.env[k] || '').trim()
  const cands = []
  const push = (p) => {
    if (p) cands.push(p)
  }

  if (a === 'node' || a === 'nodejs') {
    push(env('MANJU_NODE'))
    push(env('NODE_BINARY'))
    // 自己就是 node 起的（比如 npm start）时，process.execPath 就是真 node；
    // 打包成 Electron 后 execPath 是 app.exe，所以要先验一下名字。
    const ex = process.execPath || ''
    if (/node(\.exe)?$/i.test(ex)) push(ex)
    for (const p of appCandidates('node')) push(p)
    const onPath = whichInPath('node')
    push(onPath)
    return cands
  }

  if (a === 'python' || a === 'python3' || a === 'py') {
    push(env('MANJU_PYTHON'))
    push(env('PYTHON_BINARY'))
    // 应用私有 venv（安装器会往这儿建）
    const root = dataRoot()
    if (isWin) {
      push(path.join(root, 'mcp', 'py', 'Scripts', 'python.exe'))
      push(path.join(root, 'mcp', 'py', 'python.exe'))
    } else {
      push(path.join(root, 'mcp', 'py', 'bin', 'python3'))
      push(path.join(root, 'mcp', 'py', 'bin', 'python'))
    }
    // 配置里手工登记的（设置页「环境」可加）—— 用来把某个 venv 顶到最前面
    for (const p of configuredPythons()) push(p)
    // 正规安装位置优先于 PATH —— PATH 里的 python3 常常是 gdb / git / IDE 捎带的，
    // 里面没有 mcp 那几个包，选错了只会得到一句「找不到模块」。
    const local = process.env.LOCALAPPDATA || ''
    if (local) {
      for (const p of pythonUnder(path.join(local, 'Programs', 'Python'))) push(p)
    }
    if (isWin) {
      // 2026-12-05 审计：系统盘不一定是 C:。按环境变量取，取不到才退回默认值。
      // pythonUnder() 内部 readdirSync 已 try/catch 返回空数组，目录不存在不会抛。
      for (const p of pythonUnder(process.env.ProgramFiles || 'C:\\Program Files')) push(p)
      for (const p of pythonUnder(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)')) push(p)
    } else {
      push('/usr/bin/python3')
      push('/usr/local/bin/python3')
    }
    push(whichInPath('python3'))
    push(whichInPath('python'))
    if (isWin) push(whichInPath('py'))
    return cands
  }

  if (a === 'uvx' || a === 'uv') {
    push(env('MANJU_UVX'))
    const root = dataRoot()
    push(path.join(root, 'mcp', 'bin', isWin ? 'uvx.exe' : 'uvx'))
    push(whichInPath('uvx'))
    push(whichInPath('uv'))
    return cands
  }

  if (a === 'npx' || a === 'npm') {
    push(env('MANJU_' + a.toUpperCase()))
    push(whichInPath(a))
    const nd = whichInPath('node')
    if (nd) {
      const dir = path.dirname(nd)
      push(path.join(dir, a + (isWin ? '.cmd' : '')))
      push(path.join(dir, a))
    }
    return cands
  }

  return []
}

/** 所有可能放 node_modules 的根目录（找 `npm:` 包用）。 */
function nodeModuleRoots() {
  const roots = []
  const add = (p) => {
    if (p && isDir(p) && !roots.includes(p)) roots.push(p)
  }

  // 显式指定的排最前
  for (const p of String(process.env.MANJU_NODE_PATH || '').split(isWin ? ';' : ':')) add(p)
  for (const p of String(process.env.NODE_PATH || '').split(isWin ? ';' : ':')) add(p)

  // 应用私有
  add(path.join(dataRoot(), 'mcp', 'node_modules'))

  // node 自己旁边的两种布局
  const nd = whichInPath('node') || (/node(\.exe)?$/i.test(process.execPath || '') ? process.execPath : '')
  if (nd) {
    const dir = path.dirname(nd)
    add(path.join(dir, 'node_modules'))
    add(path.join(dir, '..', 'lib', 'node_modules'))
  }

  // 全局安装位置（Windows 的 %APPDATA%\npm\node_modules 是最常见的）
  const appData = process.env.APPDATA || ''
  if (appData) add(path.join(appData, 'npm', 'node_modules'))
  // npm 自己记着的 prefix（有人把它改到别的盘，比如 D:\mcp-stack\npm-global）
  const prefix = npmPrefix()
  if (prefix) {
    add(path.join(prefix, 'node_modules'))
    add(path.join(prefix, 'lib', 'node_modules'))
  }
  const home = process.env.USERPROFILE || process.env.HOME || ''
  if (home) {
    add(path.join(home, '.npm-global', 'lib', 'node_modules'))
    add(path.join(home, '.local', 'lib', 'node_modules'))
  }
  if (!isWin) add('/usr/local/lib/node_modules')

  return roots
}

/**
 * `@scope/name@1.2.3/sub` → { pkg: '@scope/name', sub: 'sub' }
 * `name/sub`              → { pkg: 'name',        sub: 'sub' }
 *
 * 三个坑都要照顾到：带 scope 的包名里有 `/`、版本号是第二个 `@`、
 * 子路径又跟在版本号后面。以前只按第一个 `@` 切，`comfyui-mcp/dist/index.js`
 * 会被整串当成包名，永远找不到。
 */
function splitSpec(spec) {
  let s = String(spec || '').trim().replace(/^\/+|\/+$/g, '')
  if (!s) return { pkg: '', sub: '' }

  let pkg = ''
  let rest = ''
  if (s.startsWith('@')) {
    // @scope/name 前面两段一定是包名
    const parts = s.split('/')
    if (parts.length < 2) return { pkg: s, sub: '' }
    const nameSeg = parts[1]
    const at = nameSeg.indexOf('@')
    if (at >= 0) {
      pkg = `${parts[0]}/${nameSeg.slice(0, at)}`
      rest = nameSeg.slice(at) + (parts.length > 2 ? '/' + parts.slice(2).join('/') : '')
    } else {
      pkg = `${parts[0]}/${nameSeg}`
      rest = parts.length > 2 ? '/' + parts.slice(2).join('/') : ''
    }
  } else {
    const parts = s.split('/')
    const first = parts[0]
    const at = first.indexOf('@')
    if (at > 0) {
      pkg = first.slice(0, at)
      rest = first.slice(at) + (parts.length > 1 ? '/' + parts.slice(1).join('/') : '')
    } else {
      pkg = first
      rest = parts.length > 1 ? '/' + parts.slice(1).join('/') : ''
    }
  }

  // rest 可能以 `@1.2.3` 开头（版本，我们忽略：本机装的是哪个版本就用哪个）
  let sub = rest.replace(/^@[^/]*/, '')
  sub = sub.replace(/^\/+/, '')
  return { pkg, sub }
}

/**
 * 把 `npm:<包名>` 翻成一个入口 js 的绝对路径。
 *
 * 不联网、不装包：只在这台机器已有的 node_modules 里找。找不到就说清楚
 * 「装了没 / 找过哪些地方」，让人知道下一步是去装，而不是怀疑软件坏了。
 */
export function resolveNpmPackage(spec, tried = []) {
  const { pkg, sub } = splitSpec(spec)
  if (!pkg) return ''
  for (const root of nodeModuleRoots()) {
    const dir = path.join(root, pkg)
    if (!isDir(dir)) continue
    if (sub) {
      const p = path.join(dir, sub)
      if (exists(p)) return p
      tried.push(p)
      continue
    }
    // 没指定子路径 → 按 package.json 的 bin / main 走
    const pkgFile = path.join(dir, 'package.json')
    if (exists(pkgFile)) {
      try {
        const meta = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
        const bin = meta.bin
        const binPath =
          typeof bin === 'string' ? bin : bin && typeof bin === 'object' ? Object.values(bin)[0] : ''
        for (const rel of [binPath, meta.main, 'dist/index.js', 'index.js']) {
          if (!rel) continue
          const p = path.join(dir, String(rel))
          if (exists(p)) return p
          tried.push(p)
        }
      } catch {
        /* package.json 坏了就当没读到，继续试兜底路径 */
      }
    }
    for (const rel of ['dist/index.js', 'index.js', 'build/index.js', 'server.js']) {
      const p = path.join(dir, rel)
      if (exists(p)) return p
      tried.push(p)
    }
  }
  return ''
}

/**
 * 解析一台服务器的启动参数。
 *
 * 返回 { command, args, notes, missing }：
 *   command  已经能直接 spawn 的绝对路径（解析不出来就原样返回，交给 spawn 报错）
 *   args     展开后的参数（`py:` 会在这里插 `-m`）
 *   notes    这一条做了什么替换（给界面/日志看，人话）
 *   missing  没解析出来的项（非空就是这台服务起不来）
 */
export function resolveServer(s = {}) {
  const notes = []
  const missing = []
  const raw = String(s.command || '').trim()
  let command = raw
  let args = Array.isArray(s.args) ? s.args.map((x) => String(x)) : []

  // 先看参数里有没有 py:<模块> —— 有的话挑 python 就得挑「装了这个模块的那个」，
  // 不能闭着眼睛取 PATH 里第一个。这一步要在选 command 之前做。
  const wantPyMods = args.filter((a) => /^py:/i.test(a)).map((a) => a.slice(3))
  const isPyAlias = raw && !looksLikePath(raw) && /^(python|python3|py)$/i.test(raw)

  if (raw) {
    if (/^bin:/i.test(raw)) {
      // 命令本身写成 `bin:xxx.exe` —— 直接从登记的目录里找
      const name = raw.slice(4)
      const p = findInDirs(configuredBinDirs(), name)
      if (p) {
        command = p
        notes.push(`命令 bin:${name} → ${p}`)
      } else {
        missing.push(
          `在登记的 bin 目录里找不到 ${name}。` +
            `目录清单在设置 → MCP → 环境 → 命令目录里，把装了它的那个目录加进去即可。`,
        )
      }
    } else if (looksLikePath(raw)) {
      command = expandHome(raw)
      if (!exists(command)) missing.push(`可执行文件不存在：${command}`)
    } else {
      // 别名（node / python / uvx …）或者裸命令名
      let cands = interpreterCandidates(raw)
      // python 别名：把「真装了这个模块的」提到最前
      if (isPyAlias && wantPyMods.length) {
        const ok = cands.filter((c) => {
          const p = looksLikePath(c) ? expandHome(c) : whichInPath(c)
          return p && exists(p) && wantPyMods.every((m) => pythonHasModule(p, m))
        })
        const bad = cands.filter((c) => !ok.includes(c))
        if (ok.length) cands = [...ok, ...bad]
        else notes.push(`没有哪个 python 装了 ${wantPyMods.join(' / ')}，先用默认的那个试`)
      }
      let hit = ''
      for (const c of cands) {
        const p = looksLikePath(c) ? expandHome(c) : whichInPath(c)
        if (p && exists(p)) {
          hit = p
          break
        }
      }
      if (!hit) hit = whichInPath(raw)
      if (hit) {
        if (hit !== raw) notes.push(`命令 ${raw} → ${hit}`)
        command = hit
      } else {
        missing.push(
          `找不到命令「${raw}」：PATH 里没有，${dataRoot()}\\mcp\\bin 下也没有。` +
            `可以在「添加 MCP 服务」里直接选那个可执行文件，或先把它装上。`,
        )
      }
    }
  }

  // 参数里的三种前缀
  const outArgs = []
  for (const a of args) {
    if (/^npm:/i.test(a)) {
      const spec = a.slice(4)
      const tried = []
      const p = resolveNpmPackage(spec, tried)
      if (p) {
        outArgs.push(p)
        notes.push(`npm:${spec} → ${p}`)
      } else {
        outArgs.push(a)
        missing.push(
          `找不到 npm 包 ${splitSpec(spec).pkg || spec}：本机 node_modules 里没有。` +
            `先装它（npm i -g ${splitSpec(spec).pkg || spec}），或在「添加 MCP 服务」里直接选它的入口 js。`,
        )
      }
      continue
    }
    if (/^py:/i.test(a)) {
      const mod = a.slice(3)
      outArgs.push('-m', mod)
      notes.push(`py:${mod} → -m ${mod}`)
      if (command && exists(command) && !pythonHasModule(command, mod)) {
        missing.push(
          `选中的 python（${command}）里没有装 ${mod}。` +
            `用那个 python 跑一次 pip install ${mod.replace(/_/g, '-')}，` +
            `或在设置 → MCP → 环境 里把装了它的 python 加进来。`,
        )
      }
      continue
    }
    if (/^bin:/i.test(a)) {
      const name = a.slice(4)
      const p = findInDirs(configuredBinDirs(), name)
      if (p) {
        outArgs.push(p)
        notes.push(`bin:${name} → ${p}`)
      } else {
        outArgs.push(a)
        missing.push(
          `在登记的 bin 目录里找不到 ${name}。` +
            `目录清单在设置 → MCP → 环境 → 命令目录里，把装了它的那个目录加进去即可。`,
        )
      }
      continue
    }
    // app:<相对路径> = 软件自己的目录（脚本、内置资源都在这里）
    if (/^app:/i.test(a)) {
      const p = path.join(APP_ROOT, a.slice(4))
      outArgs.push(p)
      notes.push(`app:${a.slice(4)} → ${p}`)
      if (!exists(p) && !isDir(p)) missing.push(`软件目录里没有这个路径：${p}`)
      continue
    }
    // data:<相对路径> = 用户数据目录（项目、笔记、记忆文件）
    if (/^data:/i.test(a)) {
      const p = path.join(dataRoot(), a.slice(5))
      outArgs.push(p)
      notes.push(`data:${a.slice(5)} → ${p}`)
      continue
    }
    outArgs.push(a)
  }
  args = outArgs

  // env 里也用同一套前缀（MEMORY_FILE_PATH 这种值就是路径）
  const env = s.env && typeof s.env === 'object' && !Array.isArray(s.env) ? { ...s.env } : null
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      const str = String(v ?? '')
      if (/^data:/i.test(str)) env[k] = path.join(dataRoot(), str.slice(5))
      else if (/^app:/i.test(str)) env[k] = path.join(APP_ROOT, str.slice(4))
      else if (/^bin:/i.test(str)) {
        const p = findInDirs(configuredBinDirs(), str.slice(4))
        if (p) env[k] = p
      } else if (str.startsWith('~')) env[k] = expandHome(str)
    }
  }

  return { command, args, notes, missing, env }
}

/** 这台机器上现在的解析环境（设置页「环境」那一栏用）。 */
export function probeRuntime() {
  const pick = (alias) => {
    for (const c of interpreterCandidates(alias)) {
      const p = looksLikePath(c) ? expandHome(c) : whichInPath(c)
      if (p && exists(p)) return p
    }
    return ''
  }
  return {
    platform: process.platform,
    node: pick('node'),
    python: pick('python'),
    uvx: pick('uvx'),
    nodeModules: nodeModuleRoots(),
    binDirs: configuredBinDirs(),
    pythonCandidates: interpreterCandidates('python'),
    appRoot: APP_ROOT,
    dataRoot: dataRoot(),
  }
}
