#!/usr/bin/env node
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import { scanEvents } from './events.js'
import { probe } from './ffmpeg.js'
import { makeHighlights } from './highlights.js'
import { analyzeMusicFile, type Style } from './music.js'
import { renderAnnotated } from './render.js'
import { plotEvents, plotMusic } from './svg.js'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

const HELP = `clipforge-audio ${version}

Usage:
  clipforge-audio events <media>              Gunshots and sound events, with highlight moments
      --json                                  Print the full result as JSON
      --plot <file.svg>                       Plot level, noise floor, events and moments
      --keep-tonal                            Count tonal sounds too (claps, hits, not just gunfire)
      --track <n>                             Audio stream to analyse (default: first with sound)

  clipforge-audio beats <audio>               Tempo, beat grid, bars and the drop
      --json                                  Print the full result as JSON
      --plot <file.svg>                       Plot bar energy, beats and the drop

  clipforge-audio highlights <video...> -o <out.mp4>
                                              Beat-synced highlight edit of one or more recordings
      --music <audio>                         Cut to this track (starts just before its drop)
      --style hype|balanced|cinematic         Default hype
      --duration <seconds>                    Target length (default 30)
      --format landscape|vertical|square      Default landscape (1920x1080)
      --encoder <name>                        e.g. libx264, h264_nvenc (default: fastest available)
      --font <file.ttf>                       Font for clip labels
      --no-visual-check                       Skip the black/frozen-screen check
      --json                                  Print the plan and scan as JSON

  clipforge-audio annotate <video> -o <out.mp4>
                                              The original with every detected event drawn on it
      --music <audio>                         Also tick that track's beats along the strip

FFmpeg: set FFMPEG_PATH, install ffmpeg-static, or have ffmpeg on the PATH.
`

const bar = (ratio: number) => `${'█'.repeat(Math.round(ratio * 24)).padEnd(24, '░')} ${String(Math.round(ratio * 100)).padStart(3)}%`
const progress = (label: string) => {
  if (!process.stderr.isTTY) return () => {}
  return (ratio: number) => process.stderr.write(`\r${label.padEnd(10)} ${bar(ratio)}`)
}
const endLine = () => process.stderr.isTTY && process.stderr.write('\n')
const clock = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      json: { type: 'boolean' },
      plot: { type: 'string' },
      'keep-tonal': { type: 'boolean' },
      track: { type: 'string' },
      music: { type: 'string' },
      style: { type: 'string' },
      duration: { type: 'string' },
      format: { type: 'string' },
      encoder: { type: 'string' },
      font: { type: 'string' },
      'no-visual-check': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' }
    }
  })
  if (values.version) {
    console.log(version)
    return 0
  }
  const [command, ...files] = positionals
  if (values.help || !command) {
    console.log(HELP)
    return command || values.help ? 0 : 1
  }
  const need = (n: number) => {
    if (files.length < n) throw new UsageError(`"${command}" needs ${n === 1 ? 'a file' : `${n} files`}.`)
  }

  switch (command) {
    case 'events': {
      need(1)
      const track = values.track !== undefined ? Number(values.track) : undefined
      const scan = await scanEvents(files[0], { track, rejectTonal: !values['keep-tonal'], curves: !!values.plot, onProgress: progress('scanning') })
      endLine()
      if (values.plot) fs.writeFileSync(values.plot, plotEvents(scan, { title: files[0].split(/[\\/]/).pop() }))
      if (values.json) {
        const { curves: _, ...rest } = scan
        console.log(JSON.stringify(rest, null, 2))
        return 0
      }
      const s = scan.stats
      console.log(`${scan.duration.toFixed(1)} s · audio track ${scan.audioTrack ?? '-'} · median ${s.medianDb} dB · ${scan.events.length} events (${s.eventsPerMinute}/min) · ${scan.bursts.length} bursts`)
      if (s.silent) console.log('No audible sound.')
      for (const m of scan.moments.slice().sort((a, b) => b.score - a.score).slice(0, 20)) {
        console.log(`  ${clock(m.time)}  score ${String(m.score).padStart(2)}  ${m.events} event${m.events === 1 ? '' : 's'}${m.followUps.length ? ` + ${m.followUps.length} follow-up` : ''}`)
      }
      if (values.plot) console.log(`Plot: ${values.plot}`)
      return 0
    }
    case 'beats': {
      need(1)
      const music = await analyzeMusicFile(files[0])
      if (values.plot) fs.writeFileSync(values.plot, plotMusic(music, { title: files[0].split(/[\\/]/).pop() }))
      if (values.json) {
        console.log(JSON.stringify(music, null, 2))
        return 0
      }
      console.log(`${music.bpm} BPM (${music.gridType} grid, confidence ${music.tempoConfidence}) · ${music.beats.length} beats · first downbeat ${clock(music.beats[music.downbeatPhase] ?? 0)}`)
      console.log(music.drop ? `Drop at ${clock(music.drop.time)} (+${music.drop.riseDb} dB)` : 'No drop.')
      console.log(`Loudness ${music.loudnessDb} dB · dynamics ${music.dynamicsDb} dB · loudest section from ${clock(music.peakTime)}`)
      if (values.plot) console.log(`Plot: ${values.plot}`)
      return 0
    }
    case 'highlights': {
      need(1)
      if (!values.output) throw new UsageError('highlights needs -o <out.mp4>.')
      const style = (values.style ?? 'hype') as Style
      if (!['hype', 'balanced', 'cinematic'].includes(style)) throw new UsageError('--style must be hype, balanced or cinematic.')
      const format = (values.format ?? 'landscape') as 'landscape' | 'vertical' | 'square'
      if (!['landscape', 'vertical', 'square'].includes(format)) throw new UsageError('--format must be landscape, vertical or square.')
      const duration = values.duration ? Number(values.duration) : 30
      if (!(duration > 0)) throw new UsageError('--duration must be a number of seconds.')
      let stage = ''
      let bars: ((r: number) => void) | undefined
      const result = await makeHighlights(files, values.output, {
        music: values.music,
        style,
        maxDuration: duration,
        format,
        encoder: values.encoder,
        fontFile: values.font,
        visualCheck: !values['no-visual-check'],
        onProgress: (s, r) => {
          if (s !== stage) {
            if (stage) endLine()
            stage = s
            bars = progress(s)
          }
          bars?.(r)
        }
      })
      endLine()
      if (values.json) {
        console.log(JSON.stringify({ output: result.output, plan: result.plan, music: result.music && { ...result.music, beats: undefined } }, null, 2))
        return 0
      }
      console.log(`${result.output}: ${result.plan.clips.length} clips, ${result.seconds.toFixed(2)} s, ${result.encoder}, ${(result.renderMs / 1000).toFixed(1)} s to render`)
      if (result.music) console.log(`Music: ${result.music.bpm} BPM from ${clock(result.music.segment.start)}${result.music.segment.dropOffset !== null ? `, drop at ${clock(result.music.segment.dropOffset)} into the edit` : ''}`)
      for (const c of result.plan.clips) console.log(`  ${clock(c.timelineStart)}  ${files[c.sourceIndex].split(/[\\/]/).pop()} @ ${clock(c.sourceIn)}  ${c.duration.toFixed(2)} s  score ${c.score}${c.slowmo ? '  slow-mo' : ''}`)
      return 0
    }
    case 'annotate': {
      need(1)
      if (!values.output) throw new UsageError('annotate needs -o <out.mp4>.')
      const info = await probe(files[0])
      const scan = await scanEvents(files[0], { info, onProgress: progress('scanning') })
      endLine()
      const beats = values.music ? (await analyzeMusicFile(values.music)).beats : undefined
      await renderAnnotated(files[0], scan, values.output, { sourceWidth: info.width, sourceHeight: info.height, beats, onProgress: progress('rendering') })
      endLine()
      console.log(`${values.output}: ${scan.events.length} events, ${scan.moments.length} moments marked`)
      return 0
    }
    default:
      throw new UsageError(`Unknown command "${command}".`)
  }
}

class UsageError extends Error {}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => {
    endLine()
    console.error(e instanceof UsageError || (e as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? `${e.message}\nRun "clipforge-audio --help" for usage.` : `Error: ${e.message}`)
    process.exit(e instanceof UsageError ? 2 : 1)
  }
)
