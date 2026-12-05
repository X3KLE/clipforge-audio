import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildRenderGraph, frameLayout, framing, probe, renderAnnotated, renderPlan, runFfmpeg, scanEvents } from '../dist/index.js'
import { makeGameplayVideo, makeMusicFile, tempDir } from './helpers.mjs'

const clip = (o) => ({ candidateId: 'x', sourceIndex: 0, sourceIn: 2, duration: 2, timelineStart: 0, hits: [1], score: 80, label: null, transitionIn: 'cut', effects: [], slowmo: false, fadeIn: 0, fadeOut: 0, ...o })

/** Exact frame count, by decoding to tiny grey frames and counting bytes. */
async function countFrames(dir, file) {
  const raw = path.join(dir, `${path.basename(file)}.raw`)
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0:v:0', '-vf', 'scale=8:8,format=gray', '-f', 'rawvideo', raw])
  return fs.statSync(raw).size / 64
}

test('lays clips out on exact frame boundaries with no gaps', () => {
  const layout = frameLayout([clip({ timelineStart: 0, duration: 0.4285 }), clip({ timelineStart: 0.4285, duration: 0.857 }), clip({ timelineStart: 1.2855, duration: 0.4285 })])
  assert.deepEqual(layout.map((l) => l.startFrame), [0, 26, 77])
  assert.equal(layout[0].frames + layout[1].frames, 77)
  assert.equal(layout.reduce((a, l) => a + l.frames, 0), Math.round(1.714 * 60))
  assert.deepEqual(frameLayout([clip({ duration: 1 })], 30).map((l) => l.frames), [30])
})

test('fills 16:9 output from 16:9 footage and pads other shapes over a blurred background', () => {
  assert.equal(framing({ width: 1920, height: 1080 }, { width: 1974, height: 1080 }).composite, false)
  const vertical = framing({ width: 1080, height: 1920 }, { width: 1974, height: 1080 })
  assert.equal(vertical.composite, true)
  assert.ok(vertical.background.some((f) => f.startsWith('boxblur')))
  assert.equal(framing({ width: 1920, height: 1080 }, { width: 1040, height: 806 }).composite, true, 'a 4:3 window keeps its whole frame')
})

test('builds punch-ins, flashes, shake, transitions and the music mix into the graph', () => {
  const sources = [{ file: 'a.mp4', audioTrack: 1, width: 1974, height: 1080, gainDb: 12 }, { file: 'b.mp4', hasAudio: false }]
  const plan = {
    style: 'hype',
    clips: [
      clip({ fadeIn: 0.15, transitionIn: 'fadein', effects: [{ type: 'punch', at: 1, amount: 0.16 }, { type: 'flash', at: 1, amount: 0.32 }] }),
      clip({ sourceIndex: 1, timelineStart: 2, transitionIn: 'zoom', effects: [{ type: 'punch', at: 0.8, amount: 0.16 }, { type: 'shake', at: 0.8, amount: 1 }], fadeOut: 0.7 })
    ]
  }
  const g = buildRenderGraph(plan, sources, { music: { file: 'm.mp3', start: 30, gainDb: -4 } })
  const fc = g.filterComplex
  assert.match(fc, /\[0:a:1\]/, 'uses the chosen audio track')
  assert.match(fc, /volume=12\.00dB/, 'levels quiet source audio')
  assert.match(fc, /zoompan=z='min\(1\.4,1\+0\.160\*if\(lt\(it,1\.0000\)/)
  assert.match(fc, /eq=brightness='0\.320\*if\(gte\(t,1\.0000\)/)
  assert.match(fc, /sin\(it\*71\)/, 'shake on the second clip')
  assert.match(fc, /anullsrc/, 'a silent source gets a silent bed')
  assert.match(fc, /concat=n=2:v=1:a=1\[vout\]\[game\]/)
  assert.match(fc, /\[music\]\[gamekey\]sidechaincompress/)
  assert.match(fc, /fade=t=out/)
  assert.equal(g.totalFrames, 240)
  assert.ok(g.inputs.includes('30.000'), 'music starts at the chosen offset')
  const noDuck = buildRenderGraph(plan, sources, { music: { file: 'm.mp3', duck: false } })
  assert.doesNotMatch(noDuck.filterComplex, /sidechaincompress/)
  assert.throws(() => buildRenderGraph({ style: 'hype', clips: [clip({ sourceIndex: 5 })] }, sources), /source 5/)
  assert.throws(() => buildRenderGraph({ style: 'hype', clips: [] }, sources), /no clips/)
})

test('slows the finale hit down without changing the clip length, and re-times later effects', () => {
  const plan = { style: 'hype', clips: [clip({ duration: 4, hits: [1.5, 2.6], slowmo: true, effects: [{ type: 'punch', at: 1.5, amount: 0.16 }, { type: 'flash', at: 2.6, amount: 0.24 }] })] }
  const fc = buildRenderGraph(plan, [{ file: 'a.mp4' }]).filterComplex
  assert.match(fc, /setpts='\(if\(lt\(T,1\.5000\),T,if\(lt\(T,1\.9500\),1\.5000\+2\*\(T-1\.5000\),T\+0\.4500\)\)\)\/TB'/)
  assert.match(fc, /asetrate=24000,aresample=48000/)
  assert.match(fc, /if\(gte\(t,3\.0500\)/, 'the flash after the ramp moves 0.45 s later')
  assert.equal(buildRenderGraph(plan, [{ file: 'a.mp4' }]).totalFrames, 240)
})

test('labels are drawn only with a font, and stripped of filtergraph syntax', () => {
  const plan = { style: 'hype', clips: [clip({ label: "DOUBLE: it's [on];" })] }
  assert.doesNotMatch(buildRenderGraph(plan, [{ file: 'a.mp4' }]).filterComplex, /drawtext/)
  const fc = buildRenderGraph(plan, [{ file: 'a.mp4' }], { fontFile: 'C:\\fonts\\a b.ttf' }).filterComplex
  assert.match(fc, /drawtext=fontfile='C\\:\/fonts\/a b\.ttf':text='DOUBLE its on'/)
})

test('renders a frame-exact edit with music and normalised loudness', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const video = await makeGameplayVideo(dir, 'gameplay.mp4', { duration: 20, bursts: [{ at: 4, shots: 4 }, { at: 12, shots: 5 }] })
  const music = makeMusicFile(dir, 'music.wav', { bpm: 120, duration: 30 })
  const info = await probe(video)
  const plan = {
    style: 'hype',
    clips: [
      clip({ sourceIn: 2, duration: 2.5, timelineStart: 0, hits: [2], fadeIn: 0.15, transitionIn: 'fadein', effects: [{ type: 'punch', at: 2, amount: 0.16 }, { type: 'flash', at: 2, amount: 0.3 }] }),
      clip({ sourceIn: 10, duration: 3, timelineStart: 2.5, hits: [1.9], slowmo: true, transitionIn: 'flash', fadeOut: 0.7, effects: [{ type: 'punch', at: 1.9, amount: 0.16 }] })
    ]
  }
  const out = path.join(dir, 'edit.mp4')
  const result = await renderPlan(plan, [{ ...info, gainDb: 6 }], out, { format: { width: 640, height: 360 }, encoder: 'libx264', music: { file: music, start: 1, gainDb: -2 } })
  assert.equal(await countFrames(dir, out), 330, '5.5 s at 60 fps, frame exact')
  const outInfo = await probe(out)
  assert.equal(outInfo.width, 640)
  assert.equal(outInfo.audioTracks, 1)
  assert.equal(result.loudness.applied, true)
  const stderr = await runFfmpeg(['-hide_banner', '-nostats', '-i', out, '-af', 'ebur128', '-f', 'null', '-'])
  const lufs = Number(/I:\s+(-?[0-9.]+) LUFS\s*\n\s*Threshold/.exec(stderr)?.[1])
  assert.ok(Math.abs(lufs + 14) < 1.5, `integrated loudness ${lufs} LUFS should be near -14`)
  assert.ok(!fs.existsSync(`${out}.loudness.mp4`), 'no temp file left behind')
})

test('renders the annotated "before" video at the source length', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const video = await makeGameplayVideo(dir, 'g.mp4', { duration: 8, bursts: [{ at: 3, shots: 4 }] })
  const info = await probe(video)
  const scan = await scanEvents(video, { info })
  const out = path.join(dir, 'annotated.mp4')
  await renderAnnotated(video, scan, out, { sourceWidth: info.width, beats: [0.5, 1, 1.5] })
  const o = await probe(out)
  assert.equal(o.width, 320)
  assert.ok(o.height > 180, 'a strip is added under the picture')
  assert.ok(Math.abs(o.duration - 8) < 0.2)
  assert.equal(o.audioTracks, 1)
})
