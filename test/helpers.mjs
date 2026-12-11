// 测试公用：加载插件、桩 ctx、假上游
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 每个测试用独立的缓存目录，避免互相污染。 */
export function isolateCache() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-voice-test-'))
  process.env.DSH_VOICE_CACHE_DIR = dir
  process.env.BREEZE_API_KEY = 'test-key'
  return dir
}

/** 加载 index.js 并执行 apply，返回注册的路由。 */
export async function loadRoutes() {
  const entry = new URL('../index.js', import.meta.url)
  const mod = await import(`${entry.href}?t=${Date.now()}-${Math.random()}`)
  const routes = []
  const warnings = []
  const ctx = {
    logger: { warn: (error) => warnings.push(String(error?.message ?? error)) },
    sessions: { get: () => undefined },
    webServer: {
      register: (options) => {
        routes.push(options)
        return () => {}
      },
    },
    effect: (fn) => fn(),
  }
  mod.apply(ctx)
  return { routes, warnings }
}

export function routeOf(routes, path) {
  const route = routes.find((item) => item.path === path)
  if (route === undefined) throw new Error(`缺少路由 ${path}`)
  return route
}

/** 拦截 fetch，把 Breeze 的请求交给 handler。 */
export function installFakeBreeze(handler) {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('/v1/voices')) {
      return new Response(
        JSON.stringify({ voices: [{ voice_id: 'voc_test', name: '测试音色' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/v1/text-to-speech/')) return handler(url, init)
    return realFetch(input, init)
  }
  return () => {
    globalThis.fetch = realFetch
  }
}

/** 一段假 mp3，长度够过 512 字节门槛。 */
export function fakeAudio(label, pad = 200) {
  return `${label}|` + 'X'.repeat(pad)
}

export function streamOf(text) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'audio/mpeg' } },
  )
}
