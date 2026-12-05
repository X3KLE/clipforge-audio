import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectCandidates, planHighlights } from '../dist/index.js'

const sources = [{ duration: 600 }, { duration: 400 }]
const moment = (sourceIndex, time, score, extra = {}) => ({ id: `${sourceIndex}:${time}`, sourceIndex, time, burstStart: time - 1, followUps: [], score, ...extra })
function grid(bpm, length = 120) {
  const period = 60 / bpm
  const beats = []
  for (let t = 0; t < length; t += period) beats.push(Number(t.toFixed(4)))
  return { period, beats }
}
const onBeat = (t, beats) => beats.some((b) => Math.abs(b - t) < 0.002)

test('every cut and every first hit lands exactly on a beat', () => {
  const pool = [moment(0, 50, 90), moment(0, 120, 80), moment(1, 60, 85), moment(1, 200, 70), moment(0, 300, 75), moment(1, 330, 65)]
  const beatGrid = grid(140)
  const plan = planHighlights(pool, sources, { maxDuration: 30, style: 'hype', beatGrid })
  assert.ok(plan.clips.length >= 4)
  assert.ok(plan.totalDuration <= 30.01, `total ${plan.totalDuration}`)
  for (const c of plan.clips) {
    assert.ok(onBeat(c.timelineStart, beatGrid.beats), `cut at ${c.timelineStart} is off the beat`)
    assert.ok(onBeat(c.timelineStart + c.hits[0], beatGrid.beats), `hit at ${c.timelineStart + c.hits[0]} is off the beat`)
    assert.ok(c.sourceIn >= 0 && c.sourceIn + c.duration <= sources[c.sourceIndex].duration)
  }
  assert.ok(onBeat(plan.totalDuration, beatGrid.beats), 'the edit ends on a beat')
  for (let i = 1; i < plan.clips.length; i++) {
    const p = plan.clips[i - 1]
    assert.ok(Math.abs(p.timelineStart + p.duration - plan.clips[i].timelineStart) < 0.002, 'clips are contiguous')
  }
})

test('opens with the second-best play and saves the best for last', () => {
  const pool = [moment(0, 50, 60), moment(0, 120, 95), moment(1, 60, 85), moment(1, 200, 70)]
  const plan = planHighlights(pool, sources, { maxDuration: 60, style: 'balanced', beatGrid: grid(120) })
  assert.equal(plan.clips[plan.clips.length - 1].candidateId, '0:120')
  assert.equal(plan.clips[0].candidateId, '1:60')
})

test('spreads picks across recordings when quality is close', () => {
  const pool = []
  for (let i = 0; i < 10; i++) pool.push(moment(0, 30 + i * 40, 92 - i))
  for (let i = 0; i < 4; i++) pool.push(moment(1, 30 + i * 60, 84 - i))
  const plan = planHighlights(pool, sources, { maxDuration: 60, style: 'hype', beatGrid: grid(140) })
  assert.ok(plan.clips.filter((c) => c.sourceIndex === 1).length >= 2)
})

test('prefers different fights over several bursts from one long fight', () => {
  const pool = [moment(0, 300, 92), moment(0, 318, 91), moment(0, 336, 90), moment(0, 354, 89), moment(0, 100, 80), moment(0, 480, 79), moment(1, 120, 78)]
  const plan = planHighlights(pool, sources, { maxDuration: 12, style: 'hype', beatGrid: grid(140) })
  const fromBigFight = plan.clips.filter((c) => c.sourceIndex === 0 && c.sourceIn > 280 && c.sourceIn < 360).length
  assert.ok(fromBigFight <= 2, `expected at most 2 clips from the same fight, got ${fromBigFight}`)
  assert.ok(plan.clips.some((c) => ['0:100', '0:480', '1:120'].includes(c.candidateId)))
})

test('never lets the best play fall off the end when beat snapping lengthens the edit', () => {
  const pool = []
  for (let i = 0; i < 16; i++) pool.push(moment(i % 2, 40 + i * 20, 60 + i))
  pool.push(moment(0, 500, 99))
  const plan = planHighlights(pool, sources, { maxDuration: 30, style: 'cinematic', beatGrid: grid(70) })
  assert.equal(plan.clips[plan.clips.length - 1].candidateId, '0:500')
  assert.ok(plan.totalDuration <= 30.01)
})

test('returns a shorter edit instead of padding when there are few good moments', () => {
  const plan = planHighlights([moment(0, 50, 80), moment(1, 90, 70)], sources, { maxDuration: 90, style: 'hype', beatGrid: grid(140) })
  assert.equal(plan.clips.length, 2)
  assert.ok(plan.totalDuration < 15)
  assert.equal(planHighlights([moment(0, 50, 10)], sources, { maxDuration: 60, style: 'hype' }).clips.length, 0)
  assert.equal(planHighlights([moment(0, 50, 10)], sources, { maxDuration: 60, style: 'hype', minScore: 5 }).clips.length, 1, 'minScore is honoured')
})

test('without music, clips keep their natural length around the hit', () => {
  const plan = planHighlights([moment(0, 50, 80), moment(1, 90, 70)], sources, { maxDuration: 60, style: 'cinematic', beatGrid: null })
  assert.equal(plan.beatPeriod, null)
  for (const c of plan.clips) assert.ok(Math.abs(c.hits[0] - 3.2) < 0.01, `cinematic pre-roll is 3.2 s, got ${c.hits[0]}`)
})

test('manual order is kept exactly and effects follow the style', () => {
  const pool = [moment(0, 50, 90), moment(0, 120, 80), moment(1, 60, 85)]
  const order = ['1:60', '0:50', '0:120']
  const hype = planHighlights(pool, sources, { maxDuration: 60, style: 'hype', beatGrid: grid(140), order })
  assert.deepEqual(hype.clips.map((c) => c.candidateId), order)
  assert.equal(hype.clips[0].transitionIn, 'fadein')
  for (const c of hype.clips) {
    assert.ok(c.effects.some((e) => e.type === 'punch'))
    assert.ok(c.effects.some((e) => e.type === 'flash'))
  }
  assert.equal(hype.clips[2].slowmo, true, 'the hype finale gets slow motion')
  const cine = planHighlights(pool, sources, { maxDuration: 60, style: 'cinematic', beatGrid: grid(100), order })
  for (const c of cine.clips) assert.ok(!c.effects.some((e) => e.type === 'flash'))
  assert.equal(cine.clips[cine.clips.length - 1].transitionIn, 'dip')
  assert.ok(cine.clips[cine.clips.length - 1].fadeOut > 0)
})

test('never cuts before the start of a recording when a hit happens early', () => {
  const plan = planHighlights([moment(0, 0.8, 90)], sources, { maxDuration: 30, style: 'cinematic', beatGrid: grid(120) })
  assert.equal(plan.clips.length, 1)
  assert.ok(plan.clips[0].sourceIn >= 0)
  assert.ok(Math.abs(plan.clips[0].sourceIn + plan.clips[0].hits[0] - 0.8) < 0.01)
})

test('follow-ups and explicit hits share one clip; labels carry through', () => {
  const plan = planHighlights([moment(0, 100, 90, { followUps: [101.5, 103], label: 'TRIPLE' })], sources, { maxDuration: 30, style: 'hype' })
  assert.deepEqual(plan.clips[0].hits.map((t) => Number((t + plan.clips[0].sourceIn).toFixed(2))), [100, 101.5, 103])
  assert.equal(plan.clips[0].label, 'TRIPLE')
  assert.ok(plan.clips[0].effects.some((e) => e.type === 'shake'), 'multi-hit clips shake')
  const explicit = planHighlights([moment(0, 100, 90, { hits: [99.2, 100.4] })], sources, { maxDuration: 30, style: 'hype' })
  assert.equal(explicit.clips[0].hits.length, 2)
})

test('collectCandidates flattens per-recording moments into one sorted pool with stable ids', () => {
  const pool = collectCandidates([{ moments: [{ time: 5, score: 40, burstStart: 4, followUps: [] }, { time: 9, score: 80, burstStart: 8, followUps: [] }] }, null, { moments: [{ time: 3, score: 60, burstStart: 2, followUps: [] }] }])
  assert.deepEqual(pool.map((c) => c.id), ['0:9', '2:3', '0:5'])
  assert.deepEqual(pool.map((c) => c.score), [80, 60, 40])
})
