import { clamp, createRealFFT, hannWindow, percentile, resample, smooth, type Samples } from './dsp.js'
import { decodeAudio, type FfmpegOptions } from './ffmpeg.js'

// Music analysis: tempo, a beat grid that follows the actual track, bar (downbeat) phase, per-beat
// energy, and where the drop is.

/** Analysis rate for music. Other rates are resampled (in memory) or decoded at this rate (files). */
export const MUSIC_SAMPLE_RATE = 22050
const SR = MUSIC_SAMPLE_RATE
const N_FFT = 1024
const HOP = 256
const FPS = SR / HOP
// Onsets register when the transient reaches the analysis window's centre.
const FRAME_OFFSET = N_FFT / 2 / SR

export interface SpectralFrames {
  /** Spectral-flux onset strength per frame. */
  onset: Float32Array
  /** Kick-band (< 150 Hz) magnitude per frame. */
  lowEnergy: Float32Array
  rmsDb: Float32Array
  /** Spectral centroid, Hz. */
  centroid: Float32Array
  frames: number
}

/** @internal Onset envelope (overall and kick band), level and centroid per frame. */
export function spectralFrames(samples: Float32Array): SpectralFrames {
  const frames = Math.max(0, Math.floor((samples.length - N_FFT) / HOP) + 1)
  const fft = createRealFFT(N_FFT)
  const window = hannWindow(N_FFT)
  const windowed = new Float64Array(N_FFT)
  const re = new Float64Array(N_FFT / 2 + 1)
  const im = new Float64Array(N_FFT / 2 + 1)
  const bins = N_FFT / 2
  const kickBin = Math.max(2, Math.round((150 * N_FFT) / SR))
  let prev = new Float32Array(bins)
  let cur = new Float32Array(bins)
  const onset = new Float32Array(frames)
  const lowEnergy = new Float32Array(frames)
  const rmsDb = new Float32Array(frames)
  const centroid = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    const offset = f * HOP
    let sumSq = 0
    for (let i = 0; i < N_FFT; i++) {
      const v = samples[offset + i]
      sumSq += v * v
      windowed[i] = v * window[i]
    }
    fft(windowed, re, im)
    let flux = 0
    let low = 0
    let weighted = 0
    let total = 0
    for (let k = 1; k < bins; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k])
      const m = Math.log1p(100 * mag)
      cur[k] = m
      const d = m - prev[k]
      if (d > 0) flux += d
      if (k <= kickBin) low += mag
      weighted += k * mag
      total += mag
    }
    const swap = prev
    prev = cur
    cur = swap
    onset[f] = f === 0 ? 0 : flux
    lowEnergy[f] = low
    rmsDb[f] = 10 * Math.log10(sumSq / N_FFT + 1e-12)
    centroid[f] = total > 0 ? ((weighted / total) * SR) / N_FFT : 0
  }
  return { onset, lowEnergy, rmsDb, centroid, frames }
}

/**
 * @internal Tempo from the autocorrelation of the onset envelope, weighted by a log-normal prior around
 * 120 BPM (one octave wide) to resolve octave errors.
 */
export function estimateTempo(onset: Float32Array): { bpm: number; period: number; confidence: number } {
  const n = onset.length
  if (n < FPS * 4) return { bpm: 120, period: 0.5, confidence: 0 }
  let mean = 0
  for (let i = 0; i < n; i++) mean += onset[i]
  mean /= n
  const x = Float64Array.from(onset, (v) => v - mean)
  const minLag = Math.floor((60 * FPS) / 220)
  const maxLag = Math.min(n - 2, Math.ceil((60 * FPS) / 50))
  const ac = new Float64Array(maxLag + 2)
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let acc = 0
    for (let i = 0; i + lag < n; i++) acc += x[i] * x[i + lag]
    ac[lag] = acc / (n - lag)
  }
  let best = minLag
  let bestScore = -Infinity
  const weighted = new Float64Array(maxLag + 2)
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * FPS) / lag
    const prior = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2)
    weighted[lag] = Math.max(0, ac[lag]) * prior
    if (weighted[lag] > bestScore) {
      bestScore = weighted[lag]
      best = lag
    }
  }
  // Octave tie-break: when double or half time is nearly as strong, prefer the range people tap to.
  const inRange = (lag: number) => {
    const bpm = (60 * FPS) / lag
    return bpm >= 78 && bpm <= 160
  }
  if (!inRange(best)) {
    for (const alt of [best * 2, Math.round(best / 2)]) {
      if (alt >= minLag && alt <= maxLag && inRange(alt)) {
        let peak = alt
        for (let k = alt - 2; k <= alt + 2; k++) if (k >= minLag && k <= maxLag && weighted[k] > weighted[peak]) peak = k
        if (weighted[peak] >= 0.8 * bestScore) {
          best = peak
          break
        }
      }
    }
  }
  // Parabolic refinement of the lag.
  const a = weighted[best - 1] || 0
  const b = weighted[best]
  const c = weighted[best + 1] || 0
  const denom = a - 2 * b + c
  const shift = denom !== 0 ? clamp((0.5 * (a - c)) / denom, -0.5, 0.5) : 0
  const period = (best + shift) / FPS
  let energy = 0
  for (let i = 0; i < n; i++) energy += x[i] * x[i]
  energy /= n
  return { bpm: Number((60 / period).toFixed(1)), period, confidence: energy > 0 ? Number(clamp(ac[best] / energy, 0, 1).toFixed(3)) : 0 }
}

/**
 * @internal Dynamic-programming beat tracker (Ellis 2007): beats prefer strong onsets and spacing close to
 * the tempo period, so the grid follows the real track.
 */
export function trackBeats(onset: Float32Array, period: number, tightness = 100): number[] {
  const n = onset.length
  const periodFrames = period * FPS
  if (n < periodFrames * 4) return []
  let mean = 0
  for (let i = 0; i < n; i++) mean += onset[i]
  mean /= n
  let variance = 0
  for (let i = 0; i < n; i++) variance += (onset[i] - mean) ** 2
  const std = Math.sqrt(variance / n) || 1
  // Local score: onset strength smoothed by a Gaussian of width period/32.
  const sigma = Math.max(1, periodFrames / 32)
  const radius = Math.ceil(sigma * 4)
  const kernel = new Float64Array(2 * radius + 1)
  for (let k = -radius; k <= radius; k++) kernel[k + radius] = Math.exp(-0.5 * (k / sigma) ** 2)
  const local = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    let acc = 0
    const lo = Math.max(0, i - radius)
    const hi = Math.min(n - 1, i + radius)
    for (let j = lo; j <= hi; j++) acc += onset[j] * kernel[j - i + radius]
    local[i] = acc / std
  }
  const minPrev = Math.round(periodFrames / 2)
  const maxPrev = Math.round(periodFrames * 2)
  // The transition penalty depends only on the gap: compute it once.
  const penalty = new Float64Array(maxPrev + 1)
  for (let gap = minPrev; gap <= maxPrev; gap++) penalty[gap] = -tightness * Math.log(gap / periodFrames) ** 2
  const cumulative = new Float64Array(n)
  const backlink = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    let best = -Infinity
    let bestJ = -1
    const maxGap = Math.min(maxPrev, i)
    for (let gap = minPrev; gap <= maxGap; gap++) {
      const value = cumulative[i - gap] + penalty[gap]
      if (value > best) {
        best = value
        bestJ = i - gap
      }
    }
    cumulative[i] = local[i] + (bestJ >= 0 ? best : 0)
    backlink[i] = bestJ
  }
  // Last beat: the final reasonably strong local maximum of the cumulative score, then backtrack.
  const maxima: number[] = []
  for (let i = 1; i < n - 1; i++) if (cumulative[i] > cumulative[i - 1] && cumulative[i] >= cumulative[i + 1]) maxima.push(i)
  if (!maxima.length) return []
  const threshold = 0.5 * percentile(maxima.map((i) => cumulative[i]), 0.5)
  let last = maxima[maxima.length - 1]
  for (let k = maxima.length - 1; k >= 0; k--) {
    if (cumulative[maxima[k]] >= threshold) {
      last = maxima[k]
      break
    }
  }
  const beats: number[] = []
  for (let i = last; i >= 0; i = backlink[i]) beats.push(i)
  beats.reverse()
  // Drop weak leading and trailing beats (silence before and after the music).
  const strength = beats.map((i) => local[i])
  const cutoff = 0.25 * Math.sqrt(strength.reduce((acc, v) => acc + v * v, 0) / Math.max(1, strength.length))
  let start = 0
  let end = beats.length
  while (start < end && strength[start] < cutoff) start++
  while (end > start && strength[end - 1] < cutoff) end--
  return beats.slice(start, end).map((f) => f / FPS + FRAME_OFFSET)
}

const frameAt = (time: number) => Math.max(0, Math.round((time - FRAME_OFFSET) * FPS))

/** Least-squares beat period over the tracked beats (immune to frame quantisation). */
function fitPeriod(beats: number[], fallback: number): number {
  const n = beats.length
  if (n < 4) return fallback
  const meanI = (n - 1) / 2
  const meanT = beats.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (i - meanI) * (beats[i] - meanT)
    den += (i - meanI) ** 2
  }
  const slope = den > 0 ? num / den : fallback
  return slope > 0.2 && slope < 1.5 ? slope : fallback
}

function windowMax(values: ArrayLike<number>, center: number, radius: number): number {
  let m = 0
  for (let i = Math.max(0, center - radius); i <= Math.min(values.length - 1, center + radius); i++) m = Math.max(m, values[i])
  return m
}

/**
 * Constant-tempo grid fitted to the whole track: a search over period and phase that maximises onset
 * strength on the grid, refined by least squares on the exact onset peaks. Electronic and most
 * montage music has a rock-steady tempo, where this beats per-beat tracking.
 */
function fitRigidGrid(onset: Float32Array, periods: number[], duration: number) {
  const env = new Float32Array(onset.length)
  for (let i = 0; i < onset.length; i++) env[i] = windowMax(onset, i, 2)
  const end = duration - 0.05
  const combMean = (p: number, phase: number) => {
    let sum = 0
    let count = 0
    for (let t = phase; t < end; t += p) {
      const f = frameAt(t)
      if (f >= env.length) break
      sum += env[f]
      count++
    }
    return count ? sum / count : 0
  }
  // Coarse-to-fine: phases on a 10 ms grid first, then 2.5 ms around the best few.
  let best = { period: periods[0], phase: FRAME_OFFSET, score: -Infinity }
  const shortlist: { period: number; phase: number; score: number }[] = []
  for (const base of periods) {
    for (let step = -24; step <= 24; step++) {
      const p = base * (1 + step * 0.0005)
      for (let phase = FRAME_OFFSET; phase < p + FRAME_OFFSET; phase += 0.01) {
        const score = combMean(p, phase)
        shortlist.push({ period: p, phase, score })
      }
    }
  }
  shortlist.sort((a, b) => b.score - a.score)
  for (const c of shortlist.slice(0, 12)) {
    for (let phase = c.phase - 0.0075; phase <= c.phase + 0.0075 + 1e-9; phase += 0.0025) {
      if (phase < FRAME_OFFSET - 1e-9) continue
      const score = combMean(c.period, phase)
      if (score > best.score) best = { period: c.period, phase, score }
    }
  }
  const sorted = Float64Array.from(onset).sort()
  const threshold = sorted[Math.floor(sorted.length * 0.6)] || 0
  const points: [number, number][] = []
  for (let k = 0; ; k++) {
    const t = best.phase + k * best.period
    if (t >= end) break
    const f = frameAt(t)
    let peak = -1
    let value = threshold
    for (let j = Math.max(1, f - 3); j <= Math.min(onset.length - 2, f + 3); j++) {
      if (onset[j] > value) {
        value = onset[j]
        peak = j
      }
    }
    if (peak < 0) continue
    const a = onset[peak - 1]
    const b = onset[peak]
    const c = onset[peak + 1]
    const denom = a - 2 * b + c
    const shift = denom !== 0 ? clamp((0.5 * (a - c)) / denom, -0.5, 0.5) : 0
    points.push([k, (peak + shift) / FPS + FRAME_OFFSET])
  }
  let period = best.period
  let phase = best.phase
  let kept = points
  for (let pass = 0; pass < 3 && kept.length >= 8; pass++) {
    const n = kept.length
    const meanK = kept.reduce((acc, [k]) => acc + k, 0) / n
    const meanT = kept.reduce((acc, [, t]) => acc + t, 0) / n
    let num = 0
    let den = 0
    for (const [k, t] of kept) {
      num += (k - meanK) * (t - meanT)
      den += (k - meanK) ** 2
    }
    if (den <= 0) break
    const slope = num / den
    if (Math.abs(slope - best.period) / best.period > 0.01) break
    period = slope
    phase = meanT - slope * meanK
    kept = points.filter(([k, t]) => Math.abs(t - (phase + k * period)) < 0.025)
  }
  while (phase - period >= 0) phase -= period
  while (phase < 0) phase += period
  const beats: number[] = []
  for (let t = phase; t < end; t += period) beats.push(t)
  const meanOnsetAt = (times: number[]) => times.reduce((acc, t) => acc + (env[frameAt(t)] || 0), 0) / Math.max(1, times.length)
  return { beats, period, score: best.score, meanOnsetAt }
}

/** Beat-level drop search: where energy over the next 8 beats rises most above the previous 8 and stays loud. */
function findDrop(beatEnergy: number[]): { beat: number; riseDb: number } | null {
  const n = beatEnergy.length
  if (n < 24) return null
  const p60 = percentile(beatEnergy, 0.6)
  let best = -1
  let bestRise = 0
  for (let i = 8; i <= n - 8; i++) {
    let after = 0
    let before = 0
    for (let k = 0; k < 8; k++) {
      after += beatEnergy[i + k]
      before += beatEnergy[i - 8 + k]
    }
    after /= 8
    before /= 8
    const rise = after - before
    if (after >= p60 && rise > bestRise) {
      bestRise = rise
      best = i
    }
  }
  return bestRise >= 3 ? { beat: best, riseDb: Number(bestRise.toFixed(1)) } : null
}

/** Bar phase from kick-band energy: kicks land on beats 1 and 3. */
function kickPhase(beats: number[], lowEnergy: Float32Array): number {
  const scores = [0, 0, 0, 0]
  beats.forEach((t, i) => {
    scores[i % 4] += windowMax(lowEnergy, frameAt(t), 2)
  })
  let phase = 0
  for (let p = 1; p < 4; p++) if (scores[p] > scores[phase]) phase = p
  return phase
}

function meanDb(rmsDb: Float32Array, from: number, to: number): number {
  const a = frameAt(from)
  const b = Math.min(rmsDb.length, Math.max(a + 1, frameAt(to)))
  let acc = 0
  for (let i = a; i < b; i++) acc += 10 ** (rmsDb[i] / 10)
  return 10 * Math.log10(acc / Math.max(1, b - a) + 1e-12)
}

/** Bars, the loudest 8-bar section, and where the intro ends. */
function findSections(beats: number[], beatEnergy: number[], phase: number) {
  const bars: { time: number; energy: number }[] = []
  for (let i = phase; i < beats.length; i += 4) {
    const slice = beatEnergy.slice(i, i + 4)
    bars.push({ time: beats[i], energy: slice.reduce((acc, v) => acc + v, 0) / slice.length })
  }
  if (bars.length < 8) return { bars, peak: bars[0]?.time || 0, introEnd: bars[0]?.time || 0 }
  const energies = smooth(bars.map((b) => b.energy), 1)
  const p50 = percentile(energies, 0.5)
  let peakBar = 0
  let peakMean = -Infinity
  for (let b = 0; b + 8 <= bars.length; b++) {
    let m = 0
    for (let k = 0; k < 8; k++) m += bars[b + k].energy
    if (m / 8 > peakMean) {
      peakMean = m / 8
      peakBar = b
    }
  }
  const introBar = Math.max(0, energies.findIndex((v) => v >= p50))
  return { bars, peak: bars[peakBar].time, introEnd: bars[introBar].time }
}

export interface MusicAnalysis {
  duration: number
  bpm: number
  /** Seconds per beat. */
  period: number
  /** 0–1: how clearly the onset envelope repeats at this tempo. */
  tempoConfidence: number
  /** "steady": a constant-tempo grid fitted to the whole track; "tracked": beats followed one by one. */
  gridType: 'steady' | 'tracked'
  /** Beat times, seconds. */
  beats: number[]
  /** Index (0–3) of the first downbeat in `beats`: beats[downbeatPhase + 4k] start bars. */
  downbeatPhase: number
  /** Mean level of the louder half of the beats, dBFS. */
  loudnessDb: number
  /** Spread between loud and quiet bars, dB. */
  dynamicsDb: number
  /** Onset peaks per second. */
  onsetRate: number
  /** 0–1 spectral brightness. */
  brightness: number
  /** The biggest energy rise that lands on a beat and stays loud. Null when the track has none. */
  drop: { time: number; beat: number; riseDb: number } | null
  /** Start of the loudest 8 bars. */
  peakTime: number
  introEnd: number
  /** Mean level per bar, dB. */
  barEnergy: number[]
}

/** Analyses mono music samples held in memory, at any sample rate. */
export function analyzeMusic(samples: Samples, options: { sampleRate: number }): MusicAnalysis {
  const input = resample(samples, options.sampleRate, SR)
  const duration = input.length / SR
  const { onset, lowEnergy, rmsDb, centroid } = spectralFrames(input)
  const tempo = estimateTempo(onset)
  let beats = trackBeats(onset, tempo.period)
  let period = fitPeriod(beats, tempo.period)
  // Prefer a rigid grid when the tempo is steady enough that it explains the onsets about as well as
  // the free-running tracker.
  const rigid = fitRigidGrid(onset, Math.abs(period - tempo.period) / tempo.period > 0.004 ? [period, tempo.period] : [period], duration)
  let gridType: MusicAnalysis['gridType'] = 'tracked'
  if (beats.length < 8 || rigid.score >= 0.92 * rigid.meanOnsetAt(beats)) {
    beats = rigid.beats
    period = rigid.period
    gridType = 'steady'
  }
  const beatEnergy = beats.map((t, i) => meanDb(rmsDb, t, beats[i + 1] ?? t + period))
  // A drop lands on a bar line, so a clear drop also fixes the bar phase.
  const drop = findDrop(beatEnergy)
  const phase = drop ? drop.beat % 4 : kickPhase(beats, lowEnergy)
  const sections = findSections(beats, beatEnergy, phase)
  const loudHalf = beatEnergy.slice().sort((a, b) => b - a).slice(0, Math.max(1, Math.floor(beatEnergy.length / 2)))
  const loudnessDb = loudHalf.length ? loudHalf.reduce((acc, v) => acc + v, 0) / loudHalf.length : -120

  let onsetPeaks = 0
  const onsetThreshold = percentile(onset, 0.75)
  for (let i = 1; i < onset.length - 1; i++) if (onset[i] > onsetThreshold && onset[i] > onset[i - 1] && onset[i] >= onset[i + 1]) onsetPeaks++
  let centroidSum = 0
  let centroidCount = 0
  for (let i = 0; i < centroid.length; i++) {
    if (rmsDb[i] > loudnessDb - 20) {
      centroidSum += centroid[i]
      centroidCount++
    }
  }
  const barEnergy = sections.bars.map((b) => b.energy)
  const r = (v: number, d: number) => Number(v.toFixed(d))
  return {
    duration: r(duration, 2),
    bpm: r(60 / period, 1),
    period: r(period, 5),
    tempoConfidence: tempo.confidence,
    gridType,
    beats: beats.map((t) => r(t, 3)),
    downbeatPhase: phase,
    loudnessDb: r(loudnessDb, 1),
    dynamicsDb: barEnergy.length ? r(percentile(barEnergy, 0.9) - percentile(barEnergy, 0.1), 1) : 0,
    onsetRate: r(onsetPeaks / Math.max(1, duration), 2),
    brightness: r(clamp(centroidSum / Math.max(1, centroidCount) / 3000 - 800 / 3000, 0, 1), 3),
    drop: drop ? { time: r(beats[drop.beat], 3), beat: drop.beat, riseDb: drop.riseDb } : null,
    peakTime: r(sections.peak || 0, 3),
    introEnd: r(sections.introEnd || 0, 3),
    barEnergy: barEnergy.map((v) => r(v, 1))
  }
}

/** Decodes a music file with FFmpeg (the first `maxSeconds`, default 600) and analyses it. */
export async function analyzeMusicFile(file: string, options: FfmpegOptions & { maxSeconds?: number; track?: number } = {}): Promise<MusicAnalysis> {
  const samples = await decodeAudio(file, { ...options, sampleRate: SR, maxSeconds: options.maxSeconds ?? 600 })
  if (samples.length < SR * 5) throw new Error(`${file} is too short to analyse (under 5 seconds of audio)`)
  return analyzeMusic(samples, { sampleRate: SR })
}

export type Style = 'hype' | 'balanced' | 'cinematic'

/** Per style: preferred tempo range, target loudness, and how many bars lead into the drop. */
export const STYLE_MUSIC: Record<Style, { bpm: [number, number]; loudnessDb: number; leadBars: number }> = {
  hype: { bpm: [130, 175], loudnessDb: -9, leadBars: 1 },
  balanced: { bpm: [112, 160], loudnessDb: -10, leadBars: 2 },
  cinematic: { bpm: [78, 130], loudnessDb: -12, leadBars: 4 }
}

/** 0–1 fit of a tempo to a range, with half and double time counted (70 BPM trap cuts like 140). */
export function tempoFit(bpm: number, [lo, hi]: [number, number]): number {
  let best = 0
  for (const [candidate, weight] of [
    [bpm, 1],
    [bpm * 2, 0.85],
    [bpm / 2, 0.85]
  ]) {
    const distance = candidate < lo ? lo - candidate : candidate > hi ? candidate - hi : 0
    best = Math.max(best, Math.max(0, 1 - distance / 25) * weight)
  }
  return best
}

type TrackShape = Pick<MusicAnalysis, 'beats' | 'downbeatPhase' | 'drop' | 'peakTime' | 'duration'>

/**
 * Index of the beat the edit should start on: a downbeat shortly before the drop (or the loudest
 * section), early enough that the music still covers the whole edit.
 */
export function startBeatFor(track: TrackShape, style: Style, editDuration: number): number {
  const beats = track.beats || []
  if (!beats.length) return 0
  const phase = Number.isInteger(track.downbeatPhase) ? track.downbeatPhase : 0
  const lead = (STYLE_MUSIC[style] ?? STYLE_MUSIC.balanced).leadBars * 4
  let anchor: number
  if (track.drop && Number.isInteger(track.drop.beat)) anchor = track.drop.beat
  else {
    anchor = beats.findIndex((t) => t >= (track.peakTime || 0) - 0.05)
    if (anchor < 0) anchor = phase
  }
  let start = Math.max(phase, anchor - lead)
  start -= (start - phase) % 4 // snap back onto a downbeat
  while (start - 4 >= 0 && beats[start] + editDuration + 1 > track.duration) start -= 4
  return Math.max(0, start)
}

export interface MusicSegment {
  /** Where to start the track, seconds. */
  start: number
  period: number
  /** Beat times relative to `start`, covering the edit. */
  beats: number[]
  /** Drop time relative to `start`, or null. */
  dropOffset: number | null
  /** Seconds of music available from `start`. */
  available: number
}

/** Which part of the track plays: a start on a downbeat before the drop, and the beat grid from there. */
export function planMusicSegment(track: TrackShape & Pick<MusicAnalysis, 'period'>, options: { editDuration?: number; style?: Style } = {}): MusicSegment {
  const editDuration = options.editDuration ?? 60
  const beats = track.beats || []
  const period = track.period || 0.5
  const startBeat = startBeatFor(track, options.style ?? 'balanced', editDuration)
  const start = beats[startBeat] || 0
  const out: number[] = []
  for (let i = startBeat; i < beats.length; i++) {
    const t = beats[i] - start
    if (t > editDuration + period * 4) break
    out.push(Number(t.toFixed(3)))
  }
  return {
    start: Number(start.toFixed(3)),
    period,
    beats: out,
    dropOffset: track.drop && track.drop.beat >= startBeat ? Number((track.drop.time - start).toFixed(3)) : null,
    available: Number((track.duration - start).toFixed(2))
  }
}

/** Gain that sits the music bed near `targetDb` (default -17 dB, under -14 dB gunshots). Clamped to [-20, +12]. */
export function musicGainDb(track: Pick<MusicAnalysis, 'loudnessDb'>, targetDb = -17): number {
  return Number(clamp(targetDb - (Number(track?.loudnessDb) || -12), -20, 12).toFixed(1))
}
