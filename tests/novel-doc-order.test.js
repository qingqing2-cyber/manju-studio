import test from 'node:test'
import assert from 'node:assert/strict'
import { cnNumForTest as cnNum, sortByChapterNoForTest as sortByChapterNo } from '../core/novel-doc.js'

test('章纲排序：中文数字要按「整百 + 余数」算，不能把第一百章算成 101', () => {
  const cases = [
    ['第一章', 1],
    ['第十章', 10],
    ['第十一章', 11],
    ['第二十三章', 23],
    ['第九十九章', 99],
    ['第一百章', 100],
    ['第一百零一章', 101],
    ['第一百零九章', 109],
    ['第一百一十章', 110],
    ['第一百一十一章', 111],
    ['第一百二十三章', 123],
    ['第二百章', 200],
    ['第二百零一章', 201],
    ['第三百零一章 年关', 301],
    ['第一千零一章', 1001],
    ['第300章', 300],
  ]
  for (const [title, want] of cases) assert.equal(cnNum(title), want, title)
})

test('章纲排序：按章号排，不按标题字符串排', () => {
  const list = [
    '第三百零一章 年关',
    '第一百零一章',
    '第二百零一章',
    '第一百章',
    '第九十九章',
    '第二百章',
    '第一百零二章',
    '第二百零二章',
  ].map((title, i) => ({ id: `c${i}`, title }))
  const got = sortByChapterNo(list).map((x) => x.title)
  assert.deepEqual(got, [
    '第九十九章',
    '第一百章',
    '第一百零一章',
    '第一百零二章',
    '第二百章',
    '第二百零一章',
    '第二百零二章',
    '第三百零一章 年关',
  ])
})

test('章纲排序：认不出章号的条目排在最后，且彼此顺序不变', () => {
  const list = [
    { id: 'a', title: '附录' },
    { id: 'b', title: '第一百章' },
    { id: 'c', title: '人物小传' },
    { id: 'd', title: '第一章' },
  ]
  const got = sortByChapterNo(list).map((x) => x.id)
  assert.deepEqual(got, ['d', 'b', 'a', 'c'])
})
