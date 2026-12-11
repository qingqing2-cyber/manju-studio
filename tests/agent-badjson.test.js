import test from 'node:test'
import assert from 'node:assert/strict'

const { looksLikeActionText, badActionReplyText } = await import('../core/agent/index.js')
const { sanitizeAssistantText } = await import('../renderer/safe-text.js')

test('坏 JSON：单引号键也认成动作，不整段当人话', () => {
  const raw = `{"thought':'先读卷二详版，数清弧线','tool':'read_doc_entry','args':{'section':'outline','id':'VOL028657'}}判断：先读卷二。}`
  assert.equal(looksLikeActionText(raw), true)
  const shown = badActionReplyText(raw)
  assert.match(shown, /只写了想法/)
  assert.match(shown, /先读卷二详版/)
  assert.doesNotMatch(shown, /read_doc_entry|VOL028657|"tool"|'tool'|args/)
})

test('坏 JSON：双引号键同样只留想法', () => {
  const raw = '{"thought":"重发读卷二","tool":"read_doc_entry","args":{"id":"VOL028657"}}'
  const shown = badActionReplyText(raw)
  assert.match(shown, /只写了想法/)
  assert.match(shown, /重发读卷二/)
  assert.doesNotMatch(shown, /read_doc_entry|VOL028657/)
})

test('正常回复原样返回，不误伤', () => {
  const raw = '卷二详版已读到 13 个剧情弧，接下来读卷三。'
  assert.equal(looksLikeActionText(raw), false)
  assert.equal(badActionReplyText(raw), raw)
})

test('只有 reply 的合法 JSON 不算坏动作', () => {
  const raw = '{"reply":"已经读完了，下一步读卷三。"}'
  assert.equal(looksLikeActionText(raw), false)
  assert.equal(badActionReplyText(raw), raw)
})

test('界面显示层：历史里的坏 JSON 也只显示想法，不铺原文', () => {
  const raw = `{"thought':'卷二详版已读到（13个剧情弧）','tool':'read_doc_entry','args':{'id':'VOL042394'}}判断：读卷三。}`
  const shown = sanitizeAssistantText(raw)
  assert.match(shown, /只写了想法/)
  assert.match(shown, /13个剧情弧/)
  assert.doesNotMatch(shown, /read_doc_entry|VOL042394|"tool"|'tool'|args/)
})
