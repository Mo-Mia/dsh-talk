/**
 * Browser capture/playback teardown through structural fakes: callbacks are
 * detached before cancellation and every owned resource is released.
 *
 * @module dsh-talk/test/browser-media.spec
 */

import { describe, expect, it, vi } from 'vitest'
import {
  clearBrowserTimers,
  requestBrowserRecorderStop,
  teardownBrowserMedia,
} from '../src/client/browserMedia.ts'

describe('teardownBrowserMedia', () => {
  it('cancels speech, capture, cached audio, the object URL, and a voice wait', () => {
    const abortRecognition = vi.fn()
    const stopRecorder = vi.fn()
    const stopTrack = vi.fn()
    const pauseAudio = vi.fn()
    const cancelSpeech = vi.fn()
    const revokeObjectUrl = vi.fn()
    const cancelVoiceWait = vi.fn()
    const recognition = {
      onresult: vi.fn() as unknown,
      onend: vi.fn() as unknown,
      onerror: vi.fn() as unknown,
      abort: abortRecognition,
    }
    const recorder = {
      state: 'recording',
      ondataavailable: vi.fn() as unknown,
      onstop: vi.fn() as unknown,
      stream: { getTracks: () => [{ stop: stopTrack }] },
      stop: stopRecorder,
    }
    const audio = {
      onended: vi.fn() as unknown,
      onerror: vi.fn() as unknown,
      pause: pauseAudio,
    }

    teardownBrowserMedia({
      recognition,
      recorder,
      audio,
      audioUrl: 'blob:dsh-talk-audio',
      cancelVoiceWait,
    }, { cancelSpeech, revokeObjectUrl })

    expect(cancelVoiceWait).toHaveBeenCalledOnce()
    expect(cancelSpeech).toHaveBeenCalledOnce()
    expect(abortRecognition).toHaveBeenCalledOnce()
    expect(stopRecorder).toHaveBeenCalledOnce()
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(pauseAudio).toHaveBeenCalledOnce()
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:dsh-talk-audio')
    expect(recognition).toMatchObject({ onresult: null, onend: null, onerror: null })
    expect(recorder).toMatchObject({ ondataavailable: null, onstop: null })
    expect(audio).toMatchObject({ onended: null, onerror: null })
  })

  it('still releases tracks when the recorder is already inactive', () => {
    const stopRecorder = vi.fn()
    const stopTrack = vi.fn()
    teardownBrowserMedia({
      recognition: null,
      recorder: {
        state: 'inactive',
        ondataavailable: null,
        onstop: null,
        stream: { getTracks: () => [{ stop: stopTrack }] },
        stop: stopRecorder,
      },
      audio: null,
      audioUrl: null,
      cancelVoiceWait: null,
    }, { cancelSpeech: vi.fn(), revokeObjectUrl: vi.fn() })

    expect(stopRecorder).not.toHaveBeenCalled()
    expect(stopTrack).toHaveBeenCalledOnce()
  })

  it('retains an asynchronously stopping recorder so a later unmount releases its track', () => {
    let recorderState = 'recording'
    const stopRecorder = vi.fn(() => {
      recorderState = 'inactive'
    })
    const stopTrack = vi.fn()
    const recorder = {
      get state() {
        return recorderState
      },
      ondataavailable: vi.fn() as unknown,
      onstop: vi.fn() as unknown,
      stream: { getTracks: () => [{ stop: stopTrack }] },
      stop: stopRecorder,
    }

    expect(requestBrowserRecorderStop(recorder)).toBe(true)
    expect(stopTrack).not.toHaveBeenCalled()

    teardownBrowserMedia({
      recognition: null,
      recorder,
      audio: null,
      audioUrl: null,
      cancelVoiceWait: null,
    }, { cancelSpeech: vi.fn(), revokeObjectUrl: vi.fn() })

    expect(stopRecorder).toHaveBeenCalledOnce()
    expect(stopTrack).toHaveBeenCalledOnce()
  })
})

describe('clearBrowserTimers', () => {
  it('clears both elapsed-recording and silence-finalisation timers', () => {
    const interval = 1 as unknown as ReturnType<typeof setInterval>
    const timeout = 2 as unknown as ReturnType<typeof setTimeout>
    const clearInterval = vi.fn()
    const clearTimeout = vi.fn()

    clearBrowserTimers({ interval, timeout }, { clearInterval, clearTimeout })

    expect(clearInterval).toHaveBeenCalledWith(interval)
    expect(clearTimeout).toHaveBeenCalledWith(timeout)
  })
})
