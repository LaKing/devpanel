#!/usr/bin/env node
/*
 * Replays a busy period from triage to first coding run on a virtual clock, with and without the ready queue's
 * reading of refused automatic starts (docs/top-level-supervisor.md "From triage to coding"). No model, run, session
 * or issue store: it reads one input file and prints JSON.
 *
 *   node tools/handoff-replay.mjs [--input <file>] [--latency <seconds>[,<seconds>...]]
 *
 * The queue, the wake and the attribution are the real ones (ready-queue.mjs, handoffs/causes.mjs). Fake are the
 * model, which takes `latency` seconds per call and always takes `next`, and the runs, whose triage and coding take
 * what the input assumes, the same in both variants: only the wait between them can differ. The two variants differ in one
 * thing only, what the SCHEDULER is told: `before` leaves out the triages' recommendations, which is the queue as it
 * was. Blocks, admission and what counts as eligible idle come from one full reading for both, so work the old queue
 * never offered is charged to it as eligible idle.
 *
 * A simulation of assumed calls on the given input. It is no measurement of a running panel.
 */
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { buildReadyQueue, eligible, freedSince, queueObservation } from '../server/ready-queue.mjs'
import { handoffState, observeSegment, partitionHandoff } from '../server/handoffs/causes.mjs'
import { percentile, summariseHandoffs } from '../server/handoffs/report.mjs'

const MIN = 60_000
const POLL_MS = 3000
export const LATENCIES_S = [10, 30, 60, 120]
export const DEFAULT_INPUT = fileURLToPath(new URL('../test/fixtures/handoff-replay.json', import.meta.url))

const within = (windows, at) => windows.some((w) => at >= w.from && at < w.to)

/** One variant of one scenario: each issue's wait, divided, in input order. */
export async function simulate ({ input, scenario, variant, latencyMs }) {
  const base = Date.parse(input.startedAt), at = (minutes) => base + Math.round(minutes * MIN)
  const windows = (list) => list.map((w) => ({ from: at(w.from), to: at(w.to) }))
  const verification = scenario.verificationHolds ? windows(input.verification) : [], held = scenario.slotsHeld ? windows(input.slotsHeld) : []
  const issues = input.issues.map((i) => ({ ...i, triagedAt: at(i.triagedMin), firstStartAt: at(i.firstStartMin), startedAt: null, segments: [] }))
  let now = base, observed = null, pollAt = null, inputs = null, step = null, endedUnseen = false

  const waiting = () => issues.filter((i) => i.triagedAt <= now && i.startedAt == null)
  const running = () => issues.filter((i) => i.startedAt != null && i.startedAt <= now && now < i.startedAt + i.codingMin * MIN)

  /** The queue now: the full reading, or what the old scheduler was told. */
  async function read (full) {
    const issuesByProject = Object.fromEntries(input.projects.map((p) => [p, []])), recommended = {}
    const row = (i, latestRun) => ({ id: i.id, name: i.id, status: 'open', openedAt: new Date(i.triagedAt).toISOString(), latestRun })
    for (const i of waiting()) {
      issuesByProject[i.project].push(row(i, { runId: `triage-${i.id}`, status: 'completed', live: false }))
      recommended[`${i.project}/${i.id}`] = { waiting: true, triageRunId: `triage-${i.id}`, playbook: 'plan-and-implement', verdict: 'autonomous', autoStart: true, maxCostUsd: null,
        refusal: { state: 'temporary', at: new Date(i.triagedAt).toISOString() }, gate: within(verification, now) ? { cycleId: 'cycle' } : null, held: [] }
    }
    for (const i of running()) issuesByProject[i.project].push(row(i, { runId: `coding-${i.id}`, status: 'running', live: true }))
    const others = within(held, now) ? Array.from({ length: input.maxConcurrent }, (_, n) => ({ project: 'other', issueId: `other-${n}` })) : []
    const launches = [...others, ...running().map((i) => ({ project: i.project, issueId: i.id }))].map((l) => ({ ...l, status: 'started', runStatus: 'running' }))
    const state = { launches, starts: 0, startsByIssue: {}, failedLaunches: {}, limits: { maxRuns: 1e6, maxConcurrent: input.maxConcurrent, maxStartsPerIssue: 100 } }
    return { queue: await buildReadyQueue({ issuesByProject, state, recommended: full ? recommended : {}, now }), recommended }
  }

  /** start(): the same admission for both variants, and for a start nobody offered. */
  async function start (issue) {
    const { queue } = await read(true)
    if (issue.startedAt != null || !queue.canStartNow || queue.rows.find((r) => r.id === issue.id)?.blockedBy) return
    issue.startedAt = now
  }

  const offered = async () => (await read(variant === 'after')).queue
  const call = (then) => { step = { at: now + latencyMs, then } }
  // One prompt: the model previews `next`, starts it with the following call, and reads the queue again with the result.
  async function prompt () {
    const queue = await offered()
    observed = queueObservation(queue)
    const next = queue.next && issues.find((i) => i.id === queue.next.id)
    call(next ? () => call(async () => { await start(next); await prompt() }) : () => {})
  }

  const edges = [...verification, ...held].flatMap((w) => [w.from, w.to])
  for (;;) {
    for (const i of issues) if (i.startedAt != null && i.startedAt + i.codingMin * MIN === now) endedUnseen = true
    if (step?.at === now) { const { then } = step; step = null; await then() }
    for (const i of waiting()) if (i.firstStartAt <= now) await start(i)
    // As the supervisor polls: between calls only, at the tick after something the queue holds moved.
    const moved = JSON.stringify([waiting().map((i) => i.id), running().map((i) => i.id), within(verification, now), within(held, now)])
    if (!step && pollAt === now) {
      pollAt = null
      inputs = moved
      const queue = await offered(), found = freedSince(observed, queue)
      observed = queueObservation(queue)
      if (found || endedUnseen) { endedUnseen = false; await prompt() }
    }
    const { queue, recommended } = await read(true), scheduler = variant === 'after' ? queue : await offered()
    for (const i of waiting()) {
      const row = queue.rows.find((r) => r.id === i.id), key = `${i.project}/${i.id}`
      const onOffer = scheduler.canStartNow && eligible(scheduler.rows.find((r) => r.id === i.id))
      observeSegment(i.segments, now, handoffState({ row, starts: queue.attribution[key], because: queue.because, fact: recommended[key], working: Boolean(step), offered: onOffer }), { maxGapMs: Infinity })
    }
    // What it waited for held until it started.
    for (const i of issues) if (i.startedAt === now && i.segments.length) i.segments.at(-1).to = now
    if (issues.every((i) => i.startedAt != null)) break
    if (!step && moved !== inputs) pollAt ??= base + (Math.floor((now - base) / POLL_MS) + 1) * POLL_MS
    const next = [pollAt, step?.at, ...edges, ...issues.flatMap((i) => [i.triagedAt, i.startedAt == null ? i.firstStartAt : i.startedAt + i.codingMin * MIN])].filter((t) => t != null && t > now)
    if (!next.length) throw new Error(`the replay cannot go on: ${waiting().map((i) => i.id).join(', ')} never started`)
    now = Math.min(...next)
  }
  return issues.map((i) => {
    const part = partitionHandoff({ from: i.triagedAt, to: i.startedAt, segments: i.segments })
    return { issueId: i.id, waitMs: part.totalMs, buckets: part.ms, causes: part.causes, secondary: part.secondary, phases: { triageMs: i.triageMin * MIN, handoffMs: part.totalMs, codingMs: i.codingMin * MIN }, endToEndMs: (i.triageMin + i.codingMin) * MIN + part.totalMs, retries: { count: 0, waitMs: 0 } }
  })
}

const minutes = (ms) => Math.round(ms / MIN * 10) / 10
const spreadMin = (s) => ({ p50: minutes(s.p50Ms), p90: minutes(s.p90Ms) })

function describe (rows) {
  const s = summariseHandoffs(rows)
  const blockers = Object.entries(s.blockers).filter(([, b]) => b.ms)
  const idle = {}
  for (const r of rows) for (const [cause, ms] of Object.entries(r.causes)) if (['not-offered', 'offered-not-started', 'model-turn-running'].includes(cause)) idle[cause] = (idle[cause] ?? 0) + ms
  return {
    phasesMin: Object.fromEntries(Object.entries({ ...s.phases, endToEnd: s.endToEnd }).map(([name, v]) => [name, spreadMin(v)])),
    eligibleIdleMin: spreadMin(s.eligibleIdle),
    hours: { waited: Math.round(s.waitedMs / 36000) / 100, ...Object.fromEntries(blockers.map(([b, v]) => [b, Math.round(v.ms / 36000) / 100])) },
    shares: Object.fromEntries(blockers.map(([b, v]) => [b, v.share])),
    eligibleIdleIs: Object.fromEntries(Object.entries(idle).map(([cause, ms]) => [cause, Math.round(ms / 36000) / 100])),
    largest: blockers.sort((a, b) => b[1].ms - a[1].ms)[0]?.[0] ?? null
  }
}

/** Every scenario of an input, before and after, at each assumed model latency. */
export async function replay (input, { latencies = LATENCIES_S } = {}) {
  const scenarios = []
  for (const scenario of input.scenarios) {
    const results = []
    for (const s of latencies) {
      const run = (variant) => simulate({ input, scenario, variant, latencyMs: s * 1000 })
      const before = await run('before'), after = await run('after')
      // Issue by issue: a difference of two medians would compare different issues.
      const cut = before.map((r, n) => r.endToEndMs - after[n].endToEndMs)
      results.push({ latencyS: s, before: describe(before), after: describe(after), pairedCutMin: { p50: minutes(percentile(cut, 50)), p90: minutes(percentile(cut, 90)) } })
    }
    scenarios.push({ id: scenario.id, condition: scenario.condition, results })
  }
  return { simulation: 'assumed model latency and fake runs on the input below; no measurement and no bound', input: { origin: input.origin ?? 'unstated', note: input.note ?? null, assumed: input.assumed ?? [], issues: input.issues.length },
    phases: { changed: ['handoff'], unaffected: ['triage', 'coding'], detail: 'triage and coding take what the input assumes, the same before and after; endToEnd is their sum with the wait, per issue, and pairedCutMin what each issue\'s lost' }, scenarios }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === await fs.realpath(process.argv[1])) {
  const USAGE = 'usage: node tools/handoff-replay.mjs [--input <file>] [--latency <seconds>[,<seconds>...]]'
  const opts = { input: DEFAULT_INPUT, latency: LATENCIES_S.join() }
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    const name = args[i].replace(/^--/, '')
    if (args[i] === '--help') { console.error(USAGE); process.exit(0) }
    if (!(name in opts) || !args[i + 1] || args[i + 1].startsWith('--')) { console.error(`unknown or incomplete argument: ${args[i]}`); console.error(USAGE); process.exit(2) }
    opts[name] = args[++i]
  }
  const latencies = opts.latency.split(',').map(Number)
  if (!latencies.every((s) => Number.isFinite(s) && s > 0)) { console.error(`--latency takes positive seconds: ${opts.latency}`); process.exit(2) }
  console.log(JSON.stringify(await replay(JSON.parse(await fs.readFile(opts.input, 'utf8')), { latencies }), null, 2))
}
