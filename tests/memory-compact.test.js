/**
 * 记忆与压缩系统的回归测试（2026-12-09 审查后补）。
 *
 * 这几条都是「错了不报错、只是悄悄丢东西」的问题：
 *   · 第二次压缩时上一份摘要被整条丢掉 → 模型真的忘了最早的约定；
 *   · 增长层拿 total（含已压原文）做差 → 没新内容也反复压，白调模型；
 *   · context_expand 传空 id → 误命中「最近的那块」；
 *   · 注入预算把行头开销算两遍 → 1500 的预算只用掉八成；
 *   · keywords 里的逗号把一个词拆成两个 → 搜不到。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const compact = await import('../core/compact.js')
const memory = await import('../core/memory.js')

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-mem-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

test('压缩：第二次压缩要把上一份摘要里的事实带走（否则模型真的忘了）', async () => {
  const home = freshHome()
  try {
    const proj = 'p-carry'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const LONG = '镜'.repeat(1500)
    let cur = [
      { role: 'user', text: '记住：画风一律走赛璐璐，字幕简体', at: 1 },
      { role: 'assistant', text: '好，记住了', at: 2 },
    ]
    for (let i = 0; i < 40; i++) cur.push({ role: 'tool', tool: 'write_shot', text: `第${i}镜 ${LONG}`, at: 3 + i })

    const r1 = await compact.maybeCompact(proj, cur, { budget: 40000, growth: 0 })
    assert.ok(r1.block, '第一轮必须压')
    cur = r1.history

    for (let i = 0; i < 40; i++) cur.push({ role: 'tool', tool: 'write_shot', text: `新${i}镜 ${LONG}`, at: 500 + i })
    const r2 = await compact.maybeCompact(proj, cur, { budget: 40000, growth: 0 })
    assert.ok(r2.block, '第二轮必须压')

    assert.match(
      r2.block.summary,
      /赛璐璐/,
      '第二次压缩把上一份摘要里的约定弄丢了 —— 模型压完就真的忘了',
    )
    assert.doesNotMatch(r2.block.summary, /已压缩成摘要/, '摘要不能是摘要的摘要')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('压缩：增长层按真实内容算，没有新内容就不该反复压', async () => {
  const home = freshHome()
  try {
    const proj = 'p-growth'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    const LONG = '镜'.repeat(1500)
    let cur = [
      { role: 'user', text: '记住：画风一律走赛璐璐', at: 1 },
      { role: 'assistant', text: '好', at: 2 },
    ]
    for (let i = 0; i < 40; i++) cur.push({ role: 'tool', tool: 'write_shot', text: `第${i}镜 ${LONG}`, at: 3 + i })

    let calls = 0
    const chat = async () => { calls += 1; return { text: '模型摘要：写了 40 镜。' } }

    const r1 = await compact.maybeCompact(proj, cur, { budget: 60000, growth: 24000, chat })
    assert.ok(r1.block, '第一轮按压力层压')
    cur = r1.history
    const afterFirst = calls

    for (let i = 0; i < 2; i++) cur.push({ role: 'tool', tool: 'read_shot', text: `新${i} ${'新'.repeat(200)}`, at: 900 + i })
    const r2 = await compact.maybeCompact(proj, cur, { budget: 60000, growth: 24000, chat })
    assert.equal(r2.block, null, '没涨到阈值却压了 —— 白调一次模型')
    assert.equal(calls, afterFirst, '不该再调模型')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('压缩：context_expand 传空 id 不能误命中任何一块', () => {
  const home = freshHome()
  try {
    const proj = 'p-expand'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    fs.writeFileSync(
      path.join(home, 'projects', proj, '.agent-compact.json'),
      JSON.stringify({
        version: 1,
        blocks: [
          { id: 'cabc', at: 1, items: 3, chars: 100, summary: '摘要A', original: [] },
          { id: 'cdef', at: 2, items: 4, chars: 200, summary: '摘要B', original: [] },
        ],
      }),
      'utf8',
    )
    assert.equal(compact.expand(proj, ''), null, '空 id 不能返回「最近的那块」')
    assert.equal(compact.expand(proj, 'cabc')?.summary, '摘要A')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('记忆：注入预算按真实字符算（行头开销不能算两遍）', () => {
  const home = freshHome()
  try {
    memory.save('drama', { content: '第一条记忆：画风走赛璐璐，别写实', keywords: ['画风'], injected: true })
    memory.save('drama', { content: '第二条记忆：字幕一律简体', keywords: ['字幕'], injected: true })
    const pinned = memory.list('drama').filter((r) => r.injected)
    const rendered = memory.renderInjection(pinned, 1500)
    const realChars = rendered.lines.reduce((n, l) => n + l.length, 0)
    assert.equal(rendered.chars, realChars, '记账的字符数必须等于行内真实字符数')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('记忆：keywords 里的逗号不会把一个词拆成两个', () => {
  const home = freshHome()
  try {
    const rec = memory.save('drama', { content: '路径在 D:/a,b 下', keywords: ['路径,D盘', '逗号'] })
    const back = memory.get('drama', rec.id)
    assert.deepEqual(back.keywords, ['路径 D盘', '逗号'], '读写要往返一致，不能写进去一个词、读出来两个')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('记忆：原子写的临时文件名必须唯一（固定 .tmp 会让并发写互相踩）', () => {
  const home = freshHome()
  try {
    memory.save('drama', { content: '并发写测试', keywords: ['并发'] })
    const dir = memory.modeDir('drama')
    // 写完之后目录里不能留任何 .tmp 残留
    const leftovers = fs.readdirSync(dir).filter((n) => n.includes('.tmp'))
    assert.deepEqual(leftovers, [], `记忆目录里留下了临时文件：${leftovers.join(', ')}`)

    // 临时名要带 pid + 时间戳，不能是固定的 `${file}.tmp`
    const src = fs.readFileSync(new URL('../core/memory.js', import.meta.url), 'utf8')
    assert.match(src, /tmp-\$\{process\.pid\}/, '记忆的临时文件名必须带 pid')
    assert.doesNotMatch(src, /const tmp = `\$\{file\}\.tmp`/, '不能再用固定的 .tmp 名')
    const csrc = fs.readFileSync(new URL('../core/compact.js', import.meta.url), 'utf8')
    assert.match(csrc, /tmp-\$\{process\.pid\}/, '压缩记录的临时文件名也必须带 pid')
    assert.doesNotMatch(csrc, /const tmp = `\$\{dest\}\.tmp`/, '不能再用固定的 .tmp 名')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('压缩：块数超上限时旧块降级留摘要，而不是整块丢掉', async () => {
  const home = freshHome()
  try {
    const proj = 'p-cap'
    fs.mkdirSync(path.join(home, 'projects', proj), { recursive: true })
    // 直接塞 170 个带原文的块，模拟「压了 170 次」（2026-12-10 上限从 40 放宽到 160）
    const blocks = []
    for (let i = 0; i < 170; i++) {
      blocks.push({
        id: `c${i}`,
        at: i,
        items: 3,
        chars: 1000,
        by: 'rule',
        summary: `第 ${i} 块的摘要`,
        original: [{ role: 'tool', tool: 'write_shot', text: `第 ${i} 块的原文`, ok: true }],
      })
    }
    fs.writeFileSync(
      path.join(home, 'projects', proj, '.agent-compact.json'),
      JSON.stringify({ version: 1, blocks }),
      'utf8',
    )
    // 触发一次写盘（再压一次），把超限的旧块挤出去
    const LONG = '镜'.repeat(1500)
    let cur = [
      { role: 'user', text: '开头', at: 1 },
      { role: 'assistant', text: '好', at: 2 },
    ]
    for (let i = 0; i < 20; i++) cur.push({ role: 'tool', tool: 'write_shot', text: `第${i}镜 ${LONG}`, at: 3 + i })
    const r = await compact.maybeCompact(proj, cur, { budget: 1000, growth: 0 })
    assert.ok(r.block, '这一轮必须压')

    const all = compact.blocks(proj)
    // 最早的块不该整块消失 —— 摘要要留着
    const oldest = all.find((b) => b.id === 'c0')
    assert.ok(oldest, '超限的旧块被整块丢了 —— 那些内容就再也查不到了')
    assert.match(oldest.summary, /第 0 块的摘要/, '降级也要保留摘要')
    // 原文丢了要明说，不能装作「本来就没内容」
    assert.equal(oldest.originalDropped, true, '原文丢了必须标出来')
    assert.deepEqual(oldest.original, [], '降级块的原文应当清空')
    const expanded = compact.expand(proj, 'c0')
    assert.equal(expanded.originalDropped, true, 'expand 要能说出「原文已超出保留上限」')
    assert.ok(expanded.summary.includes('第 0 块'), '摘要必须还在')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('压缩：【还没成的】不能只看最后 20 条 —— 早期失败没被覆盖就该留下', () => {
  const items = []
  // 第 1 条就失败了，之后 40 条都是别的工具
  items.push({ role: 'tool', tool: 'write_shot', key: 'write_shot|a', ok: false, text: '第一次写失败' })
  for (let i = 0; i < 40; i++) {
    items.push({ role: 'tool', tool: 'read_chapter', key: `read_chapter|${i}`, ok: true, text: '读了' })
  }
  const u = compact.unfinishedOf(items)
  assert.ok(
    u.some((x) => /第一次写失败/.test(x)),
    '早期失败被 20 条窗口挤掉了 —— 模型压完就忘了还有件事没做',
  )

  // 后来做成了，就不算未完成
  const fixed = [...items, { role: 'tool', tool: 'write_shot', key: 'write_shot|a', ok: true, text: '重试成功' }]
  const u2 = compact.unfinishedOf(fixed)
  assert.equal(
    u2.some((x) => /第一次写失败/.test(x)),
    false,
    '后来同 key 成功了，就不该再算「还没成的」',
  )
})

test('记忆：重复检测分两档 —— 完全相同才算 dup，只有开头相同算 nearDup', () => {
  const home = freshHome()
  try {
    // 两条完全一样
    memory.save('drama', { content: '画风一律走赛璐璐，别写实拍质感', keywords: ['画风'] })
    memory.save('drama', { content: '画风一律走赛璐璐，别写实拍质感', keywords: ['画风'] })
    // 第三、四条：开头 120 字完全相同，但后面不一样 → 疑似重复
    const head = '画风一律走赛璐璐，别写实拍质感，镜头偏平，正反打不要越轴。'.repeat(5)
    assert.ok(head.length > 120, '这段开头必须长过 120 字，否则比的就不是「前 120 字」')
    memory.save('drama', { content: head + '但这一条后面多了别的内容', keywords: ['画风'] })
    memory.save('drama', { content: head + '这一条后面少了一些内容', keywords: ['画风'] })

    const s = memory.sweep('drama')
    assert.equal(s.dup.length, 1, '整段相同的应该被认成真重复')
    assert.equal(s.dup[0].ids.length, 2)
    assert.equal(s.nearDup.length, 1, '开头相同、正文不同的应该单独归到 nearDup')
    assert.equal(s.nearDup[0].ids.length, 2)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('记忆：注入行带 id，模型能凭它取全文（memory_get 对应的那条路）', () => {
  const home = freshHome()
  try {
    const rec = memory.save('drama', { content: '字幕一律简体\n第二行是补充说明', keywords: ['字幕'], injected: true })
    const inj = memory.injectionFor('drama')
    assert.match(inj.text, /memory:/, '注入行必须带 id')
    assert.match(inj.text, new RegExp(rec.id.slice(0, 8)), '注入行里要能看到 8 位 id')
    assert.ok(!inj.text.includes('第二行是补充说明'), '正文不该整段进提示')
    // 但全文随时能取回
    assert.equal(memory.get('drama', rec.id).content, '字幕一律简体\n第二行是补充说明')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
