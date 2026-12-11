// 流式链路：顺序、缓存、单段失败容错、全失败报错
import test from 'node:test'
import assert from 'node:assert/strict'

import { fakeAudio, installFakeBreeze, isolateCache, loadRoutes, routeOf, streamOf } from './helpers.mjs'

isolateCache()

const TEXT = '今天真是太好了！你说明天会下雨吗？那我们去看看吧。'

async function say(query, handler) {
  const restore = installFakeBreeze(handler)
  try {
    const { routes } = await loadRoutes()
    const route = routeOf(routes, '/dsh-voice/say')
    const res = await route.resource(new Request(`http://x/dsh-voice/say?${query}`))
    const buffer = Buffer.from(await res.arrayBuffer())
    return { res, buffer }
  } finally {
    restore()
  }
}

test('流式返回音频，分块顺序稳定', async () => {
  let calls = 0
  const { res, buffer } = await say(
    `text=${encodeURIComponent(TEXT)}&voice=voc_test&stream=1`,
    () => {
      calls += 1
      return streamOf(fakeAudio(`S${calls}`))
    },
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-voice-stream'), '1')
  assert.ok(calls >= 1, '至少请求一次上游')
  const body = buffer.toString()
  // 每段都应出现，且顺序与请求顺序一致
  const labels = [...body.matchAll(/S(\d+)\|/g)].map((m) => Number(m[1]))
  assert.deepEqual(labels, [...labels].sort((a, b) => a - b), '段落顺序应递增')
})

test('重放命中缓存，不再请求上游', async () => {
  let calls = 0
  const handler = () => {
    calls += 1
    return streamOf(fakeAudio(`R${calls}`))
  }
  const query = `text=${encodeURIComponent(TEXT)}&voice=voc_test&stream=1`
  await say(query, handler)
  const firstCalls = calls
  const second = await say(query, handler)
  assert.equal(second.res.status, 200)
  assert.equal(calls, firstCalls, '第二次不应再请求上游')
})

test('单段失败被跳过，整体仍然成功', async () => {
  let calls = 0
  const { res, buffer } = await say(
    `text=${encodeURIComponent(TEXT)}&voice=voc_test&stream=1`,
    () => {
      calls += 1
      if (calls === 2) {
        return new Response(JSON.stringify({ code: 'BILLING_INSUFFICIENT_CREDITS' }), { status: 402 })
      }
      return streamOf(fakeAudio(`K${calls}`))
    },
  )
  assert.equal(res.status, 200)
  assert.ok(buffer.length > 0, '应仍有音频输出')
})

test('全部失败时给出可读的 402', async () => {
  const { res, buffer } = await say(
    `text=${encodeURIComponent('全新文本' + Date.now())}&voice=voc_test&stream=1`,
    () => new Response(JSON.stringify({ code: 'BILLING_INSUFFICIENT_CREDITS' }), { status: 402 }),
  )
  assert.equal(res.status, 402)
  const body = JSON.parse(buffer.toString())
  assert.equal(body.code, 'no_credits')
  assert.ok(body.error.includes('额度'), '错误信息应是中文可读文案')
})

test('版本路由与 health 都带版本号', async () => {
  const { routes } = await loadRoutes()
  const version = await routeOf(routes, '/dsh-voice/version').resource(new Request('http://x/dsh-voice/version'))
  const info = await version.json()
  assert.match(info.version, /^\d+\.\d+\.\d+/)
  assert.equal(info.name, 'dsh-emotion-voice')
})
