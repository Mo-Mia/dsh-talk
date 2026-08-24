/**
 * Browser-voice selection for SpeechSynthesis playback: exact match wins,
 * case-insensitive second, anything else falls back to the platform default.
 *
 * @module dsh-talk/test/browser-voice.spec
 */

import { describe, expect, it } from 'vitest'
import {
  decideBrowserVoicePlayback,
  initBrowserVoiceWait,
  remainingBrowserVoiceWait,
  selectBrowserVoice,
  settleBrowserVoiceWait,
} from '../src/client/browserVoice.ts'

const VOICES = [
  { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' },
  { name: 'Google UK English Female', lang: 'en-GB' },
  { name: 'espeak-ng-english', lang: 'en' },
] as const

describe('selectBrowserVoice', () => {
  it('matches an exact voice name', () => {
    expect(selectBrowserVoice(VOICES, 'Google UK English Female')?.name).toBe('Google UK English Female')
  })

  it('matches case-insensitively when the exact form is absent', () => {
    expect(selectBrowserVoice(VOICES, 'google uk english female')?.lang).toBe('en-GB')
  })

  it('returns undefined for an unknown voice so playback keeps the platform default', () => {
    expect(selectBrowserVoice(VOICES, 'No Such Voice')).toBeUndefined()
  })

  it('returns undefined for unset or empty names', () => {
    expect(selectBrowserVoice(VOICES, undefined)).toBeUndefined()
    expect(selectBrowserVoice(VOICES, '')).toBeUndefined()
  })

  it('tolerates the empty pre-populated voice list', () => {
    expect(selectBrowserVoice([], 'Google UK English Female')).toBeUndefined()
  })
})

describe('decideBrowserVoicePlayback', () => {
  it('waits for settings before starting the configured bounded voice-list wait', () => {
    expect(decideBrowserVoicePlayback([], 'Google UK English Female', false, undefined)).toEqual({
      kind: 'await-settings',
      timeoutMs: 15_000,
    })
    expect(decideBrowserVoicePlayback([], 'Google UK English Female', false, 1_500)).toEqual({
      kind: 'wait',
      timeoutMs: 1_500,
    })
  })

  it('uses the configured voice after the asynchronous list populates', () => {
    const populated = decideBrowserVoicePlayback(VOICES, 'Google UK English Female', true, 1_500)
    expect(populated.kind).toBe('speak')
    if (populated.kind === 'speak') expect(populated.voice?.name).toBe('Google UK English Female')
  })

  it('admits one voice-list completion when event, timeout, and cancellation race', () => {
    let state = initBrowserVoiceWait()
    let speakCount = 0
    for (let signal = 0; signal < 3; signal += 1) {
      const settlement = settleBrowserVoiceWait(state)
      state = settlement.nextState
      if (!settlement.shouldResolve) continue
      const playback = decideBrowserVoicePlayback(VOICES, 'Google UK English Female', true, 1_500)
      if (playback.kind === 'speak') speakCount += 1
    }
    expect(speakCount).toBe(1)
  })

  it('falls back to one default-voice playback when the bounded wait expires empty', () => {
    expect(decideBrowserVoicePlayback([], 'Unavailable Voice', true, 1_500)).toEqual({
      kind: 'speak',
      voice: undefined,
    })
  })

  it('does not wait when no named voice was requested', () => {
    expect(decideBrowserVoicePlayback([], undefined, false, undefined)).toEqual({
      kind: 'speak',
      voice: undefined,
    })
  })

  it('subtracts settings hydration from the configured end-to-end wait', () => {
    expect(remainingBrowserVoiceWait(1_500, 400)).toBe(1_100)
    expect(remainingBrowserVoiceWait(1_500, 2_000)).toBe(0)
    expect(remainingBrowserVoiceWait(1_500, -10)).toBe(1_500)
  })
})
