import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio, pickAudioTrack, probe, runFfmpeg, scanEvents, streamPcm } from '../dist/index.js'
import { parseProbe } from '../dist/ffmpeg.js'
import { makeGameplayVideo, makeMusicFile, tempDir } from './helpers.mjs'

const SAMPLE = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'match.mp4':
  Metadata:
    major_brand     : isom
  Duration: 00:12:34.56, start: 0.000000, bitrate: 8123 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 2560x1440 [SAR 1:1 DAR 16:9], 7800 kb/s, 59.94 fps, 59.94 tbr, 90k tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 160 kb/s (default)
  Stream #0:2[0x3](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 160 kb/s
At least one output file must be specified`

test('parseProbe reads duration, size, frame rate and audio tracks from ffmpeg -i output', () => {
  const info = parseProbe('match.mp4', SAMPLE)
  assert.equal(info.duration, 754.56)
  assert.equal(info.width, 2560)
  assert.equal(info.height, 1440)
  assert.equal(info.fps, 59.94)
  assert.equal(info.audioTracks, 2)
  assert.equal(info.hasVideo, true)
  const cover = parseProbe('song.mp3', "Input #0, mp3, from 'song.mp3':\n  Duration: 00:03:00.00, start: 0.0, bitrate: 320 kb/s\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 320 kb/s\n  Stream #0:1: Video: mjpeg (Baseline), yuvj420p, 600x600, 90k tbr, 90k tbn (attached pic)\n")
  assert.equal(cover.hasVideo, false, 'cover art is not video')
  assert.equal(cover.audioTracks, 1)
  assert.throws(() => parseProbe('x', 'x: No such file or directory'), /not found/)
  assert.throws(() => parseProbe('x', 'x: Invalid data found when processing input'), /Cannot read media/)
})

test('probes, picks the audible track, scans and decodes real files', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const video = await makeGameplayVideo(dir, 'two-tracks.mp4', { duration: 16, bursts: [{ at: 5, shots: 5 }, { at: 11, shots: 6, interval: 0.1 }], extraSilentTrack: true })
  const info = await probe(video)
  assert.equal(info.audioTracks, 2)
  assert.equal(info.width, 320)
  assert.ok(Math.abs(info.duration - 16) < 0.2)
  assert.equal(await pickAudioTrack(info), 1, 'track 0 is silent, so track 1 is used')
  const scan = await scanEvents(video, { info })
  assert.equal(scan.audioTrack, 1)
  assert.ok(scan.moments.some((m) => Math.abs(m.time - 5.6) < 0.4), `moments ${scan.moments.map((m) => m.time)}`)
  assert.ok(scan.moments.some((m) => Math.abs(m.time - 11.62) < 0.4))

  const silent = await makeGameplayVideo(dir, 'silent.mp4', { duration: 4, audio: false })
  const none = await scanEvents(silent)
  assert.equal(none.audioTrack, null)
  assert.equal(none.moments.length, 0)

  const wav = makeMusicFile(dir, 'm.wav', { bpm: 120, duration: 6 })
  const pcm = await decodeAudio(wav, { sampleRate: 22050 })
  assert.ok(Math.abs(pcm.length - 6 * 22050) < 50)
  const part = await decodeAudio(wav, { sampleRate: 8000, startSeconds: 2, durationSeconds: 1 })
  assert.ok(Math.abs(part.length - 8000) < 50)

  await assert.rejects(probe(path.join(dir, 'missing.mp4')), /not found|Cannot read/)
})

test('decoding can be stopped, and a throwing consumer stops it too', async (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const wav = makeMusicFile(dir, 'long.wav', { bpm: 120, duration: 30 })
  const ac = new AbortController()
  let got = 0
  await assert.rejects(
    streamPcm(wav, {
      signal: ac.signal,
      onSamples: (s) => {
        got += s.length
        ac.abort()
      }
    }),
    { name: 'AbortError' }
  )
  assert.ok(got > 0)
  await assert.rejects(streamPcm(wav, { onSamples: () => { throw new Error('enough') } }), /enough/)
  assert.ok(fs.existsSync(wav))
})

test('a missing FFmpeg binary gives an actionable error', async () => {
  await assert.rejects(runFfmpeg(['-version'], { ffmpegPath: path.join('nowhere', 'ffmpeg-missing') }), /FFmpeg was not found/)
})
