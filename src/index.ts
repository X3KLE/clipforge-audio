export { analyzeEvents, createFeatureExtractor, detectEvents, levelingGainDb, scanEvents, EVENT_SAMPLE_RATE } from './events.js'
export type { Burst, EventDetection, EventFeatures, EventOptions, EventStats, FeatureExtractor, Moment, ScanOptions, ScanResult, SoundEvent } from './events.js'

export { analyzeMusic, analyzeMusicFile, musicGainDb, planMusicSegment, startBeatFor, tempoFit, MUSIC_SAMPLE_RATE, STYLE_MUSIC } from './music.js'
export type { MusicAnalysis, MusicSegment, Style } from './music.js'

export { collectCandidates, planHighlights, STYLE_PRESETS } from './plan.js'
export type { BeatGrid, Candidate, EditPlan, Effect, PlanOptions, PlannedClip, StylePreset, Transition } from './plan.js'

export { buildRenderGraph, detectEncoder, frameLayout, framing, normalizeLoudness, renderAnnotated, renderPlan, FORMATS } from './render.js'
export type { AnnotateOptions, RenderGraph, RenderMusic, RenderOptions, RenderResult, RenderSource } from './render.js'

export { makeHighlights } from './highlights.js'
export type { HighlightOptions, HighlightResult } from './highlights.js'

export { inspectMoment, rescoreByVisuals, visualMultiplier } from './visual.js'
export type { VisualStats } from './visual.js'

export { plotEvents, plotMusic } from './svg.js'
export type { PlotOptions } from './svg.js'

export { decodeAudio, ffmpegPath, pickAudioTrack, probe, runFfmpeg, setFfmpegPath, streamPcm } from './ffmpeg.js'
export type { FfmpegOptions, MediaInfo, RunOptions, StreamPcmOptions } from './ffmpeg.js'

export { createFFT, createRealFFT, hannWindow, percentile, quantiles, resample, rollingPercentile } from './dsp.js'
export type { Samples } from './dsp.js'
