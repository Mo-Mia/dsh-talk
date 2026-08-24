/**
 * The composer microphone button: record with MediaRecorder, transcribe with
 * the browser's Web Speech API when available (interim results included) or
 * through the host's `talk/transcribe` for the local engines, fill the draft
 * (or send directly when auto-submit is on), and play fresh utterances from
 * the `talk:speech` projection (browser voice locally, cached audio through
 * `talk/audio` for the local engines). Pressing record interrupts client and
 * host playback when speak-to-interrupt is enabled.
 *
 * @module dsh-talk/client/TalkMicButton
 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TalkSpeechProjection } from '../projection.ts'
import {
  decideCaptureStart,
  decideSpeechPlayback,
  foldMic,
  initMic,
  matchesHotkey,
  parseHotkey,
  type MicViewModel,
  type SpeechPlaybackBaseline,
} from './present.ts'
import {
  decideBrowserVoicePlayback,
  initBrowserVoiceWait,
  remainingBrowserVoiceWait,
  settleBrowserVoiceWait,
} from './browserVoice.ts'
import {
  clearBrowserTimers,
  requestBrowserRecorderStop,
  teardownBrowserMedia,
} from './browserMedia.ts'
import { MicIcon, MicSpinnerIcon, MicStopIcon } from './MicIcon.tsx'
import type { TalkAudio, TalkInterruptResult, TalkStatus, TalkTranscript } from '../wire.ts'

/** Registration-side injected face: the recorder's host/browser bindings. */
export interface TalkMicInjected {
  /** Read the effective settings snapshot once. */
  status: () => Promise<TalkStatus>
  /** Stop in-flight host synthesis. */
  interrupt: () => Promise<TalkInterruptResult>
  /** Host transcription for the local STT engines. */
  transcribe: (audioData: string) => Promise<TalkTranscript>
  /** Serve one cached utterance's audio. */
  audio: (utteranceId: string) => Promise<TalkAudio | null>
  /** Write the transcription into the composer draft. */
  setDraft: (text: string) => void
  /** Send the transcription as a user message. */
  send: (text: string) => Promise<void>
  /**
   * Resolve the current master input facade for one session id through
   * `sessions.scope(id)` + `conversation.input.for(actx)`; undefined when
   * either service is unavailable (rc.8 builds without the scope exchange).
   */
  forSession?: (id: unknown) => { setDraft(text: string): void; submit(): void } | undefined
}

/** Full component props assembled by the input-slot renderer. */
export type TalkMicProps = PropsRuntime<'conversation.input.left'> & InjectFace<TalkMicInjected>

/** Structural face of the standard-kit input actions current master feeds every session-scope slot component. */
interface RuntimeInputActions {
  setDraft(text: string): void
  submit(): void
}

/** Minimal structural face of the Web Speech API (Chrome/Edge). */
interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  continuous: boolean
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>>; resultIndex: number }) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error?: string }) => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

function webRecognition(): SpeechRecognitionLike | undefined {
  const scope = globalThis as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  const Ctor = scope.SpeechRecognition ?? scope.webkitSpeechRecognition
  if (Ctor === undefined) return undefined
  try {
    return new Ctor()
  } catch {
    return undefined
  }
}

function supportedMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined
  const candidates = ['audio/wav', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
  for (const candidate of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate
    } catch {
      // isTypeSupported can throw on hostile environments; try the next.
    }
  }
  return undefined
}

/**
 * The record button itself. All browser capability reads are feature-detected
 * and degrade to a disabled button with no throw.
 *
 * @param props - injected bindings plus the framework standard kit.
 * @returns the button element.
 */
export function TalkMicButton(props: TalkMicProps): ReactNode {
  const { status, interrupt, transcribe, audio, setDraft, send, useProjection, forSession } = props
  const inputActions = (props as Partial<Record<'inputActions', RuntimeInputActions>>).inputActions
  const sessionIdProp = (props as Partial<Record<'sessionId', unknown>>).sessionId
  const writeDraft = (text: string): void => {
    if (inputActions !== undefined) {
      inputActions.setDraft(text)
      return
    }
    const facade = sessionIdProp !== undefined ? forSession?.(sessionIdProp) : undefined
    if (facade !== undefined) {
      facade.setDraft(text)
      return
    }
    console.warn('[dsh-talk] falling back to rc.8 injected setDraft')
    setDraft(text)
  }
  const submitText = async (text: string): Promise<void> => {
    if (inputActions !== undefined) {
      inputActions.setDraft(text)
      inputActions.submit()
      return
    }
    const facade = sessionIdProp !== undefined ? forSession?.(sessionIdProp) : undefined
    if (facade !== undefined) {
      facade.setDraft(text)
      facade.submit()
      return
    }
    await send(text)
  }
  const [mic, setMic] = useState<MicViewModel>(initMic)
  const [recording, setRecording] = useState(false)
  const [settings, setSettings] = useState<TalkStatus | undefined>(undefined)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioUrlRef = useRef<string | null>(null)
  const cancelVoiceWaitRef = useRef<(() => void) | null>(null)
  const captureGenerationRef = useRef(0)
  const playbackGenerationRef = useRef(0)
  const mountedRef = useRef(true)
  const startedRef = useRef<number>(0)
  const micRef = useRef(mic)
  micRef.current = mic
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const settingsPromiseRef = useRef<Promise<TalkStatus> | null>(null)

  const clearCaptureTimers = (): void => {
    clearBrowserTimers({
      interval: timerRef.current,
      timeout: silenceTimerRef.current,
    }, {
      clearInterval: timer => clearInterval(timer),
      clearTimeout: timer => clearTimeout(timer),
    })
    timerRef.current = null
    silenceTimerRef.current = null
  }

  const releaseAudio = (player: HTMLAudioElement, url: string): void => {
    if (audioUrlRef.current !== url) return
    if (audioRef.current === player) audioRef.current = null
    audioUrlRef.current = null
    URL.revokeObjectURL(url)
  }

  const cancelClientPlayback = (): void => {
    playbackGenerationRef.current += 1
    teardownBrowserMedia({
      recognition: null,
      recorder: null,
      audio: audioRef.current,
      audioUrl: audioUrlRef.current,
      cancelVoiceWait: cancelVoiceWaitRef.current,
    }, {
      cancelSpeech: () => {
        if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel()
      },
      revokeObjectUrl: url => URL.revokeObjectURL(url),
    })
    audioRef.current = null
    audioUrlRef.current = null
    cancelVoiceWaitRef.current = null
  }

  const teardownComponent = (): void => {
    captureGenerationRef.current += 1
    playbackGenerationRef.current += 1
    clearCaptureTimers()
    teardownBrowserMedia({
      recognition: recognitionRef.current,
      recorder: recorderRef.current,
      audio: audioRef.current,
      audioUrl: audioUrlRef.current,
      cancelVoiceWait: cancelVoiceWaitRef.current,
    }, {
      cancelSpeech: () => {
        if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel()
      },
      revokeObjectUrl: url => URL.revokeObjectURL(url),
    })
    recognitionRef.current = null
    recorderRef.current = null
    chunksRef.current = []
    audioRef.current = null
    audioUrlRef.current = null
    cancelVoiceWaitRef.current = null
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      teardownComponent()
    }
    // Every session identity owns a separate set of browser media resources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIdProp])

  // One-shot settings snapshot (cap, engines, auto-submit, hotkey).
  useEffect(() => {
    let cancelled = false
    const request = status()
    settingsPromiseRef.current = request
    void request.then(snapshot => {
      if (!cancelled) setSettings(snapshot)
    }).catch(() => {})
    return () => {
      cancelled = true
      if (settingsPromiseRef.current === request) settingsPromiseRef.current = null
    }
  }, [status])

  const finishWithText = (text: string): void => {
    if (!mountedRef.current) return
    const trimmed = text.trim()
    setMic(foldMic(micRef.current, trimmed === '' ? { kind: 'failed', message: 'empty transcription' } : { kind: 'transcribed', text: trimmed }))
    if (trimmed === '') return
    if (settingsRef.current?.record.autoSubmit === true) {
      void submitText(trimmed)
    } else {
      writeDraft(trimmed)
    }
  }

  const stopRecognition = (): void => {
    if (silenceTimerRef.current !== null) {
      clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
    recognitionRef.current?.stop()
  }

  const stopRecorder = (): void => {
    const recorder = recorderRef.current
    if (recorder === null) return
    const awaitingStop = requestBrowserRecorderStop(recorder)
    if (!awaitingStop && recorderRef.current === recorder) recorderRef.current = null
  }

  const stop = (): void => {
    setRecording(false)
    clearCaptureTimers()
    if (recognitionRef.current !== null) stopRecognition()
    else stopRecorder()
    setMic(foldMic(micRef.current, { kind: 'stopped' }))
  }

  const start = async (): Promise<void> => {
    const snapshot = settingsRef.current
    if (snapshot === undefined || snapshot.record.enabled !== true) return
    const captureGeneration = ++captureGenerationRef.current
    // Speak-to-interrupt stops both client and host playback when enabled.
    const captureStart = decideCaptureStart(snapshot.interrupt)
    if (captureStart.cancelClientPlayback) cancelClientPlayback()
    if (captureStart.interruptHostPlayback) void interrupt()
    const recognition = webRecognition()
    if (recognition !== undefined) {
      // An 'auto' language must not assign the empty string: Chrome handles
      // '' badly on some setups (observed as a silent immediate no-speech).
      // Fall back to the browser locale instead.
      const lang = snapshot.stt.language === 'auto'
        ? (navigator.language || 'en-US')
        : snapshot.stt.language
      recognition.lang = lang
      recognition.interimResults = true
      // Dictation spans spoken pauses ("Testing, 1, 2, 3"): one-shot mode
      // finalises at the first perceived sentence end and silently drops the
      // rest. Stay continuous until the user presses stop.
      recognition.continuous = true
      recognition.maxAlternatives = 1
      let lastFull = ''
      let recognitionFailed = false
      // Auto-finalise: continuous mode stays hot across spoken pauses, so a
      // quiet gap longer than the configured window ends the utterance the way
      // one-shot mode would have — without dropping anything already spoken.
      // The timer re-arms on every result; firing calls stop(), whose onend
      // performs the single final write.
      const clearSilence = (): void => {
        if (silenceTimerRef.current !== null) {
          clearTimeout(silenceTimerRef.current)
          silenceTimerRef.current = null
        }
      }
      const armSilence = (): void => {
        clearSilence()
        silenceTimerRef.current = setTimeout(() => {
          silenceTimerRef.current = null
          if (!mountedRef.current || captureGenerationRef.current !== captureGeneration || recognitionRef.current !== recognition) return
          try {
            recognition.stop()
          } catch {
            // The recognizer already ended; onend handled finalisation.
          }
        }, snapshot.stt.silenceFinaliseMs)
      }
      armSilence()
      // Web Speech re-reports the whole results collection on every event, so
      // rebuild the complete transcript from index 0 each time instead of
      // accumulating fragments across events (an accumulator duplicates text
      // whenever a result is revised or re-finalised).
      const buildTranscript = (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }): string => {
        const parts: string[] = []
        for (let index = 0; index < event.results.length; index += 1) {
          const text = event.results[index]?.[0]?.transcript ?? ''
          if (text.trim() !== '') parts.push(text.trim())
        }
        return parts.join(' ')
      }
      recognition.onresult = (event) => {
        if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
        lastFull = buildTranscript(event)
        armSilence()
        if (lastFull !== '') writeDraft(lastFull)
      }
      recognition.onend = () => {
        clearSilence()
        if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
        recognitionRef.current = null
        setRecording(false)
        if (!recognitionFailed) finishWithText(lastFull)
      }
      recognition.onerror = (event) => {
        clearSilence()
        if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
        recognitionFailed = true
        recognitionRef.current = null
        setRecording(false)
        console.warn(`[dsh-talk] speech recognition error: ${String(event.error ?? 'unknown')}`)
        setMic(foldMic(micRef.current, { kind: 'failed', message: `web speech recognition failed (${String(event.error ?? 'unknown')})` }))
      }
      recognitionRef.current = recognition
      try {
        recognition.start()
      } catch {
        if (recognitionRef.current === recognition) recognitionRef.current = null
        setMic(foldMic(micRef.current, { kind: 'failed', message: 'web speech recognition unavailable' }))
        return
      }
      setMic(foldMic(micRef.current, { kind: 'press', maxSeconds: snapshot.record.maxSeconds }))
      setRecording(true)
      return
    }
    const mime = supportedMime()
    if (mime === undefined || navigator.mediaDevices === undefined) {
      setMic(foldMic(micRef.current, { kind: 'failed', message: 'MediaRecorder is unavailable in this browser' }))
      return
    }
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
      setMic(foldMic(micRef.current, { kind: 'failed', message: 'microphone permission denied' }))
      return
    }
    if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, { mimeType: mime })
    } catch {
      stream.getTracks().forEach(track => track.stop())
      setMic(foldMic(micRef.current, { kind: 'failed', message: 'microphone capture failed' }))
      return
    }
    chunksRef.current = []
    recorder.ondataavailable = (event) => {
      if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
      if (event.data.size > 0) chunksRef.current.push(event.data)
    }
    recorder.onstop = () => {
      stream.getTracks().forEach(track => track.stop())
      if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
      if (recorderRef.current === recorder) recorderRef.current = null
      const blob = new Blob(chunksRef.current, { type: mime })
      chunksRef.current = []
      void (async () => {
        const buffer = await blob.arrayBuffer()
        if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
        let binary = ''
        const bytes = new Uint8Array(buffer)
        for (let index = 0; index < bytes.length; index += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
        }
        const transcript = await transcribe(btoa(binary))
        if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
        finishWithText(transcript.text)
      })().catch(() => {
        if (mountedRef.current && captureGenerationRef.current === captureGeneration) {
          setMic(foldMic(micRef.current, { kind: 'failed', message: 'transcription failed' }))
        }
      })
    }
    recorderRef.current = recorder
    try {
      recorder.start()
    } catch {
      recorderRef.current = null
      stream.getTracks().forEach(track => track.stop())
      setMic(foldMic(micRef.current, { kind: 'failed', message: 'microphone capture failed' }))
      return
    }
    startedRef.current = Date.now()
    setMic(foldMic(micRef.current, { kind: 'press', maxSeconds: snapshot.record.maxSeconds }))
    setRecording(true)
    timerRef.current = setInterval(() => {
      if (!mountedRef.current || captureGenerationRef.current !== captureGeneration) return
      const elapsed = Math.ceil((Date.now() - startedRef.current) / 1000)
      setMic(foldMic(micRef.current, { kind: 'tick', elapsedSec: elapsed, maxSeconds: snapshot.record.maxSeconds }))
      if (elapsed >= snapshot.record.maxSeconds) stop()
    }, 500)
  }

  // Optional toggle hotkey.
  useEffect(() => {
    const hotkey = settings?.record.hotkey
    if (hotkey === null || hotkey === undefined || hotkey === '') return
    const chord = parseHotkey(hotkey)
    if (chord === null) {
      console.warn(`[dsh-talk] invalid record.hotkey chord: ${JSON.stringify(hotkey)}`)
      return
    }
    const listener = (event: KeyboardEvent): void => {
      if (matchesHotkey(chord, event)) {
        event.preventDefault()
        if (recording) stop()
        else void start()
      }
    }
    window.addEventListener('keydown', listener)
    return () => {
      window.removeEventListener('keydown', listener)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, recording])

  // Playback: fresh utterances from the talk:speech projection.
  const speech = useProjection('talk:speech')
  const playbackBaselineRef = useRef<SpeechPlaybackBaseline | null>(null)
  useEffect(() => {
    const decision = decideSpeechPlayback(playbackBaselineRef.current, speech, sessionIdProp)
    playbackBaselineRef.current = decision.nextBaseline
    if (!decision.shouldSpeak || speech === null || speech === undefined) return

    cancelClientPlayback()
    const playbackGeneration = playbackGenerationRef.current
    const cleanup = (): void => {
      if (playbackGenerationRef.current === playbackGeneration) cancelClientPlayback()
    }
    if (speech.engine === 'browser') {
      if (typeof speechSynthesis !== 'undefined') {
        const projected = speech as TalkSpeechProjection
        void (async () => {
          let voiceDecision = decideBrowserVoicePlayback(
            speechSynthesis.getVoices(),
            projected.voice,
            false,
            settingsRef.current?.tts.browser.voiceLoadTimeoutMs,
          )
          if (voiceDecision.kind === 'await-settings') {
            const settingsTimeoutMs = voiceDecision.timeoutMs
            const settingsWaitStartedAt = Date.now()
            let snapshot = settingsRef.current
            if (snapshot === undefined && settingsPromiseRef.current !== null) {
              const request = settingsPromiseRef.current
              snapshot = await new Promise<TalkStatus | undefined>((resolve) => {
                let waitState = initBrowserVoiceWait()
                let timer: ReturnType<typeof setTimeout> | null = null
                const settle = (value: TalkStatus | undefined): void => {
                  const decision = settleBrowserVoiceWait(waitState)
                  waitState = decision.nextState
                  if (!decision.shouldResolve) return
                  if (timer !== null) clearTimeout(timer)
                  if (cancelVoiceWaitRef.current === cancel) cancelVoiceWaitRef.current = null
                  resolve(value)
                }
                const cancel = (): void => settle(undefined)
                cancelVoiceWaitRef.current = cancel
                timer = setTimeout(() => settle(undefined), settingsTimeoutMs)
                void request.then(value => settle(value), () => settle(undefined))
              })
            }
            if (!mountedRef.current || playbackGenerationRef.current !== playbackGeneration) return
            const configuredTimeoutMs = snapshot?.tts.browser.voiceLoadTimeoutMs
            const remainingTimeoutMs = configuredTimeoutMs === undefined
              ? undefined
              : remainingBrowserVoiceWait(configuredTimeoutMs, Date.now() - settingsWaitStartedAt)
            voiceDecision = decideBrowserVoicePlayback(
              speechSynthesis.getVoices(),
              projected.voice,
              snapshot === undefined || remainingTimeoutMs === 0,
              remainingTimeoutMs,
            )
          }
          if (voiceDecision.kind === 'wait') {
            const timeoutMs = voiceDecision.timeoutMs
            await new Promise<void>((resolve) => {
              let waitState = initBrowserVoiceWait()
              let timer: ReturnType<typeof setTimeout> | null = null
              const onVoicesChanged = (): void => {
                if (speechSynthesis.getVoices().length > 0) settle()
              }
              const cancel = (): void => settle()
              const settle = (): void => {
                const decision = settleBrowserVoiceWait(waitState)
                waitState = decision.nextState
                if (!decision.shouldResolve) return
                if (timer !== null) clearTimeout(timer)
                speechSynthesis.removeEventListener('voiceschanged', onVoicesChanged)
                if (cancelVoiceWaitRef.current === cancel) cancelVoiceWaitRef.current = null
                resolve()
              }
              cancelVoiceWaitRef.current = cancel
              speechSynthesis.addEventListener('voiceschanged', onVoicesChanged)
              timer = setTimeout(settle, timeoutMs)
              onVoicesChanged()
            })
            voiceDecision = decideBrowserVoicePlayback(
              speechSynthesis.getVoices(),
              projected.voice,
              true,
              timeoutMs,
            )
          }
          if (!mountedRef.current || playbackGenerationRef.current !== playbackGeneration || voiceDecision.kind !== 'speak') return
          const utterance = new SpeechSynthesisUtterance(projected.text)
          if (voiceDecision.voice !== undefined) utterance.voice = voiceDecision.voice
          if (projected.rate !== undefined) utterance.rate = projected.rate
          if (projected.pitch !== undefined) utterance.pitch = projected.pitch
          speechSynthesis.speak(utterance)
        })()
      } else {
        console.warn('[dsh-talk] speechSynthesis unavailable')
      }
      return cleanup
    }
    void audio(speech.utteranceId).then(entry => {
      if (entry === null || !mountedRef.current || playbackGenerationRef.current !== playbackGeneration) return
      const binary = atob(entry.data)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      const url = URL.createObjectURL(new Blob([bytes], { type: entry.mime }))
      const player = new Audio(url)
      audioRef.current = player
      audioUrlRef.current = url
      player.onended = () => releaseAudio(player, url)
      player.onerror = () => releaseAudio(player, url)
      void player.play().catch(() => releaseAudio(player, url))
    }).catch(() => {})
    return cleanup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speech, audio, sessionIdProp])

  const disabled = settings === undefined || settings.record.enabled !== true
  const transcribing = recording && mic.phase === 'transcribing'
  // "Ready": a transcript landed in the draft (autoSubmit off) and has not
  // been re-recorded over yet — foldMic's 'transcribed' case returns to
  // phase 'idle' with lastText populated, so idle-with-text is the signal.
  const ready = !recording && mic.phase === 'idle' && mic.lastText !== ''
  const icon = transcribing
    ? <MicSpinnerIcon size={22} />
    : recording
      ? <MicStopIcon size={22} />
      : <MicIcon size={22} />
  return (
    <button
      type="button"
      data-dsh-talk-mic
      data-recording={recording ? 'true' : 'false'}
      data-transcribing={transcribing ? 'true' : 'false'}
      data-ready={ready ? 'true' : 'false'}
      data-disabled={disabled ? 'true' : 'false'}
      title={mic.phase === 'error' ? mic.error : undefined}
      disabled={disabled}
      onClick={() => {
        if (recording) stop()
        else start()
      }}
    >
      {icon}
    </button>
  )
}
