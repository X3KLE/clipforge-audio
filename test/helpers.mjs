// Synthetic media with known ground truth: gameplay-like audio with gunshot bursts at exact times
// (plus tonal "dings" as decoys), and music with a known tempo, bar phase and drop.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runFfmpeg } from '../dist/index.js'

export function tempDir(prefix = 'cfa-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

export function seededRandom(seed = 1) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

export function writeWav(file, samples, sampleRate) {
  const data = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + data.length, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(sampleRate, 24)
  h.writeUInt32LE(sampleRate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([h, data]))
}

/** bursts: [{ at, shots, interval }]. dings: tonal decoys at these times. */
export function gameplayAudio({ duration, sampleRate = 48000, bursts = [], dings = [], floorDb = -58, seed = 7 }) {
  const random = seededRandom(seed)
  const n = Math.round(duration * sampleRate)
  const out = new Float32Array(n)
  const floor = 10 ** (floorDb / 20)
  for (let i = 0; i < n; i++) out[i] = (random() * 2 - 1) * floor
  for (const b of bursts) {
    for (let k = 0; k < (b.shots || 1); k++) {
      const start = Math.round((b.at + k * (b.interval || 0.12)) * sampleRate)
      for (let i = 0; i < sampleRate * 0.25 && start + i < n; i++) out[start + i] += (random() * 2 - 1) * 0.55 * Math.exp(-i / (sampleRate * 0.045))
    }
  }
  for (const at of dings) {
    const start = Math.round(at * sampleRate)
    for (let i = 0; i < sampleRate * 1.2 && start + i < n; i++) out[start + i] += Math.sin((2 * Math.PI * 1320 * i) / sampleRate) * 0.3 * Math.exp(-i / (sampleRate * 0.12))
  }
  return out
}

/** Kick on every beat (stronger on downbeats), hats, and louder with a pad after `dropBar`. */
export function musicAudio({ bpm = 128, duration = 60, sampleRate = 22050, dropBar = null, offset = 0.25, seed = 3 }) {
  const random = seededRandom(seed)
  const n = Math.round(duration * sampleRate)
  const out = new Float32Array(n)
  const period = 60 / bpm
  for (let beat = 0; offset + beat * period < duration; beat++) {
    const t = offset + beat * period
    const start = Math.round(t * sampleRate)
    const downbeat = beat % 4 === 0
    const loud = dropBar === null ? 1 : beat >= dropBar * 4 ? 1 : 0.3
    for (let i = 0; i < sampleRate * 0.2 && start + i < n; i++) {
      const env = Math.exp(-i / (sampleRate * 0.05))
      const kick = Math.sin((2 * Math.PI * (downbeat ? 52 : 64) * i) / sampleRate) * env * (downbeat ? 0.9 : 0.5)
      const hat = (random() * 2 - 1) * Math.exp(-i / (sampleRate * 0.008)) * 0.2
      out[start + i] += (kick + hat) * loud
    }
    if (dropBar !== null && beat >= dropBar * 4) for (let i = 0; i < period * sampleRate && start + i < n; i++) out[start + i] += Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.12
  }
  return { samples: out, period, offset }
}

export async function makeGameplayVideo(dir, name, { duration = 30, size = '320x180', rate = 30, pattern = 'testsrc', bursts = [], dings = [], audio = true, floorDb, extraSilentTrack = false } = {}) {
  const file = path.join(dir, name)
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${pattern}=size=${size}:rate=${rate}:duration=${duration}`]
  if (audio) {
    const wav = path.join(dir, `${name}.wav`)
    writeWav(wav, gameplayAudio({ duration, bursts, dings, floorDb }), 48000)
    if (extraSilentTrack) args.push('-f', 'lavfi', '-i', `anullsrc=r=48000:cl=mono:d=${duration}`)
    args.push('-i', wav)
    if (extraSilentTrack) args.push('-map', '0:v', '-map', '1:a', '-map', '2:a')
    args.push('-c:a', 'aac', '-b:a', '128k')
  }
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-g', '12', '-pix_fmt', 'yuv420p', '-t', String(duration))
  if (!audio) args.push('-an')
  args.push(file)
  await runFfmpeg(args)
  return file
}

export function makeMusicFile(dir, name, options = {}) {
  const file = path.join(dir, name)
  writeWav(file, musicAudio(options).samples, options.sampleRate || 22050)
  return file
}
