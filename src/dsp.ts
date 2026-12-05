// Small, dependency-free DSP helpers. Everything works on typed arrays, so hours of audio stay cheap.

export type Samples = Float32Array | Float64Array | number[]

/** An in-place iterative radix-2 FFT of a fixed size. `re` and `im` are overwritten with the spectrum. */
export function createFFT(size: number): (re: Float64Array, im: Float64Array) => void {
  if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0) throw new RangeError(`FFT size must be a power of two, got ${size}`)
  const levels = Math.log2(size)
  const reverse = new Uint32Array(size)
  for (let i = 0; i < size; i++) {
    let x = i
    let y = 0
    for (let b = 0; b < levels; b++) {
      y = (y << 1) | (x & 1)
      x >>>= 1
    }
    reverse[i] = y
  }
  const cos = new Float64Array(size / 2)
  const sin = new Float64Array(size / 2)
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / size)
    sin[i] = -Math.sin((2 * Math.PI * i) / size)
  }
  return function fft(re, im) {
    for (let i = 0; i < size; i++) {
      const j = reverse[i]
      if (j > i) {
        let t = re[i]
        re[i] = re[j]
        re[j] = t
        t = im[i]
        im[i] = im[j]
        im[j] = t
      }
    }
    for (let len = 2; len <= size; len <<= 1) {
      const half = len >> 1
      const step = size / len
      for (let i = 0; i < size; i += len) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j
          const b = a + half
          const tr = re[b] * cos[k] - im[b] * sin[k]
          const ti = re[b] * sin[k] + im[b] * cos[k]
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
  }
}

/**
 * FFT of a real signal of `size` samples, via one complex FFT of half the size. Fills `re`/`im`
 * (length size/2 + 1) with bins 0…size/2. About twice as fast as a complex FFT of the full size.
 */
export function createRealFFT(size: number): (input: ArrayLike<number>, re: Float64Array, im: Float64Array) => void {
  if (!Number.isInteger(size) || size < 4 || (size & (size - 1)) !== 0) throw new RangeError(`FFT size must be a power of two ≥ 4, got ${size}`)
  const m = size / 2
  const fft = createFFT(m)
  const zr = new Float64Array(m)
  const zi = new Float64Array(m)
  const cos = new Float64Array(m)
  const sin = new Float64Array(m)
  for (let k = 0; k < m; k++) {
    cos[k] = Math.cos((2 * Math.PI * k) / size)
    sin[k] = Math.sin((2 * Math.PI * k) / size)
  }
  return function realFft(input, re, im) {
    for (let n = 0; n < m; n++) {
      zr[n] = input[2 * n]
      zi[n] = input[2 * n + 1]
    }
    fft(zr, zi)
    re[0] = zr[0] + zi[0]
    im[0] = 0
    re[m] = zr[0] - zi[0]
    im[m] = 0
    for (let k = 1; k < m; k++) {
      const ar = zr[k]
      const ai = zi[k]
      const br = zr[m - k]
      const bi = -zi[m - k]
      // Even and odd halves of the spectrum, then one butterfly.
      const er = (ar + br) / 2
      const ei = (ai + bi) / 2
      const or = (ai - bi) / 2
      const oi = -(ar - br) / 2
      re[k] = er + cos[k] * or + sin[k] * oi
      im[k] = ei + cos[k] * oi - sin[k] * or
    }
  }
}

export function hannWindow(size: number): Float32Array {
  const out = new Float32Array(size)
  for (let i = 0; i < size; i++) out[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1))
  return out
}

/** Several percentiles with one sort. `ps` are fractions in [0, 1]. */
export function quantiles(values: ArrayLike<number>, ps: number[]): number[] {
  if (!values.length) return ps.map(() => 0)
  const sorted = Float64Array.from(values).sort()
  return ps.map((p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))])
}

export const percentile = (values: ArrayLike<number>, p: number): number => quantiles(values, [p])[0]
export const median = (values: ArrayLike<number>): number => percentile(values, 0.5)

/**
 * Rolling percentile over a centred window of ±`radius` samples. Keeps the window sorted in a typed
 * array, so each step is a binary search plus one memmove: fine for the decimated signals it is used on.
 */
export function rollingPercentile(values: ArrayLike<number>, radius: number, p: number): Float32Array {
  const n = values.length
  const out = new Float32Array(n)
  if (n === 0) return out
  const win = new Float64Array(Math.min(n, 2 * radius + 1) + 1)
  let size = 0
  const find = (v: number) => {
    let lo = 0
    let hi = size
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (win[mid] < v) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const insert = (v: number) => {
    const at = find(v)
    win.copyWithin(at + 1, at, size)
    win[at] = v
    size++
  }
  const remove = (v: number) => {
    const at = find(v)
    win.copyWithin(at, at + 1, size)
    size--
  }
  let left = 0
  let right = -1
  for (let i = 0; i < n; i++) {
    const wantLeft = Math.max(0, i - radius)
    const wantRight = Math.min(n - 1, i + radius)
    while (right < wantRight) insert(values[++right])
    while (left < wantLeft) remove(values[left++])
    out[i] = win[Math.min(size - 1, Math.floor(p * (size - 1)))]
  }
  return out
}

/** Mean-pools (or max-pools) a signal by `factor`. */
export function decimate(values: ArrayLike<number>, factor: number, mode: 'mean' | 'max' = 'mean'): Float32Array {
  const n = Math.ceil(values.length / factor)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const start = i * factor
    const end = Math.min(values.length, start + factor)
    let acc = mode === 'max' ? -Infinity : 0
    for (let j = start; j < end; j++) acc = mode === 'max' ? Math.max(acc, values[j]) : acc + values[j]
    out[i] = mode === 'max' ? acc : acc / Math.max(1, end - start)
  }
  return out
}

/** Linear upsampling from a decimated grid back to `length` samples. */
export function expand(values: ArrayLike<number>, factor: number, length: number): Float32Array {
  const out = new Float32Array(length)
  const last = values.length - 1
  for (let i = 0; i < length; i++) {
    const pos = (i + 0.5) / factor - 0.5
    const a = Math.max(0, Math.min(last, Math.floor(pos)))
    const b = Math.min(last, a + 1)
    const t = Math.max(0, Math.min(1, pos - a))
    out[i] = values[a] * (1 - t) + values[b] * t
  }
  return out
}

/** Symmetric triangular smoothing. */
export function smooth(values: ArrayLike<number>, radius: number): Float32Array {
  if (radius <= 0) return Float32Array.from(values)
  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i++) {
    let acc = 0
    let weight = 0
    for (let k = -radius; k <= radius; k++) {
      const j = i + k
      if (j < 0 || j >= values.length) continue
      const w = radius + 1 - Math.abs(k)
      acc += values[j] * w
      weight += w
    }
    out[i] = acc / weight
  }
  return out
}

export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

const PHASES = 256
const kernelCache = new Map<string, { table: Float32Array; taps: number; half: number }>()

/**
 * Band-limited resampling (Kaiser-windowed sinc, polyphase table), anti-aliased when downsampling.
 * For long recordings prefer the file APIs, where FFmpeg resamples while it decodes.
 */
export function resample(samples: Samples, from: number, to: number): Float32Array {
  if (!(from > 0) || !(to > 0)) throw new RangeError('Sample rates must be positive')
  const input = samples instanceof Float32Array ? samples : Float32Array.from(samples)
  if (from === to) return input.slice()
  const ratio = to / from
  const cutoff = Math.min(1, ratio) * 0.94 // a little under Nyquist, so the transition band stays out of the audio
  const half = Math.ceil(12 / cutoff)
  const taps = 2 * half
  const key = `${cutoff}:${half}`
  let k = kernelCache.get(key)
  if (!k) {
    const beta = 8.6
    const bessel0 = (x: number) => {
      let sum = 1
      let term = 1
      for (let m = 1; m < 30; m++) {
        term *= (x / (2 * m)) ** 2
        sum += term
        if (term < 1e-12 * sum) break
      }
      return sum
    }
    const norm = bessel0(beta)
    const table = new Float32Array((PHASES + 1) * taps)
    for (let ph = 0; ph <= PHASES; ph++) {
      const frac = ph / PHASES
      let sum = 0
      for (let t = 0; t < taps; t++) {
        const x = t - half + 1 - frac
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x)
        const r = x / half
        const w = Math.abs(r) >= 1 ? 0 : bessel0(beta * Math.sqrt(1 - r * r)) / norm
        const v = cutoff * sinc * w
        table[ph * taps + t] = v
        sum += v
      }
      // Unity DC gain for every phase.
      for (let t = 0; t < taps; t++) table[ph * taps + t] /= sum
    }
    k = { table, taps, half }
    kernelCache.set(key, k)
  }
  const { table } = k
  const outLength = Math.floor((input.length * to) / from)
  const out = new Float32Array(outLength)
  const step = from / to
  const last = input.length - 1
  for (let i = 0; i < outLength; i++) {
    const pos = i * step
    const base = Math.floor(pos)
    const ph = Math.round((pos - base) * PHASES)
    const row = ph * taps
    const first = base - half + 1
    let acc = 0
    if (first >= 0 && first + taps - 1 <= last) {
      for (let t = 0; t < taps; t++) acc += input[first + t] * table[row + t]
    } else {
      for (let t = 0; t < taps; t++) {
        const j = first + t
        if (j >= 0 && j <= last) acc += input[j] * table[row + t]
      }
    }
    out[i] = acc
  }
  return out
}

/** Grows a Float32Array by doubling, for streamed per-frame features. */
export class GrowableFloat32 {
  private data: Float32Array
  length = 0
  constructor(capacity = 1024) {
    this.data = new Float32Array(Math.max(16, Math.ceil(capacity)))
  }
  push(value: number) {
    if (this.length === this.data.length) {
      const next = new Float32Array(this.data.length * 2)
      next.set(this.data)
      this.data = next
    }
    this.data[this.length++] = value
  }
  toArray(): Float32Array {
    return this.data.slice(0, this.length)
  }
}
