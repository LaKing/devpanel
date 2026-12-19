import fs from 'node:fs/promises'

import { DEFAULT_INPUT, replay, simulate } from '../tools/handoff-replay.mjs'

export const name = 'handoff replay — the same busy period before and after, one test of eligible idle for both'

export default async function (t) {
  const input = JSON.parse(await fs.readFile(DEFAULT_INPUT, 'utf8'))

  t.section('the baseline leaves eligible work unoffered, and that time is its eligible idle')
  {
    const small = { startedAt: '2026-01-01T00:00:00.000Z', maxConcurrent: 2, projects: ['p'], verification: [{ from: 0, to: 20 }], slotsHeld: [], issues: [{ id: 'a', project: 'p', triageMin: 4, triagedMin: 5, firstStartMin: 60, codingMin: 10 }] }
    const scenario = { verificationHolds: true, slotsHeld: false }
    const run = async (variant, s = scenario) => (await simulate({ input: small, scenario: s, variant, latencyMs: 30_000 }))[0]
    const before = await run('before'), after = await run('after')
    t.eq('before: the gate, then 40 minutes nobody offered it', [before.buckets['verification-gate'], before.buckets['eligible-idle'], before.causes['not-offered']].map((ms) => ms / 60_000), [15, 40, 40])
    t.eq('after: the same gate, then one poll and two calls', [after.buckets['verification-gate'], after.buckets['eligible-idle']].map((ms) => ms / 1000), [900, 63])
    t.eq('the blockers are the same observation for both', before.buckets['verification-gate'], after.buckets['verification-gate'])
    t.eq('every phase of both, the assumed ones alike, and the sum per issue', [before, after].map((r) => [r.phases.triageMs, r.phases.handoffMs, r.phases.codingMs, r.endToEndMs].map((ms) => ms / 60_000)), [[4, 55, 10, 69], [4, 16.05, 10, 30.05]])
    const blocked = { verificationHolds: false, slotsHeld: true }
    small.slotsHeld = [{ from: 0, to: 50 }]
    t.eq('a full concurrency limit is no idle time for either', [(await run('before', blocked)).buckets.capacity, (await run('after', blocked)).buckets.capacity].map((ms) => ms / 60_000), [45, 45])
  }

  t.section('the shipped input is labelled as reconstructed and adds up to the report it is fitted to')
  {
    const waits = input.issues.map((i) => i.firstStartMin - i.triagedMin).sort((a, b) => a - b)
    t.eq('31 issues, 22 over an hour', [waits.length, waits.filter((w) => w > 60).length], [31, 22])
    t.eq('80.75 hours, median 106.7 minutes', [Math.round(waits.reduce((a, b) => a + b, 0) / 0.6) / 100, Math.round(waits[15] * 10) / 10], [80.75, 106.7])
    t.eq('its origin', input.origin, 'reconstructed')
    t.ok('the durations no report gives are named as assumed', input.assumed.some((a) => /^triageMin and codingMin.*invented/.test(a)))
  }

  t.section('each scenario states its condition; the same input gives the same report')
  {
    const report = await replay(input, { latencies: [30, 120] })
    t.eq('the hours each leaves to scheduling', report.scenarios.map((s) => [s.id, s.results[0].before.hours['eligible-idle']]), [['S1', 38.28], ['S2', 9.12], ['S3', 80.75]])
    t.ok('with the condition it holds under', report.scenarios.every((s) => /^only if /.test(s.condition)))
    t.ok('and its origin', report.input.origin === 'reconstructed' && /no measurement/.test(report.simulation))
    for (const s of report.scenarios) {
      for (const { latencyS, before, after } of s.results) {
        t.ok(`${s.id} at ${latencyS} s: less eligible idle, and no real blocker shortened`, after.hours['eligible-idle'] < before.hours['eligible-idle'] && ['verification-gate', 'capacity'].every((b) => (after.hours[b] ?? 0) === (before.hours[b] ?? 0)), JSON.stringify({ before: before.hours, after: after.hours }))
      }
    }
    for (const s of report.scenarios) {
      for (const { latencyS, before, after, pairedCutMin } of s.results) {
        t.eq(`${s.id} at ${latencyS} s: every phase of both variants, triage and coding the same`, [Object.keys(after.phasesMin), after.phasesMin.triage, after.phasesMin.coding], [['triage', 'handoff', 'coding', 'endToEnd'], before.phasesMin.triage, before.phasesMin.coding])
        t.ok(`${s.id} at ${latencyS} s: what end to end lost is paired, issue by issue`, pairedCutMin.p50 > 0, JSON.stringify(pairedCutMin))
      }
    }
    t.eq('and says which phase can differ', [report.phases.changed, report.phases.unaffected], [['handoff'], ['triage', 'coding']])
    t.eq('deterministic', JSON.stringify(await replay(input, { latencies: [30, 120] })), JSON.stringify(report))
  }
}
