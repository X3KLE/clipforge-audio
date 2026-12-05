import fs from 'node:fs'
import { ffmpegPath, runFfmpeg, type FfmpegOptions } from './ffmpeg.js'
import type { EditPlan, PlannedClip } from './plan.js'
import type { Style } from './music.js'

// Renders an edit plan to MP4 with one FFmpeg run: frame-exact clips (cuts stay on the beat),
// punch-ins, flashes and shake on hits, a per-style grade, a blurred fill for vertical and square
// output, music ducked under the action, and a loudness pass.

const AUDIO_RATE = 48000

export interface RenderSource {
  file: string
  /** For framing. Default 1920×1080. */
  width?: number
  height?: number
  /** Default true. */
  hasAudio?: boolean
  /** Audio stream to use (see `pickAudioTrack`). Default 0. */
  audioTrack?: number
  /** Gain for this source's audio, dB (see `levelingGainDb`). Default 0. */
  gainDb?: number
}

export interface RenderMusic {
  file: string
  /** Where the track starts, seconds (see `planMusicSegment`). */
  start?: number
  /** dB (see `musicGainDb`). Default 0. */
  gainDb?: number
  /** Fade-out at the end of the edit, seconds. Default 1.5. */
  fadeOut?: number
  /** Duck the music under loud source audio. Default true. */
  duck?: boolean
}

export const FORMATS = {
  landscape: { width: 1920, height: 1080 },
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 }
} as const

export interface RenderOptions extends FfmpegOptions {
  /** Output size. Default 1920×1080. */
  format?: { width: number; height: number }
  /** Default 60. */
  fps?: number
  music?: RenderMusic | null
  /** Colour grade. Default true. */
  grade?: boolean
  /** Keep the sources' own audio. Default true. */
  sourceAudio?: boolean
  /** A .ttf/.otf file for clip labels. Labels are skipped without one. */
  fontFile?: string
  /** H.264 encoder, e.g. "libx264" or "h264_nvenc". Default: the fastest one that works here. */
  encoder?: string
  /** Normalise integrated loudness to this many LUFS, or false. Default -14 (streaming platforms). */
  loudness?: number | false
  /** Fraction done, 0–1, while encoding. */
  onProgress?: (progress: { stage: 'encode' | 'loudness'; ratio: number }) => void
}

const GRADES: Record<Style, string> = {
  hype: 'eq=contrast=1.1:saturation=1.28:gamma=0.97',
  balanced: 'eq=contrast=1.07:saturation=1.16',
  cinematic: 'colorbalance=rs=-0.04:bs=0.06:rh=0.05:bh=-0.04,eq=contrast=1.06:saturation=0.96'
}

const fixed = (v: number, digits = 4) => Number(v).toFixed(digits)
/** A file path inside a single-quoted filtergraph option. */
const filterPath = (v: string) => v.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
/** Caption text, kept to characters that need no escaping at any filtergraph level. */
const captionText = (v: string) => v.replace(/[^\p{L}\p{N} !?.,#&+-]/gu, '').slice(0, 60)

/** Frame-exact clip boundaries: clip i starts at round(timelineStart × fps), so cuts never drift off the beat. */
export function frameLayout(clips: Pick<PlannedClip, 'timelineStart' | 'duration'>[], fps = 60): { startFrame: number; frames: number }[] {
  return clips.map((clip, i) => {
    const startFrame = Math.round(clip.timelineStart * fps)
    const next = clips[i + 1]
    const endFrame = next ? Math.round(next.timelineStart * fps) : Math.round((clip.timelineStart + clip.duration) * fps)
    return { startFrame, frames: Math.max(1, endFrame - startFrame) }
  })
}

/** Fill the frame when the shapes nearly match; otherwise the whole picture over a blurred, darkened copy. */
export function framing(format: { width: number; height: number }, source: { width?: number; height?: number }) {
  const W = format.width
  const H = format.height
  const target = W / H
  const aspect = (Number(source.width) || 1920) / (Number(source.height) || 1080)
  if (target >= 1.3 && Math.abs(aspect - target) / target <= 0.12) {
    return { composite: false as const, filters: [`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`, 'setsar=1'] }
  }
  const fgAspect = target < 1 ? 1.4 : target < 1.3 ? 1.3 : aspect
  const fgWidth = target >= 1.3 ? -2 : W
  const fgHeight = target >= 1.3 ? H : -2
  const smallW = Math.max(16, Math.round(W / 8) * 2)
  const smallH = Math.max(16, Math.round(H / 8) * 2)
  return {
    composite: true as const,
    background: [`scale=${smallW}:${smallH}:force_original_aspect_ratio=increase`, `crop=${smallW}:${smallH}`, 'boxblur=8:2', 'eq=brightness=-0.1:saturation=1.25', `scale=${W}:${H}`, 'setsar=1'],
    foreground: [`crop='min(iw,ih*${fixed(fgAspect, 3)})':ih`, `scale=${fgWidth}:${fgHeight}`, 'setsar=1']
  }
}

// Punch-in envelope: snaps in over 50 ms, eases back out.
const punchTerm = (at: number, amount: number, v: string) =>
  `${fixed(amount, 3)}*if(lt(${v},${fixed(at)}),0,if(lt(${v}-${fixed(at)},0.05),(${v}-${fixed(at)})/0.05,exp(-(${v}-${fixed(at)}-0.05)/0.2)))`

function zoomExpressions(clip: PlannedClip) {
  const zoom: string[] = []
  const shake: string[] = []
  for (const e of clip.effects) {
    if (e.type === 'punch') zoom.push(punchTerm(e.at, e.amount, 'it'))
    if (e.type === 'shake') shake.push(`if(gte(it,${fixed(e.at)}),exp(-(it-${fixed(e.at)})/0.14),0)`)
  }
  if (clip.transitionIn === 'zoom' || clip.transitionIn === 'whip') zoom.push('0.14*pow(max(0,1-it/0.22),2)')
  if (!zoom.length) return null
  const s = shake.length ? `min(1,${shake.join('+')})` : '0'
  return {
    z: `min(1.4,1+${zoom.join('+')})`,
    x: shake.length ? `(iw-iw/zoom)/2*(1+0.85*sin(it*71)*${s})` : '(iw-iw/zoom)/2',
    y: shake.length ? `(ih-ih/zoom)/2*(1+0.85*sin(it*53+1.3)*${s})` : '(ih-ih/zoom)/2'
  }
}

function brightnessExpression(clip: PlannedClip): string | null {
  const terms: string[] = []
  for (const e of clip.effects) if (e.type === 'flash' && e.amount > 0) terms.push(`${fixed(e.amount, 3)}*if(gte(t,${fixed(e.at)}),exp(-(t-${fixed(e.at)})/0.07),0)`)
  if (clip.transitionIn === 'flash' || clip.transitionIn === 'whip') terms.push('0.38*exp(-t/0.06)')
  return terms.length ? terms.join('+') : null
}

/** Half-speed ramp just after the finale's hit; the clip keeps its length (less footage is used after the hit). */
function slowmoSpec(clip: PlannedClip, seconds: number) {
  if (!clip.slowmo || !clip.hits.length) return null
  const at = clip.hits[0]
  const length = Math.min(0.45, (seconds - at - 0.1) / 2)
  return at >= 0.3 && length >= 0.2 ? { at, length } : null
}

const remapTime = (t: number, slow: { at: number; length: number } | null) => (!slow || t < slow.at ? t : t < slow.at + slow.length ? slow.at + 2 * (t - slow.at) : t + slow.length)

export interface RenderGraph {
  inputs: string[]
  filterComplex: string
  videoPad: string
  audioPad: string
  totalFrames: number
  totalSeconds: number
}

/** Builds FFmpeg's input arguments and filter graph for an edit plan. Pure: nothing runs. */
export function buildRenderGraph(plan: EditPlan, sources: RenderSource[], options: RenderOptions = {}): RenderGraph {
  const clips = plan.clips
  if (!clips.length) throw new Error('The plan has no clips')
  const format = options.format ?? FORMATS.landscape
  const fps = options.fps ?? 60
  const samplesPerFrame = AUDIO_RATE / fps
  const layout = frameLayout(clips, fps)
  const totalFrames = layout.reduce((acc, l) => acc + l.frames, 0)
  const totalSeconds = totalFrames / fps
  const totalSamples = Math.round(totalFrames * samplesPerFrame)
  const grade = options.grade === false ? null : GRADES[plan.style] ?? GRADES.balanced
  const inputs: string[] = []
  const filters: string[] = []

  clips.forEach((clip, i) => {
    const source = sources[clip.sourceIndex]
    if (!source) throw new Error(`Clip ${i} refers to source ${clip.sourceIndex}, which was not given`)
    const { frames } = layout[i]
    const seconds = frames / fps
    inputs.push('-ss', fixed(Math.max(0, clip.sourceIn), 3), '-t', fixed(seconds + 0.25, 3), '-i', source.file)

    const fit = framing(format, source)
    const slow = slowmoSpec(clip, seconds)
    const k = slow ? fixed(slow.at) : ''
    const ks = slow ? fixed(slow.at + slow.length) : ''
    const ramp = slow ? `,setpts='(if(lt(T,${k}),T,if(lt(T,${ks}),${k}+2*(T-${k}),T+${fixed(slow.length)})))/TB'` : ''
    const head = `[${i}:v]setpts=PTS-STARTPTS${ramp},fps=${fps},trim=end_frame=${frames}`
    if (fit.composite) {
      filters.push(`${head},split=2[bg${i}][fg${i}]`)
      filters.push(`[bg${i}]${fit.background.join(',')}[bgs${i}]`)
      filters.push(`[fg${i}]${fit.foreground.join(',')}[fgs${i}]`)
      filters.push(`[bgs${i}][fgs${i}]overlay=(W-w)/2:(H-h)/2[base${i}]`)
    } else filters.push(`${head},${fit.filters.join(',')}[base${i}]`)

    // Effects sit on the output timeline, after the speed ramp.
    const timed: PlannedClip = slow ? { ...clip, hits: clip.hits.map((t) => remapTime(t, slow)), effects: clip.effects.map((e) => ({ ...e, at: remapTime(e.at, slow) })) } : clip
    const chain: string[] = []
    const zoom = zoomExpressions(timed)
    if (zoom) chain.push(`zoompan=z='${zoom.z}':x='${zoom.x}':y='${zoom.y}':d=1:s=${format.width}x${format.height}:fps=${fps}`)
    if (grade) chain.push(grade)
    const brightness = brightnessExpression(timed)
    if (brightness) chain.push(`eq=brightness='${brightness}':eval=frame`)
    if (plan.style === 'cinematic') chain.push('vignette=angle=PI/5')
    if (options.fontFile && clip.label && timed.hits.length) {
      const at = timed.hits[0]
      const size = Math.round(Math.min(format.width, format.height) * 0.085)
      const alpha = `if(lt(t,${fixed(at)}),0,if(lt(t,${fixed(at + 0.08)}),(t-${fixed(at)})/0.08,if(lt(t,${fixed(at + 0.95)}),1,max(0,1-(t-${fixed(at + 0.95)})/0.25))))`
      chain.push(
        `drawtext=fontfile='${filterPath(options.fontFile)}':text='${captionText(clip.label)}':fontsize=${size}:fontcolor=white:borderw=${Math.max(3, Math.round(size / 14))}:bordercolor=black@0.85:x=(w-tw)/2:y=h*0.70:alpha='${alpha}':enable='between(t,${fixed(at)},${fixed(at + 1.25)})'`
      )
    }
    if (clip.fadeIn > 0) chain.push(`fade=t=in:st=0:d=${fixed(Math.min(clip.fadeIn, seconds / 2), 3)}`)
    if (clip.transitionIn === 'dip') chain.push(`fade=t=in:st=0:d=${fixed(Math.min(0.3, seconds / 3), 3)}`)
    const fadeOut = clip.fadeOut > 0 ? clip.fadeOut : clips[i + 1]?.transitionIn === 'dip' ? 0.18 : 0
    if (fadeOut > 0) chain.push(`fade=t=out:st=${fixed(Math.max(0, seconds - fadeOut), 3)}:d=${fixed(Math.min(fadeOut, seconds), 3)}`)
    chain.push('format=yuv420p', 'setsar=1')
    filters.push(`[base${i}]${chain.join(',')}[v${i}]`)

    const samples = Math.round(frames * samplesPerFrame)
    const declick = `afade=t=in:d=0.006,afade=t=out:st=${fixed(Math.max(0, seconds - 0.012), 4)}:d=0.012`
    const track = Number.isInteger(source.audioTrack) ? source.audioTrack : 0
    const prep = `[${i}:a:${track}]asetpts=PTS-STARTPTS,aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${fixed(source.gainDb ?? 0, 2)}dB`
    const withAudio = source.hasAudio !== false && options.sourceAudio !== false
    if (withAudio && slow) {
      // The slowed part drops an octave (half-rate playback): the heavy slow-motion impact sound.
      filters.push(`${prep},asplit=3[sa${i}][sb${i}][sc${i}]`)
      filters.push(`[sa${i}]atrim=end=${k},asetpts=PTS-STARTPTS[pa${i}]`)
      filters.push(`[sb${i}]atrim=start=${k}:end=${ks},asetpts=PTS-STARTPTS,asetrate=${AUDIO_RATE / 2},aresample=${AUDIO_RATE}[pb${i}]`)
      filters.push(`[sc${i}]atrim=start=${ks},asetpts=PTS-STARTPTS[pc${i}]`)
      filters.push(`[pa${i}][pb${i}][pc${i}]concat=n=3:v=0:a=1,atrim=end_sample=${samples},apad=whole_len=${samples},${declick}[a${i}]`)
    } else if (withAudio) {
      filters.push(`${prep},atrim=end_sample=${samples},apad=whole_len=${samples},${declick}[a${i}]`)
    } else {
      filters.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo,atrim=end_sample=${samples},aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
    }
  })

  filters.push(`${clips.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${clips.length}:v=1:a=1[vout][game]`)

  const music = options.music
  if (music?.file) {
    const m = clips.length
    inputs.push('-ss', fixed(Math.max(0, music.start ?? 0), 3), '-t', fixed(totalSeconds + 1, 3), '-i', music.file)
    const fadeOut = Math.min(Math.max(0.3, totalSeconds / 3), Math.max(0.6, music.fadeOut ?? 1.5))
    filters.push(
      `[${m}:a]asetpts=PTS-STARTPTS,aresample=${AUDIO_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${fixed(music.gainDb ?? 0, 2)}dB,atrim=end_sample=${totalSamples},apad=whole_len=${totalSamples},afade=t=in:d=0.03,afade=t=out:st=${fixed(Math.max(0, totalSeconds - fadeOut), 3)}:d=${fixed(fadeOut, 3)}[music]`
    )
    if (music.duck === false) filters.push('[game][music]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.93:attack=3:release=60:level=0[aout]')
    else {
      filters.push('[game]asplit=2[gamemix][gamekey]')
      // Gentle ducking (about 3 dB on shots), so hits cut through without the music pumping on every spray.
      filters.push('[music][gamekey]sidechaincompress=threshold=0.100:ratio=2.00:attack=4:release=180:makeup=1[musicducked]')
      filters.push('[gamemix][musicducked]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.93:attack=3:release=60:level=0[aout]')
    }
  } else filters.push('[game]alimiter=limit=0.93:attack=3:release=60:level=0[aout]')

  return { inputs, filterComplex: filters.join(';'), videoPad: '[vout]', audioPad: '[aout]', totalFrames, totalSeconds }
}

const encoderCache = new Map<string, Promise<string>>()

/** The fastest H.264 encoder that works on this machine (NVENC, Quick Sync, AMF), else libx264. Checked once. */
export function detectEncoder(options: FfmpegOptions = {}): Promise<string> {
  const bin = ffmpegPath(options.ffmpegPath)
  let found = encoderCache.get(bin)
  if (!found) {
    found = (async () => {
      for (const encoder of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
        try {
          await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=60', '-frames:v', '3', '-c:v', encoder, '-f', 'null', '-'], { ffmpegPath: bin })
          return encoder
        } catch {}
      }
      return 'libx264'
    })()
    encoderCache.set(bin, found)
  }
  return found
}

/** About 16 Mbps average, 24 Mbps peak: the usual 1080p60 upload recommendation. */
function encoderArgs(encoder: string): string[] {
  const cap = ['-maxrate', '24M', '-bufsize', '48M']
  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-multipass', 'qres', '-rc', 'vbr', '-b:v', '16M', ...cap, '-spatial-aq', '1', '-profile:v', 'high']
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '23', ...cap]
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'vbr_peak', '-b:v', '16M', ...cap]
    default:
      return ['-c:v', encoder, '-preset', 'faster', '-crf', '21', ...cap]
  }
}

/** Measures integrated loudness and re-encodes only the audio to `target` LUFS (straight gain plus a true-peak limiter). */
export async function normalizeLoudness(file: string, options: FfmpegOptions & { target?: number } = {}): Promise<{ applied: boolean; inputLufs?: number; gainDb?: number }> {
  const target = options.target ?? -14
  const ff = { signal: options.signal, ffmpegPath: options.ffmpegPath }
  const measured = await runFfmpeg(['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', `loudnorm=I=${target}:TP=-1:LRA=11:print_format=json`, '-f', 'null', '-'], ff)
  const key = measured.lastIndexOf('"input_i"')
  const open = key >= 0 ? measured.lastIndexOf('{', key) : -1
  const close = key >= 0 ? measured.indexOf('}', key) : -1
  if (open < 0 || close < 0) return { applied: false }
  let input: number
  try {
    input = Number(JSON.parse(measured.slice(open, close + 1)).input_i)
  } catch {
    return { applied: false }
  }
  if (!Number.isFinite(input) || input < -70) return { applied: false, inputLufs: input }
  // A straight gain to the target with a limiter catching overs. (loudnorm's linear mode silently
  // falls back to dynamic processing on punchy mixes and then misses the target.)
  const gain = Math.max(-20, Math.min(20, target - input))
  if (Math.abs(gain) < 0.3) return { applied: false, inputLufs: input }
  const temp = `${file}.loudness.mp4`
  try {
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0:v:0?', '-map', '0:a:0', '-c:v', 'copy', '-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:attack=1:release=60:level=0`, '-ar', String(AUDIO_RATE), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4', temp], ff)
    await fs.promises.rename(temp, file)
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => {})
  }
  return { applied: true, inputLufs: input, gainDb: Number(gain.toFixed(2)) }
}

export interface RenderResult {
  output: string
  encoder: string
  seconds: number
  frames: number
  renderMs: number
  loudness: { applied: boolean; inputLufs?: number; gainDb?: number }
}

/** Renders the plan to an MP4 at `output`. A failing hardware encoder falls back to libx264 once. */
export async function renderPlan(plan: EditPlan, sources: RenderSource[], output: string, options: RenderOptions = {}): Promise<RenderResult> {
  const { signal, onProgress } = options
  const fps = options.fps ?? 60
  const graph = buildRenderGraph(plan, sources, options)
  const encoder = options.encoder ?? process.env.CLIPFORGE_ENCODER ?? (await detectEncoder(options))
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', ...graph.inputs,
    '-filter_complex', graph.filterComplex,
    '-map', graph.videoPad, '-map', graph.audioPad,
    ...encoderArgs(encoder), '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '192k', '-ar', String(AUDIO_RATE),
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output
  ]
  const started = Date.now()
  try {
    await runFfmpeg(args, { signal, ffmpegPath: options.ffmpegPath, totalSeconds: graph.totalSeconds, onProgress: (ratio) => onProgress?.({ stage: 'encode', ratio }) })
  } catch (e) {
    if (encoder !== 'libx264' && !signal?.aborted && !/Cannot write|disk is full/.test((e as Error).message)) return renderPlan(plan, sources, output, { ...options, encoder: 'libx264' })
    throw e
  }
  let loudness: RenderResult['loudness'] = { applied: false }
  if (options.loudness !== false) {
    onProgress?.({ stage: 'loudness', ratio: 0 })
    loudness = await normalizeLoudness(output, { signal, ffmpegPath: options.ffmpegPath, target: options.loudness ?? -14 })
    onProgress?.({ stage: 'loudness', ratio: 1 })
  }
  return { output, encoder, seconds: graph.totalSeconds, frames: graph.totalFrames, renderMs: Date.now() - started, loudness }
}

export interface AnnotateOptions extends FfmpegOptions {
  /** Output width; height follows the source's shape. Default: the source width, at most 1280. */
  width?: number
  /** Beat times (seconds) to tick along the timeline strip. */
  beats?: number[]
  /** Fraction done, 0–1. */
  onProgress?: (ratio: number) => void
}

/**
 * The "before" side of a before/after: the original video with what the detector heard drawn on it.
 * A border flashes on every event, a strip along the bottom marks every event (red) and highlight
 * moment (yellow), and a playhead sweeps across it. No fonts needed.
 */
export async function renderAnnotated(
  file: string,
  detection: { duration: number; events: { time: number; weight: number }[]; moments: { time: number }[] },
  output: string,
  options: AnnotateOptions & { sourceWidth?: number; sourceHeight?: number } = {}
): Promise<void> {
  const duration = detection.duration
  if (!(duration > 0)) throw new Error('The detection has no duration')
  const W = Math.round((options.width ?? Math.min(1280, options.sourceWidth || 1280)) / 2) * 2
  const strip = Math.max(24, Math.round(W / 40))
  const x = (t: number) => Math.round((t / duration) * (W - 4)) + 2
  const filters: string[] = [`scale=${W}:-2`, 'setsar=1', `pad=iw:ih+${strip}:0:0:black`]
  // Static marks: beats (grey), events (red, taller when stronger), moments (yellow).
  for (const t of options.beats ?? []) if (t >= 0 && t <= duration) filters.push(`drawbox=x=${x(t)}:y=ih-${strip}:w=1:h=${Math.round(strip / 4)}:color=gray@0.7:t=fill`)
  for (const e of detection.events) {
    const h = Math.max(3, Math.round(strip * Math.min(1, 0.35 + e.weight / 2)))
    filters.push(`drawbox=x=${x(e.time)}:y=ih-${h}:w=2:h=${h}:color=red@0.9:t=fill`)
  }
  for (const m of detection.moments) filters.push(`drawbox=x=${x(m.time) - 1}:y=ih-${strip}:w=4:h=${Math.round(strip / 3)}:color=yellow:t=fill`)
  // Border flash on each event (one filter, enabled by a sum of windows).
  if (detection.events.length) {
    const windows = detection.events.map((e) => `between(t,${fixed(e.time, 3)},${fixed(e.time + 0.12, 3)})`)
    for (let i = 0; i < windows.length; i += 200) {
      filters.push(`drawbox=x=0:y=0:w=iw:h=ih-${strip}:color=red@0.85:t=${Math.max(4, Math.round(W / 160))}:enable='${windows.slice(i, i + 200).join('+')}'`)
    }
  }
  await runFfmpeg(
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-filter_complex', `[0:v]${filters.join(',')}[base];color=c=white:s=2x${strip}:r=30[ph];[base][ph]overlay=x='2+t/${fixed(duration, 3)}*(W-4)':y=H-${strip}:shortest=1:eval=frame[v]`, '-map', '[v]', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output],
    { signal: options.signal, ffmpegPath: options.ffmpegPath, totalSeconds: duration, onProgress: options.onProgress && ((r) => options.onProgress!(r)) }
  )
}
