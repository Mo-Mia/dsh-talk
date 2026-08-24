/**
 * Pure presentation for the microphone button: recording state machines
 * down to one discriminated view model plus the last transcription. No
 * browser APIs, no React — unit-tested in isolation.
 *
 * @module dsh-talk/client/present
 */

/** What the mic button is doing right now. */
export type MicPhase = 'idle' | 'starting' | 'recording' | 'transcribing' | 'error'

/** One user-visible recording step. */
export interface MicViewModel {
  /** Current phase. */
  phase: MicPhase
  /** Seconds recorded so far (rounded up), during recording. */
  elapsedSec: number
  /** The last completed transcription, trimmed. */
  lastText: string
  /** Sanitized failure note when phase is error. */
  error: string | undefined
}

/** Session-local marker for the newest speech projection the client observed. */
export interface SpeechPlaybackBaseline {
  /** Active session whose projection established this marker. */
  readonly sessionId: unknown
  /** Newest observed session-event sequence, or null for an observed empty projection. */
  readonly seq: number | null
  /** Utterance at {@link seq}, or null for an observed empty projection. */
  readonly utteranceId: string | null
}

/** Minimal projection fields needed to suppress historical speech playback. */
export interface SpeechPlaybackInput {
  /** Session-event sequence for the projected utterance. */
  readonly seq: number
  /** Stable utterance identifier. */
  readonly utteranceId: string
}

/** Result of comparing one projection observation with the session baseline. */
export interface SpeechPlaybackDecision {
  /** Whether this observation is a new live utterance for the active session. */
  readonly shouldSpeak: boolean
  /** Baseline retained for the next observation. */
  readonly nextBaseline: SpeechPlaybackBaseline | null
}

/** Parsed keyboard chord with exact modifier requirements. */
export interface HotkeyChord {
  /** Normalized base key (`KeyboardEvent.key`, case-insensitive). */
  readonly key: string
  /** Whether Alt must be held. */
  readonly alt: boolean
  /** Whether Control must be held. */
  readonly ctrl: boolean
  /** Whether Shift must be held. */
  readonly shift: boolean
  /** Whether Meta/Command must be held. */
  readonly meta: boolean
}

/** Keyboard-event fields used by the pure hotkey matcher. */
export interface HotkeyEvent {
  /** Browser key value. */
  readonly key: string
  /** Browser Alt state. */
  readonly altKey: boolean
  /** Browser Control state. */
  readonly ctrlKey: boolean
  /** Browser Shift state. */
  readonly shiftKey: boolean
  /** Browser Meta/Command state. */
  readonly metaKey: boolean
}

/** Playback effects admitted when microphone capture starts. */
export interface CaptureStartDecision {
  /** Whether browser/cached playback should stop. */
  readonly cancelClientPlayback: boolean
  /** Whether the host playback interrupt should run. */
  readonly interruptHostPlayback: boolean
}

/** An event the recorder state can receive. */
export type MicEvent =
  | { kind: 'press'; maxSeconds: number }
  | { kind: 'tick'; elapsedSec: number; maxSeconds: number }
  | { kind: 'stopped' }
  | { kind: 'transcribed'; text: string }
  | { kind: 'failed'; message: string }
  | { kind: 'reset' }

/**
 * Fold one event into the view model. The cap is re-checked on every tick so
 * the caller only has to drive `tick` with the current elapsed seconds.
 *
 * @param state - prior view model.
 * @param event - the incoming event.
 * @returns the next view model.
 */
export function foldMic(state: MicViewModel, event: MicEvent): MicViewModel {
  switch (event.kind) {
    case 'press':
      return { phase: 'recording', elapsedSec: 0, lastText: state.lastText, error: undefined }
    case 'tick':
      return state.phase === 'recording'
        ? { ...state, elapsedSec: Math.min(event.elapsedSec, event.maxSeconds) }
        : state
    case 'stopped':
      return { ...state, phase: 'transcribing' }
    case 'transcribed':
      return { phase: 'idle', elapsedSec: 0, lastText: event.text.trim(), error: undefined }
    case 'failed':
      return { phase: 'error', elapsedSec: 0, lastText: state.lastText, error: event.message }
    case 'reset':
      return { phase: 'idle', elapsedSec: 0, lastText: state.lastText, error: undefined }
    default:
      return state
  }
}

/** The idle start state. */
export function initMic(): MicViewModel {
  return { phase: 'idle', elapsedSec: 0, lastText: '', error: undefined }
}

/**
 * Decide whether one projection value arrived after the active session's
 * first observed value. `undefined` means the projection has not loaded;
 * `null` is an observed empty log, so its first later value is live.
 *
 * @param baseline - newest observation retained by this component instance.
 * @param incoming - current projection value, null for an empty log, or undefined while loading.
 * @param sessionId - active session identity supplied by the slot runtime.
 * @returns the playback decision and monotonic next baseline.
 */
export function decideSpeechPlayback(
  baseline: SpeechPlaybackBaseline | null,
  incoming: SpeechPlaybackInput | null | undefined,
  sessionId: unknown,
): SpeechPlaybackDecision {
  if (incoming === undefined) return { shouldSpeak: false, nextBaseline: baseline }

  if (baseline === null || !Object.is(baseline.sessionId, sessionId)) {
    return {
      shouldSpeak: false,
      nextBaseline: {
        sessionId,
        seq: incoming?.seq ?? null,
        utteranceId: incoming?.utteranceId ?? null,
      },
    }
  }

  if (incoming === null) return { shouldSpeak: false, nextBaseline: baseline }
  if (baseline.seq !== null && incoming.seq <= baseline.seq) {
    return { shouldSpeak: false, nextBaseline: baseline }
  }
  return {
    shouldSpeak: true,
    nextBaseline: {
      sessionId,
      seq: incoming.seq,
      utteranceId: incoming.utteranceId,
    },
  }
}

/**
 * Parse a case-insensitive chord containing zero or more modifiers followed
 * by one base key. `cmd` aliases `meta`; duplicate or unknown modifiers fail.
 *
 * @param value - configured chord such as `ctrl+shift+k` or `r`.
 * @returns the normalized chord, or null when the grammar is invalid.
 */
export function parseHotkey(value: string): HotkeyChord | null {
  const parts = value.split('+').map(part => part.trim().toLowerCase())
  const key = parts.pop()
  if (key === undefined || key === '') return null
  const normalizedKey = key === 'cmd' ? 'meta' : key
  if (['alt', 'ctrl', 'shift', 'meta'].includes(normalizedKey)) return null

  const modifiers = new Set<string>()
  for (const rawModifier of parts) {
    const modifier = rawModifier === 'cmd' ? 'meta' : rawModifier
    if (!['alt', 'ctrl', 'shift', 'meta'].includes(modifier) || modifiers.has(modifier)) return null
    modifiers.add(modifier)
  }
  return {
    key,
    alt: modifiers.has('alt'),
    ctrl: modifiers.has('ctrl'),
    shift: modifiers.has('shift'),
    meta: modifiers.has('meta'),
  }
}

/**
 * Match an event against a parsed chord, including the absence of modifiers
 * the chord did not name.
 *
 * @param chord - parsed configured chord.
 * @param event - keyboard-event fields.
 * @returns true only for an exact modifier set and case-insensitive base key.
 */
export function matchesHotkey(chord: HotkeyChord, event: HotkeyEvent): boolean {
  return event.key.toLowerCase() === chord.key
    && event.altKey === chord.alt
    && event.ctrlKey === chord.ctrl
    && event.shiftKey === chord.shift
    && event.metaKey === chord.meta
}

/**
 * Keep client and host speak-to-interrupt behavior symmetric.
 *
 * @param interrupt - effective speak-to-interrupt setting.
 * @returns the two playback effects admitted for capture start.
 */
export function decideCaptureStart(interrupt: boolean): CaptureStartDecision {
  return {
    cancelClientPlayback: interrupt,
    interruptHostPlayback: interrupt,
  }
}

/** Recording-cap seconds, clamped to a safe range for display. */
export function clampRecordSeconds(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), 600)
}
