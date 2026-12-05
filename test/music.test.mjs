import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeMusic, MUSIC_SAMPLE_RATE, musicGainDb, planMusicSegment, startBeatFor, tempoFit } from '../dist/index.js'
import { musicAudio } from './helpers.mjs'

test('detects tempo, a steady beat grid on the real beats, and the drop', () => {
  for (const bpm of [128, 140, 95]) {
    const { samples, offset, period } = musicAudio({ bpm, duration: 70, dropBar: 12, sampleRate: MUSIC_SAMPLE_RATE })
    const a = analyzeMusic(samples, { sampleRate: MUSIC_SAMPLE_RATE })
    assert.ok([bpm, bpm * 2, bpm / 2].some((b) => Math.abs(a.bpm - b) <= 1), `expected ~${bpm} BPM, got ${a.bpm}`)
    assert.equal(a.gridType, 'steady')
    const unit = a.bpm > bpm * 1.5 ? period / 2 : period
    const off = a.beats.filter((t) => {
      const r = (((t - offset) % unit) + unit) % unit
      return Math.min(r, unit - r) > 0.03
    })
    assert.ok(off.length <= 2, `${off.length} beats off the grid at ${bpm} BPM`)
    assert.ok(a.drop, `expected a drop at ${bpm} BPM`)
    const dropTime = offset + 12 * 4 * period
    assert.ok(Math.abs(a.drop.time - dropTime) < period * 1.1, `drop at ${a.drop.time}, expected ${dropTime}`)
    assert.ok(a.barEnergy.length > 10)
  }
})

test('reports no drop for a track at constant energy', () => {
  const { samples } = musicAudio({ bpm: 120, duration: 50, dropBar: null, sampleRate: MUSIC_SAMPLE_RATE })
  const a = analyzeMusic(samples, { sampleRate: MUSIC_SAMPLE_RATE })
  assert.equal(a.drop, null)
  assert.ok(Math.abs(a.bpm - 120) <= 1)
})

test('analyses music given at 44.1 kHz the same way', () => {
  const { samples } = musicAudio({ bpm: 128, duration: 40, dropBar: 8, sampleRate: 44100 })
  const a = analyzeMusic(samples, { sampleRate: 44100 })
  assert.ok(Math.abs(a.bpm - 128) <= 1 || Math.abs(a.bpm - 64) <= 1, `got ${a.bpm}`)
  assert.ok(a.drop)
})

test('tempo fit treats half and double time as equivalent', () => {
  assert.equal(tempoFit(140, [130, 175]), 1)
  assert.ok(tempoFit(70, [130, 175]) > 0.8)
  assert.ok(tempoFit(100, [130, 175]) < 0.2)
})

function fakeTrack(o) {
  const period = 60 / (o.bpm || 120)
  const duration = o.duration || 180
  const beats = []
  for (let t = 0.2; t < duration; t += period) beats.push(Number(t.toFixed(3)))
  return { period, beats, downbeatPhase: 0, duration, drop: null, peakTime: 30, loudnessDb: -10, ...o }
}

test('starts on a downbeat shortly before the drop and returns an edit-relative beat grid', () => {
  const track = fakeTrack({ bpm: 140, drop: { time: 0, beat: 96, riseDb: 9 } })
  track.drop.time = track.beats[96]
  assert.equal(startBeatFor(track, 'hype', 30), 92, 'one bar before the drop')
  assert.equal(startBeatFor(track, 'balanced', 30), 88, 'two bars')
  assert.equal(startBeatFor(track, 'cinematic', 30), 80, 'four bars')
  const seg = planMusicSegment(track, { editDuration: 30, style: 'hype' })
  assert.equal(seg.start, track.beats[92])
  assert.equal(seg.beats[0], 0)
  assert.ok(Math.abs(seg.dropOffset - 4 * track.period) < 0.01)
  assert.ok(seg.beats[seg.beats.length - 1] >= 30)
  // A drop near the end moves the start earlier so the music covers the edit.
  const late = fakeTrack({ bpm: 120, duration: 100, drop: { time: 0, beat: 180, riseDb: 9 } })
  late.drop.time = late.beats[180]
  const s = startBeatFor(late, 'hype', 60)
  assert.ok(late.beats[s] + 60 <= late.duration)
  assert.equal(s % 4, 0)
  // No drop: lead into the loudest section.
  const calm = fakeTrack({ bpm: 120, peakTime: 40 })
  assert.equal(calm.beats[startBeatFor(calm, 'hype', 20)] <= 40, true)
})

test('musicGainDb sits the bed under the action', () => {
  assert.equal(musicGainDb({ loudnessDb: -9 }), -8)
  assert.equal(musicGainDb({ loudnessDb: -40 }), 12, 'clamped at +12')
})
