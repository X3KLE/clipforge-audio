import { spawn } from 'node:child_process'
import { clamp, median } from './dsp.js'
import { ffmpegPath, type FfmpegOptions } from './ffmpeg.js'

// A quick look at the picture around a moment: black and loading screens and frozen menus or
// scoreboards are pushed down, real action is nudged up.

export interface VisualStats {
  frames: number
  /** Mean absolute luma change between frames (0–255). */
  motion: number
  /** Share of frame pairs that barely change. */
  staticFraction: number
  meanLuma: number
}

const W = 96
const H = 54

function decodeGray(file: string, start: number, duration: number, keyframesOnly: boolean, options: FfmpegOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const abort = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    if (options.signal?.aborted) return reject(abort())
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', start.toFixed(3), '-t', duration.toFixed(3)]
    if (keyframesOnly) args.push('-skip_frame', 'nokey')
    args.push('-i', file, '-map', '0:v:0', '-an', '-vf', `${keyframesOnly ? '' : 'fps=4,'}scale=${W}:${H},format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-')
    const proc = spawn(ffmpegPath(options.ffmpegPath), args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const chunks: Buffer[] = []
    const onAbort = () => proc.kill('SIGKILL')
    options.signal?.addEventListener('abort', onAbort, { once: true })
    proc.stdout.on('data', (c: Buffer) => chunks.push(c))
    proc.on('error', (e) => {
      options.signal?.removeEventListener('abort', onAbort)
      reject(e)
    })
    proc.on('close', () => {
      options.signal?.removeEventListener('abort', onAbort)
      if (options.signal?.aborted) reject(abort())
      else resolve(Buffer.concat(chunks))
    })
  })
}

/** @internal Motion and brightness statistics of decoded 96×54 grey frames. */
export function visualStats(buffer: Buffer): VisualStats {
  const size = W * H
  const frames = Math.floor(buffer.length / size)
  if (frames < 2) return { frames, motion: 0, staticFraction: 1, meanLuma: 0 }
  let lumaTotal = 0
  const diffs: number[] = []
  for (let f = 0; f < frames; f++) {
    const base = f * size
    let luma = 0
    let diff = 0
    for (let i = 0; i < size; i += 2) {
      const v = buffer[base + i]
      luma += v
      if (f > 0) diff += Math.abs(v - buffer[base - size + i])
    }
    lumaTotal += luma / (size / 2)
    if (f > 0) diffs.push(diff / (size / 2))
  }
  return {
    frames,
    motion: Number(median(diffs).toFixed(2)),
    staticFraction: Number((diffs.filter((d) => d < 1.5).length / diffs.length).toFixed(2)),
    meanLuma: Number((lumaTotal / frames).toFixed(1))
  }
}

/** Score multiplier from what is on screen: 0.3 for black, 0.4 for frozen, up to 1.12 for lots of motion. */
export function visualMultiplier(v: VisualStats | null | undefined): number {
  if (!v || !v.frames) return 1
  if (v.meanLuma < 14) return 0.3
  if (v.staticFraction >= 0.75) return 0.4
  if (v.motion < 2.5) return 0.7
  return clamp(0.92 + v.motion / 60, 0.92, 1.12)
}

/** Decodes the 7 s around `time` (keyframes first, 4 fps when there are too few) and measures it. */
export async function inspectMoment(file: string, time: number, options: FfmpegOptions & { duration?: number } = {}): Promise<VisualStats> {
  const start = Math.max(0, time - 5)
  const length = Math.min(7, Math.max(1, (options.duration || time + 2) - start))
  let buf = await decodeGray(file, start, length, true, options)
  if (buf.length / (W * H) < 5) buf = await decodeGray(file, start, length, false, options)
  return visualStats(buf)
}

/**
 * Re-scores moments by what is on screen around them (black, loading and frozen screens drop).
 * Returns new objects with `visual` and an adjusted `score`, in the input order.
 */
export async function rescoreByVisuals<M extends { time: number; score: number }>(
  file: string,
  moments: M[],
  options: FfmpegOptions & { duration?: number; concurrency?: number } = {}
): Promise<(M & { visual: VisualStats | null })[]> {
  const out = new Array<M & { visual: VisualStats | null }>(moments.length)
  let next = 0
  const worker = async () => {
    while (next < moments.length) {
      const i = next++
      const m = moments[i]
      let visual: VisualStats | null = null
      try {
        visual = await inspectMoment(file, m.time, options)
      } catch (e) {
        if (options.signal?.aborted) throw e
      }
      out[i] = { ...m, visual, score: Math.min(100, Math.round(m.score * visualMultiplier(visual))) }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, moments.length)) }, worker))
  return out
}
