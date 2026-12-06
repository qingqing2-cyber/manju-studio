/**
 * 用量的缓存命中拆分。
 *
 * 为什么值得单独测：命中率的分母是「输入 token」。拿不到缓存字段时如果填 0，
 * 算出来就是「一次都没命中」——那是把一个字段缺失说成了一个结论。
 * 所以这里既测「各家的字段名都认」，也测「没有字段时不出结论」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshmeter-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

test('P2-6 extractUsage：四家字段名都认得出缓存量', async () => {
  const { extractUsage } = await import('../core/dsh-lite/bundles/token-meter.js')
  assert.equal(extractUsage({ prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } }).cached, 800)
  assert.equal(extractUsage({ input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 640 }).cached, 640)
  assert.equal(extractUsage({ prompt_tokens: 1000, completion_tokens: 10, cached_tokens: 512 }).cached, 512)
  assert.equal(extractUsage({ prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 256 }).cached, 256)
})

test('P2-7 extractUsage：没有缓存字段时 cachedKnown 为 false（不是 0 冒充）', async () => {
  const { extractUsage } = await import('../core/dsh-lite/bundles/token-meter.js')
  const u = extractUsage({ prompt_tokens: 1000, completion_tokens: 10 })
  assert.equal(u.cached, 0)
  assert.equal(u.cachedKnown, false)
})

test('P2-8 record：缓存量按项目/按天/总计都累加，命中率算得出来', async () => {
  const root = freshHome()
  try {
    const mod = await import('../core/dsh-lite/bundles/token-meter.js')
    mod.record({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } }, { project: 'p1', model: 'm1' })
    mod.record({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 200 } }, { project: 'p1', model: 'm1' })

    const { getBundle } = await import('../core/dsh-lite/registry.js')
    const api = getBundle('token-meter').api
    const s = api.snapshot()
    assert.equal(s.prompt, 2000)
    assert.equal(s.cached, 1000)
    assert.equal(s.hitRate, 50, '1000/2000 = 50%')

    // 工具层：说人话里要带命中率
    const tool = (await import('../core/dsh-lite/tools.js')).CAP_TOOLS.find((t) => t.name === 'dsh_token_usage')
    const res = await tool.run({ projectId: 'p1' }, {})
    assert.match(res.summary, /缓存命中/)
    assert.match(res.summary, /50%/)
    assert.equal(res.hitRate, 50)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('P2-9 record：端点没给缓存字段时，人话里不吹命中率', async () => {
  const root = freshHome()
  try {
    const mod = await import('../core/dsh-lite/bundles/token-meter.js')
    mod.record({ prompt_tokens: 500, completion_tokens: 50 }, { project: 'p2', model: 'm1' })
    const { getBundle } = await import('../core/dsh-lite/registry.js')
    const api = getBundle('token-meter').api
    const s = api.snapshot()
    assert.equal(s.cached, 0)
    const tool = (await import('../core/dsh-lite/tools.js')).CAP_TOOLS.find((t) => t.name === 'dsh_token_usage')
    const res = await tool.run({ projectId: 'p2' }, {})
    assert.ok(!/缓存命中/.test(res.summary), '没有缓存数据就别提命中率')
    assert.match(res.hint, /缓存命中字段/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
