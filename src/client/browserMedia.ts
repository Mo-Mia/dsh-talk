/**
 * Browser-media teardown shared by the mic component and its unit tests.
 * Structural interfaces keep the helper independent of browser globals while
 * still releasing every owned capture and playback resource.
 *
 * @module dsh-talk/client/browser-media
 */

/** Recognition resource owned by one mic-component instance. */
export interface RecognitionResource {
  /** Result callback cleared before abort. */
  onresult: unknown
  /** End callback cleared before abort. */
  onend: unknown
  /** Error callback cleared before abort. */
  onerror: unknown
  /** Abort capture without finalising a transcript. */
  abort(): void
}

/** Recorder resource owned by one mic-component instance. */
export interface RecorderResource {
  /** Current MediaRecorder lifecycle state. */
  readonly state: string
  /** Data callback cleared before stop. */
  ondataavailable: unknown
  /** Stop callback cleared before stop. */
  onstop: unknown
  /** Captured stream whose tracks must be released. */
  readonly stream: { getTracks(): readonly { stop(): void }[] }
  /** Stop the recorder. */
  stop(): void
}

/** Cached-audio player owned by one mic-component instance. */
export interface AudioResource {
  /** Completion callback cleared before pause. */
  onended: unknown
  /** Failure callback cleared before pause. */
  onerror: unknown
  /** Stop client playback immediately. */
  pause(): void
}

/** Mutable browser resources captured at teardown time. */
export interface BrowserMediaResources {
  /** Active Web Speech recognizer. */
  readonly recognition: RecognitionResource | null
  /** Active MediaRecorder. */
  readonly recorder: RecorderResource | null
  /** Active cached-audio player. */
  readonly audio: AudioResource | null
  /** Object URL backing {@link audio}. */
  readonly audioUrl: string | null
  /** Pending bounded browser-voice wait. */
  readonly cancelVoiceWait: (() => void) | null
}

/** Browser-owned operations used while releasing media. */
export interface BrowserMediaTeardown {
  /** Cancel queued/current SpeechSynthesis playback. */
  readonly cancelSpeech: () => void
  /** Revoke one cached-audio object URL. */
  readonly revokeObjectUrl: (url: string) => void
}

/** Capture timers owned by one mic-component instance. */
export interface BrowserTimerResources {
  /** Elapsed-recording interval. */
  readonly interval: ReturnType<typeof setInterval> | null
  /** Web Speech silence-finalisation timeout. */
  readonly timeout: ReturnType<typeof setTimeout> | null
}

/** Timer operations injected for deterministic teardown tests. */
export interface BrowserTimerTeardown {
  /** Clear the elapsed-recording interval. */
  readonly clearInterval: (timer: ReturnType<typeof setInterval>) => void
  /** Clear the silence-finalisation timeout. */
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout>) => void
}

function bestEffort(action: () => void): void {
  try {
    action()
  } catch {
    // A browser resource may already be released; the remaining teardown must continue.
  }
}

/**
 * Request recorder finalisation while preserving ownership until its stop
 * callback runs. An already-inactive or failed recorder is released inline.
 *
 * @param recorder - recorder currently owned by the mic component.
 * @returns true when the asynchronous stop callback still owns finalisation.
 */
export function requestBrowserRecorderStop(recorder: RecorderResource): boolean {
  if (recorder.state !== 'inactive') {
    try {
      recorder.stop()
      return true
    } catch {
      // A concurrent browser stop won; release the stream synchronously.
    }
  }
  for (const track of recorder.stream.getTracks()) bestEffort(() => track.stop())
  return false
}

/**
 * Clear both capture timer classes during stop, session switch, or unmount.
 *
 * @param timers - current timer handles.
 * @param browser - timer clear operations.
 */
export function clearBrowserTimers(timers: BrowserTimerResources, browser: BrowserTimerTeardown): void {
  const interval = timers.interval
  const timeout = timers.timeout
  if (interval !== null) bestEffort(() => browser.clearInterval(interval))
  if (timeout !== null) bestEffort(() => browser.clearTimeout(timeout))
}

/**
 * Release all client capture/playback resources without allowing finalisation
 * callbacks to submit text after the owning component has gone away.
 *
 * @param resources - resources owned by the component instance.
 * @param browser - browser cleanup operations.
 */
export function teardownBrowserMedia(resources: BrowserMediaResources, browser: BrowserMediaTeardown): void {
  resources.cancelVoiceWait?.()
  bestEffort(browser.cancelSpeech)

  const recognition = resources.recognition
  if (recognition !== null) {
    recognition.onresult = null
    recognition.onend = null
    recognition.onerror = null
    bestEffort(() => recognition.abort())
  }

  const recorder = resources.recorder
  if (recorder !== null) {
    recorder.ondataavailable = null
    recorder.onstop = null
    if (recorder.state !== 'inactive') bestEffort(() => recorder.stop())
    for (const track of recorder.stream.getTracks()) bestEffort(() => track.stop())
  }

  const audio = resources.audio
  if (audio !== null) {
    audio.onended = null
    audio.onerror = null
    bestEffort(() => audio.pause())
  }
  const audioUrl = resources.audioUrl
  if (audioUrl !== null) bestEffort(() => browser.revokeObjectUrl(audioUrl))
}
