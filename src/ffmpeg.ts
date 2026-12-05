import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'

// Finding FFmpeg, probing media, and streaming decoded audio in constant memory.

let configured: string | undefined
let resolved: string | undefined

/** Use this FFmpeg binary for every call that does not pass its own `ffmpegPath`. */
export function setFfmpegPath(path: string | undefined): void {
  configured = path
  resolved = undefined
}

/**
 * The FFmpeg binary to run: `setFfmpegPath()`, then the FFMPEG_PATH environment variable, then the
 * optional `ffmpeg-static` package, then `ffmpeg` on the PATH.
 */
export function ffmpegPath(override?: string): string {
  if (override) return override
  if (configured) return configured
  if (resolved) return resolved
  if (process.env.FFMPEG_PATH) return (resolved = process.env.FFMPEG_PATH)
  try {
    const fromPackage = createRequire(import.meta.url)('ffmpeg-static') as unknown
    if (typeof fromPackage === 'string' && fromPackage) return (resolved = fromPackage)
  } catch {}
  return (resolved = 'ffmpeg')
}

export interface FfmpegOptions {
  /** FFmpeg binary for this call (see `ffmpegPath`). */
  ffmpegPath?: string
  signal?: AbortSignal
}

const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
const missing = (bin: string, e: NodeJS.ErrnoException) =>
  e.code === 'ENOENT'
    ? new Error(`FFmpeg was not found ("${bin}"). Install it, add it to PATH, set FFMPEG_PATH, or \`npm install ffmpeg-static\`.`)
    : new Error(`Could not start FFmpeg: ${e.message}`)

/** Kills the child and settles once it has really exited (Windows keeps files locked until then), at most 3 s. */
function stopChild(proc: ReturnType<typeof spawn>, done: () => void) {
  const timer = setTimeout(done, 3000)
  timer.unref?.()
  proc.once('close', () => {
    clearTimeout(timer)
    done()
  })
  try {
    proc.kill('SIGKILL')
  } catch {
    clearTimeout(timer)
    done()
  }
}

export interface RunOptions extends FfmpegOptions {
  /** Called with (fraction, seconds done, speed) while encoding; needs `-progress pipe:1` in the args and `totalSeconds`. */
  onProgress?: (ratio: number, seconds: number, speed: string) => void
  totalSeconds?: number
}

/** Runs FFmpeg and resolves with its stderr. Errors carry the last lines of FFmpeg's own message. */
export function runFfmpeg(args: string[], options: RunOptions = {}): Promise<string> {
  const bin = ffmpegPath(options.ffmpegPath)
  const { signal, onProgress, totalSeconds = 0 } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    let speed = ''
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => stopChild(proc, () => settle(() => reject(abortError())))
    signal?.addEventListener('abort', onAbort, { once: true })
    proc.stdout.on('data', (chunk: Buffer) => {
      if (!onProgress || totalSeconds <= 0) return
      for (const line of chunk.toString().split('\n')) {
        const eq = line.indexOf('=')
        if (eq < 0) continue
        const key = line.slice(0, eq).trim()
        const value = line.slice(eq + 1).trim()
        if (key === 'speed') speed = value
        else if (key === 'out_time_us') {
          const seconds = Number(value) / 1e6
          if (Number.isFinite(seconds)) onProgress(Math.max(0, Math.min(1, seconds / totalSeconds)), seconds, speed)
        }
      }
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 16000) stderr = stderr.slice(-16000)
    })
    proc.on('error', (e) => settle(() => reject(missing(bin, e))))
    proc.on('close', (code) => {
      if (signal?.aborted) return
      settle(() => {
        if (code === 0) return resolve(stderr)
        const cleaned = stderr.replace(/\[[^\]]+@\s*[0-9a-fA-Fx]+\]\s*/g, '').trim()
        if (/Permission denied|Error opening output/i.test(cleaned)) return reject(new Error('Cannot write the output file: check that its folder exists and is writable.'))
        if (/No space left on device/i.test(cleaned)) return reject(new Error('The disk is full.'))
        const tail = cleaned.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 500)
        reject(new Error(`FFmpeg failed (exit code ${code}): ${tail || 'unknown error'}`))
      })
    })
  })
}

export interface MediaInfo {
  file: string
  /** Seconds. 0 when the container does not say. */
  duration: number
  hasVideo: boolean
  width: number
  height: number
  fps: number
  hasAudio: boolean
  /** Audio streams in the file. Recorders such as OBS and Medal write several (mix, game, mic…). */
  audioTracks: number
}

/** Reads duration, video size and audio track count. Uses FFmpeg only (no ffprobe needed). */
export async function probe(file: string, options: FfmpegOptions = {}): Promise<MediaInfo> {
  const bin = ffmpegPath(options.ffmpegPath)
  const stderr = await new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) return reject(abortError())
    const proc = spawn(bin, ['-hide_banner', '-nostdin', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let out = ''
    proc.stderr.on('data', (c: Buffer) => {
      if (out.length < 200_000) out += c.toString()
    })
    const onAbort = () => stopChild(proc, () => reject(abortError()))
    options.signal?.addEventListener('abort', onAbort, { once: true })
    proc.on('error', (e) => reject(missing(bin, e)))
    proc.on('close', () => {
      options.signal?.removeEventListener('abort', onAbort)
      if (!options.signal?.aborted) resolve(out)
    })
  })
  return parseProbe(file, stderr)
}

/** @internal Parses `ffmpeg -i` output. Exported for tests. */
export function parseProbe(file: string, stderr: string): MediaInfo {
  if (/No such file or directory/i.test(stderr)) throw new Error(`File not found: ${file}`)
  if (!/Input #0/.test(stderr)) {
    const reason = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'unknown error'
    throw new Error(`Cannot read media from ${file}: ${reason}`)
  }
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0
  let hasVideo = false
  let width = 0
  let height = 0
  let fps = 0
  let audioTracks = 0
  // FFmpeg ends lines with \r\n on Windows, and "." does not match "\r".
  for (const line of stderr.split(/\r?\n/)) {
    const m = /^\s*Stream #\d+:\d+[^:]*:\s*(Video|Audio):(.*)$/.exec(line)
    if (!m) continue
    if (m[1] === 'Audio') audioTracks++
    else if (!hasVideo && !/attached pic/.test(m[2])) {
      hasVideo = true
      const size = /,\s*(\d{2,5})x(\d{2,5})/.exec(m[2])
      if (size) {
        width = Number(size[1])
        height = Number(size[2])
      }
      const rate = /([\d.]+)\s*fps/.exec(m[2]) || /([\d.]+)\s*tbr/.exec(m[2])
      if (rate) fps = Number(rate[1])
    }
  }
  return { file, duration, hasVideo, width, height, fps, hasAudio: audioTracks > 0, audioTracks }
}

export interface StreamPcmOptions extends FfmpegOptions {
  /** Audio stream index among the file's audio streams. Default 0. */
  track?: number
  sampleRate?: number
  startSeconds?: number
  durationSeconds?: number
  /** Receives consecutive chunks of mono float samples in [-1, 1]. Throwing stops the decode. */
  onSamples: (samples: Float32Array) => void
}

const LITTLE_ENDIAN = os.endianness() === 'LE'

/**
 * Decodes one audio stream to mono float PCM and hands it over chunk by chunk, so multi-hour
 * recordings are analysed in constant memory. Resolves with the number of samples decoded.
 */
export function streamPcm(file: string, options: StreamPcmOptions): Promise<number> {
  const bin = ffmpegPath(options.ffmpegPath)
  const { track = 0, sampleRate = 16000, signal, onSamples, startSeconds, durationSeconds } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin']
    if (Number.isFinite(startSeconds) && startSeconds! > 0) args.push('-ss', String(startSeconds))
    if (Number.isFinite(durationSeconds) && durationSeconds! > 0) args.push('-t', String(durationSeconds))
    args.push('-i', file, '-map', `0:a:${track}`, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-')
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let carry: Buffer | null = null
    let stderr = ''
    let total = 0
    let settled = false
    // Set when the consumer threw: the decoder is being stopped, and its exit is not a decode error.
    let failure: Error | null = null
    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(total)
    }
    const onAbort = () => stopChild(proc, () => settle(abortError()))
    signal?.addEventListener('abort', onAbort, { once: true })

    proc.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      let buf = chunk
      if (carry) {
        buf = Buffer.concat([carry, chunk])
        carry = null
      }
      const usable = buf.length - (buf.length % 2)
      if (usable < buf.length) carry = Buffer.from(buf.subarray(usable))
      const count = usable / 2
      if (!count) return
      const samples = new Float32Array(count)
      if (LITTLE_ENDIAN && buf.byteOffset % 2 === 0) {
        // A typed view over the bytes: about 10x faster than reading sample by sample.
        const ints = new Int16Array(buf.buffer, buf.byteOffset, count)
        for (let i = 0; i < count; i++) samples[i] = ints[i] / 32768
      } else {
        for (let i = 0; i < count; i++) samples[i] = buf.readInt16LE(i * 2) / 32768
      }
      total += count
      try {
        onSamples(samples)
      } catch (e) {
        failure = e as Error
        stopChild(proc, () => settle(failure!))
      }
    })
    proc.stderr.on('data', (c: Buffer) => {
      stderr += c.toString()
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    proc.on('error', (e) => settle(missing(bin, e)))
    proc.on('close', (code) => {
      if (settled || signal?.aborted || failure) return
      if (code === 0) return settle()
      const last = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]
      settle(new Error(`Audio decode failed (exit code ${code}): ${last || 'unknown error'}`))
    })
  })
}

/** Decodes a whole audio stream (or the first `maxSeconds`) into one buffer. */
export async function decodeAudio(file: string, options: Omit<StreamPcmOptions, 'onSamples'> & { maxSeconds?: number } = {}): Promise<Float32Array> {
  const sampleRate = options.sampleRate ?? 16000
  let buffer = new Float32Array(sampleRate * 60)
  let length = 0
  await streamPcm(file, {
    ...options,
    durationSeconds: options.durationSeconds ?? options.maxSeconds,
    onSamples: (s) => {
      if (length + s.length > buffer.length) {
        const next = new Float32Array(Math.max(buffer.length * 2, length + s.length))
        next.set(buffer.subarray(0, length))
        buffer = next
      }
      buffer.set(s, length)
      length += s.length
    }
  })
  return buffer.slice(0, length)
}

/**
 * Recorders such as OBS and Medal write several audio tracks (mix, game, mic…). Returns the first
 * one with sound, sampling a few short windows instead of decoding the whole file.
 */
export async function pickAudioTrack(source: Pick<MediaInfo, 'file' | 'duration' | 'audioTracks'>, options: FfmpegOptions = {}): Promise<number> {
  const count = source.audioTracks || 0
  if (count <= 1) return 0
  const duration = source.duration || 0
  const starts = duration > 90 ? [0.2, 0.5, 0.8].map((r) => r * duration) : [0]
  const length = Math.min(20, Math.max(4, duration / 4))
  let best = { track: 0, level: -Infinity }
  for (let track = 0; track < Math.min(count, 6); track++) {
    let level = -Infinity
    for (const start of starts) {
      let sumSq = 0
      let n = 0
      try {
        await streamPcm(source.file, {
          ...options,
          track,
          sampleRate: 8000,
          startSeconds: start,
          durationSeconds: length,
          onSamples: (s) => {
            for (let i = 0; i < s.length; i += 4) {
              sumSq += s[i] * s[i]
              n++
            }
          }
        })
      } catch (e) {
        if (options.signal?.aborted) throw e
        continue
      }
      if (n) level = Math.max(level, 10 * Math.log10(sumSq / n + 1e-12))
    }
    // Track 0 is the full mix on OBS and Medal: only move off it when it is silent.
    if (track === 0 && level > -70) return 0
    if (level > best.level + 1) best = { track, level }
  }
  return best.level > -80 ? best.track : 0
}
