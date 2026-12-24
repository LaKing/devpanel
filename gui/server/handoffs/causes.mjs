// Handoff part: what an issue between its triage and its first coding run waits for, read off the ready queue, and the
// exact division of that interval. Pure.

/*
 * Every bucket an interval is divided into. An instant has ONE primary cause (the lowest rank that holds) and keeps
 * the others as secondary, so the buckets add up to the interval and no overlap is counted twice. What no scheduling
 * could have shortened ranks first: a full concurrency limit behind a verification gate is the gate's time.
 */
export const BUCKETS = ['verification-gate', 'module-lock', 'capacity', 'model-held', 'prerequisites', 'decisions', 'planned-deferral', 'campaign-scope', 'eligible-idle', 'unknown']

// cause: [rank, bucket]. The ready queue's block kinds (ready-queue.mjs), and what the queue does not block on.
const CAUSES = {
  'verification-gate': [1, 'verification-gate'],
  'module-lock': [2, 'module-lock'],
  'checkout-held': [3, 'capacity'],
  'model-held': [4, 'model-held'],
  dependency: [5, 'prerequisites'],
  'head-tree': [5, 'prerequisites'],
  'owner-input': [6, 'decisions'],
  'report-trust': [6, 'decisions'],
  'unreadable-run': [6, 'decisions'],
  'failed-launch': [6, 'decisions'],
  'start-limit': [6, 'decisions'],
  'session-starts': [6, 'decisions'],
  finishing: [6, 'decisions'],
  'own-run': [6, 'decisions'],
  'verdict-not-autonomous': [6, 'decisions'],
  'supervisor-not-active': [6, 'decisions'],
  'automatic-start-not-set': [6, 'decisions'],
  'automatic-start-refused': [6, 'decisions'],
  'start-refused': [6, 'decisions'],
  'another-run-ended': [6, 'decisions'],
  'automatic-start-opted-out': [7, 'planned-deferral'],
  'campaign-scope': [8, 'campaign-scope'],
  concurrency: [9, 'capacity'],
  'launch-unresolved': [9, 'capacity'],
  'spending-window': [9, 'capacity'],
  'start-unverified': [10, 'unknown'],
  'refusal-unrecognised': [10, 'unknown'],
  'refused-start-unidentified': [10, 'unknown'],
  'automatic-start-unread': [10, 'unknown'],
  'automatic-start-not-recorded': [10, 'unknown']
}
const rankOf = (cause) => CAUSES[cause]?.[0] ?? 10
const bucketOf = (cause) => CAUSES[cause]?.[1] ?? 'unknown'

/*
 * Why existing policy leaves the recommendation to a person, or null when the active supervisor may start it (its own
 * start_run: a completed triage alone authorizes nothing). An opt-out of the automatic start is a planned deferral
 * until somebody asks for a coding start; from then on the issue is judged like any other.
 */
function unauthorized ({ row, fact, outside, active, by, requested }) {
  // What a person asked for, a person asks for again.
  if (by === 'operator') return outside || row.state === 'running' ? null : 'start-refused'
  if (fact.verdict !== 'autonomous') return 'verdict-not-autonomous'
  if (fact.autoStart === false && !requested && by !== 'unidentified') return 'automatic-start-opted-out'
  if (outside) return null
  if (!active) return 'supervisor-not-active'
  if (by === 'supervisor' || row.state === 'running') return null
  // Kept as a time only: it may have been a coding start, or not.
  if (by === 'unidentified') return 'refused-start-unidentified'
  if (row.latestRun?.runId !== fact.triageRunId) return 'another-run-ended'
  if (fact.autoStart === false) return 'start-refused'
  if (fact.autoStartUnread) return 'automatic-start-unread'
  if (fact.autoStart !== true) return 'automatic-start-not-set'
  if (!fact.refusal) return 'automatic-start-not-recorded'
  return { final: 'automatic-start-refused', unrecognised: 'refusal-unrecognised' }[fact.refusal.state] ?? null
}

/**
 * What one waiting issue waits for at one observation: `{primary, cause, secondary}`.
 *
 * `row` is its ready-queue row, `starts` the coding starts it could have and what holds each (the queue's `attribution`),
 * `because` what stops every supervisor start, and `fact` its recommendation (recommended-starts.mjs). The time belongs
 * to the starts of whoever may make one now: the supervisor's, else what a person asked for, else the recommendation. A
 * refused start that does not say which it was (`unidentified`) counts only when nothing else says a coding start was asked for.
 * One of those free is enough; only when all are held do their blocks count, and every other start's stay secondary.
 * Eligible idle is decided here from blocks and authorization alone, never from whether a scheduler offered the issue:
 * `offered` only names which kind of idle it was, so a scheduler that overlooks eligible work is charged for it.
 */
export function handoffState ({ row, starts, because = [], fact, active = true, working = false, outside = false, requested = false, offered = true }) {
  const supervised = active && !outside
  const by = [...(supervised ? ['supervisor', 'operator'] : ['operator', 'supervisor']), ...(requested ? [] : ['unidentified']), 'recommended'].find((who) => starts.some((s) => s.by === who))
  const own = starts.filter((s) => s.by === by), kindsOf = (list) => list.flatMap((s) => s.blockedBy.map((b) => b.kind))
  const ranked = (kinds) => [...new Set(kinds)].sort((a, b) => rankOf(a) - rankOf(b))
  const causes = own.some((s) => !s.blockedBy.length) ? [] : kindsOf(own)
  // Limits of the supervisor's own starts say nothing about a start it does not make.
  if (supervised && by !== 'operator') causes.push(...because.map((b) => b.kind))
  if (outside) causes.push('campaign-scope')
  const decision = unauthorized({ row, fact, outside, active, by, requested })
  if (decision) causes.push(decision)
  const [cause, ...rest] = ranked(causes), secondary = [...rest, ...ranked(kindsOf(starts)).filter((kind) => !causes.includes(kind))]
  if (!cause) return { primary: 'eligible-idle', cause: !offered ? 'not-offered' : working ? 'model-turn-running' : 'offered-not-started', secondary }
  return { primary: bucketOf(cause), cause, secondary }
}

/**
 * Add one observation to an interval's segments (times in ms). What was last observed held until now, unless nobody
 * looked for longer than `maxGapMs`: that stretch stays uncovered and is reported as unknown. Returns whether a new
 * segment began.
 */
export function observeSegment (segments, at, state, { maxGapMs }) {
  const last = segments.at(-1)
  if (last && at < last.to) return false
  if (last && at - last.to <= maxGapMs) {
    last.to = at
    if (last.primary === state.primary && last.cause === state.cause && last.secondary.join() === state.secondary.join()) return false
  }
  segments.push({ from: at, to: at, ...state })
  return true
}

/** [from, to] divided among the buckets, exactly: each instant once, what no segment covers as unknown. */
export function partitionHandoff ({ from, to, segments }) {
  const ms = Object.fromEntries(BUCKETS.map((b) => [b, 0])), causes = {}, secondary = {}
  const add = (start, end, primary, cause, others = []) => {
    ms[primary] += end - start
    causes[cause] = (causes[cause] ?? 0) + end - start
    for (const other of others) secondary[other] = (secondary[other] ?? 0) + end - start
  }
  let at = from
  for (const s of [...segments].sort((a, b) => a.from - b.from)) {
    const start = Math.max(s.from, at), end = Math.min(s.to, to)
    if (end <= start) continue
    if (start > at) add(at, start, 'unknown', 'unobserved')
    add(start, end, s.primary, s.cause, s.secondary)
    at = end
  }
  if (at < to) add(at, to, 'unknown', 'unobserved')
  return { totalMs: Math.max(0, to - from), ms, causes, secondary }
}
