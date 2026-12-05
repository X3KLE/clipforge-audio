import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeEvents, createFeatureExtractor, detectEvents, levelingGainDb, resample } from '../dist/index.js'
import { gameplayAudio } from './helpers.mjs'

const bursts = [
  { at: 10, shots: 6, interval: 0.11 },
  { at: 30, shots: 9, interval: 0.1 },
  { at: 47, shots: 3, interval: 0.25 }
]
const burstEnds = bursts.map((b) => b.at + (b.shots - 1) * b.interval)
const dings = [20, 38, 55]

test('finds gunfire bursts at their end, ignores tonal dings, and ranks the longest burst first', () => {
  const r = analyzeEvents(gameplayAudio({ duration: 60, bursts, dings }), { sampleRate: 48000 })
  assert.equal(r.stats.silent, false)
  for (const end of burstEnds) assert.ok(r.moments.some((m) => Math.abs(m.time - end) < 0.35), `no moment near ${end}: ${r.moments.map((m) => m.time)}`)
  for (const d of dings) {
    assert.ok(!r.moments.some((m) => Math.abs(m.time - d) < 1), `ding at ${d}s became a moment`)
    assert.ok(!r.events.some((e) => Math.abs(e.time - d) < 0.2), `ding at ${d}s became an event`)
  }
  const best = r.moments.slice().sort((a, b) => b.score - a.score)[0]
  assert.ok(Math.abs(best.time - burstEnds[1]) < 0.35, `strongest moment should be the 9-shot burst, got ${best.time}`)
  assert.equal(r.bursts.length, 3)
  // Every shot is an event (a noisy decay can add a weak extra one).
  for (const b of bursts) for (let k = 0; k < b.shots; k++) {
    const t = b.at + k * b.interval
    assert.ok(r.events.some((e) => Math.abs(e.time - t) < 0.05), `no event for the shot at ${t}`)
  }
  assert.ok(Number.isFinite(r.stats.eventPeakDb))
  assert.equal(r.curves, undefined)
})

test('works the same on a very quiet capture (about 48 dB lower)', () => {
  const b = [{ at: 12, shots: 5, interval: 0.12 }]
  const loud = gameplayAudio({ duration: 30, bursts: b, floorDb: -40 })
  const quiet = loud.map((v) => v * 0.004)
  for (const s of [loud, quiet]) {
    const r = analyzeEvents(s, { sampleRate: 48000 })
    assert.ok(r.moments.some((m) => Math.abs(m.time - 12.48) < 0.35), `moments ${r.moments.map((m) => m.time)}`)
  }
})

test('silence produces no moments and is flagged as silent', () => {
  const r = analyzeEvents(new Float32Array(48000 * 20), { sampleRate: 48000 })
  assert.equal(r.stats.silent, true)
  assert.equal(r.moments.length, 0)
  assert.equal(r.events.length, 0)
  const tiny = detectEvents(createFeatureExtractor().finish())
  assert.equal(tiny.moments.length, 0)
})

test('rejectTonal: false keeps tonal sounds such as dings', () => {
  const s = gameplayAudio({ duration: 40, bursts: [{ at: 10, shots: 4 }], dings: [25] })
  const strict = analyzeEvents(s, { sampleRate: 48000 })
  const loose = analyzeEvents(s, { sampleRate: 48000, rejectTonal: false })
  assert.ok(!strict.events.some((e) => Math.abs(e.time - 25) < 0.2))
  assert.ok(loose.events.some((e) => Math.abs(e.time - 25) < 0.2), 'the ding counts when tonal sounds are kept')
})

test('curves: level, noise floor and rejected onsets for plotting', () => {
  const r = analyzeEvents(gameplayAudio({ duration: 30, bursts: [{ at: 10, shots: 4 }], dings: [20] }), { sampleRate: 48000, curves: true })
  assert.ok(r.curves)
  assert.equal(r.curves.levelDb.length, r.curves.floorDb.length)
  assert.ok(Math.abs(r.curves.levelDb.length * r.curves.step - 30) < 0.5)
  // The floor sits near the -58 dB noise bed, well under the shots.
  const floorMid = r.curves.floorDb[Math.floor(r.curves.floorDb.length / 2)]
  assert.ok(floorMid < -50 && floorMid > -70, `floor ${floorMid}`)
  assert.ok(r.curves.rejected.some(([t]) => Math.abs(t - 20) < 0.2), 'the ding is listed as rejected')
})

test('the same audio at 16 kHz, 44.1 kHz and 48 kHz gives the same moments', () => {
  const base = gameplayAudio({ duration: 30, bursts: [{ at: 8, shots: 5 }, { at: 20, shots: 7, interval: 0.1 }], sampleRate: 48000 })
  const at48 = analyzeEvents(base, { sampleRate: 48000 }).moments.map((m) => m.time)
  const at16 = analyzeEvents(resample(base, 48000, 16000), { sampleRate: 16000 }).moments.map((m) => m.time)
  const at44 = analyzeEvents(resample(base, 48000, 44100), { sampleRate: 44100 }).moments.map((m) => m.time)
  assert.equal(at48.length, 2)
  for (const other of [at16, at44]) {
    assert.equal(other.length, at48.length)
    other.forEach((t, i) => assert.ok(Math.abs(t - at48[i]) < 0.2, `${t} vs ${at48[i]}`))
  }
})

test('levelingGainDb brings event peaks to the target', () => {
  assert.equal(levelingGainDb({ eventPeakDb: -30, medianDb: -60 }), 16)
  assert.equal(levelingGainDb({ eventPeakDb: -2, medianDb: -20 }, -14), -8, 'clamped at -8 dB')
  assert.equal(levelingGainDb({ eventPeakDb: null, medianDb: -50 }), 17)
  assert.equal(levelingGainDb(null), 0)
})
