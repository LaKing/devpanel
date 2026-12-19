// Run metrics: review rounds and restarts, reviewer findings, regressions after approval and the targeted tier.
import { gatingResult } from '../baseline-failures.mjs'
import { countsForClosure } from '../modules-tier.mjs'
import { ms } from './time.mjs'

/*
 * Where the cycle started over. A recorded reset is a coordinator effect the
 * engine marked (`reset: 'plan' | 'evidence'`). A record made before the marks
 * existed — or resumed across that upgrade — has restarts nothing marked, so a
 * fresh rerun of the run's first step (attempt 1; a protocol repair of that
 * step is attempt 2 of the same turn, not a restart) that no recorded reset
 * accounts for is inferred to be one. The two are reconciled boundary by
 * boundary: a mark never erases an unmarked restart before it, and a rerun a
 * mark explains is not counted twice.
 */
export function cycleBoundaries (run) {
  const steps = run.steps ?? []
  const effects = run.coordinatorEffects ?? {}
  const recorded = Object.entries(effects).filter(([, e]) => e?.reset).map(([n]) => Number(n)).sort((a, b) => a - b)
  const first = steps[0]?.stepId
  const reruns = steps.filter((s, i) => i > 0 && s.stepId === first && (s.attempt ?? 1) === 1).map((s) => Number(s.number) - 1)
  const after = [...recorded]
  let inferred = 0
  let previous = -1
  for (const rerun of reruns) {
    const explained = recorded.some((n) => n > previous && n <= rerun)
    if (!explained) { after.push(rerun); inferred++ }
    previous = rerun
  }
  after.sort((a, b) => a - b)
  return { after, inferred, recorded: recorded.length, basis: inferred === 0 ? 'recorded' : recorded.length ? 'mixed' : 'inferred' }
}

export const cycleOf = (boundaries, stepNumber) => boundaries.after.filter((n) => Number(stepNumber) > n).length

/**
 * Round executions per phase, beside cycle restarts. A round execution is one
 * (cycle, round) in which a seat other than the coordinator ran; thirteen
 * cycles that each ran round 0 are thirteen executions at depth 1, which is
 * what the wildcard run did and what a bare "rounds: 1" would have hidden. A
 * brief that only opened a round before a restart is not an execution.
 */
export function roundsAndRestarts (run) {
  const steps = run.steps ?? []
  const bounds = cycleBoundaries(run)
  const byPhase = {}
  const later = new Map()
  for (const s of steps) {
    if (!s.phase) continue
    const p = (byPhase[s.phase] ??= { turns: 0, agentMs: 0, repairs: 0, executions: new Set(), cycles: new Set(), maxDepth: 0, byRole: {} })
    p.turns++
    const worker = s.role !== 'operator'
    if (typeof s.durationMs === 'number' && worker) p.agentMs += s.durationMs
    if ((s.attempt ?? 1) > 1) p.repairs++
    const r = (p.byRole[s.role] ??= { turns: 0, agentMs: 0 })
    r.turns++
    if (typeof s.durationMs === 'number' && worker) r.agentMs += s.durationMs
    if (typeof s.round === 'number' && worker && s.role !== 'coordinator') {
      const c = cycleOf(bounds, s.number)
      p.executions.add(`${c}:${s.round}`); p.cycles.add(c); p.maxDepth = Math.max(p.maxDepth, s.round + 1)
      // The author works alone. A restatement or a diagnostic continuation
      // costs time but does not open a new round. A restart resets the round.
      if (s.round > 0 && ((s.phase === 'plan-review' && s.stepId === 'plan') || (s.phase === 'implement-review' && s.stepId === 'implement'))) {
        if (!later.has(s.phase)) later.set(s.phase, { phase: s.phase, rounds: new Set(), authorMs: 0, untimed: 0 })
        const row = later.get(s.phase)
        row.rounds.add(`${c}:${s.round}`)
        if (!s.durationUnknown && Number.isFinite(s.durationMs) && s.durationMs >= 0) row.authorMs += s.durationMs
        else row.untimed++
      }
    }
  }
  for (const p of Object.values(byPhase)) {
    p.roundExecutions = p.executions.size; p.cycles = p.cycles.size
    delete p.executions
  }
  const ignoredRestartRequests = Object.values(run.coordinatorEffects ?? {}).filter((e) => (e?.ignored ?? []).includes('restartPlan')).length
  return {
    byPhase,
    followUp: [...later.values()].map(row => ({ ...row, rounds: row.rounds.size })),
    cycleRestarts: bounds.after.length,
    restartsBasis: bounds.basis,
    restartsInferred: bounds.inferred,
    ignoredRestartRequests,
    means: 'roundExecutions counts (cycle, round) pairs a non-coordinator seat ran in; maxDepth is the deepest round reached in any cycle; cycleRestarts counts evidence refreshes and plan restarts, which rerun the first step and reset the round counter; restartsBasis "inferred" or "mixed" says restartsInferred of them come from a fresh first step no recorded reset explains (a record older than the reset marks, or resumed across that upgrade)'
  }
}

/**
 * Finding ids carry the auditor's seat as a prefix; the remainder is that
 * auditor's own slug for the defect. Within one review (same cycle, phase and
 * round) a slug named by more than one seat is a match across seats; the same
 * seat naming it again is a restatement; a slug named again in a later review
 * is repeated. Only a seat's last valid report in a review counts — an earlier
 * attempt it repaired is superseded. Slugs are the auditors' words: equal
 * slugs are evidence of agreement, not proof of the same defect, and different
 * slugs may be one defect. The reading therefore counts slugs, and says so.
 */
export function findingStats (run, outputs) {
  if (!outputs) return null
  const steps = run.steps ?? []
  const bounds = cycleBoundaries(run)
  // Last valid review per (review, seat): a repaired attempt supersedes.
  const reviews = new Map()
  const blockingByRound = new Map()   // review → its row, in the order the reviews ran
  for (const s of steps) {
    const out = outputs[s.number]
    if (!out?.valid || out.contract !== 'reviewResult') continue
    const cycle = cycleOf(bounds, s.number)
    const key = `${cycle}:${s.phase}:${s.round}`
    if (!reviews.has(key)) {
      reviews.set(key, new Map())
      blockingByRound.set(key, { phase: s.phase, cycle, round: s.round, blocking: 0, blockingSlugs: 0 })
    }
    reviews.get(key).set(s.role, out.output?.findings ?? [])
  }
  const stats = { reported: 0, distinctSlugs: 0, matchedAcrossSeats: 0, restatedBySameSeat: 0, repeatedLater: 0, blocking: 0, reviews: reviews.size, supersededReports: 0 }
  const seenEver = new Set()
  for (const [key, seats] of reviews) {
    const namedBy = new Map()   // slug → Set(seat)
    const row = blockingByRound.get(key)
    const blockingSlugs = new Set()
    for (const [seat, findings] of seats) {
      for (const f of findings) {
        if (!f?.id) continue
        const slug = String(f.id).replace(new RegExp(`^${seat}-`, 'i'), '').toLowerCase()
        stats.reported++
        if (f.blocking) { stats.blocking++; row.blocking++; blockingSlugs.add(slug) }
        const by = namedBy.get(slug)
        if (!by) { namedBy.set(slug, new Set([seat])); if (seenEver.has(slug)) stats.repeatedLater++; else { stats.distinctSlugs++; seenEver.add(slug) } }
        else if (by.has(seat)) stats.restatedBySameSeat++
        else { by.add(seat); stats.matchedAcrossSeats++ }
      }
    }
    row.blockingSlugs = blockingSlugs.size
  }
  // Reports that a later valid attempt of the same turn replaced.
  const counted = new Set([...reviews.values()].flatMap((m) => [...m.values()]))
  for (const s of steps) {
    const out = outputs[s.number]
    if (out?.valid && out.contract === 'reviewResult' && !counted.has(out.output?.findings ?? [])) stats.supersededReports++
  }
  return {
    ...stats,
    blockingByRound: [...blockingByRound.values()],
    basis: bounds.basis,
    means: 'counts finding SLUGS (the id after the seat prefix), not defects: distinctSlugs = first named in a review, matchedAcrossSeats = a different seat named the same slug in the same review, restatedBySameSeat = one seat twice, repeatedLater = named again in a later review; equal slugs are evidence of agreement, not proof, and differently worded slugs may be one defect; blockingByRound has one row per review (cycle, phase, round) in the order they ran, from each seat\'s last valid report: blocking = blocking findings reported across its seats, blockingSlugs = the distinct slugs among them, so a clean round reads 0; rounds per loop are rounds.byPhase[phase].roundExecutions and maxDepth'
  }
}

/*
 * Checks that failed on a revision the reviewers had already approved: the
 * failure arrived after agreement, so the round it cost was the checks' and
 * not the review's. A check counts when it failed as run (a failure the
 * unchanged project shares included) or when its baseline comparison named new
 * failures (a gating failure, such as new selftest failures on a pass). The
 * engine records on each history entry whether its revision was approved when
 * the check started (`afterApproval`). A record from before that holds only the
 * current revision's checks and approvals, so for those revisions the count is
 * inferred from an approving step that ended before the check began, and
 * earlier revisions are out of sight.
 */
export function regressionsAfterApproval (run) {
  // Failed as run, inherited failures included, or failed at the gate (a
  // selftest whose baseline comparison named new failures).
  const failed = (result, gating) => result === 'failed' || gating === 'failed'
  const flagged = (run.checkHistory ?? []).filter((h) => typeof h.afterApproval === 'boolean')
  let count = flagged.filter((h) => h.afterApproval && failed(h.result, h.gating)).length
  const covered = new Set(flagged.map((h) => h.revision))
  const endOf = (number) => ms((run.steps ?? []).find((s) => s.number === number)?.endedAt)
  // A carried result (reconcile of inert drift) is no drive: its own revision counted it already.
  const older = (run.checkResults ?? []).filter((c) => !covered.has(c.revision) && !c.carriedFrom)
  for (const c of older) {
    const approved = (run.approvals ?? []).filter((a) => a.revision === c.revision).map((a) => endOf(a.step)).filter((t) => t != null)
    if (approved.length && ms(c.at) != null && ms(c.at) >= Math.min(...approved) && failed(c.result, gatingResult(c, run))) count++
  }
  const unflagged = (run.checkHistory ?? []).some((h) => typeof h.afterApproval !== 'boolean' && h.result !== 'not-run')
  return { count, basis: !older.length && !unflagged ? 'recorded' : flagged.length ? 'mixed' : 'inferred' }
}

/**
 * What the targeted tier did on this run, or null when it never ran: whether a
 * pass held up on the full drive of the same revision (`run.targetedMisses` is
 * the engine's record of each that did not).
 */
export function targetedMetrics (run) {
  const history = run.checkHistory ?? []
  const drives = history.filter((h) => h.tier === 'targeted')
  if (!drives.length) return null
  const outcome = (h) => h?.gating ?? h?.result
  const passes = drives.filter((h) => outcome(h) === 'passed')
  const fullOf = (revision) => history.filter((h) => h.revision === revision && countsForClosure(h) && h.result !== 'not-run').at(-1)
  return {
    drives: drives.length,
    passed: passes.length,
    failed: drives.filter((h) => outcome(h) === 'failed').length,
    unavailable: drives.filter((h) => outcome(h) === 'unavailable').length,
    confirmedByFull: passes.filter((h) => outcome(fullOf(h.revision)) === 'passed').length,
    missedByFull: (run.targetedMisses ?? []).length
  }
}
