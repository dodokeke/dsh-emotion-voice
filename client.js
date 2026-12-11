/**
 * Client half of the voice bundle.
 *
 *   settings.section      "语音音色" — the dedicated preferences page that owns
 *                         the voice choice (cloned Breeze voices, plus keyless
 *                         fallback presets) and a preview button.
 *   settings.section.icon nav glyph keyed by the same section id.
 *   conversation.composer.dock
 *                         a compact "read last reply" action that uses the saved
 *                         voice; the timbre itself lives in settings now.
 *
 * The chosen voice persists in localStorage and is shared through a tiny store,
 * so the settings page and the composer action stay in sync without reloading.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const ZH = {
      title: '语音音色',
      intro: '选择朗读助手回复时使用的声音。复刻音色由 Breeze 提供，按字数消耗额度。',
      current: '当前音色',
      voice: '默认音色',
      preview: '试听',
      previewing: '合成中…',
      stop: '停止',
      customLabel: '朗读任意文本',
      customPlaceholder: '粘贴或输入一句话，用当前音色读出来。句末的“！”和“？”会改变语气。',
      customSpeak: '朗读',
      customHint: '句号、感叹号、问号会被识别成不同的情绪',
      reset: '恢复默认',
      loading: '读取音色目录…',
      engineCloned: '复刻音色',
      engineFallback: '备用音色',
      noKey: '没有检测到 Breeze 密钥，当前只能使用备用音色。',
      read: '朗读',
      readBusy: '合成中',
      readStop: '停止',
      noReply: '还没有可朗读的回复',
      readHint: '朗读上一条回复',
      noSession: '先发一条消息再朗读',
      failed: '朗读失败',
      copied: '已保存',
      changelog: '更新记录',
      interrupted: '朗读中途中断：多半是语音额度不足，或网络断了',
      lengthLabel: '朗读长度',
      lengthAll: '全文',
      lengthHint: '超过这个长度只读开头，避免一次合成等太久。',
    }
    const EN = {
      title: 'Voice',
      intro: 'Choose the voice used when reading assistant replies aloud. Cloned voices are served by Breeze and consume credits by length.',
      current: 'Current voice',
      voice: 'Default voice',
      preview: 'Preview',
      previewing: 'Synthesizing…',
      stop: 'Stop',
      customLabel: 'Read custom text',
      customPlaceholder: 'Paste a sentence to hear it in the current voice. Punctuation changes the delivery.',
      customSpeak: 'Read it',
      customHint: 'Full stops, exclamation and question marks drive the emotion',
      reset: 'Reset to default',
      loading: 'Loading voice catalog…',
      engineCloned: 'Cloned',
      engineFallback: 'Fallback',
      noKey: 'No Breeze key found; only fallback presets are available.',
      read: 'Read',
      readBusy: 'Synthesizing',
      readStop: 'Stop',
      noReply: 'No reply to read yet',
      readHint: 'Read the last reply aloud',
      noSession: 'Send a message first',
      failed: 'Playback failed',
      copied: 'Saved',
      changelog: 'Changelog',
      interrupted: 'Playback stopped early: usually out of TTS credits or a dropped connection',
      lengthLabel: 'Clip length',
      lengthAll: 'Full text',
      lengthHint: 'Longer replies are read from the start only, so one take never runs too long.',
    }

    let dict = ZH
    /** 词典交给 locale 服务托管：跟随界面语言，找不到就退回中文。 */
    let translate = (key) => dict[key] ?? key
    const localeListeners = new Set()
    const t = (key) => translate(key)
    /** 切换语言时让已经挂载的组件重渲染一次。 */
    const useLocaleTick = () => {
      const [, bump] = useState(0)
      useEffect(() => {
        const fn = () => bump((n) => n + 1)
        localeListeners.add(fn)
        return () => {
          localeListeners.delete(fn)
        }
      }, [])
    }

    const PREF_KEY = 'dsh-voice.voice'
    const CHANGELOG_URL = 'https://github.com/dodokeke/dsh-emotion-voice/blob/main/CHANGELOG.md'

    /** 版本号只有一个来源（package.json），客户端向宿主读，避免两处手改不同步。 */
    let versionPromise = null
    const loadVersion = () => {
      if (versionPromise === null) {
        versionPromise = fetch('/dsh-voice/version')
          .then((response) => (response.ok ? response.json() : null))
          .then((data) => (typeof data?.version === 'string' ? data.version : ''))
          .catch(() => {
            versionPromise = null
            return ''
          })
      }
      return versionPromise
    }
    const PREVIEW_TEXT = '你好，这是当前音色的试听效果，用来听听它的音质和语气。'

    let savedVoice = null
    const listeners = new Set()

    const readPref = () => {
      if (savedVoice === null) {
        try {
          savedVoice = localStorage.getItem(PREF_KEY) ?? ''
        } catch {
          savedVoice = ''
        }
      }
      return savedVoice
    }
    const writePref = (next) => {
      savedVoice = next
      try {
        localStorage.setItem(PREF_KEY, next)
      } catch {
        // storage may be unavailable; the in-memory value still applies
      }
      for (const listener of listeners) listener()
    }
    const useSavedVoice = () => {
      const [value, setValue] = useState(readPref)
      useEffect(() => {
        const listener = () => setValue(readPref())
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      return value
    }

    /** 情感润色开关：默认关。关掉时走流式，音频一两秒就开始播；勾上才做整体润色。 */
    const EMOTION_KEY = 'dsh-voice.emotion'
    const readEmotion = () => {
      try {
        return localStorage.getItem(EMOTION_KEY) === '1'
      } catch {
        return false
      }
    }
    const writeEmotion = (value) => {
      try {
        localStorage.setItem(EMOTION_KEY, value ? '1' : '0')
      } catch {
        // storage may be unavailable; the switch still applies this session
      }
    }
    /** 播放参数：默认流式；勾选情感润色才走整段润色（较慢）。 */
    const modeQuery = (emotion) => (emotion ? '&emotion=1' : '&stream=1')

    /** 朗读长度：按「音频秒数」限制，0 表示全文。默认 30 秒。 */
    const LENGTH_KEY = 'dsh-voice.maxSeconds'
    const LENGTH_OPTIONS = [5, 15, 30, 0]
    const DEFAULT_LENGTH = 30
    const readLength = () => {
      try {
        const raw = localStorage.getItem(LENGTH_KEY)
        if (raw === null) return DEFAULT_LENGTH
        const value = Number(raw)
        return LENGTH_OPTIONS.includes(value) ? value : DEFAULT_LENGTH
      } catch {
        return DEFAULT_LENGTH
      }
    }
    const writeLength = (value) => {
      try {
        localStorage.setItem(LENGTH_KEY, String(value))
      } catch {
        // storage may be unavailable; the choice still applies this session
      }
    }
    /** 选「全文」时显式传 0；省略参数会被服务端当成默认 30 秒。 */
    const lengthQuery = (seconds) => `&maxSeconds=${seconds}`
    const lengthLabel = (seconds) => (seconds === 0 ? t('lengthAll') : `${seconds} 秒`)

    let catalogPromise = null
    const loadCatalog = () => {
      if (catalogPromise === null) {
        catalogPromise = fetch('/dsh-voice/voices')
          .then((response) => (response.ok ? response.json() : null))
          .catch(() => {
            catalogPromise = null
            return null
          })
      }
      return catalogPromise
    }

    /** Resolve the effective voice id for a catalog and a saved preference. */
    const resolveVoice = (catalog, saved) => {
      const voices = catalog?.voices ?? []
      if (saved !== '' && voices.some((item) => item.id === saved)) return saved
      return String(catalog?.defaultVoice ?? voices[0]?.id ?? '')
    }

    const surfaces = {
      card: {
        display: 'grid',
        gap: 14,
        padding: 18,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
      },
      heading: { margin: 0, fontSize: 15, fontWeight: 600 },
      intro: { margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary)' },
      field: { display: 'grid', gap: 6 },
      fieldLabel: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      select: {
        font: 'inherit',
        fontSize: 13,
        padding: '6px 8px',
        borderRadius: 8,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l2)',
        maxWidth: 320,
      },
      actions: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      button: {
        font: 'inherit',
        fontSize: 13,
        padding: '6px 14px',
        borderRadius: 999,
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l2)',
      },
      primaryButton: {
        font: 'inherit',
        fontSize: 13,
        padding: '6px 14px',
        borderRadius: 999,
        cursor: 'pointer',
        color: 'var(--dsw-alias-bg-base)',
        background: 'var(--dsw-alias-brand-primary)',
        border: '1px solid var(--dsw-alias-brand-primary)',
      },
      meta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 10px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
    }

    function SpeakerIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', {
          d: 'M4 10h3l4-3.5v11L7 14H4z',
          fill: 'currentColor',
          opacity: props.active === false ? 0.55 : 1,
        }),
        h('path', {
          d: 'M14.5 9a4 4 0 0 1 0 6',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M17.5 6.5a7.5 7.5 0 0 1 0 11',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          opacity: 0.6,
        }),
      )
    }

    /** Play one audio URL with the preset's playback rate; resolves on settle. */
    function usePlayer() {
      const audioRef = useRef(null)
      const urlRef = useRef(null)
      const [playing, setPlaying] = useState(false)
      const [interrupted, setInterrupted] = useState(false)

      const stop = () => {
        const audio = audioRef.current
        if (audio !== null) {
          audio.onended = null
          audio.onerror = null
          audio.pause()
        }
        audioRef.current = null
        if (urlRef.current !== null) {
          URL.revokeObjectURL(urlRef.current)
          urlRef.current = null
        }
        setPlaying(false)
      }

      /**
       * 直接喂 URL 给 <audio>，浏览器边下边播：以前是 fetch 完整个 mp3 再播，
       * 必须等全部合成结束，这正是“每次朗读都要等很久”的主因。
       */
      const playUrl = (url, rate) =>
        new Promise((resolve, reject) => {
          setInterrupted(false)
          stop()
          const audio = new Audio(url)
          audioRef.current = audio
          audio.preload = 'auto'
          audio.playbackRate = typeof rate === 'number' ? rate : 1
          if (audio.playbackRate !== 1) {
            audio.preservesPitch = false
            audio.mozPreservesPitch = false
            audio.webkitPreservesPitch = false
          }
          let settled = false
          let started = false
          const fail = async () => {
            if (settled) return
            settled = true
            let detail = ''
            let status = 0
            try {
              const response = await fetch(url)
              status = response.status
              if (!response.ok) {
                try {
                  detail = (await response.json())?.error ?? ''
                } catch {
                  detail = ''
                }
              }
            } catch {
              // offline or aborted: report the generic message
            }
            const error = new Error(detail === '' ? t('failed') : detail)
            if (status !== 0) error.status = status
            stop()
            reject(error)
          }
          audio.onended = () => stop()
          audio.onerror = () => {
            if (settled && started) {
              // Already sounding then stopped: the stream failed mid-way
              // (credits ran out or the connection dropped). Say so instead of
              // going silent.
              setInterrupted(true)
              stop()
              return
            }
            void fail()
          }
          audio
            .play()
            .then(() => {
              if (settled) return
              settled = true
              started = true
              setPlaying(true)
              resolve()
            })
            .catch(() => {
              void fail()
            })
        })

      useEffect(() => () => stop(), [])
      return { playUrl, stop, playing, interrupted }
    }

    function VoiceSettings() {
      useLocaleTick()
      const [catalog, setCatalog] = useState(null)
      const [status, setStatus] = useState('idle')
      const [notice, setNotice] = useState('')
      const [customText, setCustomText] = useState('')
      const saved = useSavedVoice()
      const player = usePlayer()
      // 流中途断掉时把原因说出来，别让用户以为卡住了
      useEffect(() => {
        if (!player.interrupted) return
        setNotice(t('interrupted'))
        setStatus('idle')
      }, [player.interrupted])
      const [emotion, setEmotion] = useState(readEmotion)
      const [length, setLength] = useState(readLength)
      const [version, setVersion] = useState('')

      useEffect(() => {
        let alive = true
        loadCatalog().then((data) => {
          if (alive) setCatalog(data)
        })
        loadVersion().then((value) => {
          if (alive) setVersion(value)
        })
        return () => {
          alive = false
        }
      }, [])

      const voices = catalog?.voices ?? []
      const current = resolveVoice(catalog, saved)
      const preset = voices.find((item) => item.id === current)

      const preview = async () => {
        if (status !== 'idle') {
          player.stop()
          setStatus('idle')
          return
        }
        setNotice('')
        setStatus('loading')
        try {
          const url =
            `/dsh-voice/say?text=${encodeURIComponent(PREVIEW_TEXT)}` +
            (current === '' ? '' : `&voice=${encodeURIComponent(current)}`) +
            modeQuery(emotion) +
            lengthQuery(length)
          await player.playUrl(url, preset?.rate)
          setStatus('playing')
        } catch (error) {
          setStatus('idle')
          setNotice(String(error?.message ?? error) || t('failed'))
        }
      }

      const speakCustom = async () => {
        if (status !== 'idle') {
          player.stop()
          setStatus('idle')
          return
        }
        const value = customText.trim()
        if (value === '') return
        setNotice('')
        setStatus('loading')
        try {
          const url =
            `/dsh-voice/say?text=${encodeURIComponent(value)}` +
            (current === '' ? '' : `&voice=${encodeURIComponent(current)}`) +
            modeQuery(emotion)
          await player.playUrl(url, preset?.rate)
          setStatus('playing')
        } catch (error) {
          setStatus('idle')
          setNotice(String(error?.message ?? error) || t('failed'))
        }
      }

      useEffect(() => {
        if (status === 'playing' && !player.playing) setStatus('idle')
      }, [player.playing, status])

      const engineLabel =
        preset?.engine === 'breeze' ? t('engineCloned') : t('engineFallback')
      const busy = status !== 'idle'

      return h(
        'div',
        { style: surfaces.card },
        h(
          'div',
          { style: { display: 'grid', gap: 6 } },
          h('h3', { style: surfaces.heading }, t('title')),
          h('p', { style: surfaces.intro }, t('intro')),
        ),
        h(
          'div',
          { style: surfaces.field },
          h('label', { style: surfaces.fieldLabel, htmlFor: 'dsh-voice-select' }, t('voice')),
          h(
            'select',
            {
              id: 'dsh-voice-select',
              value: current,
              disabled: voices.length === 0,
              onChange: (event) => {
                writePref(event.target.value)
                if (busy) {
                  player.stop()
                  setStatus('idle')
                }
              },
              style: surfaces.select,
            },
            voices.length === 0
              ? h('option', { value: '' }, t('loading'))
              : voices.map((item) =>
                  h('option', { key: item.id, value: item.id }, String(item.name ?? item.id)),
                ),
          ),
          h(
            'label',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                color: 'var(--dsw-alias-label-secondary)',
                cursor: 'pointer',
              },
            },
            h('input', {
              type: 'checkbox',
              checked: emotion,
              onChange: (event) => {
                const next = event.target.checked
                setEmotion(next)
                writeEmotion(next)
                if (busy) {
                  player.stop()
                  setStatus('idle')
                }
              },
            }),
            '情感润色（整段润色后再播，更慢）',
          ),
          h(
            'div',
            { style: surfaces.field },
            h('label', { style: surfaces.fieldLabel, htmlFor: 'dsh-voice-length' }, t('lengthLabel')),
            h(
              'select',
              {
                id: 'dsh-voice-length',
                value: String(length),
                onChange: (event) => {
                  const next = Number(event.target.value)
                  setLength(next)
                  writeLength(next)
                  if (busy) {
                    player.stop()
                    setStatus('idle')
                  }
                },
                style: surfaces.select,
              },
              LENGTH_OPTIONS.map((option) =>
                h('option', { key: option, value: String(option) }, lengthLabel(option)),
              ),
            ),
            h('div', { style: surfaces.meta }, t('lengthHint')),
          ),
          preset?.description
            ? h('div', { style: surfaces.meta }, String(preset.description))
            : null,
          h(
            'div',
            { style: surfaces.meta },
            `${t('current')}: ${preset ? String(preset.name ?? preset.id) : '-'} · ${engineLabel}`,
          ),
        ),
        h(
          'div',
          { style: surfaces.actions },
          h(
            'button',
            { type: 'button', onClick: preview, style: busy ? surfaces.button : surfaces.primaryButton },
            status === 'loading' ? t('previewing') : status === 'playing' ? t('stop') : t('preview'),
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                writePref('')
                setStatus('idle')
                player.stop()
              },
              style: surfaces.button,
            },
            t('reset'),
          ),
        ),
        h(
          'div',
          { style: { display: 'grid', gap: 8, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
          h('div', { style: surfaces.fieldLabel }, t('customLabel')),
          h('textarea', {
            value: customText,
            onChange: (event) => setCustomText(event.target.value),
            rows: 3,
            placeholder: t('customPlaceholder'),
            style: {
              font: 'inherit',
              fontSize: 13,
              lineHeight: 1.5,
              padding: '8px 10px',
              borderRadius: 8,
              resize: 'vertical',
              color: 'var(--dsw-alias-label-primary)',
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l2)',
            },
          }),
          h(
            'div',
            { style: surfaces.actions },
            h(
              'button',
              {
                type: 'button',
                onClick: speakCustom,
                disabled: customText.trim() === '',
                style: customText.trim() === '' ? surfaces.button : surfaces.primaryButton,
              },
              busy ? t('stop') : t('customSpeak'),
            ),
            h('span', { style: surfaces.meta }, t('customHint')),
          ),
        ),
        h(
          'div',
          { style: { ...surfaces.meta, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
          h(
            'a',
            {
              href: CHANGELOG_URL,
              target: '_blank',
              rel: 'noreferrer',
              style: { color: 'inherit', textDecoration: 'none' },
              title: t('changelog'),
            },
            `dsh-emotion-voice${version === '' ? '' : ` v${version}`} · ${t('changelog')}`,
          ),
        ),
        catalog !== null && catalog.hasKey === false ? h('div', { style: surfaces.meta }, t('noKey')) : null,
        notice !== '' ? h('div', { style: surfaces.error }, notice) : null,
      )
    }

    function VoiceDock(props) {
      useLocaleTick()
      const sessionId = props.sessionId
      const [catalog, setCatalog] = useState(null)
      const [status, setStatus] = useState('idle')
      const [notice, setNotice] = useState('')
      const saved = useSavedVoice()
      const player = usePlayer()

      useEffect(() => {
        let alive = true
        loadCatalog().then((data) => {
          if (alive) setCatalog(data)
        })
        return () => {
          alive = false
        }
      }, [])

      const voices = catalog?.voices ?? []
      const current = resolveVoice(catalog, saved)
      const preset = voices.find((item) => item.id === current)
      const busy = status !== 'idle'

      const read = async () => {
        if (busy) {
          player.stop()
          setStatus('idle')
          return
        }
        if (typeof sessionId !== 'string' || sessionId === '') {
          setNotice(t('noSession'))
          return
        }
        setNotice('')
        setStatus('loading')
        try {
          const url =
            `/dsh-voice/say?session=${encodeURIComponent(sessionId)}` +
            (current === '' ? '' : `&voice=${encodeURIComponent(current)}`) +
            modeQuery(readEmotion()) +
            lengthQuery(readLength())
          await player.playUrl(url, preset?.rate)
          setStatus('playing')
        } catch (error) {
          setStatus('idle')
          if (error?.status === 404) {
            setNotice(t('noReply'))
            return
          }
          setNotice(String(error?.message ?? error) || t('failed'))
        }
      }

      useEffect(() => {
        if (status === 'playing' && !player.playing) setStatus('idle')
      }, [player.playing, status])

      const label =
        status === 'loading' ? t('readBusy') : status === 'playing' ? t('readStop') : t('read')
      const voiceName = preset ? String(preset.name ?? preset.id) : '-'
      const hint =
        notice !== ''
          ? notice
          : `${t('readHint')} · ${voiceName} · ${lengthLabel(readLength())}`
      const state = status === 'loading' ? 'loading' : status === 'playing' ? 'playing' : 'idle'
      const hasSession = typeof sessionId === 'string' && sessionId !== ''
      // 合成中 / 播放中把喇叭换成跳动的三根柱子，一眼看出状态
      const glyph =
        state === 'playing' || state === 'loading'
          ? h('span', { className: 'dsv-bars' }, h('i'), h('i'), h('i'))
          : h(SpeakerIcon, { size: 13, active: false })

      return h(
        'button',
        {
          type: 'button',
          onClick: read,
          className: 'dsv-btn',
          'data-state': state,
          'data-dim': hasSession ? '0' : '1',
          title: hint,
          'aria-label': label,
        },
        glyph,
        h('span', null, label),
      )
    }

    /** 朗读按钮的样式：一次注入，用 data-state 驱动各种状态。 */
    const STYLE_ID = 'dsh-voice-style'
    const STYLE_TEXT = `
.dsv-btn {
  display: inline-flex; align-items: center; gap: 6px;
  height: 24px; padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; line-height: 1;
  cursor: pointer;
  transition: background .16s ease, color .16s ease, border-color .16s ease,
              box-shadow .16s ease, transform .12s ease;
}
.dsv-btn:hover {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-brand-primary);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent);
}
.dsv-btn:active { transform: translateY(1px); }
.dsv-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsv-btn[data-dim='1'] { opacity: .55; }
.dsv-btn[data-dim='1']:hover { opacity: .8; }
.dsv-btn[data-state='playing'] {
  color: var(--dsw-alias-brand-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);
}
.dsv-bars { display: inline-flex; align-items: center; gap: 2.5px; height: 13px; }
.dsv-bars i { display: block; width: 3px; height: 40%; border-radius: 1.5px; background: currentColor; }
.dsv-btn[data-state='loading'] .dsv-bars i { animation: dsv-breathe 1.15s ease-in-out infinite; }
.dsv-btn[data-state='playing'] .dsv-bars i { animation: dsv-eq .85s ease-in-out infinite; }
.dsv-btn[data-state='playing'] .dsv-bars i:nth-child(2) { animation-delay: .14s; }
.dsv-btn[data-state='playing'] .dsv-bars i:nth-child(3) { animation-delay: .28s; }
@keyframes dsv-eq { 0%, 100% { height: 30%; } 50% { height: 100%; } }
@keyframes dsv-breathe { 0%, 100% { height: 25%; opacity: .55; } 50% { height: 70%; opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .dsv-btn[data-state='playing'] .dsv-bars i,
  .dsv-btn[data-state='loading'] .dsv-bars i { animation: none; height: 60%; }
}
`
    const ensureStyle = () => {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
      const tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = STYLE_TEXT
      document.head.appendChild(tag)
    }

    const SECTION_ID = 'voice'

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 中英两套文案都登记，但界面文字固定取中文：这台机器的界面语言被判定成
        // en-US，跟着走就整页英文（"Voice" / "Read last reply"），这里不跟随。
        try {
          ctx.locale.register('dsh-voice', { 'zh-CN': ZH, 'en-US': EN })
          // 跟随界面语言：中文出中文，英文出英文（bind 在调用时读当前语言）。
          translate = ctx.locale.bind('dsh-voice')
          ctx.locale.subscribe(() => {
            for (const fn of localeListeners) fn()
          })
        } catch {
          // 没有 locale 服务时退回中文，功能不受影响
          translate = (key) => dict[key] ?? key
        }
        ensureStyle()

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: SECTION_ID, order: 26.5, label: () => t('title') },
            VoiceSettings,
          ),
        )

        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            { name: 'settings.section.icon', id: SECTION_ID, order: 26.5 },
            (props) => h(SpeakerIcon, { size: props.size, active: props.active }),
          ),
        )

        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            { name: 'conversation.input.right', id: 'voice-read', order: 100, label: () => t('read') },
            VoiceDock,
          ),
        )
      },
    }
  },
})
