/**
 * Host half of the voice bundle: serves cloud text-to-speech for the Web client.
 *
 * Two engines, chosen per voice id:
 *   - 'breeze'  cloned voices from a Breeze account. Needs the account's API key.
 *   - 'baidu'   keyless fallback presets, one source timbre plus client-side pitch.
 *
 * Routes under /dsh-voice:
 *   GET /dsh-voice/voices  -> every usable voice, default first
 *   GET /dsh-voice/say     -> audio/mpeg for one session's latest assistant reply
 *                             (or for ?text=, used by demos and scripts)
 *   GET /dsh-voice/text    -> the exact cleaned text that would be spoken
 *   GET /dsh-voice/health  -> liveness
 *
 * Text comes from the live session log through `ctx.sessions` + `deriveMessages()`,
 * so the client only names a session and a voice.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { planSpeech, shapeProsody, resolveFfmpeg } from './prosody.js'

/** Single source of truth for the version: the package manifest. */
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const PREFIX = '/dsh-voice'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Breeze (ElevenLabs-compatible) endpoints, tried in order. */
const BREEZE_ENDPOINTS = ['https://api.breezeblue.ai', 'https://api.breeze.blue']
/** Where the user's own API key lives: `~/.dsh-voice/breeze.key`. */
const BREEZE_KEY_FILE = join(homedir(), '.dsh-voice', 'breeze.key')
/** Optional ordering hint: list your favorite voice ids here to make them the
 *  default. Empty means "use whatever order the account's own directory has". */
const BREEZE_PREFERRED = []

/** Keyless fallback: one source timbre, timbre variety via playback rate. */
const BAIDU_PRESETS = [
  { id: 'baidu-natural', name: '百度 · 标准女声', spd: 5, rate: 1 },
  { id: 'baidu-male', name: '百度 · 低沉（变调）', spd: 5, rate: 0.75 },
  { id: 'baidu-warm', name: '百度 · 温柔（变调）', spd: 5, rate: 0.88 },
  { id: 'baidu-bright', name: '百度 · 明亮（变调）', spd: 3, rate: 1.25 },
  { id: 'baidu-child', name: '百度 · 童声（变调）', spd: 3, rate: 1.5 },
]

/** Upstream accepts only 1, 2, 3, 5 (4, 6, 7 flake; 8+ answer non-audio). */
const SAFE_SPEEDS = new Set([1, 2, 3, 5])
/** Safety valve only: the whole reply is spoken, sentence by sentence. */
const MAX_CHARS = 6000
/** The keyless fallback takes the text in a query string, so it stays short. */
const BAIDU_MAX_CHARS = 1000
/**
 * How long one read-aloud should last. Speech runs about 4.4 Chinese
 * characters per second in practice (measured), so a second budget is the
 * honest way to keep the clip — and the synthesis wait — bounded.
 * 0 means "read the whole reply".
 */
const DEFAULT_MAX_SECONDS = 30
const CHARS_PER_SECOND = 4.4
const CACHE_LIMIT = 24
/** Upper bound for one cached reply (bytes); longer takes are simply not cached. */
const CACHE_BYTES = 1_500_000

/** Character budget for a requested clip length; `0`/absent means no budget. */
function budgetFor(maxSeconds) {
  const seconds = Number(maxSeconds)
  if (!Number.isFinite(seconds) || seconds <= 0) return MAX_CHARS
  return Math.max(12, Math.min(MAX_CHARS, Math.round(seconds * CHARS_PER_SECOND)))
}

const CACHE_DIR =
  process.env.DSH_VOICE_CACHE_DIR ?? join(homedir(), '.dsh-voice', 'cache')
/** Keep the on-disk replay cache bounded; oldest files go first. */
const DISK_CACHE_BYTES = 200 * 1024 * 1024

let cacheDirState

/** Create (once) and return the cache directory, or undefined if unavailable. */
function cacheDir() {
  if (cacheDirState !== undefined) return cacheDirState
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    cacheDirState = CACHE_DIR
  } catch {
    cacheDirState = null
  }
  return cacheDirState
}

/** Stable file name for one cacheable take. */
function diskPath(kind, key) {
  const dir = cacheDir()
  if (dir === null || dir === undefined) return undefined
  const hash = createHash('sha1').update(kind).update('\u0000').update(key).digest('hex')
  return join(dir, `${kind}-${hash}.mp3`)
}

function diskGet(kind, key) {
  const path = diskPath(kind, key)
  if (path === undefined) return undefined
  try {
    const buffer = readFileSync(path)
    if (buffer.length >= 512) return buffer
  } catch {
    // never cached, or evicted
  }
  return undefined
}

function diskSet(kind, key, buffer) {
  if (buffer === undefined || buffer.length < 512 || buffer.length > CACHE_BYTES) return
  const path = diskPath(kind, key)
  if (path === undefined) return
  try {
    writeFileSync(path, buffer)
    pruneDiskCache()
  } catch {
    // a full disk or a locked file must never break playback
  }
}

let pruneAt = 0
function pruneDiskCache() {
  const now = Date.now()
  if (now - pruneAt < 60_000) return
  pruneAt = now
  const dir = cacheDir()
  if (dir === null || dir === undefined) return
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.mp3'))
      .map((name) => {
        const path = join(dir, name)
        const info = statSync(path)
        return { path, size: info.size, mtime: info.mtimeMs }
      })
      .sort((a, b) => a.mtime - b.mtime)
    let total = files.reduce((sum, entry) => sum + entry.size, 0)
    for (const entry of files) {
      if (total <= DISK_CACHE_BYTES) break
      try {
        unlinkSync(entry.path)
        total -= entry.size
      } catch {
        // skip anything we cannot remove
      }
    }
  } catch {
    // pruning is best effort
  }
}

const cache = new Map()
let keyState = { value: undefined, readAt: 0 }
let catalogState = { voices: [], readAt: 0 }

/** JSON response helper. */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  })
}

/** Breeze key: environment first, then the user's own key file. */
function breezeKey() {
  const now = Date.now()
  const env = String(process.env.BREEZE_API_KEY ?? '').trim()
  if (env !== '') return env
  if (now - keyState.readAt < 60_000) return keyState.value
  let value
  try {
    const content = readFileSync(BREEZE_KEY_FILE, 'utf8').trim()
    if (content !== '') value = content
  } catch {
    // no key file: the keyless fallback presets still work
  }
  keyState = { value, readAt: now }
  return value
}

/** Breeze voice directory, cached for ten minutes. */
async function breezeVoices(key) {
  const now = Date.now()
  if (now - catalogState.readAt < 600_000 && catalogState.voices.length > 0) return catalogState.voices
  for (const base of BREEZE_ENDPOINTS) {
    try {
      const response = await fetch(`${base}/v1/voices`, {
        headers: { 'xi-api-key': key, 'user-agent': UA, accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) continue
      const data = await response.json()
      const list = Array.isArray(data?.voices) ? data.voices : []
      const mapped = list.map((voice) => ({
        id: String(voice.voice_id),
        name: String(voice.name ?? voice.voice_id),
        engine: 'breeze',
        rate: 1,
        description: typeof voice.description === 'string' ? voice.description : undefined,
      }))
      mapped.sort((a, b) => {
        const rank = (voice) => {
          const at = BREEZE_PREFERRED.indexOf(voice.id)
          if (at !== -1) return at
          // Chinese voices before the rest of the directory; catalog order otherwise.
          return /[\u4e00-\u9fff]/.test(voice.name) ? 10 : 100
        }
        return rank(a) - rank(b)
      })
      catalogState = { voices: mapped, readAt: now }
      return mapped
    } catch {
      // try the next endpoint
    }
  }
  return []
}

/** Strip Markdown that would be read aloud as punctuation noise. */
function cleanForSpeech(raw) {
  let text = String(raw ?? '')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/`([^`]*)`/g, '$1')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/https?:\/\/\S+/g, ' ')
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '')
  // A table's separator row (`|---|---|`) is pure noise and would be sent as a
  // paid-for request that says nothing.
  text = text.replace(/^[ \t]*\|?[ \t:|-]{3,}\|?[ \t]*$/gm, '')
  text = text.replace(/^\s{0,3}[-*+>]\s+/gm, '')
  text = text.replace(/[*_~]{1,3}/g, '')
  text = text.replace(/\|/g, ' ')
  text = text.replace(/[ \t]+/g, ' ')
  // Anything left that has no letters or digits is unspoken symbol soup.
  text = text
    .split('\n')
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .join('\n')
  text = text.replace(/\n{2,}/g, '\n')
  return text.trim()
}

/** Turn an upstream failure into something a person can act on. */
function errorResponse(error) {
  const status = Number(error?.status ?? 0)
  if (status === 402) {
    return json({ error: '语音额度不足：请到 Breeze 后台充值，或等额度重置', code: 'no_credits' }, 402)
  }
  if (status === 401) {
    return json({ error: 'Breeze API Key 无效或已过期，请检查配置', code: 'bad_key' }, 401)
  }
  if (status === 429) {
    return json({ error: '云端并发/频率限制中，请稍后再试', code: 'busy' }, 429)
  }
  const message = String(error?.message ?? error)
  if (/insufficient credits/i.test(message)) {
    return json({ error: '语音额度不足：请到 Breeze 后台充值，或等额度重置', code: 'no_credits' }, 402)
  }
  return json({ error: message, code: 'tts_failed' }, 502)
}

/** The latest assistant text in one live session. */
function latestAssistantText(ctx, sessionId) {
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) return undefined
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return undefined
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    const text = message.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return undefined
}

/** Clip to a URL-safe length so the request stays inside upstream limits. */
function clip(text, limit = MAX_CHARS) {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const at = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf('\n'))
  return `${at > limit * 0.5 ? cut.slice(0, at + 1) : cut}…`
}

/** Synthesize a cloned voice through Breeze; returns an mp3 Buffer. */
async function synthesizeBreeze(text, voiceId, key, speed = 1) {
  const settings = { stability: 0.5, similarity_boost: 0.75, style: 0.2 }
  if (Math.abs(speed - 1) > 0.001) settings.speed = Number(speed.toFixed(2))
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const base of BREEZE_ENDPOINTS) {
      try {
        const response = await fetch(`${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
          method: 'POST',
          headers: {
            'xi-api-key': key,
            'content-type': 'application/json',
            accept: 'audio/mpeg, application/json',
            'user-agent': UA,
          },
          body: JSON.stringify({ text, language_code: 'zh', voice_settings: settings }),
          signal: AbortSignal.timeout(45000),
        })
        const body = Buffer.from(await response.arrayBuffer())
        if (response.ok && body.length >= 512) return body
        const detail = body.toString('utf8').slice(0, 200).replace(/\s+/g, ' ')
        const error = new Error(`breeze ${response.status} ${detail}`)
        error.status = response.status
        throw error
      } catch (error) {
        lastError = error
        // 429 is the plan's concurrency/burst guard: wait it out, do not give up.
        if ([401, 402, 422].includes(error?.status)) throw error
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** True when `/say` can skip the voice-directory fetch for this id. */
function knownClonedVoice(id) {
  if (typeof id !== 'string' || id === '') return false
  if (BREEZE_PREFERRED.includes(id)) return true
  if (catalogState.voices.some((voice) => voice.id === id)) return true
  // Breeze cloned voices are all `voc_…`; trusting the prefix saves one round
  // trip on a cold catalog. A deleted id still fails loudly at the upstream call.
  return id.startsWith('voc_')
}

/**
 * Open the streaming take for one chunk. Returns the still-unread Response so
 * the caller can forward bytes while they arrive — the first byte lands in
 * about a second, which is what makes playback start early.
 */
async function openBreezeStream(text, voiceId, key, speed = 1) {
  const settings = { stability: 0.5, similarity_boost: 0.75, style: 0.2 }
  if (Math.abs(speed - 1) > 0.001) settings.speed = Number(speed.toFixed(2))
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const base of BREEZE_ENDPOINTS) {
      try {
        const response = await fetch(
          // `output_format=mp3` matters: the stream endpoint defaults to raw
          // 24 kHz PCM, and PCM takes cannot be concatenated as a byte stream.
          `${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=mp3`,
          {
            method: 'POST',
            headers: {
              'xi-api-key': key,
              'content-type': 'application/json',
              accept: 'audio/mpeg, application/json',
              'user-agent': UA,
            },
            body: JSON.stringify({ text, language_code: 'zh', voice_settings: settings }),
            signal: AbortSignal.timeout(60000),
          },
        )
        if (!response.ok || response.body === null) {
          const detail = (await response.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ')
          const error = new Error(`breeze stream ${response.status} ${detail}`)
          error.status = response.status
          throw error
        }
        return response
      } catch (error) {
        lastError = error
        if ([401, 402, 422].includes(error?.status)) throw error
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)))
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * Yield one chunk's mp3 bytes as they arrive, chunk by chunk, so a caller can
 * forward them. The next chunk's request opens while the current one is still
 * streaming, so the engine works on it during playback instead of after it.
 * Cached chunks are yielded whole and cost nothing.
 */
async function* sayChunks(plan, voiceId, key, onError) {
  const keyOf = (chunk) => `${voiceId}\u0000${chunk.speed.toFixed(2)}\u0000${chunk.text}`
  // One chunk ahead: two takes in flight at most. The plan rejects bursts
  // beyond that, and openBreezeStream already backs off on a 429.
  const LOOKAHEAD = 2
  const opened = new Map()
  let openedUpTo = 0
  let produced = 0
  let lastError

  const prefetch = (index) => {
    while (openedUpTo < plan.length && openedUpTo <= index + LOOKAHEAD - 1) {
      const chunk = plan[openedUpTo]
      if (!chunkCache.has(keyOf(chunk))) {
        // Never reject here: a failed prefetch is retried when its turn comes,
        // so one bad lookahead cannot kill a reply that is already playing.
        opened.set(
          openedUpTo,
          openBreezeStream(chunk.text, voiceId, key, chunk.speed).then(
            (response) => ({ response }),
            (error) => ({ error }),
          ),
        )
      }
      openedUpTo += 1
    }
  }

  for (let index = 0; index < plan.length; index += 1) {
    const chunk = plan[index]
    prefetch(index)

    const hit = chunkCache.get(keyOf(chunk)) ?? diskGet('chunk', keyOf(chunk))
    if (hit !== undefined) {
      chunkCacheSet(keyOf(chunk), hit)
      yield hit
      continue
    }

    const pending = opened.get(index)
    opened.delete(index)
    const settled = pending === undefined ? undefined : await pending

    let response = settled?.response
    if (response === undefined) {
      try {
        response = await openBreezeStream(chunk.text, voiceId, key, chunk.speed)
      } catch (error) {
        // One failed take must not silence the rest of the reply, but it must
        // still be reported if nothing at all worked.
        lastError = error
        onError?.(error, chunk)
        continue
      }
    }

    const collected = []
    try {
      for await (const piece of response.body) {
        const buffer = Buffer.from(piece)
        collected.push(buffer)
        yield buffer
      }
    } catch (error) {
      // The body died mid-chunk: keep whatever already reached the player.
      lastError = error
      onError?.(error, chunk)
    }
    const whole = Buffer.concat(collected)
    if (whole.length >= 512) {
      chunkCacheSet(keyOf(chunk), whole)
      diskSet('chunk', keyOf(chunk), whole)
      produced += 1
    }
  }
  // Nothing worked: surface the real reason (402 credits, 401 key, …).
  if (produced === 0 && lastError !== undefined) throw lastError
}

/** Synthesize a keyless fallback preset; returns an mp3 Buffer. */
async function synthesizeBaidu(text, spd) {
  const speeds = SAFE_SPEEDS.has(spd) ? [spd, 5] : [5]
  let lastError
  for (const speed of speeds) {
    const url =
      'https://fanyi.baidu.com/gettts?lan=zh' +
      `&text=${encodeURIComponent(text)}` +
      `&spd=${encodeURIComponent(String(speed))}` +
      '&source=web'
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': UA, referer: 'https://fanyi.baidu.com/' },
      })
      const type = response.headers.get('content-type') ?? ''
      const body = Buffer.from(await response.arrayBuffer())
      if (!response.ok || !type.startsWith('audio/') || body.length < 1000) {
        const detail = body.toString('utf8').slice(0, 160).replace(/\s+/g, ' ')
        throw new Error(`tts upstream ${response.status} ${type} ${body.length}B ${detail}`)
      }
      return body
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function cacheSet(key, value) {
  cache.set(key, value)
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** Per-chunk audio cache: one entry per (voice, speed, sentence), so repeating
 *  a sentence — or re-playing the same reply — costs no new credits. */
const chunkCache = new Map()
const CHUNK_CACHE_LIMIT = 80

function chunkCacheSet(key, value) {
  chunkCache.set(key, value)
  while (chunkCache.size > CHUNK_CACHE_LIMIT) {
    const oldest = chunkCache.keys().next().value
    if (oldest === undefined) break
    chunkCache.delete(oldest)
  }
}

/** Tag a response with what the length budget did, so the client can say so. */
function withBudget(response, truncated, budgetChars) {
  const headers = new Headers(response.headers)
  headers.set('x-voice-truncated', truncated ? '1' : '0')
  headers.set('x-voice-budget-chars', String(budgetChars))
  return new Response(response.body, { status: response.status, headers })
}

/** One mp3 response, carrying the prosody plan it was built from. */
function audioResponse(audio, voice, plan, cacheState) {
  const headers = {
    'content-type': 'audio/mpeg',
    'content-length': String(audio.length),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'x-voice-cache': cacheState,
    'x-voice-engine': voice.engine,
    'x-voice-rate': String(voice.rate ?? 1),
    'x-voice-chars': String(audio.length),
  }
  if (plan.length > 0) {
    headers['x-voice-emotion'] = plan.map((chunk) => chunk.emotion).join(',')
    headers['x-voice-chunks'] = String(plan.length)
  }
  return new Response(audio, { headers })
}

/** Synthesize each planned chunk, then shape and join them; `undefined` when
 *  ffmpeg is unavailable so the caller falls back to one plain take.
 *  Chunks go one at a time: the plan allows only a small number of concurrent
 *  generations, and a rejected parallel burst would fail the whole reply. */
async function synthesizeWithProsody(plan, voiceId, key) {
  if ((await resolveFfmpeg()) === null) return undefined
  const audios = new Map()
  for (const chunk of plan) {
    const cacheKey = `${voiceId}\u0000${chunk.speed.toFixed(2)}\u0000${chunk.text}`
    let audio = chunkCache.get(cacheKey)
    if (audio === undefined) {
      audio = await synthesizeBreeze(chunk.text, voiceId, key, chunk.speed)
      chunkCacheSet(cacheKey, audio)
    }
    audios.set(chunk, audio)
  }
  const shaped = await shapeProsody(plan, (chunk) => audios.get(chunk))
  return shaped ?? undefined
}

export const inject = ['webServer', 'sessions']

export function apply(ctx) {
  /** Every voice this host can serve right now, best first. */
  const catalog = async () => {
    const key = breezeKey()
    const cloned = key === undefined ? [] : await breezeVoices(key)
    const fallback = BAIDU_PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.name,
      engine: 'baidu',
      rate: preset.rate,
    }))
    const voices = [...cloned, ...fallback]
    return {
      engine: cloned.length > 0 ? 'breeze' : 'baidu',
      hasKey: key !== undefined,
      defaultVoice: voices[0]?.id,
      maxChars: MAX_CHARS,
      voices,
    }
  }

  /**
   * Progressive take: forward each chunk's bytes the moment they arrive, so
   * the player starts on the first sentence instead of the last one. Prosody
   * shaping needs the whole file at once, so this path keeps the per-chunk
   * speed and skips the local pitch/pause pass.
   */
  async function streamSay(plan, voice, key, cacheKey) {
    const chunks = sayChunks(plan, voice.id, key, (error) => {
      ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
    })
    let first
    try {
      first = await chunks.next()
    } catch (error) {
      ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
      return errorResponse(error)
    }
    if (first.done || first.value === undefined) {
      return errorResponse(new Error('every segment failed'))
    }

    const collected = [first.value]
    let total = first.value.length
    const cacheState = plan.every((chunk) =>
      chunkCache.has(`${voice.id}\u0000${chunk.speed.toFixed(2)}\u0000${chunk.text}`),
    )
      ? 'hit'
      : 'miss'
    const body = new ReadableStream({
      async start(controller) {
        try {
          controller.enqueue(new Uint8Array(first.value))
          for await (const piece of chunks) {
            controller.enqueue(new Uint8Array(piece))
            // Only keep a bounded copy for the replay cache: a very long reply
            // must not pin its whole audio in memory.
            if (total <= CACHE_BYTES) collected.push(piece)
            total += piece.length
          }
          // Replaying the same reply should cost nothing next time.
          if (total >= 512 && total <= CACHE_BYTES) {
            const whole = Buffer.concat(collected)
            cacheSet(cacheKey, whole)
            diskSet('answer', cacheKey, whole)
          }
        } catch (error) {
          ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
          try {
            controller.error(error)
          } catch {
            // consumer already closed the stream
          }
          return
        }
        controller.close()
      },
    })
    return new Response(body, {
      headers: {
        'content-type': 'audio/mpeg',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
        'x-voice-stream': '1',
        'x-voice-cache': cacheState,
        'x-voice-engine': voice.engine,
        'x-voice-rate': String(voice.rate ?? 1),
        'x-voice-emotion': plan.map((chunk) => chunk.emotion).join(','),
        'x-voice-chunks': String(plan.length),
      },
    })
  }

  const sayResource = async (request) => {
    const url = new URL(request.url)
    const sessionId = url.searchParams.get('session') ?? ''
    const explicit = url.searchParams.get('text')
    const requested = url.searchParams.get('voice')

    const key = breezeKey()
    const fallbackPreset = BAIDU_PRESETS.find((item) => item.id === requested)
    let voice
    if (fallbackPreset !== undefined) {
      voice = { ...fallbackPreset, engine: 'baidu' }
    } else if (key !== undefined && knownClonedVoice(requested)) {
      // Known id: answering from what we already hold beats waiting on the
      // voice directory — that fetch is one more cloud round trip before any
      // audio can start, and it used to sit on the critical path.
      voice =
        catalogState.voices.find((item) => item.id === requested) ?? {
          id: requested,
          name: requested,
          engine: 'breeze',
          rate: 1,
        }
    } else {
      const cloned = key === undefined ? [] : await breezeVoices(key)
      voice =
        cloned.find((item) => item.id === requested) ??
        cloned[0] ??
        { ...BAIDU_PRESETS[0], engine: 'baidu' }
    }

    if (sessionId === '' && (explicit === null || explicit.trim() === '')) {
      return json({ error: 'missing session', code: 'no_session' }, 400)
    }

    const maxSeconds = url.searchParams.get('maxSeconds')
    const budget = budgetFor(maxSeconds === null ? DEFAULT_MAX_SECONDS : maxSeconds)
    const cleanedFull = cleanForSpeech(explicit ?? latestAssistantText(ctx, sessionId))
    const source = clip(cleanedFull, budget)
    if (source === '') return json({ error: 'no assistant reply yet', code: 'no_reply' }, 404)
    const truncated = source.length < cleanedFull.length

    const emotionOff = url.searchParams.get('emotion') === '0'
    const plan = voice.engine === 'breeze' && !emotionOff ? planSpeech(source) : []
    const planKey = plan.map((chunk) => chunk.emotion).join('+')

    const cacheKey = `${voice.id}\u0000${source}\u0000${planKey}`
    const cached = cache.get(cacheKey) ?? diskGet('answer', cacheKey)
    if (cached !== undefined) {
      cacheSet(cacheKey, cached)
      return withBudget(audioResponse(cached, voice, plan, 'hit'), truncated, budget)
    }

    // Fast path: stream the take chunk by chunk. `emotion=1` opts back into the
    // shaped (buffered) take; every other caller keeps the old behaviour.
    const wantsStream =
      url.searchParams.get('stream') === '1' &&
      voice.engine === 'breeze' &&
      key !== undefined &&
      plan.length > 0 &&
      url.searchParams.get('emotion') !== '1'
    if (wantsStream) {
      return withBudget(await streamSay(plan, voice, key, cacheKey), truncated, budget)
    }

    try {
      let audio
      // A single chunk still needs the shaping pass: pitch and pause are applied
      // there, and a short emotional line is usually exactly one chunk.
      if (plan.length > 0) {
        try {
          audio = await synthesizeWithProsody(plan, voice.id, key)
        } catch (error) {
          // Shaping is a nicety: a failed ffmpeg pass must not swallow the reply.
          // Fall through to one plain take so the user still hears it.
          ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
          audio = undefined
        }
      }
      if (audio === undefined) {
        audio =
          voice.engine === 'breeze'
            ? await synthesizeBreeze(source, voice.id, key)
            : await synthesizeBaidu(clip(source, BAIDU_MAX_CHARS), voice.spd)
      }
      cacheSet(cacheKey, audio)
      diskSet('answer', cacheKey, audio)
      return withBudget(audioResponse(audio, voice, plan, 'miss'), truncated, budget)
    } catch (error) {
      ctx.logger?.warn?.(error instanceof Error ? error : new Error(String(error)))
      return errorResponse(error)
    }
  }

  ctx.effect(() => {
    const disposeVoices = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/voices`,
      resource: async () => json(await catalog()),
    })
    const disposeVersion = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/version`,
      resource: () => json({ name: 'dsh-emotion-voice', version: VERSION }),
    })
    const disposeSay = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/say`,
      resource: sayResource,
    })
    const disposeHealth = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/health`,
      resource: async () => json({ ok: true, version: VERSION, ...(await catalog()) }),
    })
    const disposeText = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/text`,
      resource: (request) => {
        const url = new URL(request.url)
        const sessionId = url.searchParams.get('session') ?? ''
        const explicit = url.searchParams.get('text')
        const maxSeconds = url.searchParams.get('maxSeconds')
        const budget = budgetFor(maxSeconds === null ? DEFAULT_MAX_SECONDS : maxSeconds)
        const raw = explicit ?? latestAssistantText(ctx, sessionId)
        const cleanedFull = cleanForSpeech(raw)
        const cleaned = clip(cleanedFull, budget)
        return json({
          found: raw !== undefined,
          rawChars: raw?.length ?? 0,
          totalChars: cleanedFull.length,
          sentChars: cleaned.length,
          truncated: cleaned.length < cleanedFull.length,
          budgetChars: budget,
          text: cleaned,
        })
      },
    })
    const disposePlan = ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/plan`,
      resource: (request) => {
        const url = new URL(request.url)
        const sessionId = url.searchParams.get('session') ?? ''
        const explicit = url.searchParams.get('text')
        const maxSeconds = url.searchParams.get('maxSeconds')
        const budget = budgetFor(maxSeconds === null ? DEFAULT_MAX_SECONDS : maxSeconds)
        const raw = explicit ?? latestAssistantText(ctx, sessionId)
        const cleaned = clip(cleanForSpeech(raw), budget)
        return json({ text: cleaned, budgetChars: budget, chunks: planSpeech(cleaned) })
      },
    })
    return () => {
      disposeVersion()
      disposeVoices()
      disposeSay()
      disposeHealth()
      disposeText()
      disposePlan()
      cache.clear()
      chunkCache.clear()
    }
  })
}
