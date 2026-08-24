/**
 * Pure browser-voice selection for SpeechSynthesis playback: exact name
 * match first, then case-insensitive, otherwise `undefined` so the caller
 * keeps the platform default voice. Kept free of `speechSynthesis` access
 * so it stays unit-testable outside a browser.
 *
 * @module dsh-talk/client/browser-voice
 */

/** Default bound for the browser's asynchronous first voice-list load. */
export const DEFAULT_BROWSER_VOICE_LOAD_TIMEOUT_MS = 1500

/** Ceiling for voice-list and pre-settings waits. */
export const MAX_BROWSER_VOICE_LOAD_TIMEOUT_MS = 15_000

/** Minimal structural face of a `SpeechSynthesisVoice`. */
export interface BrowserVoiceLike {
  /** The voice's display name (`voiceName` config matches this). */
  readonly name: string
}

/** Pure decision for one browser-voice playback attempt. */
export type BrowserVoicePlayback<T extends BrowserVoiceLike> =
  | { readonly kind: 'await-settings'; readonly timeoutMs: number }
  | { readonly kind: 'wait'; readonly timeoutMs: number }
  | { readonly kind: 'speak'; readonly voice: T | undefined }

/** Settlement state for one bounded voice-list wait. */
export interface BrowserVoiceWaitState {
  /** True after either voiceschanged, timeout, or cancellation wins. */
  readonly settled: boolean
}

/** Result of one attempt to settle the bounded voice-list wait. */
export interface BrowserVoiceWaitDecision {
  /** Whether this caller won settlement and may continue playback. */
  readonly shouldResolve: boolean
  /** State retained for later duplicate signals. */
  readonly nextState: BrowserVoiceWaitState
}

/**
 * Pick the configured voice out of the platform's voice list.
 *
 * @param voices - platform voices (`speechSynthesis.getVoices()`).
 * @param wanted - configured or per-call voice name; `undefined`/empty selects none.
 * @returns the matched voice, or `undefined` to fall back to the platform default.
 */
export function selectBrowserVoice<T extends BrowserVoiceLike>(voices: ArrayLike<T>, wanted: string | undefined): T | undefined {
  if (wanted === undefined || wanted === '') return undefined
  const list = Array.from(voices)
  for (const voice of list) {
    if (voice.name === wanted) return voice
  }
  const lowered = wanted.toLowerCase()
  for (const voice of list) {
    if (voice.name.toLowerCase() === lowered) return voice
  }
  return undefined
}

/**
 * Decide whether a named first utterance needs one bounded wait for the
 * browser's asynchronously populated voice list. After that wait, playback
 * proceeds with the matching voice or the platform default.
 *
 * @param voices - current platform voice list.
 * @param wanted - configured or per-call voice name.
 * @param waited - whether this utterance already completed its one wait.
 * @param timeoutMs - configured voice-list wait, or undefined while settings load.
 * @returns a wait instruction or the voice to use for immediate playback.
 */
export function decideBrowserVoicePlayback<T extends BrowserVoiceLike>(
  voices: ArrayLike<T>,
  wanted: string | undefined,
  waited: boolean,
  timeoutMs: number | undefined,
): BrowserVoicePlayback<T> {
  if (!waited && wanted !== undefined && wanted !== '' && voices.length === 0) {
    return timeoutMs === undefined
      ? { kind: 'await-settings', timeoutMs: MAX_BROWSER_VOICE_LOAD_TIMEOUT_MS }
      : { kind: 'wait', timeoutMs }
  }
  return { kind: 'speak', voice: selectBrowserVoice(voices, wanted) }
}

/** Return the initial unsettled state for one browser voice-list wait. */
export function initBrowserVoiceWait(): BrowserVoiceWaitState {
  return { settled: false }
}

/**
 * Admit exactly one completion signal for a voice-list wait. Duplicate
 * voiceschanged, timeout, and cancellation signals remain inert.
 *
 * @param state - current wait settlement state.
 * @returns whether this signal won and the settled next state.
 */
export function settleBrowserVoiceWait(state: BrowserVoiceWaitState): BrowserVoiceWaitDecision {
  if (state.settled) return { shouldResolve: false, nextState: state }
  return { shouldResolve: true, nextState: { settled: true } }
}

/**
 * Retain one end-to-end voice-load budget after settings hydration consumes
 * part of it.
 *
 * @param timeoutMs - configured total first-utterance wait.
 * @param elapsedMs - time already spent waiting for settings.
 * @returns non-negative milliseconds left for the voice-list wait.
 */
export function remainingBrowserVoiceWait(timeoutMs: number, elapsedMs: number): number {
  return Math.max(0, timeoutMs - Math.max(0, elapsedMs))
}
