import type { Moment } from './events.js'
import type { Style } from './music.js'

// Turns ranked highlight moments into an edit: which moments make the cut, how each clip is framed
// around its hit(s), the order (opener -> build -> best last), cut points on the music's beat grid,
// and the impact effects.

export type Transition = 'fadein' | 'cut' | 'flash' | 'zoom' | 'whip' | 'dip'

export interface StylePreset {
  /** Seconds shown before the first hit and after the last. */
  pre: number
  post: number
  /** Follow-up hits within this many seconds of the first share its clip. */
  maxHitSpan: number
  /** Land the first hit on beat 1 or 3 of a bar. */
  hitOnStrongBeat: boolean
  /** End clips on an even beat. */
  cutOnEvenBeat: boolean
  /** Punch-in zoom and white flash on each hit (0 = off). */
  punch: number
  flash: number
  shakeOnMulti: boolean
  /** Half-speed ramp just after the finale's hit. */
  slowmo: boolean
  fadeIn: number
  fadeOut: number
  /** Transitions into clips 2, 3, …, cycled. */
  transitions: Transition[]
}

export const STYLE_PRESETS: Record<Style, StylePreset> = {
  hype: { pre: 1.8, post: 0.9, maxHitSpan: 4.5, hitOnStrongBeat: false, cutOnEvenBeat: false, punch: 0.16, flash: 0.32, shakeOnMulti: true, slowmo: true, fadeIn: 0.15, fadeOut: 0.7, transitions: ['flash', 'cut', 'zoom', 'cut', 'flash', 'whip'] },
  balanced: { pre: 2.4, post: 1.1, maxHitSpan: 5, hitOnStrongBeat: true, cutOnEvenBeat: false, punch: 0.11, flash: 0.2, shakeOnMulti: true, slowmo: false, fadeIn: 0.3, fadeOut: 0.9, transitions: ['cut', 'flash', 'cut', 'zoom'] },
  cinematic: { pre: 3.2, post: 1.6, maxHitSpan: 6, hitOnStrongBeat: true, cutOnEvenBeat: true, punch: 0.07, flash: 0, shakeOnMulti: false, slowmo: true, fadeIn: 0.6, fadeOut: 1.2, transitions: ['cut', 'cut', 'dip', 'cut'] }
}

/** A moment from one of several recordings, ready for planning. */
export interface Candidate {
  /** Stable id, e.g. "0:42.5" (see `collectCandidates`). */
  id: string
  sourceIndex: number
  /** The hit: where the clip's climax is, seconds into the source. */
  time: number
  /** 0–100. Higher plays get slots first and close the edit. */
  score: number
  /** Start of the action leading to the hit (shown in full when it starts a little early). */
  burstStart?: number
  /** Later hits that belong in the same clip. */
  followUps?: number[]
  /** Exact hit times, overriding `time` and `followUps` (e.g. from your own classifier). */
  hits?: number[]
  /** Optional caption drawn at the hit (needs `fontFile` when rendering). */
  label?: string
}

export interface Effect {
  type: 'punch' | 'flash' | 'shake'
  /** Seconds into the clip. */
  at: number
  amount: number
}

export interface PlannedClip {
  candidateId: string
  sourceIndex: number
  /** Where the clip starts in its source, seconds. */
  sourceIn: number
  duration: number
  /** Where the clip starts in the edit. */
  timelineStart: number
  /** Hit times, seconds into the clip. */
  hits: number[]
  score: number
  label: string | null
  transitionIn: Transition
  effects: Effect[]
  slowmo: boolean
  fadeIn: number
  fadeOut: number
}

export interface EditPlan {
  clips: PlannedClip[]
  totalDuration: number
  /** The beat period the edit is cut to, or null without music. */
  beatPeriod: number | null
  style: Style
}

export interface BeatGrid {
  period: number
  /** Beat times on the edit timeline (0 = edit start). Extended by `period` past the last one. */
  beats?: number[]
}

export interface PlanOptions {
  /** Target length of the edit, seconds. Default 60. Fewer good moments make a shorter edit, never filler. */
  maxDuration?: number
  style?: Style
  /** Cut on this beat grid (see `planMusicSegment`). Without it, clips keep their natural length. */
  beatGrid?: BeatGrid | null
  /** Candidates scoring below this are left out. Default 28. */
  minScore?: number
  /** Exact clip order by candidate id: skips selection and ordering (for manual edits). */
  order?: string[]
}

/** Flattens per-recording moments into one candidate pool, best first, with stable ids. */
export function collectCandidates(scans: ({ moments: Moment[] } | null | undefined)[]): Candidate[] {
  const pool: Candidate[] = []
  scans.forEach((scan, sourceIndex) => {
    for (const m of scan?.moments ?? []) pool.push({ id: `${sourceIndex}:${m.time}`, sourceIndex, time: m.time, score: m.score, burstStart: m.burstStart, followUps: m.followUps })
  })
  return pool.sort((a, b) => b.score - a.score)
}

interface Shaped {
  candidate: Candidate
  sourceIndex: number
  score: number
  anchors: number[]
  start: number
  end: number
  duration: number
  sourceDuration: number
}

function hitTimes(c: Candidate, maxSpan: number): number[] {
  const raw = c.hits?.filter(Number.isFinite).length ? c.hits.filter(Number.isFinite) : [c.time, ...(c.followUps ?? [])]
  const sorted = [...new Set(raw.map((t) => Number(t.toFixed(2))))].sort((a, b) => a - b)
  return sorted.filter((t) => t - sorted[0] <= maxSpan)
}

function shape(c: Candidate, source: { duration: number } | undefined, preset: StylePreset): Shaped {
  const anchors = hitTimes(c, preset.maxHitSpan)
  const first = anchors[0]
  const lastHit = anchors[anchors.length - 1]
  const sourceDuration = Number(source?.duration) || lastHit + preset.post
  // Show the whole burst when it started a little before the normal pre-roll.
  const lead = Number.isFinite(c.burstStart) ? first - (c.burstStart as number) + 0.4 : 0
  const pre = Math.min(preset.pre + 1.5, Math.max(preset.pre, lead))
  const start = Math.max(0, first - pre)
  const end = Math.min(sourceDuration, lastHit + preset.post)
  return { candidate: c, sourceIndex: c.sourceIndex, score: c.score, anchors, start, end, duration: end - start, sourceDuration }
}

const overlaps = (a: Shaped, b: Shaped, margin = 0.5) => a.sourceIndex === b.sourceIndex && a.start < b.end + margin && b.start < a.end + margin

/**
 * Greedy selection with diversity penalties: per recording, so one long session does not take every
 * slot, and per fight, so three bursts from the same fight do not crowd out other fights.
 */
function select(options: Shaped[], maxDuration: number): Shaped[] {
  const chosen: Shaped[] = []
  const perSource = new Map<number, number>()
  let total = 0
  const budget = maxDuration * 1.08
  const left = options.slice()
  while (left.length && total < budget) {
    let bestIndex = -1
    let bestValue = -Infinity
    left.forEach((o, index) => {
      if (chosen.some((c) => overlaps(c, o))) return
      const sameFight = chosen.filter((c) => c.sourceIndex === o.sourceIndex && Math.abs(c.anchors[0] - o.anchors[0]) < 60).length
      const value = o.score * 0.9 ** (perSource.get(o.sourceIndex) || 0) * 0.72 ** sameFight
      if (value > bestValue) {
        bestValue = value
        bestIndex = index
      }
    })
    if (bestIndex < 0) break
    const [picked] = left.splice(bestIndex, 1)
    chosen.push(picked)
    perSource.set(picked.sourceIndex, (perSource.get(picked.sourceIndex) || 0) + 1)
    total += picked.duration
  }
  return chosen
}

/** Opener = second-best play, finale = best play, the rest builds upward; neighbours from one source are split up. */
function order(clips: Shaped[]): Shaped[] {
  if (clips.length <= 2) return clips.slice().sort((a, b) => a.score - b.score)
  const byScore = clips.slice().sort((a, b) => b.score - a.score)
  const middle = byScore.slice(2).sort((a, b) => a.score - b.score)
  for (let i = 1; i < middle.length; i++) {
    if (middle[i].sourceIndex === middle[i - 1].sourceIndex) {
      const swap = middle.findIndex((c, j) => j > i && c.sourceIndex !== middle[i - 1].sourceIndex)
      if (swap > 0) [middle[i], middle[swap]] = [middle[swap], middle[i]]
    }
  }
  return [byScore[1], ...middle, byScore[0]]
}

function beatTime(grid: BeatGrid, index: number): number {
  const beats = grid.beats ?? []
  if (index < beats.length) return beats[index]
  const lastKnown = beats.length ? beats.length - 1 : 0
  return (beats.length ? beats[lastKnown] : 0) + (index - lastKnown) * grid.period
}

interface Placed extends Shaped {
  sourceIn: number
  timelineStart: number
  truncated?: boolean
}

/** Every cut and every first hit lands exactly on a beat. Source in/out points are derived backwards. */
function alignToBeats(ordered: Shaped[], grid: BeatGrid, maxDuration: number, preset: StylePreset): Placed[] {
  const period = grid.period
  const out: Placed[] = []
  let beat = 0
  for (const clip of ordered) {
    const hitOffset = clip.anchors[0] - clip.start
    const span = clip.anchors[clip.anchors.length - 1] - clip.anchors[0]
    let kPre = Math.max(1, Math.round(hitOffset / period))
    if (preset.hitOnStrongBeat && (beat + kPre) % 2 === 1) kPre += kPre * period > hitOffset ? -1 : 1
    kPre = Math.max(1, kPre)
    let kPost = Math.max(1, Math.ceil((span + preset.post) / period))
    if (preset.cutOnEvenBeat && (beat + kPre + kPost) % 2 === 1) kPost++

    const startTime = beatTime(grid, beat)
    let hitTime = beatTime(grid, beat + kPre) - startTime
    let sourceIn = clip.anchors[0] - hitTime
    while (sourceIn < 0 && kPre > 1) {
      kPre--
      hitTime = beatTime(grid, beat + kPre) - startTime
      sourceIn = clip.anchors[0] - hitTime
    }
    sourceIn = Math.max(0, sourceIn)
    let duration = beatTime(grid, beat + kPre + kPost) - startTime
    while (sourceIn + duration > clip.sourceDuration && kPost > 1) {
      kPost--
      duration = beatTime(grid, beat + kPre + kPost) - startTime
    }
    duration = Math.min(duration, clip.sourceDuration - sourceIn)
    let truncated = false
    if (startTime + duration > maxDuration + 0.01) {
      // Last slot: end on the final beat that fits, if at least one beat survives after the hit.
      let fit = kPre + kPost
      while (fit > kPre && beatTime(grid, beat + fit) > maxDuration + 0.01) fit--
      if (fit <= kPre) break
      duration = Math.min(beatTime(grid, beat + fit) - startTime, clip.sourceDuration - sourceIn)
      truncated = fit - kPre < 2
      kPost = fit - kPre
    }
    out.push({ ...clip, sourceIn, duration, timelineStart: startTime, truncated })
    beat += kPre + kPost
    if (beatTime(grid, beat) >= maxDuration - period * 0.5) break
  }
  return out
}

function alignNaturally(ordered: Shaped[], maxDuration: number): Placed[] {
  const out: Placed[] = []
  let cursor = 0
  for (const clip of ordered) {
    let duration = clip.end - clip.start
    if (cursor + duration > maxDuration) {
      duration = maxDuration - cursor
      if (duration < clip.anchors[0] - clip.start + 0.6) break
    }
    out.push({ ...clip, sourceIn: clip.start, duration, timelineStart: cursor })
    cursor += duration
    if (cursor >= maxDuration - 0.5) break
  }
  return out
}

function decorate(timeline: Placed[], preset: StylePreset, style: Style): PlannedClip[] {
  const r = (v: number) => Number(v.toFixed(3))
  return timeline.map((clip, index) => {
    const hits = clip.anchors.map((t) => r(t - clip.sourceIn)).filter((t) => t >= 0 && t < clip.duration)
    const effects: Effect[] = []
    hits.forEach((at, k) => {
      const strength = k === 0 ? 1 : 0.75
      if (preset.punch > 0) effects.push({ type: 'punch', at, amount: r(preset.punch * strength) })
      if (preset.flash > 0) effects.push({ type: 'flash', at, amount: r(preset.flash * strength) })
      if (preset.shakeOnMulti && hits.length > 1) effects.push({ type: 'shake', at, amount: 1 })
    })
    const finale = index === timeline.length - 1
    let transitionIn: Transition = index === 0 ? 'fadein' : preset.transitions[(index - 1) % preset.transitions.length]
    if (style === 'cinematic' && finale && index > 0) transitionIn = 'dip'
    return {
      candidateId: clip.candidate.id,
      sourceIndex: clip.sourceIndex,
      sourceIn: r(clip.sourceIn),
      duration: r(clip.duration),
      timelineStart: r(clip.timelineStart),
      hits,
      score: Math.round(clip.score),
      label: clip.candidate.label ?? null,
      transitionIn,
      effects,
      // The finale is the climax: the best play, last.
      slowmo: Boolean(preset.slowmo && finale && hits.length > 0 && timeline.length > 2),
      fadeIn: index === 0 ? preset.fadeIn : 0,
      fadeOut: finale ? preset.fadeOut : 0
    }
  })
}

/** Plans a highlight edit from a candidate pool (see `collectCandidates`) and the sources' durations. */
export function planHighlights(pool: Candidate[], sources: { duration: number }[], options: PlanOptions = {}): EditPlan {
  const maxDuration = Number(options.maxDuration) || 60
  const style: Style = options.style && STYLE_PRESETS[options.style] ? options.style : 'balanced'
  const preset = STYLE_PRESETS[style]
  const minScore = options.minScore ?? 28
  const toShaped = (c: Candidate) => shape(c, sources[c.sourceIndex], preset)

  let ordered: Shaped[]
  if (options.order?.length) {
    const byId = new Map(pool.map((c) => [c.id, c]))
    ordered = options.order.map((id) => byId.get(id)).filter((c): c is Candidate => !!c).map(toShaped)
  } else {
    const options_ = pool.map(toShaped).filter((o) => o.score >= minScore && o.duration >= 1)
    ordered = order(select(options_, maxDuration))
  }
  const grid = options.beatGrid && options.beatGrid.period > 0.2 ? options.beatGrid : null
  if (!ordered.length) return { clips: [], totalDuration: 0, beatPeriod: grid?.period ?? null, style }

  const align = (clips: Shaped[]) => (grid ? alignToBeats(clips, grid, maxDuration, preset) : alignNaturally(clips, maxDuration))
  let timeline = align(ordered)
  // Beat snapping can make the edit longer than planned. Never let the finale (the best play) fall
  // off the end: drop the weakest clip between opener and finale and re-align until everything fits.
  while (ordered.length > 2 && (timeline.length < ordered.length || timeline[timeline.length - 1]?.truncated)) {
    const middle = ordered.slice(1, -1)
    const weakest = middle.reduce((min, c) => (c.score < min.score ? c : min), middle[0])
    ordered = ordered.filter((c) => c !== weakest)
    timeline = align(ordered)
  }
  const clips = decorate(timeline, preset, style)
  const last = clips[clips.length - 1]
  return { clips, totalDuration: last ? Number((last.timelineStart + last.duration).toFixed(3)) : 0, beatPeriod: grid ? grid.period : null, style }
}
