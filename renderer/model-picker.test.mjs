/**
 * 模型下拉（自绘浮层 + 搜索 + 模型管理）的静态接线检查。
 *
 * 这一份不跑 DOM —— 它防的是「改完看着像对了，其实某处忘了接」。
 * 真正的交互得 npm start 起 Electron 点一遍，这里只钉住四件事：
 *   1. 五个原生 select 都挂上了 data-mp（否则那一个下拉就还是老样子）
 *   2. 五个「模型管理」按钮都在，kind 拼得对
 *   3. mergeModelSources 真的按 modelsPicked 过滤，且当前值不会被吞
 *   4. syncModelPickers 在 renderSettings 末尾、initModelPicker 在 start 里
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('index.html')
const app = read('app.js')
const css = read('style.css')
const picker = read('model-picker.js')

/** 取一个 id 的 select 开标签整段，用来断言它带了 data-mp */
function selectTag(id) {
  const m = html.match(new RegExp(`<select[^>]*id="${id}"[^>]*>`))
  assert.ok(m, `找不到 <select id="${id}">`)
  return m[0]
}

test('五个原生 select 都挂了 data-mp 与 data-mp-kind', () => {
  const want = {
    'cfg-llm-model-select': 'llm',
    'cfg-image-model': 'image',
    'cfg-video-model': 'video',
    'cfg-tts-model': 'tts',
    'cfg-edit-model': 'edit',
  }
  for (const [id, kind] of Object.entries(want)) {
    const tag = selectTag(id)
    assert.match(tag, /\sdata-mp(\s|>|=)/, `${id} 缺 data-mp`)
    assert.match(tag, new RegExp(`data-mp-kind="${kind}"`), `${id} 的 data-mp-kind 应为 ${kind}`)
  }
})

test('五个「模型管理」按钮都在，kind 与 select 对得上', () => {
  for (const kind of ['llm', 'image', 'video', 'tts', 'edit']) {
    assert.match(
      html,
      new RegExp(`id="btn-manage-${kind}-models"[^>]*data-mp-manage="${kind}"`),
      `缺 #btn-manage-${kind}-models 或它的 data-mp-manage`,
    )
  }
})

test('model-picker.js 导出了 app.js 要用的全部符号', () => {
  for (const name of [
    'initModelPicker',
    'mountModelPickers',
    'syncModelPickers',
    'openModelManager',
    'pickedOf',
  ]) {
    assert.match(
      picker,
      new RegExp(`export (async )?function ${name}\\b`),
      `model-picker.js 没导出 ${name}`,
    )
  }
})

test('mergeModelSources 按 modelsPicked 过滤，且当前值不被吞', () => {
  const i = app.indexOf('function mergeModelSources(')
  assert.ok(i > 0, '找不到 mergeModelSources')
  const body = app.slice(i, app.indexOf('\n}', i) + 2)
  assert.match(body, /pickedOf\(state\.config, kind, providerId\)/, '没读 pickedOf')
  assert.match(body, /list\.filter\(\(m\) => keep\.has\(m\)\)/, '没按勾选集合过滤')
  // 收尾那一句必须还在 —— 勾掉正在用的模型不该让设置页显示成空
  assert.match(body, /if \(current && !list\.includes\(current\)\) list\.push\(current\)/)
})

test('syncModelPickers 在 renderSettings 里、initModelPicker 在 start 里', () => {
  const rs = app.indexOf('function renderSettings(')
  assert.ok(rs > 0, '找不到 renderSettings')
  const rsBody = app.slice(rs, app.indexOf('\nasync function', rs) >>> 0 || undefined)
  assert.ok(app.indexOf('syncModelPickers()', rs) > 0, 'renderSettings 后没调 syncModelPickers')

  const st = app.indexOf('async function start()')
  assert.ok(st > 0, '找不到 start()')
  const stBody = app.slice(st, app.indexOf('\n}\n', st))
  assert.match(stBody, /initModelPicker\(\{/, 'start() 没初始化 picker')
  assert.match(stBody, /mountModelPickers\(\)/, 'start() 没挂载 picker')
  assert.match(stBody, /data-mp-manage/, 'start() 没给管理按钮绑事件')
})

test('CSS 补齐了浮层与弹窗要用的类', () => {
  for (const cls of ['.mp-wrap', '.mp-btn', '.mp-panel', '.mp-search', '.mp-list', '.mp-row', '.mp-native', '.mp-manager']) {
    assert.ok(css.includes(cls), `style.css 缺 ${cls}`)
  }
  // 原生 select 必须真藏起来，否则会和自绘按钮并排露脸
  assert.match(css, /\.mp-native\s*\{[^}]*position:\s*absolute/, '.mp-native 没定位隐藏')
  // 管理面板是从设置抽屉（z70）里弹的，必须高过抽屉
  assert.match(css, /\.modal\.mp-modal\s*\{[^}]*z-index:\s*var\(--z-modal\)/, '.mp-modal 没抬到 --z-modal')
  assert.match(picker, /'modal show mp-modal'/, 'model-picker.js 没给弹层加 mp-modal')
})

test('filterModels 纯函数：空查询全返回，命中大小写不敏感', async () => {
  const { filterModels } = await import('./model-picker.js')
  const list = ['gpt-4o', 'GPT-4o-mini', 'claude-3-opus', 'deepseek-chat']
  assert.deepEqual(filterModels(list, ''), list)
  assert.deepEqual(filterModels(list, '   '), list)
  const hit = filterModels(list, 'gpt')
  assert.equal(hit.length, 2, 'gpt 应命中两条（大小写不敏感）')
  assert.deepEqual(filterModels(list, 'deep'), ['deepseek-chat'])
  assert.deepEqual(filterModels(list, 'zzz'), [])
})

test('pickedOf：没写过就是 null（= 全选），写过就是那个集合', async () => {
  const { pickedOf } = await import('./model-picker.js')
  assert.equal(pickedOf({ llm: { providers: { a: {} } } }, 'llm', 'a'), null)
  assert.equal(pickedOf({}, 'llm', 'nope'), null)
  const cfg = { image: { providers: { b: { modelsPicked: ['x', 'y'] } } } }
  assert.deepEqual(pickedOf(cfg, 'image', 'b'), ['x', 'y'])
})
