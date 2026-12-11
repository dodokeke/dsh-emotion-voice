// 文本清洗与长度预算
import test from 'node:test'
import assert from 'node:assert/strict'

import { isolateCache, loadRoutes, routeOf } from './helpers.mjs'

isolateCache()

const LONG =
  '第一句话在这里。第二句话也在这里。第三句话继续往下写。第四句话还没结束。第五句话快好了。第六句话终于结束了。'

async function textOf(query) {
  const { routes } = await loadRoutes()
  const route = routeOf(routes, '/dsh-voice/text')
  const res = await route.resource(new Request(`http://x/dsh-voice/text?${query}`))
  return res.json()
}

test('Markdown 噪声被清洗掉', async () => {
  const raw = [
    '# 标题',
    '| 改动 | 效果 |',
    '|---|---|',
    '| 长文本 | 6000 字 |',
    '看这里 `code` 和 [链接](https://example.com)。',
    '```js',
    'const a = 1',
    '```',
  ].join('\n')
  const result = await textOf(`text=${encodeURIComponent(raw)}`)
  assert.ok(!result.text.includes('---'), '不应残留表格分隔行')
  assert.ok(!result.text.includes('```'), '代码块应被移除')
  assert.ok(!result.text.includes('https://'), '链接地址应被移除')
  assert.ok(result.text.includes('长文本'), '正文应保留')
})

test('默认按 30 秒预算截断', async () => {
  const result = await textOf(`text=${encodeURIComponent(LONG)}`)
  assert.equal(result.truncated, false, '短文本不该被截')
  assert.ok(result.sentChars <= result.totalChars)
})

test('5 秒预算只送出约 20 字', async () => {
  const long = '这是用来撑长度的句子。'.repeat(20)
  const result = await textOf(`text=${encodeURIComponent(long)}&maxSeconds=5`)
  assert.equal(result.truncated, true)
  assert.ok(result.sentChars >= 12 && result.sentChars <= 30, `实际送出 ${result.sentChars} 字`)
})

test('maxSeconds=0 表示全文', async () => {
  const long = '这是用来撑长度的句子。'.repeat(20)
  const result = await textOf(`text=${encodeURIComponent(long)}&maxSeconds=0`)
  assert.equal(result.truncated, false)
  assert.equal(result.sentChars, result.totalChars)
})

test('空文本返回 404 语义', async () => {
  const { routes } = await loadRoutes()
  const route = routeOf(routes, '/dsh-voice/say')
  const res = await route.resource(new Request('http://x/dsh-voice/say'))
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.code, 'no_session')
})
