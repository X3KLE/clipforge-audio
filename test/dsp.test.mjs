import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFFT, createRealFFT, hannWindow, percentile, quantiles, resample, rollingPercentile } from '../dist/index.js'

test('FFT matches a naive DFT', () => {
  const n = 64
  const x = Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1) + (i % 5) / 10)
  const re = Float64Array.from(x)
  const im = new Float64Array(n)
  createFFT(n)(re, im)
  for (let k = 0; k < n; k++) {
    let r = 0
    let j = 0
    for (let t = 0; t < n; t++) {
      r += x[t] * Math.cos((2 * Math.PI * k * t) / n)
      j -= x[t] * Math.sin((2 * Math.PI * k * t) / n)
    }
    assert.ok(Math.abs(re[k] - r) < 1e-9 && Math.abs(im[k] - j) < 1e-9, `bin ${k}`)
  }
  assert.throws(() => createFFT(100), /power of two/)
})

test('real-input FFT matches the complex FFT bin for bin', () => {
  for (const n of [4, 16, 512, 1024]) {
    const x = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.37) - 0.5 * Math.cos(i * 1.9) + ((i * 7919) % 13) / 13)
    const re = Float64Array.from(x)
    const im = new Float64Array(n)
    createFFT(n)(re, im)
    const rr = new Float64Array(n / 2 + 1)
    const ri = new Float64Array(n / 2 + 1)
    createRealFFT(n)(x, rr, ri)
    for (let k = 0; k <= n / 2; k++) assert.ok(Math.abs(rr[k] - re[k]) < 1e-9 && Math.abs(ri[k] - im[k]) < 1e-9, `n=${n} bin ${k}`)
  }
  assert.throws(() => createRealFFT(2), /power of two/)
})

test('hann window is symmetric and zero at the ends', () => {
  const w = hannWindow(9)
  assert.ok(Math.abs(w[0]) < 1e-7 && Math.abs(w[8]) < 1e-7)
  assert.ok(Math.abs(w[4] - 1) < 1e-7)
  assert.ok(Math.abs(w[2] - w[6]) < 1e-7)
})

test('quantiles and percentile sort once and clamp', () => {
  const v = [5, 1, 4, 2, 3]
  assert.deepEqual(quantiles(v, [0, 0.5, 1]), [1, 3, 5])
  assert.equal(percentile([], 0.5), 0)
})

test('rollingPercentile matches a naive sliding window', () => {
  const v = Array.from({ length: 300 }, (_, i) => Math.sin(i * 1.37) * 10 + ((i * 7919) % 13))
  for (const [radius, p] of [[3, 0.5], [10, 0.2], [40, 0.9]]) {
    const fast = rollingPercentile(v, radius, p)
    for (let i = 0; i < v.length; i++) {
      const win = v.slice(Math.max(0, i - radius), Math.min(v.length, i + radius + 1)).sort((a, b) => a - b)
      const want = win[Math.min(win.length - 1, Math.floor(p * (win.length - 1)))]
      assert.ok(Math.abs(fast[i] - want) < 1e-4, `r=${radius} p=${p} i=${i}`)
    }
  }
})

const rms = (s, from = 0, to = s.length) => {
  let acc = 0
  for (let i = from; i < to; i++) acc += s[i] * s[i]
  return Math.sqrt(acc / (to - from))
}
const tone = (hz, rate, seconds) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate))

test('resample keeps an in-band tone and rejects what would alias', () => {
  const kept = resample(tone(1000, 48000, 1), 48000, 16000)
  assert.equal(kept.length, 16000)
  assert.ok(Math.abs(rms(kept, 500, 15500) - Math.SQRT1_2) < 0.02, `1 kHz level ${rms(kept, 500, 15500)}`)
  // 12 kHz is above the 8 kHz Nyquist of 16 kHz: it must not fold back as a 4 kHz tone.
  const aliased = resample(tone(12000, 48000, 1), 48000, 16000)
  assert.ok(rms(aliased, 500, 15500) < 0.01, `alias level ${rms(aliased, 500, 15500)}`)
  // Upsampling keeps the tone too.
  const up = resample(tone(440, 22050, 0.5), 22050, 44100)
  assert.ok(Math.abs(rms(up, 1000, up.length - 1000) - Math.SQRT1_2) < 0.02)
  assert.deepEqual(Array.from(resample([0.5, -0.5], 1000, 1000)), [0.5, -0.5])
})
