// End-to-end demo on synthetic media only: no recordings, no music files, nothing downloaded.
//
//   npm run build && npm run demo            -> writes demo-out/before.mp4 and demo-out/after.mp4
//   node examples/demo.mjs out --docs        -> also refreshes docs/events.svg and docs/music.svg
//
// Two fake "gameplay" recordings are made from FFmpeg test patterns. Their audio has a noise bed,
// gunshot-like bursts at known times and tonal "ding" decoys. The second has a 12 dB lower noise bed,
// and the same thresholds work on both because each is measured against its own floor. A synthetic
// 128 BPM track with a drop at bar 8 is the music.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeMusicFile, makeHighlights, plotEvents, plotMusic, probe, renderAnnotated, scanEvents } from '../dist/index.js'
import { makeGameplayVideo, makeMusicFile } from '../test/helpers.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const writeDocs = args.includes('--docs')
const outDir = path.resolve(args.find((a) => !a.startsWith('--')) ?? 'demo-out')
fs.mkdirSync(outDir, { recursive: true })
const log = (...m) => console.log(...m)

log('Making synthetic media…')
const loud = await makeGameplayVideo(outDir, 'gameplay-a.mp4', {
  duration: 60,
  size: '1280x720',
  pattern: 'testsrc2',
  bursts: [
    { at: 6, shots: 3, interval: 0.14 },
    { at: 14, shots: 7, interval: 0.09 },
    { at: 16, shots: 4, interval: 0.11 },
    { at: 31, shots: 2, interval: 0.3 },
    { at: 44, shots: 9, interval: 0.08 },
    { at: 46.5, shots: 5, interval: 0.1 }
  ],
  dings: [10, 25, 38, 52]
})
const quiet = await makeGameplayVideo(outDir, 'gameplay-b.mp4', {
  duration: 45,
  size: '1280x720',
  pattern: 'testsrc',
  floorDb: -70,
  bursts: [
    { at: 8, shots: 6, interval: 0.1 },
    { at: 27, shots: 8, interval: 0.09 },
    { at: 29, shots: 3, interval: 0.12 }
  ],
  dings: [18, 36]
})
const music = makeMusicFile(outDir, 'music.wav', { bpm: 128, duration: 90, dropBar: 8 })

log('Detecting events…')
const scan = await scanEvents(loud, { curves: true })
log(`  ${path.basename(loud)}: ${scan.events.length} events, ${scan.bursts.length} bursts, ${scan.moments.length} moments; floor ≈ ${scan.stats.medianDb.toFixed(1)} dB`)
const quietScan = await scanEvents(quiet)
log(`  ${path.basename(quiet)}: ${quietScan.events.length} events, ${quietScan.bursts.length} bursts, ${quietScan.moments.length} moments; floor ≈ ${quietScan.stats.medianDb.toFixed(1)} dB`)

log('Analysing music…')
const track = await analyzeMusicFile(music)
log(`  ${track.bpm} BPM (${track.gridType}), drop at ${track.drop ? `${track.drop.time.toFixed(2)} s` : 'none'}`)

if (writeDocs) {
  const docs = path.join(root, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, 'events.svg'), plotEvents(scan, { title: 'Synthetic gameplay recording: gunshot bursts are detected, tonal dings are rejected' }))
  fs.writeFileSync(path.join(docs, 'music.svg'), plotMusic(track, { title: 'Synthetic 128 BPM track: beat grid, bars and drop' }))
  log(`  wrote docs/events.svg and docs/music.svg`)
}

log('Rendering before.mp4 (the recording with its detections drawn on)…')
const info = await probe(loud)
await renderAnnotated(loud, scan, path.join(outDir, 'before.mp4'), { sourceWidth: info.width, beats: [] })

let lastShown = ''
log('Rendering after.mp4 (a 20 s beat-synced highlight edit)…')
const result = await makeHighlights([loud, quiet], path.join(outDir, 'after.mp4'), {
  music,
  style: 'hype',
  maxDuration: 20,
  format: { width: 1280, height: 720 },
  onProgress: (stage, ratio) => {
    const shown = `${stage} ${Math.floor(ratio * 4) * 25}%`
    if (shown !== lastShown) log(`  ${(lastShown = shown)}`)
  }
})
log(`  ${result.plan.clips.length} clips, ${result.seconds.toFixed(2)} s, ${result.encoder}, loudness ${result.loudness.applied ? `${result.loudness.gainDb >= 0 ? '+' : ''}${result.loudness.gainDb.toFixed(1)} dB to -14 LUFS` : 'unchanged'}, rendered in ${(result.renderMs / 1000).toFixed(1)} s`)
for (const c of result.plan.clips) log(`    ${c.timelineStart.toFixed(2).padStart(6)} s  source ${c.sourceIndex} @ ${c.sourceIn.toFixed(2)} s  score ${c.score}${c.slowmo ? '  slow-mo finale' : ''}`)
log(`Done: ${path.join(outDir, 'before.mp4')} and ${path.join(outDir, 'after.mp4')}`)
