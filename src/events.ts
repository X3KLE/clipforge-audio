import { clamp, createRealFFT, decimate, expand, GrowableFloat32, hannWindow, quantiles, resample, rollingPercentile, type Samples } from './dsp.js'
import { pickAudioTrack, probe, streamPcm, type FfmpegOptions, type MediaInfo } from './ffmpeg.js'

// Gunshot and sound-event detection. Shots are short, loud, noise-like transients, measured against
// the recording's own rolling noise floor, so a capture at -60 dB and a loud one behave the same.
// Tonal sounds (UI dings, coins, notification chimes) are rejected. Events group into bursts (a spray,
// a flurry), bursts into clusters (a fight), and the end of each burst is a candidate highlight.

/** Analysis rate for event detection. Other rates are resampled (in memory) or decoded at this rate (files). */
export const EVENT_SAMPLE_RATE = 16000
const WIN = 512
const HOP = 256
const HOP_SECONDS = HOP / EVENT_SAMPLE_RATE

/** Per-frame features (one frame every 16 ms). */
export interface EventFeatures {
  /** Level, dBFS. */
  levelDb: Float32Array
  /** Spectral flux: how much new energy the frame adds (onset strength). */
  flux: Float32Array
  /** Spectral flatness 250 Hz–6 kHz: near 1 for noise (gunshots), near 0 for tones. */
  flatness: Float32Array
  /** Share of energy below 200 Hz (booms, explosions). */
  bass: Float32Array
  /** Seconds per frame. */
  hop: number
}

export interface FeatureExtractor {
  /** Feed consecutive mono samples at 16 kHz. */
  push(samples: Float32Array): void
  finish(): EventFeatures
}

/** Streams 16 kHz mono samples into per-frame features; memory grows only with the frame count. */
export function createFeatureExtractor(expectedFrames = 4096): FeatureExtractor {
  const fft = createRealFFT(WIN)
  const window = hannWindow(WIN)
  const windowed = new Float64Array(WIN)
  const re = new Float64Array(WIN / 2 + 1)
  const im = new Float64Array(WIN / 2 + 1)
  const bins = WIN / 2
  let prev = new Float32Array(bins)
  let cur = new Float32Array(bins)
  const bin = (hz: number) => Math.round((hz * WIN) / EVENT_SAMPLE_RATE)
  const kFlatLo = bin(250)
  const kFlatHi = bin(6000)
  const kBass = bin(200)
  const level = new GrowableFloat32(expectedFrames)
  const flux = new GrowableFloat32(expectedFrames)
  const flat = new GrowableFloat32(expectedFrames)
  const low = new GrowableFloat32(expectedFrames)
  let buffer = new Float32Array(WIN * 64)
  let length = 0

  const frame = (offset: number) => {
    let sumSq = 0
    for (let i = 0; i < WIN; i++) {
      const v = buffer[offset + i]
      sumSq += v * v
      windowed[i] = v * window[i]
    }
    fft(windowed, re, im)
    let fl = 0
    let logSum = 0
    let linSum = 0
    let nFlat = 0
    let eBass = 0
    let eTotal = 0
    for (let k = 1; k < bins; k++) {
      const power = re[k] * re[k] + im[k] * im[k]
      const m = Math.log1p(100 * Math.sqrt(power))
      cur[k] = m
      const d = m - prev[k]
      if (d > 0) fl += d
      if (k >= kFlatLo && k <= kFlatHi) {
        logSum += Math.log(power + 1e-12)
        linSum += power
        nFlat++
      }
      if (k <= kBass) eBass += power
      eTotal += power
    }
    const swap = prev
    prev = cur
    cur = swap
    level.push(10 * Math.log10(sumSq / WIN + 1e-12))
    flux.push(fl)
    flat.push(nFlat && linSum > 1e-10 ? Math.exp(logSum / nFlat) / (linSum / nFlat) : 0)
    low.push(eTotal > 0 ? eBass / eTotal : 0)
  }

  return {
    push(samples) {
      if (length + samples.length > buffer.length) {
        const next = new Float32Array(Math.max(buffer.length * 2, length + samples.length + WIN))
        next.set(buffer.subarray(0, length))
        buffer = next
      }
      buffer.set(samples, length)
      length += samples.length
      let offset = 0
      while (length - offset >= WIN) {
        frame(offset)
        offset += HOP
      }
      buffer.copyWithin(0, offset, length)
      length -= offset
    },
    finish() {
      return { levelDb: level.toArray(), flux: flux.toArray(), flatness: flat.toArray(), bass: low.toArray(), hop: HOP_SECONDS }
    }
  }
}

export interface EventOptions {
  /** How far above its rolling typical value the onset strength must jump, in robust standard deviations. Default 5. */
  onsetThreshold?: number
  /** How far above the local noise floor an event must peak, dB. Default 8. */
  minRiseDb?: number
  /** Ignore anything quieter than this, dBFS. Default -70. */
  minLevelDb?: number
  /** Weight events by how noise-like they stay while decaying, which rejects tonal sounds. Default true. Set false for claps, hits, door slams… */
  rejectTonal?: boolean
  /** Minimum event weight (noise-likeness × prominence × loudness) to count as an event. Default 0.2. */
  minEventWeight?: number
  /** Events at most this many seconds apart form one burst. Default 0.8. */
  burstGap?: number
  /** Bursts at most this many seconds apart form one cluster (a fight). Default 4. */
  clusterGap?: number
  /** Highest number of highlight moments to return. Default 80. */
  maxMoments?: number
  /** Minimum spacing between returned moments, seconds. Default 2.5. */
  momentSpacing?: number
  /** Half-width of the rolling noise-floor window, seconds. Default 5. */
  floorWindow?: number
  /** Include down-sampled level and noise-floor curves and rejected onsets (for plots). Default false. */
  curves?: boolean
}

/** One detected event: a gunshot, explosion, or other sharp noisy transient. */
export interface SoundEvent {
  time: number
  /** Gunshot-likeness × prominence × loudness, roughly 0–1.5. */
  weight: number
  peakDb: number
  /** How far the event rose above the local noise floor, dB. */
  riseDb: number
}

export interface Burst {
  start: number
  end: number
  count: number
  weight: number
  peakDb: number
}

/** A highlight candidate: the end of a burst (firing stops when the target drops). */
export interface Moment {
  /** Where the highlight lands: just after the burst's last event. */
  time: number
  burstStart: number
  clusterStart: number
  clusterEnd: number
  /** Events in this burst / in the whole cluster. */
  events: number
  clusterEvents: number
  /** Later bursts in the same cluster within 6 s (follow-up kills, for multi-kill clips). */
  followUps: number[]
  /** Peak above the recording's median level, 0–1. */
  intensity: number
  /** Absolute strength, 0–1. */
  raw: number
  /** Rank within this recording blended with strength, 0–92. Comparable across recordings. */
  score: number
}

export interface EventStats {
  medianDb: number
  p95Db: number
  /** Typical event peak (90th percentile), for levelling recordings against each other. Null without events. */
  eventPeakDb: number | null
  onsetsPerMinute: number
  eventsPerMinute: number
  silent: boolean
}

export interface EventDetection {
  duration: number
  stats: EventStats
  events: SoundEvent[]
  bursts: Burst[]
  moments: Moment[]
  /** Summed event weight per second of the recording. */
  activity: number[]
  /** With `curves: true`. */
  curves?: {
    /** Seconds per point. */
    step: number
    levelDb: number[]
    floorDb: number[]
    /** Onsets that were rejected (tonal, too quiet, or too weak), as [time, weight]. */
    rejected: [number, number][]
  }
}

const round = (v: number, digits = 2) => Number(v.toFixed(digits))

function empty(duration: number, stats?: Partial<EventStats>): EventDetection {
  return {
    duration: round(duration),
    stats: { medianDb: -120, p95Db: -120, eventPeakDb: null, onsetsPerMinute: 0, eventsPerMinute: 0, silent: true, ...stats },
    events: [],
    bursts: [],
    moments: [],
    activity: []
  }
}

/** Finds events, bursts and highlight moments in extracted features. Pure and synchronous. */
export function detectEvents(features: EventFeatures, options: EventOptions = {}): EventDetection {
  const { levelDb: rms, flux, flatness: flat, bass, hop } = features
  const o = {
    onsetThreshold: 5,
    minRiseDb: 8,
    minLevelDb: -70,
    rejectTonal: true,
    minEventWeight: 0.2,
    burstGap: 0.8,
    clusterGap: 4,
    maxMoments: 80,
    momentSpacing: 2.5,
    floorWindow: 5,
    ...options
  }
  const n = rms.length
  const duration = n * hop
  if (n < 64) return empty(duration)

  const [medianDb, p95Db, p999] = quantiles(rms, [0.5, 0.95, 0.999])
  // Silent = even the loudest moments are inaudible. (A quiet capture with sparse gunfire has a low
  // 95th percentile but is not silent.)
  if (p999 < -72) return empty(duration, { medianDb: round(medianDb, 1), p95Db: round(p95Db, 1) })

  // Rolling baselines on a coarse grid (10 frames = 160 ms): the local noise floor (20th percentile
  // of the level over ±floorWindow) and the typical onset strength (median and MAD over ±2×floorWindow).
  const factor = 10
  const coarse = factor * hop
  const rFloor = Math.max(2, Math.round(o.floorWindow / coarse))
  const rFlux = Math.max(2, Math.round((2 * o.floorWindow) / coarse))
  const floorCoarse = rollingPercentile(decimate(rms, factor), rFloor, 0.2)
  const floor = expand(floorCoarse, factor, n)
  const fluxMed = expand(rollingPercentile(decimate(flux, factor), rFlux, 0.5), factor, n)
  const dev = new Float32Array(n)
  for (let i = 0; i < n; i++) dev[i] = Math.abs(flux[i] - fluxMed[i])
  const fluxMad = expand(rollingPercentile(decimate(dev, factor), rFlux, 0.5), factor, n)
  const globalMad = quantiles(dev, [0.5])[0] || 1e-3

  interface Onset {
    t: number
    w: number
    rise: number
    peak: number
    bass: number
  }
  const onsets: Onset[] = []
  let last = -10
  for (let i = 3; i < n - 5; i++) {
    const spread = 1.4826 * Math.max(fluxMad[i], globalMad * 0.25, 1e-3)
    const f = flux[i]
    if ((f - fluxMed[i]) / spread < o.onsetThreshold) continue
    if (f < flux[i - 1] || f < flux[i + 1] || f < flux[i - 2] || f < flux[i + 2] || f < flux[i - 3] || f < flux[i + 3]) continue
    if (i - last < 3) continue
    let peak = -Infinity
    for (let k = 0; k < 5; k++) peak = Math.max(peak, rms[i + k])
    if (peak < o.minLevelDb) continue
    const rise = peak - floor[i]
    if (rise < o.minRiseDb) continue
    // Noise-likeness of the sound's body, after the attack: gunshots stay noisy while they decay,
    // dings and coins turn tonal at once.
    const f1 = flat[i + 1]
    const f2 = flat[i + 2]
    const f3 = flat[i + 3]
    const flatness = Math.max(Math.min(f1, f2), Math.min(Math.max(f1, f2), f3))
    const noisy = o.rejectTonal ? clamp((flatness - 0.1) / 0.25, 0, 1) : 1
    const prominence = clamp(rise / 20, 0.4, 1.3)
    const loudness = clamp((peak - medianDb) / 25, 0.5, 1.2)
    onsets.push({ t: i * hop, w: noisy * prominence * loudness, rise, peak, bass: bass[i + 1] ?? 0 })
    last = i
  }

  const shots = onsets.filter((x) => x.w >= o.minEventWeight)

  interface BurstAcc extends Burst {
    maxRise: number
    boom: number
  }
  const bursts: BurstAcc[] = []
  for (const s of shots) {
    const b = bursts[bursts.length - 1]
    if (b && s.t - b.end <= o.burstGap) {
      b.end = s.t
      b.count++
      b.weight += s.w
      b.peakDb = Math.max(b.peakDb, s.peak)
      b.maxRise = Math.max(b.maxRise, s.rise)
      b.boom = Math.max(b.boom, s.bass * s.w)
    } else bursts.push({ start: s.t, end: s.t, count: 1, weight: s.w, peakDb: s.peak, maxRise: s.rise, boom: s.bass * s.w })
  }

  interface Cluster {
    start: number
    end: number
    bursts: BurstAcc[]
    weight: number
    events: number
  }
  const clusters: Cluster[] = []
  for (const b of bursts) {
    const c = clusters[clusters.length - 1]
    if (c && b.start - c.end <= o.clusterGap) {
      c.end = b.end
      c.bursts.push(b)
      c.weight += b.weight
      c.events += b.count
    } else clusters.push({ start: b.start, end: b.end, bursts: [b], weight: b.weight, events: b.count })
  }

  // Candidates sit at the end of a burst: firing stops when the target drops. A clear pause
  // afterwards makes that more likely.
  const candidates: Moment[] = []
  for (const c of clusters) {
    const fight = 1 - Math.exp(-c.weight / 10)
    c.bursts.forEach((b, index) => {
      // A lone transient only counts when it is prominent (sniper, crossbow, explosion).
      if (b.weight < 0.3 || (b.count === 1 && b.weight < 0.7)) return
      const next = c.bursts[index + 1]
      const gapAfter = next ? next.start - b.end : Infinity
      const decisive = gapAfter >= 0.7 ? 1 : 0.5
      const local = 1 - Math.exp(-b.weight / 4)
      const punch = clamp(b.maxRise / 40, 0, 1)
      const boom = clamp(b.boom * 2.5, 0, 1)
      const raw = 0.4 * local + 0.25 * fight + 0.15 * punch + 0.1 * decisive + 0.1 * boom
      candidates.push({
        time: round(b.end + 0.12),
        burstStart: round(b.start),
        clusterStart: round(c.start),
        clusterEnd: round(c.end + 0.12),
        events: b.count,
        clusterEvents: c.events,
        followUps: c.bursts.filter((x) => x.end > b.end + 0.5 && x.end <= b.end + 6 && x.weight >= 0.3).map((x) => round(x.end + 0.12)),
        intensity: round(clamp((b.peakDb - medianDb) / 30, 0, 1)),
        raw: round(raw, 3),
        score: 0
      })
    })
  }

  // Scores mostly reflect where a moment ranks inside its own recording, so one very quiet or very
  // loud recording cannot crowd out the rest. Recordings with only a couple of real fights get less
  // confidence. The maximum is ~92, leaving headroom for a later visual or manual check.
  const raws = candidates.map((c) => c.raw).sort((a, b) => a - b)
  const strong = candidates.filter((c) => c.raw >= 0.5).length
  const confidence = 0.6 + 0.4 * Math.min(1, strong / 6)
  for (const c of candidates) {
    let lo = 0
    let hi = raws.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (raws[mid] < c.raw) lo = mid + 1
      else hi = mid
    }
    const rank = raws.length > 1 ? lo / (raws.length - 1) : 1
    c.score = Math.round(92 * (0.7 * rank + 0.3 * c.raw) * confidence)
  }
  candidates.sort((a, b) => b.score - a.score || a.time - b.time)
  const moments: Moment[] = []
  for (const c of candidates) {
    if (moments.length >= o.maxMoments) break
    if (moments.some((m) => Math.abs(m.time - c.time) < o.momentSpacing)) continue
    moments.push(c)
  }
  moments.sort((a, b) => a.time - b.time)

  const seconds = Math.max(1, Math.ceil(duration))
  const activity = new Array<number>(seconds).fill(0)
  for (const s of shots) activity[Math.min(seconds - 1, Math.floor(s.t))] += s.w
  const minutes = Math.max(duration / 60, 1 / 60)

  const result: EventDetection = {
    duration: round(duration),
    stats: {
      medianDb: round(medianDb, 1),
      p95Db: round(p95Db, 1),
      eventPeakDb: shots.length ? round(quantiles(shots.map((s) => s.peak), [0.9])[0], 1) : null,
      onsetsPerMinute: round(onsets.length / minutes, 1),
      eventsPerMinute: round(shots.length / minutes, 1),
      silent: false
    },
    events: shots.map((s) => ({ time: round(s.t, 3), weight: round(s.w), peakDb: round(s.peak, 1), riseDb: round(s.rise, 1) })),
    bursts: bursts.map((b) => ({ start: round(b.start, 3), end: round(b.end, 3), count: b.count, weight: round(b.weight), peakDb: round(b.peakDb, 1) })),
    moments,
    activity: activity.map((v) => round(v))
  }
  if (o.curves) {
    result.curves = {
      step: round(coarse, 4),
      levelDb: Array.from(decimate(rms, factor), (v) => round(v, 1)),
      floorDb: Array.from(floorCoarse, (v) => round(v, 1)),
      rejected: onsets.filter((x) => x.w < o.minEventWeight).map((x) => [round(x.t, 3), round(x.w)])
    }
  }
  return result
}

/** Detects events in mono samples held in memory, at any sample rate. */
export function analyzeEvents(samples: Samples, options: EventOptions & { sampleRate: number }): EventDetection {
  const { sampleRate, ...rest } = options
  const at16k = resample(samples, sampleRate, EVENT_SAMPLE_RATE)
  const extractor = createFeatureExtractor(at16k.length / HOP + 16)
  extractor.push(at16k)
  return detectEvents(extractor.finish(), rest)
}

export interface ScanOptions extends EventOptions, FfmpegOptions {
  /** Audio stream to analyse. Default: the first one with sound (see `pickAudioTrack`). */
  track?: number
  /** Probe result, if you already have it. */
  info?: MediaInfo
  /** Fraction done, 0–1. */
  onProgress?: (ratio: number) => void
}

export interface ScanResult extends EventDetection {
  file: string
  /** The audio stream that was analysed, or null when the file has none. */
  audioTrack: number | null
}

/** Decodes a media file's audio with FFmpeg (streamed, constant memory) and detects events in it. */
export async function scanEvents(file: string, options: ScanOptions = {}): Promise<ScanResult> {
  const { track, info: given, onProgress, signal, ffmpegPath, ...detect } = options
  const ff = { signal, ffmpegPath }
  const info = given ?? (await probe(file, ff))
  if (!info.hasAudio) return { file, audioTrack: null, ...empty(info.duration) }
  const audioTrack = Number.isInteger(track) ? (track as number) : await pickAudioTrack(info, ff)
  const extractor = createFeatureExtractor(info.duration / HOP_SECONDS + 64)
  let decoded = 0
  let reported = 0
  await streamPcm(file, {
    ...ff,
    track: audioTrack,
    sampleRate: EVENT_SAMPLE_RATE,
    onSamples: (s) => {
      extractor.push(s)
      if (!onProgress || !info.duration) return
      decoded += s.length
      const ratio = Math.min(1, decoded / EVENT_SAMPLE_RATE / info.duration)
      if (ratio - reported >= 0.01) {
        reported = ratio
        onProgress(ratio)
      }
    }
  })
  onProgress?.(1)
  return { file, audioTrack, ...detectEvents(extractor.finish(), detect) }
}

/**
 * Gain that brings a recording's typical event peak to `targetDb`, so gunshots land at the same level
 * across recordings. Falls back to the median level when there are no events. Clamped to [-8, +24] dB.
 */
export function levelingGainDb(stats: Pick<EventStats, 'eventPeakDb' | 'medianDb'> | null | undefined, targetDb = -14): number {
  if (stats && Number.isFinite(stats.eventPeakDb)) return round(clamp(targetDb - (stats.eventPeakDb as number), -8, 24), 1)
  if (stats && Number.isFinite(stats.medianDb) && stats.medianDb > -100) return round(clamp(targetDb - 19 - stats.medianDb, -8, 18), 1)
  return 0
}
