# Changelog

## 0.1.0 — unreleased

First public version.

- Sound-event detection against each recording's rolling noise floor: spectral-flux onsets scored as robust z-scores, a rise-over-floor gate, and a spectral-flatness check that rejects tonal sounds. Events group into bursts and clusters, and highlight moments are scored within each recording.
- Music analysis: tempo with a log-normal prior, a dynamic-programming beat tracker with a rigid-grid fit for steady tracks, bar phase, and drop detection.
- Beat-synced highlight planning with `hype`, `balanced` and `cinematic` styles.
- A single-pass FFmpeg renderer:
  - frame-exact layout;
  - punch-ins, flashes, shake and a slow-motion finale;
  - blurred-fill framing for other aspect ratios;
  - music ducking;
  - loudness normalisation to -14 LUFS;
  - automatic hardware-encoder selection with a libx264 fallback.
- An annotated "before" render, SVG plots, and a visual check that demotes black and frozen screens.
- `clipforge-audio` CLI with the `events`, `beats`, `highlights` and `annotate` commands.
