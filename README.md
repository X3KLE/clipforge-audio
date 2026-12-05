# clipforge-audio

[![CI](https://github.com/X3KLE/clipforge-audio/actions/workflows/ci.yml/badge.svg)](https://github.com/X3KLE/clipforge-audio/actions/workflows/ci.yml)
![license: MIT](https://img.shields.io/badge/license-MIT-blue)
![node: >=20.19](https://img.shields.io/badge/node-%3E%3D20.19-brightgreen)

Finds gunshots and other sound events in a recording by comparing each sound with **that recording's own noise floor**. Finds the tempo, beat grid, bar lines and **the drop** in a music track. Then cuts a **beat-synced highlight edit** with a single FFmpeg pass.

It is a TypeScript library plus a CLI, with no runtime dependencies besides FFmpeg.

![Event detection on a synthetic recording: level, rolling noise floor, detected shots, rejected tonal sounds and scored highlight moments](docs/events.svg)

![Music analysis of a synthetic 128 BPM track: per-bar energy, beat grid, bar lines and the drop](docs/music.svg)

*Both plots come from `npm run demo -- out --docs`, which runs on synthetic audio. Red lines are detected shots and grey lines are rejected tonal sounds (UI dings). Yellow markers are highlight moments with their scores.*

## Why measure against the noise floor?

A fixed loudness threshold works for one recording and fails on the next. Capture gain, game volume, microphone and compression all shift the level, so a shot can peak at -20 dBFS in one file and at -45 dBFS in another. A threshold set for the loud file misses everything in the quiet one. A threshold set for the quiet file fires on every footstep in the loud one.

clipforge-audio measures everything relative to the recording itself:

- **Rolling noise floor.** The 20th percentile of the level over ±5 s. An event must peak at least `minRiseDb` (8 dB) above the floor *at that moment*, so a noisy stretch doesn't produce a run of false events.
- **Onset strength.** Spectral flux, scored as robust z-scores (median/MAD over ±10 s). An onset needs `onsetThreshold` (5) deviations above what's typical *for this recording*.
- **Noise-likeness.** Gunshots, explosions and impacts are broadband. UI dings, coins, chimes and notification sounds are tonal. The spectral flatness after each attack (250 Hz–6 kHz) weights every event, so tonal sounds get rejected. To keep them (claps, hits, door slams) pass `rejectTonal: false` or `--keep-tonal`.

The same defaults then work on a hot capture and on one sitting at -60 dB. The demo shows this with two recordings whose noise beds differ by 12 dB.

Events group into **bursts** (a spray, a flurry; gaps ≤ 0.8 s) and bursts group into **clusters** (a fight; gaps ≤ 4 s). The end of each burst is a candidate **moment**. Moments are scored by the burst's weight, the size of the fight around it, how sharp the attack is, whether firing then stops, and how much low-end boom there is. The score is a rank within the recording blended with absolute strength. A recording's best fight therefore scores high even when the whole recording is quiet.

## Install

```sh
npm install clipforge-audio
# FFmpeg: any one of these
npm install ffmpeg-static        # a bundled binary (optional peer dependency)
export FFMPEG_PATH=/path/to/ffmpeg
# …or have `ffmpeg` on your PATH
```

Requires Node.js 20.19 or newer. FFmpeg is looked up in this order: `setFfmpegPath()`, then `FFMPEG_PATH`, then `ffmpeg-static` if installed, then `ffmpeg` on the PATH. `ffprobe` is not needed.

## CLI

```sh
# Sound events and highlight moments (add --json for everything, --plot for an SVG like the one above)
npx clipforge-audio events gameplay.mp4 --plot events.svg

# Tempo, beats, bars and the drop
npx clipforge-audio beats track.mp3 --plot music.svg

# A 30 s beat-synced edit of one or more recordings, cut to a music track
npx clipforge-audio highlights a.mp4 b.mp4 --music track.mp3 -o edit.mp4 --style hype --duration 30

# The "before" video: the original with every detected event drawn along a timeline strip
npx clipforge-audio annotate gameplay.mp4 -o before.mp4
```

Run `npx clipforge-audio --help` for every option. Usage errors exit with code 2.

## Library

```js
import { scanEvents, analyzeMusicFile, makeHighlights, plotEvents } from 'clipforge-audio'

// 1. Events in a file (FFmpeg decodes and resamples to 16 kHz mono as a stream; memory stays flat).
const scan = await scanEvents('gameplay.mp4', { curves: true })
console.log(scan.stats.medianDb, scan.events.length, scan.moments.map((m) => [m.time, m.score]))
fs.writeFileSync('events.svg', plotEvents(scan))

// 2. Music: tempo, beat grid, bar phase, drop.
const music = await analyzeMusicFile('track.mp3')
console.log(music.bpm, music.drop?.time, music.beats.length)

// 3. Everything at once: scan, visual check, plan, render, loudness.
const result = await makeHighlights(['a.mp4', 'b.mp4'], 'edit.mp4', {
  music: 'track.mp3',
  style: 'hype', // or 'balanced' | 'cinematic'
  maxDuration: 30,
  format: 'vertical', // or 'landscape' | 'square' | { width, height }
  onProgress: (stage, ratio) => console.log(stage, ratio)
})
console.log(result.plan.clips, result.encoder, result.loudness)
```

You already have samples in memory? The analysers take any sample rate. Other rates are resampled with a band-limited polyphase filter.

```js
import { analyzeEvents, analyzeMusic } from 'clipforge-audio'
const detection = analyzeEvents(float32Samples, { sampleRate: 48000 })
const track = analyzeMusic(float32Samples, { sampleRate: 44100 })
```

### API overview

| Area | Exports |
| --- | --- |
| Events | `scanEvents(file, opts)`, `analyzeEvents(samples, { sampleRate })`, `createFeatureExtractor()` + `detectEvents(features, opts)` for streaming, `levelingGainDb(stats)` |
| Music | `analyzeMusicFile(file)`, `analyzeMusic(samples, { sampleRate })`, `planMusicSegment(track, { editDuration, style })`, `startBeatFor`, `tempoFit`, `musicGainDb` |
| Planning | `collectCandidates(scans)`, `planHighlights(pool, sources, { maxDuration, style, beatGrid })`, `STYLE_PRESETS` |
| Rendering | `renderPlan(plan, sources, output, opts)`, `buildRenderGraph(...)` (the FFmpeg filtergraph, without running it), `renderAnnotated(...)`, `normalizeLoudness(file)`, `detectEncoder()`, `frameLayout`, `framing`, `FORMATS` |
| One call | `makeHighlights(videos, output, opts)` |
| Visual check | `rescoreByVisuals(file, moments)`, `inspectMoment`, `visualMultiplier`: push black and frozen screens down the ranking |
| Plots | `plotEvents(detection)`, `plotMusic(track)`: self-contained SVG, light or dark |
| FFmpeg | `probe`, `streamPcm`, `decodeAudio`, `pickAudioTrack`, `runFfmpeg`, `setFfmpegPath`, `ffmpegPath` |
| DSP | `createFFT`, `createRealFFT`, `resample`, `rollingPercentile`, `quantiles`, `percentile`, `hannWindow` |

Every long-running call takes an `AbortSignal` as `signal`. Aborting kills FFmpeg and waits for it to exit before the promise rejects. Everything is typed. Explore the `.d.ts` files or your editor's completions for the full option lists.

### What the edit does

- **Every cut lands on a beat.** So does the first hit of every clip. The music starts on a downbeat one, two or four bars (by style) before its drop, so the edit builds into it.
- **Ordering**: the second-best moment opens, the best closes. Selection is greedy, with diversity penalties so one recording or one fight can't fill the whole edit.
- **Styles**:
  - `hype`: punch-in zooms, flashes, shake on multi-kills, a slow-motion finale ramp with the audio dropped an octave.
  - `balanced`: lighter effects, hits on strong beats.
  - `cinematic`: longer clips, gentle punch-ins, no flashes, dips to black, a slow-motion finale and a four-bar music lead-in.
- **One FFmpeg pass.** The layout is frame-exact, so clips butt together with no gaps or dropped frames. Footage of a different shape sits over a blurred fill. The music is ducked under the game audio with a sidechain compressor, and there is a limiter at the end.
- **Loudness**: the output is measured, then gained straight to -14 LUFS (integrated), with a limiter catching the peaks.
- **Encoder**: the fastest one that works is picked: NVENC, then Quick Sync, then AMF, then libx264. A hardware encoder that fails mid-render falls back to libx264 once. Override it with `encoder` or `CLIPFORGE_ENCODER`.

## Make a before/after clip

```sh
git clone https://github.com/X3KLE/clipforge-audio && cd clipforge-audio
npm ci
npm run demo                       # writes demo-out/before.mp4 and demo-out/after.mp4
```

The demo builds everything from scratch with FFmpeg test patterns and generated audio. It needs no input files.

- **`before.mp4`**: the raw recording, with every detected event (red) and moment (yellow) marked along a timeline strip and a moving playhead. The border flashes on each detection.
- **`after.mp4`**: a 20 s beat-synced edit of two recordings, cut to a synthetic 128 BPM track that lands on its drop.

To make the same pair from your own footage:

```sh
npx clipforge-audio annotate my-recording.mp4 -o before.mp4
npx clipforge-audio highlights my-recording.mp4 --music my-track.mp3 -o after.mp4
```

## Performance

`npm run bench` gives the medians below. They are from one desktop machine running Node 24: compare runs, not machines.

| Benchmark | Median | Throughput |
| --- | --- | --- |
| Events, 10 min of audio in memory (16 kHz) | 416 ms | ~1,440× real time |
| Events, 10 min from a file (FFmpeg decode + detection) | 518 ms | ~1,160× real time |
| Resample 60 s, 48 → 16 kHz | 73 ms | ~820× real time |
| Music, 3 min track (tempo, beats, bars, drop) | 244 ms | ~740× real time |
| Plan a 60 s beat-synced edit from 66 candidates | 0.32 ms | |

How the analysis stays fast:

- The FFT for real input runs as one complex FFT of half the size.
- PCM goes straight from FFmpeg's stdout into typed arrays, with no per-sample parsing.
- Rolling percentiles run on a decimated grid, kept as a sorted typed array.
- The beat tracker precomputes its transition penalties and searches the rigid grid coarse-to-fine.

In an end-to-end render the encode dominates.

## Limitations

- **Audio alone can't tell your kills from your deaths.** It finds loud, broadband, sudden sounds: your shots, someone else's shots, explosions, a door slamming. Pairing it with a visual or game-event signal is up to you. `rescoreByVisuals` only demotes black, frozen and loading screens.
- **Heavy background music during gameplay** lowers precision. A kick drum is a transient too. The tonal check helps with melodic content, but not with drums.
- **Beat tracking assumes steady, mostly 4/4 music.** Rubato, tempo changes and odd meters will get a best-fit grid. Drop detection looks for the biggest 8-beat energy jump of at least 3 dB, so a track without one reports `drop: null`.
- **The tests use synthetic audio with known ground truth.** That covers gunshot bursts, tonal decoys, quiet and loud captures, multiple audio tracks, and music with a known tempo, phase and drop. They check the algorithms against what was planted, not detection quality on a corpus of real recordings.
- Labels on clips need a font file (`fontFile` / `--font`). None is bundled.

## Development

```sh
npm ci
npm test            # build + 45 tests (unit, FFmpeg integration and end-to-end renders, ~5 s)
npm run typecheck
npm run bench
npm run demo -- out --docs   # also refreshes docs/*.svg
npm run check:leaks          # scans the package and repository for personal paths, emails and keys
```

CI runs the typecheck, the tests and the leak check on Linux, macOS and Windows with Node 20 and 24.

## License

[MIT](LICENSE)
