import type { EventDetection } from './events.js'
import type { MusicAnalysis } from './music.js'

// Self-contained SVG plots of what the detectors found: readable on GitHub, in a browser, or in docs.

export interface PlotOptions {
  width?: number
  height?: number
  title?: string
  /** "light" (default) or "dark" background. */
  theme?: 'light' | 'dark'
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
const n1 = (v: number) => (Math.round(v * 10) / 10).toString()

function palette(theme: PlotOptions['theme']) {
  return theme === 'dark'
    ? { bg: '#0d1117', fg: '#e6edf3', muted: '#7d8590', grid: '#21262d', level: '#58a6ff', floor: '#8b949e', event: '#ff4d4f', rejected: '#6e7681', moment: '#f2cc60', bar: '#2f81f7', drop: '#ff7b72' }
    : { bg: '#ffffff', fg: '#1f2328', muted: '#656d76', grid: '#eaeef2', level: '#0969da', floor: '#8c959f', event: '#cf222e', rejected: '#afb8c1', moment: '#bf8700', bar: '#218bff', drop: '#cf222e' }
}

function timeTicks(duration: number, x: (t: number) => number, y0: number, y1: number, c: ReturnType<typeof palette>): string {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
  const step = steps.find((s) => duration / s <= 10) ?? 3600
  const fmt = (t: number) => (duration >= 120 ? `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}` : `${t}s`)
  let out = ''
  for (let t = 0; t <= duration + 1e-9; t += step) {
    out += `<line x1="${n1(x(t))}" y1="${y0}" x2="${n1(x(t))}" y2="${y1}" stroke="${c.grid}"/>`
    out += `<text x="${n1(x(t))}" y="${y1 + 14}" fill="${c.muted}" font-size="11" text-anchor="middle">${fmt(t)}</text>`
  }
  return out
}

/**
 * Plots a detection made with `curves: true`: the level, the rolling noise floor, every event (red,
 * taller when stronger), rejected onsets (grey: tonal or too weak) and the highlight moments with scores.
 */
export function plotEvents(detection: EventDetection, options: PlotOptions = {}): string {
  if (!detection.curves) throw new Error('plotEvents needs a detection made with { curves: true }')
  const { levelDb, floorDb, step, rejected } = detection.curves
  const width = options.width ?? 1200
  const height = options.height ?? 340
  const c = palette(options.theme)
  const left = 44
  const right = 12
  const top = options.title ? 34 : 14
  const bottom = 50 // time labels, then the legend on its own row
  const plotH = height - top - bottom
  const duration = Math.max(detection.duration, levelDb.length * step, 1)
  const x = (t: number) => left + (t / duration) * (width - left - right)
  const lo = Math.max(-100, Math.floor(Math.min(...floorDb, ...levelDb.filter((v) => v > -100)) / 10) * 10)
  const hi = Math.min(0, Math.ceil(Math.max(...levelDb) / 10) * 10 + 5)
  const y = (db: number) => top + (1 - (Math.max(lo, Math.min(hi, db)) - lo) / Math.max(1, hi - lo)) * plotH
  const line = (values: number[]) => values.map((v, i) => `${i ? 'L' : 'M'}${n1(x(i * step))} ${n1(y(v))}`).join('')

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif">`
  svg += `<rect width="100%" height="100%" fill="${c.bg}"/>`
  if (options.title) svg += `<text x="${left}" y="22" fill="${c.fg}" font-size="14" font-weight="600">${esc(options.title)}</text>`
  for (let db = Math.ceil(lo / 10) * 10; db <= hi; db += 10) {
    svg += `<line x1="${left}" y1="${n1(y(db))}" x2="${width - right}" y2="${n1(y(db))}" stroke="${c.grid}"/>`
    svg += `<text x="${left - 6}" y="${n1(y(db) + 4)}" fill="${c.muted}" font-size="11" text-anchor="end">${db}</text>`
  }
  svg += timeTicks(duration, x, top, top + plotH, c)
  svg += `<path d="${line(levelDb)}" fill="none" stroke="${c.level}" stroke-width="1.2" opacity="0.85"/>`
  svg += `<path d="${line(floorDb)}" fill="none" stroke="${c.floor}" stroke-width="1.5" stroke-dasharray="5 4"/>`
  for (const [t] of rejected) svg += `<line x1="${n1(x(t))}" y1="${top + plotH}" x2="${n1(x(t))}" y2="${n1(top + plotH * 0.72)}" stroke="${c.rejected}" stroke-width="1.5"/>`
  for (const e of detection.events) {
    const h = plotH * Math.min(1, 0.3 + e.weight * 0.55)
    svg += `<line x1="${n1(x(e.time))}" y1="${top + plotH}" x2="${n1(x(e.time))}" y2="${n1(top + plotH - h)}" stroke="${c.event}" stroke-width="1.5" opacity="0.8"/>`
  }
  for (const m of detection.moments) {
    svg += `<path d="M${n1(x(m.time))} ${top + 2}l-5 -0 5 8 5 -8z" fill="${c.moment}"/>`
    svg += `<text x="${n1(x(m.time) + 7)}" y="${top + 10}" fill="${c.moment}" font-size="11" font-weight="600">${m.score}</text>`
  }
  // Legend.
  const lx = left
  const ly = height - 8
  const item = (dx: number, color: string, label: string, dash = '') =>
    `<line x1="${lx + dx}" y1="${ly - 4}" x2="${lx + dx + 16}" y2="${ly - 4}" stroke="${color}" stroke-width="2.5"${dash ? ` stroke-dasharray="${dash}"` : ''}/><text x="${lx + dx + 21}" y="${ly}" fill="${c.muted}" font-size="11">${label}</text>`
  svg += item(0, c.level, 'level (dB)') + item(90, c.floor, 'noise floor', '5 4') + item(190, c.event, 'event') + item(250, c.rejected, 'rejected') + item(330, c.moment, 'moment (score)')
  return svg + '</svg>'
}

/** Plots a music analysis: per-bar energy, the beat grid, bar lines and the drop. */
export function plotMusic(music: MusicAnalysis, options: PlotOptions = {}): string {
  const width = options.width ?? 1200
  const height = options.height ?? 220
  const c = palette(options.theme)
  const left = 44
  const right = 12
  const top = options.title ? 34 : 14
  const bottom = 30
  const plotH = height - top - bottom
  const duration = Math.max(music.duration, 1)
  const x = (t: number) => left + (t / duration) * (width - left - right)
  const energies = music.barEnergy
  const lo = Math.floor(Math.min(...energies, -40) / 5) * 5
  const hi = Math.ceil(Math.max(...energies, -10) / 5) * 5
  const y = (db: number) => top + (1 - (db - lo) / Math.max(1, hi - lo)) * plotH

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif">`
  svg += `<rect width="100%" height="100%" fill="${c.bg}"/>`
  if (options.title) svg += `<text x="${left}" y="22" fill="${c.fg}" font-size="14" font-weight="600">${esc(options.title)}</text>`
  svg += timeTicks(duration, x, top, top + plotH, c)
  const bars: number[] = []
  for (let i = music.downbeatPhase; i < music.beats.length; i += 4) bars.push(music.beats[i])
  bars.forEach((t, i) => {
    const end = bars[i + 1] ?? Math.min(duration, t + 4 * music.period)
    const e = energies[i]
    if (e === undefined) return
    svg += `<rect x="${n1(x(t) + 0.5)}" y="${n1(y(e))}" width="${n1(Math.max(1, x(end) - x(t) - 1))}" height="${n1(top + plotH - y(e))}" fill="${c.bar}" opacity="0.35"/>`
  })
  for (const t of music.beats) svg += `<line x1="${n1(x(t))}" y1="${top + plotH}" x2="${n1(x(t))}" y2="${top + plotH - 8}" stroke="${c.muted}" stroke-width="1"/>`
  for (const t of bars) svg += `<line x1="${n1(x(t))}" y1="${top + plotH}" x2="${n1(x(t))}" y2="${top + plotH - 16}" stroke="${c.fg}" stroke-width="1.2"/>`
  if (music.drop) {
    const dx = x(music.drop.time)
    svg += `<line x1="${n1(dx)}" y1="${top}" x2="${n1(dx)}" y2="${top + plotH}" stroke="${c.drop}" stroke-width="2"/>`
    svg += `<text x="${n1(dx + 6)}" y="${top + 12}" fill="${c.drop}" font-size="12" font-weight="600">drop +${music.drop.riseDb} dB</text>`
  }
  svg += `<text x="${width - right}" y="${options.title ? 22 : height - 4}" fill="${c.muted}" font-size="12" text-anchor="end">${music.bpm} BPM · ${music.gridType} grid · ${music.beats.length} beats</text>`
  return svg + '</svg>'
}
