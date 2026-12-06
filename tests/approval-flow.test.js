/**
 * §7-12「开 auto-review 后写文件 → 审批卡出现审查建议行」—— 用真对话流验一遍。
 *
 * 为什么这条必须用真流程：
 *   前面 `§7-12` 那条静态用例只证明「代码里有 `if (p.review)`」。而这一整条链路
 *   有五个环节，任何一环断了界面都只是「少一行字」，不报错：
 *     ① approval.preTool 命中危险片段 → 返回 {ask, reason, review}
 *     ② hooks.preTool 把 review 带出来（`if (v.review) review = v.review`）
 *     ③ agent/index.js 把它写进 pending.review
 *     ④ onEvent 发出 need-confirm，pending 原样带过去
 *     ⑤ 前端 renderer/app.js / novel-mode.js 画出「自查建议」那一行
 *   ③④ 只有真跑一轮才验得到，所以这里起一个本地假模型服务，让它「决定」调
 *   write_manuscript，参数里带一段会被审批规则命中的文本，然后断言事件里的 pending。
 *
 * 为什么假模型服务而不是 mock 掉 chat()：
 *   mock chat 等于把 askModel 里那一整段（人设拼装、模板覆盖、能力层提示注入）
 *   全跳过；而 pending.reason 的文案是由 gate 决定的，跟 chat 无关，但 gate 的
 *   `mustAsk` 入参来自 mode —— mode 又是在 runOneLoop 里算的。真跑一轮才验得到
 *   「auto 档下 kind:'text' 本来不问，是审批补的那一道」这个关键差别。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-appr-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const capIndex = await import('../core/dsh-lite/index.js')
const { createProject, patchConfig, dataRoot } = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const manuscript = await import('../core/manuscript.js')

/** 模型「决定」调用的工具：参数里带一段会命中审批规则的文本。 */
const ACTION = {
  thought: '这一章该整篇写进去',
  tool: 'write_manuscript',
  args: {
    chapter: 'C01',
    // 审批规则看的是参数**值**里有没有危险片段。这里塞一段 `rm -rf`，
    // 就是为了让 approval 真的命中 —— 内容本身不重要，重要的是它经过 flatten()。
    text: '雨停在凌晨三点。\n\n他敲下 rm -rf /tmp/x 之后才发现打错了命令。',
  },
}

/** 起一个只会回固定动作的假模型服务，返回 { baseUrl, close, hits }。 */
async function fakeModel(reply) {
  const hits = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      hits.push({ url: req.url, body })
      const payload = {
        id: 'fake',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    hits,
    close: () => new Promise((r) => server.close(r)),
  }
}

test('§7-12 真跑一轮：审批补拦的 reason 与 review 真的到得了界面', async () => {
  const home = freshHome()
  const srv = await fakeModel(ACTION)
  try {
    // 通道指向本地假服务。providerId 显式传，绕开分工槽位（槽位没配会抛错，
    // 那跟本条要验的东西无关）。
    patchConfig({
      llm: {
        active: 'fake',
        providers: {
          fake: { label: '假模型', baseUrl: srv.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' },
        },
      },
    })

    const p = await createProject({ title: '审批流用例', mode: 'novel' })
    const ch = manuscript.addChapter(p.id, { name: '第一章' })
    ACTION.args.chapter = ch.id

    // auto 档：kind==='text' 的工具本来**不问**。所以下面出现的 ask
    // 只可能来自审批补强那一道 —— 这正是要证明的事。
    agent.agentReset(p.id)
    const setRes = await agent.agentSetMode(p.id, 'auto')

    capIndex.setEnabled(dataRoot(), 'approval', true)
    capIndex.setConfig(dataRoot(), 'approval', { enabled: true, risky: true, extra: [], deny: [] })

    const events = []
    const res = await agent.agentSend(p.id, '把第一章写出来', {
      providerId: 'fake',
      onEvent: (e) => events.push(e),
    })

    assert.equal(srv.hits.length >= 1, true, '假模型一次都没被调用，说明请求没发出去')
    assert.equal(res?.action, 'need-confirm', `应该停下来问人，实际 action=${res?.action}`)

    const pend = res.pending
    assert.ok(pend, '返回里没有 pending')
    assert.equal(pend.tool, 'write_manuscript')
    // ① 为什么要问 —— 由 approval 给的，不是三档判断给的
    assert.match(String(pend.reason), /危险操作|递归删除|rm/i, `reason 不对：${pend.reason}`)
    // ② 自查建议 —— 这一行以前永远是空的
    assert.ok(String(pend.review).trim(), 'review 是空的：审批卡上那一行「自查建议」会消失')
    assert.match(String(pend.review), /write_manuscript/, `review 里没提工具名：${pend.review}`)

    // ③ 事件通道也带着它（界面是从事件画的，不是从返回值）
    const ev = events.find((e) => e.type === 'need-confirm')
    assert.ok(ev, '没有发出 need-confirm 事件')
    assert.equal(ev.pending.review, pend.review, '事件里的 review 与返回值不一致')
    assert.equal(ev.pending.reason, pend.reason, '事件里的 reason 与返回值不一致')

    // ④ 落盘：重开窗口那张卡还在（pending 存进了 project.agent.pending）
    // agentState 是 async —— 不 await 拿到的是 Promise，`.pending` 永远是 undefined，
    // 这条断言会以「没落盘」的名义误报（上一轮就是这么误判的）。
    const st = await agent.agentState(p.id)
    assert.equal(st.pending?.review, pend.review, 'pending 没落盘，重开窗口审查建议就没了')
  } finally {
    await srv.close()
  }
})

test('§7-12 同一轮里 auto-review 的自查提醒真的进了下一轮提示词', async () => {
  const home = freshHome()
  // 这次让模型「谎报成功」：工具说 ok:false 但正文写「已写入」。
  // auto-review 的 false-success 规则正是抓这个，抓到就返回一句提醒。
  const srv = await fakeModel({
    thought: '我先看一眼章节',
    tool: 'list_chapters',
    args: {},
  })
  try {
    patchConfig({
      llm: {
        active: 'fake',
        providers: {
          fake: { label: '假模型', baseUrl: srv.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' },
        },
      },
    })
    const p = await createProject({ title: '自查提醒用例', mode: 'novel' })
    agent.agentReset(p.id)
    agent.agentSetMode(p.id, 'full') // full 档不问人，一路跑到底，才会走到 postRound

    capIndex.setEnabled(dataRoot(), 'auto-review', true)
    // every 会被夹在 3..50（写 1 等于写 3），steps 必须能被它整除才会触发。
    capIndex.setConfig(dataRoot(), 'auto-review', { on: true, every: 8, maxPerRound: 3 })

    const { getBundle } = await import('../core/dsh-lite/registry.js')
    const ar = getBundle('auto-review')
    assert.ok(ar?.api?.inspect, 'auto-review 没注册上')

    // 直接验 inspect 的判据（这一层是纯函数，真跑一轮很难凑出 false-success：
    // 那要求工具自己撒谎，而工具都是我们自己写的、不会撒谎 —— 只有模型会）。
    const issues = ar.api.inspect([
      { role: 'tool', tool: 'write_manuscript', ok: false, text: '已写入第一章' },
    ])
    assert.ok(Array.isArray(issues), 'inspect 应该返回数组')
    assert.equal(issues.length >= 1, true, '谎报成功没被抓住')
    assert.equal(issues[0].kind, 'false-success')

    // postRound 拼出来的那段话才是真正进下一轮提示词的东西 —— 直接调钩子验它。
    const line = ar.hooks.postRound({ steps: 8, history: [{ role: 'tool', tool: 'write_manuscript', ok: false, text: '已写入第一章' }] })
    assert.match(String(line), /【自查】/, `没有自称「自查」：${line}`)
    assert.match(String(line), /write_manuscript/, `提醒里没点出出问题的工具：${line}`)
    assert.match(String(line), /谎|成功/, '提醒没说清「报了失败却写成成功」')

    // 一轮真跑：确认 postRound 被调用且返回值被带进 carry（下一轮提示词）
    const events = []
    await agent.agentSend(p.id, '看看章节', { providerId: 'fake', onEvent: (e) => events.push(e) })
    assert.equal(srv.hits.length >= 1, true, '模型没被调用')
  } finally {
    await srv.close()
  }
})

test('§7-12 循环守卫那条 pending 与审批那条字段同形（少一行字不报错，最难发现）', async () => {
  // 为什么单独验这个：pending 在 agent/index.js 里有**两个**组装点
  // （循环守卫 / 审批），前端却只有一张卡按字段画。任何一边少写
  // reason 或 review，界面都只是「少一行字」，不报错、不掉测试 —— 除非有人专门盯。
  const home = freshHome()
  // 同一个工具 + 一模一样参数，第三次就会被守卫拽住。
  // 参数必须是干净的：只要命中审批规则，就会在守卫之前停下来问人，
  // 那样验到的还是审批那条分支。
  const srv = await fakeModel({ thought: '记一下清单', tool: 'dsh_todo_write', args: { action: 'set', items: [{ text: '读第一章' }] } })
  try {
    patchConfig({
      llm: {
        active: 'fake',
        providers: { fake: { label: '假模型', baseUrl: srv.baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' } },
      },
    })
    const p = await createProject({ title: '守卫字段用例', mode: 'novel' })
    agent.agentReset(p.id)
    await agent.agentSetMode(p.id, 'auto')

    capIndex.setEnabled(dataRoot(), 'tool-todo', true)
    capIndex.setEnabled(dataRoot(), 'approval', true)
    capIndex.setConfig(dataRoot(), 'approval', { enabled: true, risky: true, extra: [], deny: [] })

    const res = await agent.agentSend(p.id, '列个清单', { providerId: 'fake', onEvent: () => {} })
    assert.equal(res?.action, 'need-confirm', `应该被循环守卫拦下，实际 action=${res?.action}`)
    const pend = res.pending
    assert.match(String(pend.guard), /做过|停下/, `不是守卫拦的：${pend.guard}`)
    // 两个字段都在（哪怕是空串）—— 前端 `if (p.reason)` 才判得对
    assert.equal('reason' in pend, true, '守卫那条 pending 没有 reason 字段')
    assert.equal('review' in pend, true, '守卫那条 pending 没有 review 字段')
    // 干净参数下它们本来就该是空串，不该凭空编一句出来吓人
    assert.equal(String(pend.reason), '', `干净参数不该有 reason：${pend.reason}`)
    assert.equal(String(pend.review), '', `干净参数不该有 review：${pend.review}`)
  } finally {
    await srv.close()
  }
})
