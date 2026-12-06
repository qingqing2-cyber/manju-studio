/**
 * P0 的验收：能力对照表 + 四项真探针。
 *
 * 为什么单独一个文件：
 *   对照表是「15 个 id ↔ DSH 能力名」的唯一来源，被设置页、体检、文档三处读。
 *   它错了不会报错，只会「少一行差异说明」，没人发现。所以要有断言钉住。
 *   探针要碰网络与磁盘，这里全部用假依赖 —— 跑测试时零网络、零副作用。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshmap-'))
process.env.MANJU_STUDIO_HOME = home

const capIndex = await import('../core/dsh-lite/index.js')
capIndex.init(home)

const mapping = await import('../core/dsh-lite/mapping.js')
const probes = await import('../core/dsh-lite/probes.js')

// ── 对照表 ────────────────────────────────────────────────────────────

test('P0-1 对照表覆盖注册表里的每一个能力包', () => {
  const ids = capIndex.list(home).bundles.map((b) => b.id)
  assert.equal(ids.length, 15, `能力包数量变了：${ids.join(',')}`)
  assert.deepEqual(mapping.unmapped(ids), [], '有 bundle 没写进对照表')
  assert.deepEqual(mapping.orphans(ids), [], '对照表里有已经删掉的 bundle')
})

test('P0-2 每一项都有 level / status / gap，且 level 只允许 A B C', () => {
  for (const it of mapping.items()) {
    assert.match(it.id, /\S/, '有一项没有 id')
    assert.ok(['A', 'B', 'C'].includes(it.level), `${it.id} 的 level 非法：${it.level}`)
    assert.ok(['done', 'todo'].includes(it.status), `${it.id} 的 status 非法：${it.status}`)
    assert.equal(typeof it.risk, 'boolean', `${it.id} 的 risk 必须是布尔`)
    if (it.level !== 'C') assert.match(it.gap, /\S/, `${it.id} 没写差在哪`)
    if (it.level === 'C') assert.deepEqual(it.dsh, [], `${it.id} 是本地独有，不该有 DSH 对应`)
  }
})

test('P0-3 gaps 只出 B 类，risks 只出标了 risk 的', () => {
  // 改造完之后 gaps 会变空 —— 这不是错。这条守的是「gaps 的过滤条件对不对」，
  // 不是「必须还有欠账」。所以只断言「有的话一定是 B 类且还是 todo」。
  const gaps = mapping.gaps()
  assert.ok(gaps.every((x) => x.level === 'B'), 'gaps 里不该混进 A 类')
  assert.ok(gaps.every((x) => x.status === 'todo'), 'gaps 只该出没改完的')
  const risks = mapping.risks()
  assert.ok(risks.every((x) => x.risk === true))
  assert.ok(risks.every((x) => x.level === 'B'), '危险项一定是语义差异')
})

test('P0-4 badge 读得懂，未收录的 id 返回空串', () => {
  const items = mapping.items()
  for (const it of items) {
    const b = mapping.badge(it.id)
    assert.match(b, /^[ABC][!]? · (已对齐|待改造)$/, `${it.id} 的徽标格式不对：${b}`)
    if (it.status === 'done') assert.match(b, /已对齐$/)
    else assert.match(b, /待改造$/)
    if (it.risk) assert.match(b, /^[ABC]!/, '危险项要带叹号')
  }
  assert.equal(mapping.badge('nope'), '')
})

// ── 探针 ──────────────────────────────────────────────────────────────

const okRes = (status) => ({ status })

test('P0-5 模型探针：200 通，401 报密钥被拒，404 报地址不对', async () => {
  const good = await probes.probeModel({ url: 'http://x/models', key: 'k', fetchImpl: async () => okRes(200) })
  assert.equal(good.ok, true)
  assert.match(good.why, /HTTP 200/)

  const bad = await probes.probeModel({ url: 'http://x/models', key: 'k', fetchImpl: async () => okRes(401) })
  assert.equal(bad.ok, false)
  assert.match(bad.why, /密钥被拒/)

  const nf = await probes.probeModel({ url: 'http://x/models', fetchImpl: async () => okRes(404) })
  assert.equal(nf.ok, false)
  assert.match(nf.why, /地址不对/)
})

test('P0-6 模型探针：抛错折成 ok:false，不往外扔', async () => {
  const r = await probes.probeModel({
    url: 'http://x/models',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(r.ok, false)
  assert.match(r.why, /ECONNREFUSED/)
})

test('P0-7 模型探针：没配地址 = 跳过，不算失败', async () => {
  const r = await probes.probeModel({})
  assert.equal(r.ok, true)
  assert.equal(r.skipped, true)
})

/** 假 socket：只记下事件处理器，由测试自己触发。 */
function fakeSocket() {
  const handlers = {}
  return {
    once(ev, cb) {
      handlers[ev] = cb
      return this
    },
    destroy() {},
    fire(ev, arg) {
      handlers[ev]?.(arg)
    },
  }
}

test('P0-8 端口探针：连上 = 有服务在听；error = 没人听', async () => {
  const sock = fakeSocket()
  const p = probes.probePort({ port: 63125, connectImpl: () => sock })
  sock.fire('connect')
  const r = await p
  assert.equal(r.ok, true)
  assert.match(r.why, /63125/)

  const sock2 = fakeSocket()
  const p2 = probes.probePort({ port: 9, connectImpl: () => sock2 })
  sock2.fire('error', { code: 'ECONNREFUSED' })
  const r2 = await p2
  assert.equal(r2.ok, false)
  assert.match(r2.why, /ECONNREFUSED/)
})

test('P0-9 端口探针：没给端口 = 跳过', async () => {
  const r = await probes.probePort({})
  assert.equal(r.skipped, true)
})

test('P0-10 密钥探针：列出空的那几个，不回显任何值', () => {
  const r = probes.probeKeys({ channels: [{ id: 'a', name: 'A', hasKey: true }, { id: 'b', name: 'B', hasKey: false }] })
  assert.equal(r.ok, false)
  assert.match(r.why, /B/)
  assert.deepEqual(r.empty, ['B'])
  assert.ok(!JSON.stringify(r).includes('sk-'), '探针结果里不许出现密钥')
})

test('P0-11 磁盘探针：真写一个文件再删掉；写不进报错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'))
  const r = await probes.probeDisk({ dir })
  assert.equal(r.ok, true)
  assert.deepEqual(fs.readdirSync(dir), [], '探针文件没删干净')

  const bad = await probes.probeDisk({
    dir,
    fsImpl: {
      writeFileSync() {
        throw new Error('EACCES')
      },
      readFileSync() {},
      unlinkSync() {},
    },
  })
  assert.equal(bad.ok, false)
  assert.match(bad.why, /EACCES/)
})

test('P0-12 probeAll：顺序固定、skipped 不算失败、汇总说得清', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probeall-'))
  const r = await probes.probeAll({
    model: { url: 'http://x/models' },
    port: {},
    channels: [{ id: 'a', name: 'A', hasKey: true }],
    dir,
    deps: { model: { fetchImpl: async () => okRes(200) } },
  })
  assert.deepEqual(r.checks.map((c) => c.id), ['model', 'port', 'keys', 'disk'])
  assert.equal(r.ok, true)
  assert.match(r.summary, /跳过/)

  const bad = await probes.probeAll({
    model: { url: 'http://x/models' },
    channels: [{ id: 'a', name: 'A', hasKey: false }],
    dir,
    deps: { model: { fetchImpl: async () => okRes(401) } },
  })
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /2 项不过/)
})
