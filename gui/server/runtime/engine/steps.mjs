// Reading the recorded steps of a run: a step's specification, its attempts and turn keys, decisions, and which
// steps are active.
import { resolvePath } from './expressions.mjs'

/** The strategy's definition of a step, by id, from the snapshot. */
export function stepSpec (snapshot, stepId) {
  for (const phase of snapshot.phases ?? []) {
    for (const step of phase.loop ? phase.loop.steps : [phase.step]) if (step?.id === stepId) return step
  }
  return null
}

// --- planning ---------------------------------------------------------------

/*
 * A re-review (`recheck`, the revision it re-reviews) is the same seat's step
 * in the same round, judged again once the check its findings awaited has a
 * result. Its attempts are numbered on their own, so a repair of either never
 * counts against the other. `recheckDrive` is the check directory of a drive
 * that ignored an unstable failure and the seat had not read: each such drive is
 * a re-review of its own, so an earlier one never answers for a later drive.
 * `diagnosticOf` is the author's turn after its diagnostic drive `n`: the same
 * step and round, with its own attempts, so it spends no repair and no round.
 */
export const attemptsOf = (steps, phaseId, stepId, round, recheck = null, drive = null, diagnosticOf = null) =>
  steps.filter((s) => s.phase === phaseId && s.stepId === stepId && s.round === round && (s.recheck ?? null) === recheck && (s.recheckDrive ?? null) === drive && (s.diagnosticOf ?? null) === diagnosticOf)
    .sort((a, b) => a.attempt - b.attempt)

/** `repair` is false for a fresh turn, or { error, classification } naming what to restate. */
export const turnOf = (phase, step, round, attempt, repair = false, recheck = null, recheckDrive = null, diagnosticOf = null) =>
  ({ kind: 'turn', phase, step, round, attempt, repair, ...(recheck ? { recheck } : {}), ...(recheckDrive ? { recheckDrive } : {}), ...(diagnosticOf ? { diagnosticOf } : {}) })

/** One turn's identity in `run.failures`. A turn after a diagnostic drive has its own retries. */
export const cursorKeyOf = (stepId, round, attempt, diagnosticOf = null) => `${stepId}#${round}#${attempt}${diagnosticOf ? `#d${diagnosticOf}` : ''}`

export const turnKey = (phase, step, round, recheck = null, drive = null) => `${phase.id}/${step.id}/${round}${recheck ? '/recheck' : ''}${drive ? `/${drive}` : ''}`

/** The drives of a revision that ignored an unstable failure and passed the gate, each once, in the order they ran. */
export const drivesIgnoring = (checkResults, revision) => [...new Map(checkResults
  .filter((c) => c.revision === revision && c.dir && c.unstableIgnored?.length && c.result !== 'failed').map((c) => [c.dir, c.dir])).values()]

/*
 * The coordinator's first handoff after triage, and the seat it briefs: the
 * first coordinator step with a `handoff` contract after the triage phase, and
 * the next step after it that another seat takes. Null when a strategy has no
 * such brief (the coordinator's next turn is something else).
 */
export function firstBriefAfterTriage (snapshot) {
  const phases = snapshot.phases ?? []
  const at = phases.findIndex((p) => p.step?.output === 'triageResult')
  if (at < 0) return null
  const later = phases.slice(at + 1).flatMap((p) => (p.loop ? p.loop.steps.map((step) => ({ phase: p, step })) : p.step ? [{ phase: p, step: p.step }] : []))
    .filter(({ step }) => snapshot.participants[step.role])
  const first = later[0]
  if (!first || first.step.role !== 'coordinator' || first.step.output !== 'handoff') return null
  const worker = later.slice(1).find(({ step }) => step.role !== 'coordinator')
  return worker ? { phase: first.phase, step: first.step, targetRole: worker.step.role } : null
}

/** The steps replay reads: after the latest window reset, superseded ones dropped (Engine#activeSteps). */
export const activeStepsOf = (run) => {
  const after = run.windowResetAfter ?? -1
  return (run.steps ?? []).filter(s => Number(s.number) > Number(after) && !(run.supersededSteps ?? []).includes(s.number))
}

export const terminal = (reason, outcome = 'unresolved', extra = {}) => ({ kind: 'terminal', reason, outcome, ...extra })

/**
 * A question handed to the operator. `key` identifies what is being asked so a
 * recorded answer can be matched on replay; `options` is the closed set of
 * acceptable answers, or null for free text.
 */
export const pause = (key, question, { options = null, askedBy = null, kind = 'transition' } = {}) =>
  ({ kind: 'pause', key, question, options, askedBy, decisionKind: kind })

/** Operator answers, in order, as recorded steps. */
export const decisionsOf = (steps) => steps.filter((s) => s.role === 'operator' && s.decision).map((s) => ({ ...s.decision, step: s.number }))

/** The decision key of an operator's Continue on a review loop (engine.continueRun). */
export const continueKey = (phase) => `${phase.id}:continue`

/** The decision key of the engine's automatic return to a review loop (engine.returnToReview). */
export const returnKey = (phase) => `${phase.id}:return`

/** The decision key of an operator's or supervisor's accept check result (engine.acceptCheckResult). */
export const acceptCheckKey = (phase) => `${phase.id}:accept-check`

/** Agent turns only: an operator's answer is not an agent step and spends nothing. */
export const agentSteps = (steps) => steps.filter((s) => s.role !== 'operator')

export const renderQuestion = (template, ctx) => String(template ?? '').replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_, p) => {
  const v = resolvePath(ctx, p)
  return v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v)
})

export function effectiveAgentSteps (steps) {
  const latest = new Map()
  for (const step of steps) {
    if (step.role === 'operator') continue
    const key = JSON.stringify([step.phase, step.stepId, step.round])
    const old = latest.get(key)
    if (!old || Number(step.number) > Number(old.number)) latest.set(key, step)
  }
  return [...latest.values()]
}
