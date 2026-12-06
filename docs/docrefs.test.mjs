/**
 * 文档行号守卫。
 *
 * 为什么要有这个测试：`docs/插件开发指南.md` 开头明写「文中 `core/plugins.js:137`
 * 这种标注是真实行号，可以照着去读源码」。代码一改行号就漂，文档不会自己报错，
 * 读者照着跳过去会看到完全不相干的一行 —— 这比没有标注更坏。
 *
 * 这里只做「能不能跳过去」这一层：引用的文件要存在，行号要落在文件行数之内，
 * 区间要正着写。语义对不对（那一行是不是真的 `guessType`）没法自动判，靠人工。
 *
 * 跑法：node --test docs/docrefs.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DOCS = [
  'docs/开发手册.md',
  'docs/插件开发指南.md',
  'docs/使用手册-角色一致性与任务中心.md',
]

/** 引用形如 `core/plugins.js:137`、`renderer/app.js:14164`、`main.js:2551-2580`。 */
const CITE = /(?<![\w/.-])((?:[\w-]+\/)*[\w.-]+\.(?:js|mjs|html|css|json|md)):(\d+)(?:-(\d+))?/g

function lineCount(abs) {
  // 只数换行，不 split —— 大文件 split 会白造几万个字符串
  const buf = fs.readFileSync(abs)
  let n = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) n++
  if (buf.length && buf[buf.length - 1] !== 0x0a) n++
  return n
}

function citations(md) {
  const out = []
  for (const m of md.matchAll(CITE)) {
    const from = m.index ?? 0
    out.push({
      file: m[1],
      a: Number(m[2]),
      b: m[3] ? Number(m[3]) : Number(m[2]),
      // 引用前 40 字，报错时能一眼看出是哪一句
      near: md.slice(Math.max(0, from - 40), from).replace(/\s+/g, ' ').trim(),
    })
  }
  return out
}

for (const rel of DOCS) {
  const absDoc = path.join(ROOT, rel)
  if (!fs.existsSync(absDoc)) continue

  test(`${rel}：引用的文件都存在，行号都在文件范围内`, () => {
    const md = fs.readFileSync(absDoc, 'utf8')
    const list = citations(md)
    // 使用手册那类文档不按行号索引代码，零引用是正常的；
    // 只有声明了「标注是真实行号」的文档才必须真的有引用可跳。
    if (/这种标注是真实行号/.test(md)) {
      assert.ok(list.length > 0, '声称「标注是真实行号」的文档里应该至少有一处引用')
    }

    const cache = new Map()
    const bad = []
    for (const c of list) {
      const abs = path.join(ROOT, c.file)
      if (!cache.has(abs)) cache.set(abs, fs.existsSync(abs) ? lineCount(abs) : -1)
      const max = cache.get(abs)
      if (max < 0) { bad.push(`文件不存在 ${c.file}（引用处：…${c.near}）`); continue }
      if (c.a < 1) bad.push(`${c.file}:${c.a} 行号从 1 开始（引用处：…${c.near}）`)
      else if (c.b < c.a) bad.push(`${c.file}:${c.a}-${c.b} 区间反了（引用处：…${c.near}）`)
      else if (c.b > max) bad.push(`${c.file}:${c.a}-${c.b} 超出文件行数 ${max}（引用处：…${c.near}）`)
    }
    assert.deepEqual(bad, [], `有 ${bad.length} 处行号跳不过去：\n${bad.join('\n')}`)
  })
}

test('文档里声称的「标注是真实行号」这句还在（别偷偷改成免责声明）', () => {
  const md = fs.readFileSync(path.join(ROOT, 'docs/插件开发指南.md'), 'utf8')
  assert.match(md, /这种标注是真实行号，可以照着去读源码/)
})
