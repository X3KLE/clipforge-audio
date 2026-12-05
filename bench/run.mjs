// Benchmarks for the hot paths. Run with `npm run bench`. Wall-clock on this machine: compare runs, not machines.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeEvents, analyzeMusic, collectCandidates, MUSIC_SAMPLE_RATE, planHighlights, resample, scanEvents } from '../dist/index.js'
import { gameplayAudio, musicAudio, writeWav } from '../test/helpers.mjs'

const rows = []
async function time(name, fn, { runs = 3, per = null } = {}) {
  await fn() // warm up
  const times = []
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    await fn()
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  const ms = times[Math.floor(times.length / 2)]
  rows.push({ benchmark: name, median: ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(1)} ms`, throughput: per ? per(ms) : '' })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfa-bench-'))
try {
  const minutes = 10
  const bursts = []
  for (let t = 5; t < minutes * 60 - 5; t += 9) bursts.push({ at: t, shots: 3 + (t % 7), interval: 0.1 })
  const game16 = gameplayAudio({ duration: minutes * 60, sampleRate: 16000, bursts, dings: [33, 120, 401] })
  const game48 = gameplayAudio({ duration: 60, sampleRate: 48000, bursts: bursts.slice(0, 6) })
  const realtime = (seconds) => (ms) => `${Math.round(seconds / (ms / 1000))}× real time`

  await time(`events: ${minutes} min in memory (16 kHz)`, () => analyzeEvents(game16, { sampleRate: 16000 }), { per: realtime(minutes * 60) })
  const wav = path.join(tmp, 'game.wav')
  writeWav(wav, game16, 16000)
  await time(`events: ${minutes} min from a file (FFmpeg decode + detect)`, () => scanEvents(wav, { track: 0 }), { per: realtime(minutes * 60) })
  await time('resample: 60 s, 48 → 16 kHz', () => resample(game48, 48000, 16000), { per: realtime(60) })

  const { samples } = musicAudio({ bpm: 128, duration: 180, dropBar: 24, sampleRate: MUSIC_SAMPLE_RATE })
  await time('music: 3 min track (tempo, beats, bars, drop)', () => analyzeMusic(samples, { sampleRate: MUSIC_SAMPLE_RATE }), { per: realtime(180) })

  const scans = [analyzeEvents(game16, { sampleRate: 16000 })]
  const pool = collectCandidates(scans)
  const period = 60 / 128
  const beats = Array.from({ length: 200 }, (_, i) => i * period)
  await time(`plan: ${pool.length} candidates → 60 s beat-synced edit`, () => planHighlights(pool, [{ duration: minutes * 60 }], { maxDuration: 60, style: 'hype', beatGrid: { period, beats } }), { runs: 20 })

  console.table(rows)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
