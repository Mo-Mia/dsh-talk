/**
 * The mic-button state machine: press → recording → transcribing → done,
 * failures, and the elapsed-seconds cap.
 *
 * @module dsh-talk/test/present.spec
 */

import { describe, expect, it } from 'vitest'
import {
  clampRecordSeconds,
  decideCaptureStart,
  decideSpeechPlayback,
  foldMic,
  initMic,
  matchesHotkey,
  parseHotkey,
  type SpeechPlaybackBaseline,
} from '../src/client/present.ts'

describe('foldMic', () => {
  it('walks the happy path', () => {
    let state = initMic()
    state = foldMic(state, { kind: 'press', maxSeconds: 60 })
    expect(state.phase).toBe('recording')
    state = foldMic(state, { kind: 'tick', elapsedSec: 3, maxSeconds: 60 })
    expect(state.elapsedSec).toBe(3)
    state = foldMic(state, { kind: 'stopped' })
    expect(state.phase).toBe('transcribing')
    state = foldMic(state, { kind: 'transcribed', text: '  hello world  ' })
    expect(state.phase).toBe('idle')
    expect(state.lastText).toBe('hello world')
  })

  it('records a failure and recovers on reset', () => {
    let state = initMic()
    state = foldMic(state, { kind: 'failed', message: 'mic denied' })
    expect(state.phase).toBe('error')
    expect(state.error).toBe('mic denied')
    state = foldMic(state, { kind: 'reset' })
    expect(state.phase).toBe('idle')
    expect(state.error).toBeUndefined()
  })

  it('caps the elapsed seconds', () => {
    let state = foldMic(initMic(), { kind: 'press', maxSeconds: 30 })
    state = foldMic(state, { kind: 'tick', elapsedSec: 120, maxSeconds: 30 })
    expect(state.elapsedSec).toBe(30)
  })
})

describe('clampRecordSeconds', () => {
  it('clamps to the floor and ceiling', () => {
    expect(clampRecordSeconds(0, 60)).toBe(60)
    expect(clampRecordSeconds(9999, 60)).toBe(600)
    expect(clampRecordSeconds(45.9, 60)).toBe(45)
    expect(clampRecordSeconds(Number.NaN, 60)).toBe(60)
  })
})

describe('decideSpeechPlayback', () => {
  const latest = { seq: 7, utteranceId: 'utterance-7' }

  it('seeds an existing mount projection without speaking', () => {
    expect(decideSpeechPlayback(null, latest, 'session-a')).toEqual({
      shouldSpeak: false,
      nextBaseline: { sessionId: 'session-a', seq: 7, utteranceId: 'utterance-7' },
    })
  })

  it('seeds the new session projection without speaking on a switch', () => {
    const baseline: SpeechPlaybackBaseline = { sessionId: 'session-a', seq: 12, utteranceId: 'utterance-12' }
    expect(decideSpeechPlayback(baseline, { seq: 4, utteranceId: 'session-b-latest' }, 'session-b')).toEqual({
      shouldSpeak: false,
      nextBaseline: { sessionId: 'session-b', seq: 4, utteranceId: 'session-b-latest' },
    })
  })

  it('speaks a strictly newer utterance observed in the active session', () => {
    const baseline: SpeechPlaybackBaseline = { sessionId: 'session-a', seq: 7, utteranceId: 'utterance-7' }
    expect(decideSpeechPlayback(baseline, { seq: 8, utteranceId: 'utterance-8' }, 'session-a')).toEqual({
      shouldSpeak: true,
      nextBaseline: { sessionId: 'session-a', seq: 8, utteranceId: 'utterance-8' },
    })
  })

  it('does not replay on remount and never regresses on an older frame', () => {
    const remounted = decideSpeechPlayback(null, latest, 'session-a')
    expect(remounted.shouldSpeak).toBe(false)
    expect(decideSpeechPlayback(remounted.nextBaseline, { seq: 6, utteranceId: 'utterance-6' }, 'session-a')).toEqual({
      shouldSpeak: false,
      nextBaseline: remounted.nextBaseline,
    })
  })

  it('treats null as an observed empty projection but waits through undefined hydration', () => {
    const loading = decideSpeechPlayback(null, undefined, 'session-a')
    expect(loading).toEqual({ shouldSpeak: false, nextBaseline: null })

    const empty = decideSpeechPlayback(null, null, 'session-a')
    expect(empty.shouldSpeak).toBe(false)
    expect(decideSpeechPlayback(empty.nextBaseline, { seq: 1, utteranceId: 'first-live' }, 'session-a').shouldSpeak).toBe(true)
  })
})

describe('hotkey chords', () => {
  const event = (key: string, modifiers: Partial<{ altKey: boolean; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({
    key,
    altKey: false,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    ...modifiers,
  })

  it.each([
    ['alt+r', event('R', { altKey: true })],
    ['ctrl+k', event('k', { ctrlKey: true })],
    ['shift+enter', event('Enter', { shiftKey: true })],
    ['meta+p', event('p', { metaKey: true })],
    ['cmd+p', event('P', { metaKey: true })],
    ['ctrl+alt+shift+meta+x', event('x', { ctrlKey: true, altKey: true, shiftKey: true, metaKey: true })],
    ['r', event('R')],
  ])('matches %s case-insensitively', (configured, keyboard) => {
    const chord = parseHotkey(configured)
    expect(chord).not.toBeNull()
    expect(matchesHotkey(chord!, keyboard)).toBe(true)
  })

  it('rejects missing, extra, duplicate, and unknown modifiers', () => {
    const chord = parseHotkey('ctrl+shift+k')
    expect(chord).not.toBeNull()
    expect(matchesHotkey(chord!, event('k', { ctrlKey: true }))).toBe(false)
    expect(matchesHotkey(chord!, event('k', { ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false)
    expect(parseHotkey('ctrl+ctrl+k')).toBeNull()
    expect(parseHotkey('option+k')).toBeNull()
    expect(parseHotkey('ctrl+')).toBeNull()
    expect(parseHotkey('alt')).toBeNull()
    expect(parseHotkey('ctrl')).toBeNull()
    expect(parseHotkey('shift')).toBeNull()
    expect(parseHotkey('meta')).toBeNull()
    expect(parseHotkey('cmd')).toBeNull()
  })
})

describe('decideCaptureStart', () => {
  it('keeps client and host interruption disabled or enabled together', () => {
    expect(decideCaptureStart(false)).toEqual({
      cancelClientPlayback: false,
      interruptHostPlayback: false,
    })
    expect(decideCaptureStart(true)).toEqual({
      cancelClientPlayback: true,
      interruptHostPlayback: true,
    })
  })
})
