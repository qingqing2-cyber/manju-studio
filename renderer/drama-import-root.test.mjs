/**
 * 短剧模式「导入 TXT」要能选东西（2026-12-07，用户 m06500：
 * 「短剧模式的导入TXT也没有这个功能，甚至什么都选不了」）。
 *
 * 以前点「导入 TXT」选完文件就直接建项目：片名取文件名、画幅写死 9:16、
 * 风格写死 cel、位置只能是默认书库。现在选完文件先进弹窗（片名 / 画幅 / 风格 /
 * 项目文件夹），确认了才建。
 * 风险点跨文件：HTML 摆弹窗、JS 把选项接进 api.importNovel、主进程的
 * importNovelFile 真的按 root 落盘。少任何一层，用户看到的就是
 * 「选了文件夹，项目还是建到默认位置」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('renderer/index.html')
const app = read('renderer/app.js')
const flow = read('core/project-flow.js')
const main = read('main.js')
const store = read('core/store.js')

/** 截出 #modal-import-novel 那一段 HTML。 */
function importModalHtml() {
  const from = html.indexOf('<div id="modal-import-novel"')
  if (from <= 0) return ''
  let to = html.indexOf('\n  <!-- ', from)
  if (to < 0) to = html.length
  return html.slice(from, to)
}

test('导入弹窗把可选项摆齐：文件 / 片名 / 画幅 / 风格 / 项目文件夹', () => {
  const seg = importModalHtml()
  assert.ok(seg, '找不到 #modal-import-novel 的 HTML')
  assert.match(seg, /id="in-file"/)
  assert.match(seg, /id="btn-in-pick"[^>]*>选择…</)
  assert.match(seg, /id="in-title"[^>]*placeholder="默认取文件名"/)
  assert.match(seg, /id="in-aspect"/)
  assert.match(seg, /value="16:9"[^>]*>16:9 横屏/)
  assert.match(seg, /value="9:16"[^>]*>9:16 竖屏/)
  assert.match(seg, /id="in-style"/)
  // 项目文件夹与「新建项目」同一套 .root-row：留空 = 默认位置
  assert.match(seg, /id="in-root"[^>]*placeholder="留空 = 默认位置（userdata\/projects）"/)
  assert.match(seg, /id="btn-in-root"[^>]*>选择…</)
  assert.match(seg, /id="btn-in-root-clear"/)
  assert.match(seg, /class="root-row"/)
  // 没选好之前不给点：防手滑在默认值还没看清时就建出去
  assert.match(seg, /id="btn-in-go"[^>]*disabled/)
})

test('importNovel 先选文件、再弹窗确认，取消不建任何东西', () => {
  // 流程：选文件 → 弹窗 → 建项目。取消（含点遮罩）= finish(null) → 直接 return
  assert.match(app, /const picked = await pickNovelFileForImport\(\)/)
  assert.match(app, /const opts = await askImportNovelOptions\(picked\)/)
  assert.match(app, /if \(!opts\) return/)
  assert.match(app, /api\.importNovel\(opts\)/)
  // 点弹窗外面 = 取消
  assert.match(app, /modal\.onclick = \(e\) => \{ if \(e\.target === modal\) finish\(null\) \}/)
})

test('选文件夹走主进程的 pickProjectRoot；建项目请求带上 root', () => {
  assert.match(app, /\$\('#btn-in-root'\)\.onclick = async \(\) => \{/)
  assert.match(app, /api\.pickProjectRoot\(\{ title: '选一个文件夹放这个项目的资产' \}\)/)
  assert.match(app, /rootIn\.value = r\.data\.dir \|\| ''/)
  // 交给后端的参数里带 root；「默认」按钮清空
  assert.match(app, /root: rootIn\.value\.trim\(\)/)
  assert.match(app, /\$\('#btn-in-root-clear'\)\.onclick = \(\) => \{/)
  // 重开弹窗要清掉上一次的位置；「默认」按钮跟着复位
  assert.match(app, /rootIn\.value = ''\s*\n\s*\/\/ 「默认」按钮跟着一起收起[^\n]*\n\s*\$\('#btn-in-root-clear'\)\.hidden = true/)
})

test('默认值沿用旧行为：竖屏 9:16 + cel 风格，风格清单与「新建项目」同源', () => {
  assert.match(app, /aspectIn\.value = '9:16'/)
  assert.match(app, /state\.styles\.some\(\(s\) => s\.id === 'cel'\) \? 'cel'/)
  // fillStyleSelects 同时填两个下拉：同一个清单，不会出现导入弹窗里风格缺货
  assert.match(app, /for \(const id of \['#new-style', '#in-style'\]\)/)
  // 片名留空就不传：后端按文件名起，不会建出「未命名」
  assert.match(app, /\.\.\.\(titleIn\.value\.trim\(\) \? \{ title: titleIn\.value\.trim\(\) \} : \{\}\)/)
})

test('主进程 importNovelFile 接收 root / title，交给 createProject 落盘并回传位置', () => {
  assert.match(flow, /export async function importNovelFile\(\{[^}]*title = ''[^}]*root = ''/)
  // 片名：用户填了就用用户的，没填取文件名
  assert.match(flow, /const bookTitle = String\(title \|\| ''\)\.trim\(\) \|\| nv\.title/)
  assert.match(flow, /title: bookTitle/)
  assert.match(flow, /root: String\(root \|\| ''\)/)
  // 返回值带实际落盘位置：弹窗的提示要报出它
  assert.match(flow, /root: projectPath\(project\.id\)/)
  // 主进程通道原样透传（带可取消：runAbortable 把 signal 一起塞进去，2026-12 既有设计）
  assert.match(main, /handle\('flow:importNovel', async \(opts\) =>\s*\n\s*runAbortable\(\(signal\) => flow\.importNovelFile\(\{ \.\.\.\(opts \?\? \{\}\), signal \}\)\)\)/)
  // 护栏在 store.createProject：书库根 / 盘符根 / 已有 project.json（与新建项目共用同一套）
  assert.match(store, /不能把书放在书库根目录上或它的上级/)
  assert.match(store, /不能把书直接放在盘符根目录上/)
})

test('主进程 novel:pick 有测试替身钩子（e2e 跑真应用时不弹系统文件框）', () => {
  // 与 project:pickRoot 同一模式：MANJU_TEST_PICK_FILE 指路径就直接返回，
  // 指 __CANCEL__ 就当取消；不设环境变量走真对话框，行为不变。
  assert.match(main, /const fake = process\.env\.MANJU_TEST_PICK_FILE/)
  assert.match(main, /if \(fake === '__CANCEL__'\) return \{ canceled: true \}/)
  assert.match(main, /if \(fake\) return \{ canceled: false, filePath: String\(fake\) \}/)
})

test('四个入口（书架 / 章节工具栏 / 欢迎卡 / 右键菜单）都走同一个新流程', () => {
  assert.match(app, /shelfImp\.onclick = \(\) => importNovel\(\)/)
  assert.match(app, /add\('导入 TXT', 'ghost', \(\) => importNovel\(\)\)/)
  assert.match(app, /impBtn\.onclick = \(\) => importNovel\(\)/)
  assert.match(app, /action: \{ label: '导入 TXT 小说', onClick: \(\) => importNovel\(\) \}/)
})

test('建好之后的提示里带上所选位置', () => {
  assert.match(app, /const where = info\.root \? `，放在 \$\{info\.root\}` : ''/)
})
