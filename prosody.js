/**
 * Prosody: turn one written reply into a spoken take with sentence-level
 * emotion — split, classify, synthesize each chunk, then shape the audio.
 *
 * Measured facts behind these choices (see the probe notes):
 *   - the Breeze endpoint accepts `voice_settings.style`/`stability` but its
 *     output does not move measurably; only `speed` changes the audio;
 *   - a local ffmpeg pitch shift (asetrate + atempo) moves F0 by the requested
 *     semitones while keeping the duration, so pitch and pace are controllable.
 * Hence: speed per chunk at synthesis time, pitch + pause + loudness after it.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Emotion presets. `speed` feeds the TTS request; `pitch`/`pause` shape audio. */
export const EMOTIONS = {
  neutral: { speed: 1.0, pitch: 0, pause: 200 },
  happy: { speed: 1.08, pitch: 1.2, pause: 130 },
  excited: { speed: 1.15, pitch: 2.2, pause: 100 },
  curious: { speed: 0.98, pitch: 0.8, pause: 150 },
  serious: { speed: 0.94, pitch: -0.6, pause: 250 },
  low: { speed: 0.86, pitch: -1.4, pause: 340 },
  coy: { speed: 1.02, pitch: 2.6, pause: 260 },
  shy: { speed: 0.98, pitch: 1.8, pause: 300 },
  soft: { speed: 0.92, pitch: -0.4, pause: 300 },
  angry: { speed: 1.08, pitch: 1.6, pause: 100 },
}

/** Bracketed stage directions are directions, not words: they set the emotion
 *  and are never spoken. */
const DIRECTIONS = [
  { re: /撒娇|娇嗔|糯|软糯|甜/, emotion: 'coy' },
  { re: /害羞|羞|脸红|不好意思/, emotion: 'shy' },
  { re: /小声|轻声|悄悄|温柔|低语/, emotion: 'soft' },
  { re: /生气|愤怒|凶|不耐烦|哼/, emotion: 'angry' },
  { re: /开心|高兴|欢快|笑|雀跃/, emotion: 'happy' },
  { re: /难过|伤心|哭|低落|委屈/, emotion: 'low' },
  { re: /激动|兴奋|惊喜|尖叫/, emotion: 'excited' },
  { re: /疑惑|好奇|疑问/, emotion: 'curious' },
  { re: /严肃|认真|郑重/, emotion: 'serious' },
]

/** Pull bracketed directions out of the text; the first one wins. */
export function extractDirection(text) {
  let forced
  const stripped = String(text).replace(/[（(【\[][^）)】\]]{1,16}[）)】\]]/g, (whole, index, source) => {
    if (forced === undefined) {
      const inner = whole.slice(1, -1)
      const hit = DIRECTIONS.find((item) => item.re.test(inner))
      if (hit !== undefined) forced = hit.emotion
      // A direction that matches nothing is still not spoken text.
      if (!/[，。！？、,.!?]/.test(inner)) return ''
    }
    return whole
  })
  return { text: stripped, forced }
}

const SPEED_MIN = 0.7
const SPEED_MAX = 1.2
/** Longest single take: keeps the first audio early and each request small. */
const MAX_CHUNK_CHARS = 120
const MAX_CHUNKS = 30
const SAMPLE_RATE = 24000

const FFMPEG_CANDIDATES = [process.env.FFMPEG_PATH, 'ffmpeg']

let ffmpegState = { value: undefined }

/** Run one child process; rejects with the tail of stderr on a non-zero exit. */
function run(command, args, timeoutMs = 40000) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${command} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 8000) stderr = stderr.slice(-4000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(-600)}`))
    })
  })
}

/** Resolve a usable ffmpeg exactly once; `null` means the shaping pass is off. */
export async function resolveFfmpeg() {
  if (ffmpegState.value !== undefined) return ffmpegState.value
  for (const candidate of FFMPEG_CANDIDATES) {
    if (typeof candidate !== 'string' || candidate === '') continue
    try {
      await run(candidate, ['-version'], 8000)
      ffmpegState.value = candidate
      return candidate
    } catch {
      // try the next candidate
    }
  }
  ffmpegState.value = null
  return null
}

const EXCITED = /(太好了|太棒|终于|超级|哈哈+|嘿嘿|牛|爽|绝了|激动)/i
const HAPPY = /(开心|高兴|喜欢|谢谢|没问题|好的|可以|不错|顺利|搞定|成了|👍|😊|😄)/i
const LOW = /(抱歉|对不起|遗憾|可惜|难过|失败|出错|挂了|崩|不太行|唉|呜|😔|😞|失败)/i
const SERIOUS = /(注意|必须|风险|危险|建议|警告|重要|务必|小心|确认|影响)/i

/** Classify one sentence by punctuation and wording. */
export function emotionOf(sentence) {
  const text = sentence.trim()
  if (text === '') return 'neutral'
  const exclaim = /[！!]/.test(text)
  const question = /[？?]/.test(text)
  if (question) return 'curious'
  if (EXCITED.test(text) && exclaim) return 'excited'
  if (HAPPY.test(text) && exclaim) return 'happy'
  if (LOW.test(text)) return 'low'
  if (SERIOUS.test(text)) return 'serious'
  if (exclaim) return 'happy'
  return 'neutral'
}

/** Split one over-long sentence at clause punctuation, then hard-cut.
 *  Long replies used to be truncated outright; cutting them into takes keeps
 *  the whole text (and keeps every single request small). */
export function splitLong(text) {
  const source = String(text)
  if ([...source].length <= MAX_CHUNK_CHARS) return [source]

  const pieces = []
  let current = ''
  for (const ch of source) {
    current += ch
    if ([...current].length >= MAX_CHUNK_CHARS && /[，、；,;：:]/.test(ch)) {
      pieces.push(current)
      current = ''
    }
  }
  if (current !== '') pieces.push(current)

  const out = []
  for (const piece of pieces) {
    const chars = [...piece]
    if (chars.length <= MAX_CHUNK_CHARS) {
      out.push(piece)
      continue
    }
    // No clause punctuation at all: cut on the cap so it still speaks.
    for (let i = 0; i < chars.length; i += MAX_CHUNK_CHARS) {
      out.push(chars.slice(i, i + MAX_CHUNK_CHARS).join(''))
    }
  }
  return out
}

/** Split into sentence-sized chunks small enough to keep their own prosody. */
export function planSpeech(rawText) {
  const directed = extractDirection(rawText)
  const sentences = String(directed.text)
    .split(/(?<=[。！？!?；;…\n])/)
    .map((part) => part.trim())
    .filter((part) => part !== '')

  const merged = []
  for (const sentence of sentences) {
    const last = merged[merged.length - 1]
    // Very short closers ("好的。") ride with their predecessor.
    if (last !== undefined && [...sentence].length < 5 && [...last.text].length < MAX_CHUNK_CHARS) {
      last.text += sentence
      continue
    }
    // One sentence can still be far too long for a single take: cut it at
    // clause punctuation so a paragraph without full stops stays speakable.
    const emotion = directed.forced ?? emotionOf(sentence)
    for (const piece of splitLong(sentence)) {
      merged.push({ text: piece, emotion })
    }
  }
  if (merged.length === 0) return []

  // Adjacent chunks with the same emotion become one request, up to the cap.
  const chunks = []
  for (const item of merged) {
    const last = chunks[chunks.length - 1]
    if (
      last !== undefined &&
      last.emotion === item.emotion &&
      [...last.text].length + [...item.text].length <= MAX_CHUNK_CHARS
    ) {
      last.text += item.text
      continue
    }
    chunks.push({ ...item })
  }

  // Credits are per request: fold the quietest neighbouring pairs until it fits.
  while (chunks.length > MAX_CHUNKS) {
    let index = 1
    let best = Number.POSITIVE_INFINITY
    for (let i = 1; i < chunks.length; i += 1) {
      const score = [...chunks[i - 1].text].length + [...chunks[i].text].length
      if (score < best) {
        best = score
        index = i
      }
    }
    chunks[index - 1].text += chunks[index].text
    chunks.splice(index, 1)
  }

  return chunks.map((chunk) => {
    const preset = EMOTIONS[chunk.emotion] ?? EMOTIONS.neutral
    return {
      ...chunk,
      speed: Math.min(SPEED_MAX, Math.max(SPEED_MIN, preset.speed)),
      pitch: preset.pitch,
      pause: preset.pause,
    }
  })
}

const SHAPE_CONCURRENCY = 4

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Shape already-synthesized chunks into one mp3: per chunk a pitch shift plus
 * loudness normalization, then concatenation with per-chunk pauses.
 * Returns `null` when ffmpeg is unavailable, so the caller can fall back.
 */
export async function shapeProsody(chunks, audioOf) {
  const ffmpeg = await resolveFfmpeg()
  if (ffmpeg === null) return null

  const dir = mkdtempSync(join(tmpdir(), 'dsh-voice-'))
  try {
    // Chunks are independent files, so they shape in parallel: this used to be
    // a serial ffmpeg pass per chunk, which doubled the wait on longer replies.
    const shapedParts = await mapLimit(chunks, SHAPE_CONCURRENCY, async (chunk, index) => {
      const source = audioOf(chunk)
      if (source === undefined) return undefined
      const input = join(dir, `in-${index}.mp3`)
      const output = join(dir, `out-${index}.wav`)
      writeFileSync(input, source)

      // Normalize the rate first so the shift is source-rate independent.
      const factor = 2 ** (chunk.pitch / 12)
      const tempo = Math.round((1 / factor) * 1e6) / 1e6
      const pause = chunk.pause / 1000
      // Trim the take's own head/tail silence first, then add exactly `pause`,
      // so the gap between chunks is ours rather than the engine's.
      const filter =
        'silenceremove=start_periods=1:start_duration=0.02:start_threshold=-45dB,' +
        'silenceremove=stop_periods=-1:stop_duration=0.02:stop_threshold=-45dB,' +
        `aresample=${SAMPLE_RATE},` +
        `asetrate=${Math.round(SAMPLE_RATE * factor)},` +
        `aresample=${SAMPLE_RATE},atempo=${tempo},` +
        'loudnorm=I=-16:TP=-1.5:LRA=11,' +
        `aresample=${SAMPLE_RATE},apad=pad_dur=${pause}`

      await run(ffmpeg, [
        '-y', '-v', 'error',
        '-i', input,
        '-af', filter,
        '-ar', String(SAMPLE_RATE), '-ac', '1',
        output,
      ])
      return output
    })
    const parts = shapedParts.filter((part) => part !== undefined)
    if (parts.length === 0) return null

    const listFile = join(dir, 'list.txt')
    writeFileSync(listFile, parts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join('\n'), 'utf8')
    const merged = join(dir, 'merged.mp3')
    await run(ffmpeg, [
      '-y', '-v', 'error',
      '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c:a', 'libmp3lame', '-b:a', '64k', '-ar', String(SAMPLE_RATE), '-ac', '1',
      merged,
    ])

    const { readFileSync } = await import('node:fs')
    return readFileSync(merged)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // a leftover temp dir is harmless
    }
  }
}
