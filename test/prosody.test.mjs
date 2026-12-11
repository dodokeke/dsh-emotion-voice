// 分句与语气：长文本不丢字、无标点能切、短句合并
import test from 'node:test'
import assert from 'node:assert/strict'

import { planSpeech, splitLong, emotionOf, extractDirection } from '../prosody.js'

test('长文本被切成多段且逐字不丢', () => {
  const sentences = Array.from({ length: 60 }, (_, i) => `这是第${i + 1}句话，用来测试长文本。`)
  const text = sentences.join('')
  const chunks = planSpeech(text)
  assert.ok(chunks.length > 1, '应该切成多段')
  assert.equal(chunks.map((c) => c.text).join(''), text, '拼接后应与原文完全一致')
  for (const chunk of chunks) {
    assert.ok([...chunk.text].length <= 200, `单段过长: ${chunk.text.length}`)
  }
})

test('没有标点的长句也能切块', () => {
  const text = '一二三四五六七八九十'.repeat(50) // 500 字
  const chunks = planSpeech(text)
  assert.ok(chunks.length >= 3)
  assert.equal(chunks.map((c) => c.text).join(''), text)
})

test('短句保持原样', () => {
  const text = '今天天气不错！你要出门吗？'
  const chunks = planSpeech(text)
  assert.equal(chunks.map((c) => c.text).join(''), text)
  assert.equal(chunks.length, 2)
})

test('splitLong 对超长片段按标点优先切', () => {
  const text = '第一段内容，'.repeat(30) // 每段 6 字，共 180 字
  const pieces = splitLong(text)
  assert.ok(pieces.length >= 2)
  assert.equal(pieces.join(''), text)
})

test('语气判断按标点和用词', () => {
  assert.equal(emotionOf('太好了！'), 'excited')
  assert.equal(emotionOf('你要出门吗？'), 'curious')
  assert.equal(emotionOf('注意安全。'), 'serious')
  assert.equal(emotionOf('今天晴天。'), 'neutral')
})

test('括号里的舞台提示不朗读，但决定语气', () => {
  const { text, forced } = extractDirection('（小声）我在这里。')
  assert.equal(forced, 'soft')
  assert.ok(!text.includes('小声'))
  assert.ok(text.includes('我在这里'))
})
