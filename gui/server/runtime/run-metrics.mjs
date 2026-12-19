/*
 * Convergence measurements for one run, read off the record.
 *
 * A retrospective of a long run needed four
 * numbers that the record held but nothing reported: how many review rounds
 * were executed and how often the cycle was restarted instead, how much of the
 * elapsed time was agents working versus a person being waited for, and how
 * many reviewer findings were distinct versus another seat naming the same
 * one. These are measurements, not verdicts: a run with many rounds may have
 * needed them. They exist so that the next change to a strategy, a seat or a
 * model can be compared against the runs before it instead of argued.
 *
 * Everything here is derived from `run.json` (and, when supplied, the recorded
 * outputs); nothing is accumulated by the engine, so an older run measures
 * exactly as a new one does. Where the record does not carry the evidence a
 * measurement needs, the reading says it was inferred rather than pretending.
 */

import { timeSplit } from './run-metrics/time.mjs'
import { roundsAndRestarts, findingStats, regressionsAfterApproval, targetedMetrics } from './run-metrics/rounds.mjs'
export { unionMs, overlapMs, checkIntervals, driveSlotWaitMs, emptyCheckBreakdown, timeSplit } from './run-metrics/time.mjs'
export { cycleBoundaries, cycleOf } from './run-metrics/rounds.mjs'

/**
 * @param run      a run record as `run.json` holds it
 * @param outputs  optional: `store.readOutputs()` for the run; without it `findings` is null
 * @param now      for a run still going
 */
export function runMetrics (run, { outputs = null, now = Date.now() } = {}) {
  if (!run || typeof run !== 'object') return null
  const steps = run.steps ?? []
  const turns = {
    total: steps.length,
    agent: steps.filter((s) => s.role !== 'operator').length,
    // Decision steps a person answered; `automatic` ones the engine recorded
    // itself (its returns to review after an unmet closure confirmation).
    operator: steps.filter((s) => s.role === 'operator' && !s.decision?.automatic).length,
    automatic: steps.filter((s) => s.role === 'operator' && s.decision?.automatic).length,
    repairs: steps.filter((s) => (s.attempt ?? 1) > 1).length
  }
  const regressions = regressionsAfterApproval(run)
  const targeted = targetedMetrics(run)
  return {
    turns,
    time: timeSplit(run, now, { breakdown: true }),
    rounds: roundsAndRestarts(run),
    findings: findingStats(run, outputs),
    closureReturns: (run.closureReturns ?? []).length,
    deliveryReturns: (run.deliveryReturns ?? []).length,
    regressionsAfterApproval: regressions.count,
    regressionsBasis: regressions.basis,
    ...(targeted ? { targeted } : {}),
    means: 'measurements read off the run record, not stored by the engine; compare runs of the same configHash before changing seats, models or strategy; closureReturns counts the engine\'s automatic returns to the author after an unmet closure confirmation, deliveryReturns those after a delivery that conflicted with the source; regressionsAfterApproval counts checks that failed (inherited failures included) or whose baseline comparison named new failures, on a revision already approved when they started, and regressionsBasis "inferred" or "mixed" says part of the count comes from an older record that keeps only the current revision\'s checks'
  }
}

/** One seat's own share of a run: its turns and its agent time, nothing else's. */
export function seatMetrics (run, role) {
  const own = (run.steps ?? []).filter((s) => s.role === role)
  return {
    turns: own.length,
    repairs: own.filter((s) => (s.attempt ?? 1) > 1).length,
    agentMs: own.reduce((a, s) => a + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0)
  }
}

/**
 * Fold one run's measurements into a group total (per seat·model or per
 * configHash in the overview). Only the record-level measurements: findings
 * need outputs, which a light history read does not open. The whole-run
 * figures describe the runs the group PARTICIPATED in; a seat's own effort is
 * `seat`, and only that may be read as what the seat cost.
 */
export function emptyMetricsTotals () {
  return {
    measured: 0, agentMs: 0, seatMs: 0, operatorWaitMs: 0, suspendedMs: 0, checksMs: 0, waitingForChecksMs: 0, driveSlotWaitMs: 0, inconsistent: 0,
    cycleRestarts: 0, inferredRestarts: 0, ignoredRestartRequests: 0, closureReturns: 0, deliveryReturns: 0, regressionsAfterApproval: 0,
    targetedDrives: 0, targetedConfirmedByFull: 0, targetedMissedByFull: 0,
    planReviewRoundExecutions: { total: 0, counted: 0 },
    seat: null
  }
}

export function absorbMetrics (into, run, { role = null } = {}) {
  const m = runMetrics(run)
  if (!m) return into
  into.measured++
  into.agentMs += m.time.agentMs
  into.seatMs += m.time.seatMs
  into.operatorWaitMs += m.time.operatorWaitMs
  into.suspendedMs += m.time.suspendedMs
  into.checksMs += m.time.checksMs
  into.waitingForChecksMs += m.time.waitingForChecksMs
  into.driveSlotWaitMs += m.time.driveSlotWaitMs
  if (m.time.inconsistentMs > 0) into.inconsistent++
  into.cycleRestarts += m.rounds.cycleRestarts
  if (m.rounds.restartsInferred > 0) into.inferredRestarts++
  into.ignoredRestartRequests += m.rounds.ignoredRestartRequests
  into.closureReturns += m.closureReturns
  into.deliveryReturns += m.deliveryReturns ?? 0
  into.regressionsAfterApproval += m.regressionsAfterApproval
  into.targetedDrives += m.targeted?.drives ?? 0
  into.targetedConfirmedByFull += m.targeted?.confirmedByFull ?? 0
  into.targetedMissedByFull += m.targeted?.missedByFull ?? 0
  const plan = m.rounds.byPhase['plan-review']
  if (plan) { into.planReviewRoundExecutions.total += plan.roundExecutions; into.planReviewRoundExecutions.counted++ }
  if (role) {
    into.seat ??= { role, turns: 0, repairs: 0, agentMs: 0 }
    const own = seatMetrics(run, role)
    into.seat.turns += own.turns; into.seat.repairs += own.repairs; into.seat.agentMs += own.agentMs
  }
  return into
}

export function reportMetrics (totals) {
  const mean = (sum, n) => (n ? Math.round(sum / n) : null)
  const exec = totals.planReviewRoundExecutions
  return {
    ...totals,
    meanAgentMs: mean(totals.agentMs, totals.measured),
    meanSeatMs: mean(totals.seatMs, totals.measured),
    meanOperatorWaitMs: mean(totals.operatorWaitMs, totals.measured),
    meanChecksMs: mean(totals.checksMs, totals.measured),
    meanWaitingForChecksMs: mean(totals.waitingForChecksMs, totals.measured),
    meanDriveSlotWaitMs: mean(totals.driveSlotWaitMs, totals.measured),
    planReviewRoundExecutions: { ...exec, mean: exec.counted ? Math.round((exec.total / exec.counted) * 10) / 10 : null },
    seat: totals.seat ? { ...totals.seat, meanAgentMs: mean(totals.seat.agentMs, totals.measured) } : null,
    means: totals.seat
      ? 'whole-run figures (agentMs, operatorWaitMs, checksMs, restarts…) describe the runs this seat·model took part in — a participation cohort, not the seat\'s effort; `seat` is the seat\'s own turns and agent time'
      : 'agent time (agentMs, concurrent turns once; seatMs, each seat\'s own), operator wait and suspended time are separate; checksMs is all check time and waitingForChecksMs the part no seat turn overlapped; cycle restarts and ignored restart requests count beside round executions, never inside them; inferredRestarts says how many runs\' restart counts came from an older record without reset marks; regressionsAfterApproval totals checks that failed on an already approved revision'
  }
}
