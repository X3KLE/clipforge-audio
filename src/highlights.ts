import { levelingGainDb, scanEvents, type EventOptions, type ScanResult } from './events.js'
import { probe, type FfmpegOptions, type MediaInfo } from './ffmpeg.js'
import { analyzeMusicFile, musicGainDb, planMusicSegment, type MusicAnalysis, type MusicSegment, type Style } from './music.js'
import { collectCandidates, planHighlights, type EditPlan } from './plan.js'
import { FORMATS, renderPlan, type RenderOptions, type RenderResult } from './render.js'
import { rescoreByVisuals } from './visual.js'

// The whole pipeline in one call: scan recordings, analyse the music, plan a beat-synced edit, render it.

export interface HighlightOptions extends FfmpegOptions, Pick<RenderOptions, 'encoder' | 'fontFile' | 'loudness' | 'fps' | 'grade'> {
  /** A music file to cut to. Without one, clips keep their natural length and the source audio plays alone. */
  music?: string
  style?: Style
  /** Target length, seconds. Default 30. */
  maxDuration?: number
  format?: keyof typeof FORMATS | { width: number; height: number }
  /** Look at the picture around the strongest moments and push down black, loading and frozen screens. Default true. */
  visualCheck?: boolean
  /** Options for the event detector. */
  detection?: EventOptions
  /** Called as each stage progresses. */
  onProgress?: (stage: 'scan' | 'music' | 'visual' | 'encode' | 'loudness', ratio: number) => void
}

export interface HighlightResult extends RenderResult {
  plan: EditPlan
  scans: ScanResult[]
  music: (MusicAnalysis & { segment: MusicSegment; gainDb: number }) | null
}

/** Scans `videos`, plans a highlight edit (cut to `music` when given) and renders it to `output`. */
export async function makeHighlights(videos: string[], output: string, options: HighlightOptions = {}): Promise<HighlightResult> {
  if (!videos.length) throw new Error('No input videos')
  const style = options.style ?? 'hype'
  const maxDuration = options.maxDuration ?? 30
  const ff = { signal: options.signal, ffmpegPath: options.ffmpegPath }
  const report = options.onProgress ?? (() => {})

  const infos: MediaInfo[] = []
  for (const v of videos) {
    const info = await probe(v, ff)
    if (!info.hasVideo) throw new Error(`${v} has no video stream`)
    infos.push(info)
  }
  const total = infos.reduce((a, i) => a + i.duration, 0) || 1
  let before = 0
  const scans: ScanResult[] = []
  for (const info of infos) {
    scans.push(await scanEvents(info.file, { ...ff, ...options.detection, info, onProgress: (r) => report('scan', (before + r * info.duration) / total) }))
    before += info.duration
  }

  if (options.visualCheck !== false) {
    // Only the strongest moments need a look.
    const top = new Set(collectCandidates(scans).slice(0, 48).map((c) => c.id))
    let done = 0
    for (let s = 0; s < scans.length; s++) {
      const picked = scans[s].moments.filter((m) => top.has(`${s}:${m.time}`))
      if (!picked.length) continue
      const rescored = await rescoreByVisuals(infos[s].file, picked, { ...ff, duration: infos[s].duration })
      const byTime = new Map(rescored.map((m) => [m.time, m.score]))
      scans[s] = { ...scans[s], moments: scans[s].moments.map((m) => (byTime.has(m.time) ? { ...m, score: byTime.get(m.time)! } : m)) }
      done += picked.length
      report('visual', done / top.size)
    }
  }

  let music: HighlightResult['music'] = null
  if (options.music) {
    report('music', 0)
    const analysis = await analyzeMusicFile(options.music, ff)
    const segment = planMusicSegment(analysis, { editDuration: maxDuration, style })
    music = { ...analysis, segment, gainDb: musicGainDb(analysis, style === 'cinematic' ? -16 : -17) }
    report('music', 1)
  }

  const plan = planHighlights(collectCandidates(scans), infos, { maxDuration, style, beatGrid: music ? { period: music.segment.period, beats: music.segment.beats } : null })
  if (!plan.clips.length) throw new Error('No highlight moments were found: the recordings have no clear sound events.')
  const format = typeof options.format === 'string' ? FORMATS[options.format] : options.format ?? FORMATS.landscape
  const sources = infos.map((info, i) => ({
    file: info.file,
    width: info.width,
    height: info.height,
    hasAudio: info.hasAudio,
    audioTrack: scans[i].audioTrack ?? 0,
    gainDb: levelingGainDb(scans[i].stats, style === 'cinematic' ? -16 : -14)
  }))
  const rendered = await renderPlan(plan, sources, output, {
    ...ff,
    format,
    encoder: options.encoder,
    fontFile: options.fontFile,
    loudness: options.loudness,
    fps: options.fps,
    grade: options.grade,
    music: music ? { file: options.music!, start: music.segment.start, gainDb: music.gainDb, fadeOut: style === 'cinematic' ? 2 : 1.5 } : null,
    onProgress: (p) => report(p.stage, p.ratio)
  })
  return { ...rendered, plan, scans, music }
}
