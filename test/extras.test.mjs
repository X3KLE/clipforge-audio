import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { analyzeEvents, analyzeMusic, makeHighlights, MUSIC_SAMPLE_RATE, plotEvents, plotMusic, probe, visualMultiplier } from '../dist/index.js'
import { gameplayAudio, makeGameplayVideo, makeMusicFile, musicAudio, tempDir } from './helpers.mjs'

const exec = promisify(execFile)
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js')

test('visual check pushes black and frozen screens down', () => {
  assert.equal(visualMultiplier({ frames: 10, meanLuma: 5, motion: 20, staticFraction: 0 }), 0.3)
  assert.equal(visualMultiplier({ frames: 10, meanLuma: 120, motion: 0.5, staticFraction: 0.9 }), 0.4)
  assert.equal(visualMultiplier({ frames: 10, meanLuma: 120, motion: 1, staticFraction: 0.2 }), 0.7)
  assert.ok(visualMultiplier({ frames: 10, meanLuma: 120, motion: 25, staticFraction: 0 }) > 1)
  assert.equal(visualMultiplier(null), 1)
})

test('plots are self-contained SVG with every marker', () => {
  const det = analyzeEvents(gameplayAudio({ duration: 30, bursts: [{ at: 10, shots: 5 }], dings: [20] }), { sampleRate: 48000, curves: true })
  const svg = plotEvents(det, { title: 'a <b> & "c"' })
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, /<\/svg>$/)
  assert.match(svg, /a &lt;b&gt; &amp; &quot;c&quot;/, 'titles are escaped')
  assert.ok((svg.match(/stroke="#cf222e"/g) || []).length >= det.events.length, 'one red mark per event')
  assert.match(svg, /noise floor/)
  assert.doesNotMatch(svg, /NaN|undefined/)
  assert.throws(() => plotEvents({ ...det, curves: undefined }), /curves: true/)
  const { samples } = musicAudio({ bpm: 128, duration: 40, dropBar: 8, sampleRate: MUSIC_SAMPLE_RATE })
  const msvg = plotMusic(analyzeMusic(samples, { sampleRate: MUSIC_SAMPLE_RATE }), { theme: 'dark' })
  assert.match(msvg, /drop \+/)
  assert.match(msvg, /BPM/)
  assert.doesNotMatch(msvg, /NaN|undefined/)
})

test('makeHighlights: scan, music, plan and render in one call, with every cut on the beat', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const a = await makeGameplayVideo(dir, 'a.mp4', { duration: 24, bursts: [{ at: 5, shots: 6, interval: 0.1 }, { at: 16, shots: 4 }], dings: [10] })
  const b = await makeGameplayVideo(dir, 'b.mp4', { duration: 18, bursts: [{ at: 9, shots: 8, interval: 0.1 }] })
  const music = makeMusicFile(dir, 'music.wav', { bpm: 128, duration: 60, dropBar: 8 })
  const out = path.join(dir, 'edit.mp4')
  const stages = new Set()
  const r = await makeHighlights([a, b], out, { music, maxDuration: 12, format: { width: 320, height: 180 }, encoder: 'libx264', fps: 30, onProgress: (s) => stages.add(s) })
  assert.ok(fs.existsSync(out))
  assert.ok(r.plan.clips.length >= 2)
  assert.ok(r.plan.totalDuration <= 12.01)
  assert.ok(r.music && Math.abs(r.music.bpm - 128) <= 1)
  const beats = r.music.segment.beats
  for (const c of r.plan.clips) assert.ok(beats.some((t0) => Math.abs(t0 - c.timelineStart) < 0.002), `cut at ${c.timelineStart} is off the beat`)
  assert.ok(new Set(r.plan.clips.map((c) => c.sourceIndex)).size === 2, 'both recordings are used')
  for (const s of ['scan', 'music', 'encode']) assert.ok(stages.has(s), `progress for ${s}`)
  const info = await probe(out)
  assert.ok(Math.abs(info.duration - r.seconds) < 0.1)
})

test('CLI: help, events, beats and highlights', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const run = (...args) => exec(process.execPath, [CLI, ...args], { cwd: dir })
  const help = await run('--help')
  assert.match(help.stdout, /clipforge-audio \d+\.\d+\.\d+/)
  assert.match(help.stdout, /highlights <video\.\.\.>/)
  await assert.rejects(run('frobnicate'), (e) => e.code === 2 && /Unknown command/.test(e.stderr))

  const video = await makeGameplayVideo(dir, 'g.mp4', { duration: 16, bursts: [{ at: 4, shots: 5 }, { at: 11, shots: 6, interval: 0.1 }] })
  const music = makeMusicFile(dir, 'm.wav', { bpm: 128, duration: 40, dropBar: 6 })
  const ev = JSON.parse((await run('events', video, '--json', '--plot', 'events.svg')).stdout)
  assert.equal(ev.moments.length, 2)
  assert.equal(ev.curves, undefined, 'curves stay out of the JSON')
  assert.match(fs.readFileSync(path.join(dir, 'events.svg'), 'utf8'), /<svg/)
  const beats = await run('beats', music)
  assert.match(beats.stdout, /128(\.\d)? BPM/)
  assert.match(beats.stdout, /Drop at/)
  const hl = await run('highlights', video, '--music', music, '-o', 'out.mp4', '--duration', '8', '--encoder', 'libx264', '--format', 'square', '--no-visual-check')
  assert.match(hl.stdout, /out\.mp4: \d+ clips/)
  const info = await probe(path.join(dir, 'out.mp4'))
  assert.equal(info.width, 1080)
  assert.equal(info.height, 1080)
  await assert.rejects(run('highlights', video), (e) => e.code === 2 && /-o/.test(e.stderr))
})
