// Supervisor summary: how a run stands, in the few fields the top-level supervisor acts on: delivery, checks, progress,
// the change since it last looked, and a review round that did not approve.
import crypto from 'node:crypto'
import { checkSummary } from '../runtime/check-summary.mjs'

export const clip = (text, n) => {
  if (typeof text !== 'string') return text ?? null
  return text.length > n ? `${text.slice(0, n)}… [${text.length - n} more chars; use get_step for the full text]` : text
}

/** First non-empty line of a response, as a one-line gist. */
const gist = (text, n = 200) => {
  if (typeof text !== 'string') return null
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('```'))
  return line ? clip(line, n) : null
}

/** The latest reconciliation that ended: an entry persisted as `merging` has decided nothing yet. */
export function decidedReconciliation (entries) {
  const entry = (entries ?? []).findLast((e) => e.endedAt)
  if (!entry) return null
  // An earlier refused attempt's check stays readable too: get_check_log finds it by the directory named here.
  const earlier = entries.filter((e) => e.endedAt && e.checks && e !== entry).map(reconciliationSummary)
  return { ...reconciliationSummary(entry), ...(earlier.length ? { earlier } : {}) }
}

function reconciliationSummary (entry) {
  return { n: entry.n, state: entry.state, by: entry.by ?? null, endedAt: entry.endedAt, revision: entry.revision ?? null, conflicts: entry.conflicts ?? [], error: clip(entry.error, 500), ...(entry.noDrive ? { noDrive: entry.noDrive } : {}),
    ...(entry.checks ? { checks: { ...checkSummary(entry.checks), gating: entry.checks.gating ?? null, reason: entry.checks.reason ?? null } } : {}) }
}

/**
 * What monitoring compares, beside the status, to learn that a run's delivery was decided
 * (top-supervisor.mjs poll). Each key is a name `run-changed` reports in `changed`. It reads
 * only fields summariseRun and summarisePackedRun both carry, so packing changes nothing here.
 */
export function deliveryReading (run) {
  const { reconciliation: r, landed, delivery, artifactApplication, integration } = run
  return {
    reconcile: r ? `${r.n}:${r.state}:${r.endedAt}` : null,
    landing: landed?.recordedAt ?? null,
    delivery: JSON.stringify([delivery?.action ?? null, delivery?.completedAt ?? null, delivery?.application?.state ?? null, artifactApplication?.state ?? null, integration?.mergeCommit ?? null])
  }
}

/**
 * What get_run compares to say a run has nothing new (top-supervisor.mjs readRun): the whole summary, minus
 * the two things that move while a run is simply working. `active[].activity` is liveness, re-persisted every
 * few seconds, and `metrics.time` is derived from the clock at read time. Everything else counts, a field added
 * later included, so what this gets wrong costs one more full record and never hides a change.
 */
export function runReading (run) {
  const { metrics, active, ...rest } = run
  const { time: _time, ...measured } = metrics ?? {}
  const steady = { ...rest, metrics: measured, active: (active ?? []).map(({ activity: _activity, ...turn }) => turn) }
  return crypto.createHash('sha256').update(JSON.stringify(steady)).digest('hex')
}

/** The latest check's verdict: the gate's reading of the last drive when the record has one, else its bare result. */
export function checksVerdict (run) {
  const drive = (run.checkHistory ?? []).at(-1)
  const check = drive ?? (run.checkResults ?? []).at(-1)
  if (!check) return null
  return { revision: check.revision ? check.revision.slice(0, 23) : null, result: check.result ?? null, gating: drive?.gating ?? null, tier: check.tier ?? null, at: check.at ?? null, ...(drive?.inconclusive ? { inconclusive: true } : {}) }
}

/**
 * What monitoring compares to learn that a run progressed: each key is a name `run-changed` reports in
 * `changed`. A packed run's record has no phase or check verdict to read, so those stay out of it and
 * packing is not read as a change (top-supervisor.mjs poll).
 */
export function progressReading (run) {
  return {
    ...(run.packed ? {} : {
      phase: run.phase?.id ? { id: run.phase.id, round: run.phase.round ?? 0 } : null,
      checks: run.checksVerdict ?? null
    }),
    blockedReason: run.blockedReason ?? null
  }
}

/**
 * A run change as the supervisor's session keeps it. Every event stays in the native session and is re-read
 * on every later call, so this is the run's standing and what the model acts on without another read: what it
 * must copy into an action (pause.id, acceptCheck) and what it must relay (ownerInput). The steps, metrics,
 * budgets and diagnostics are `get_run`'s.
 */
export function runDelta (run, { from = null } = {}) {
  const { reconciliation: r, failure, pause, delivery, integration, recovery } = run
  const latestSubstitution = (run.modelSubstitutions ?? []).at(-1)
  return {
    runId: run.runId ?? null,
    project: run.issue?.project ?? run.project ?? null,
    issueId: run.issue?.id ?? run.issueId ?? null,
    playbook: run.playbook?.id ?? null,
    status: run.status ?? null,
    outcome: run.outcome ?? null,
    result: run.result ?? null,
    resultReason: run.resultReason ?? null,
    phase: run.phase?.id ? { id: run.phase.id, round: run.phase.round ?? 0 } : null,
    checks: run.checksVerdict ?? null,
    blockedReason: run.blockedReason ?? null,
    actions: run.actions ?? [],
    ...(run.blockedReason === 'rounds-exhausted' && run.extensionDenied ? { extensionDenied: run.extensionDenied } : {}),
    ...(from && Object.keys(from).length ? { from } : {}),
    ...(pause ? { pause: { id: pause.id, question: clip(pause.question, 2000), options: pause.options ?? null, kind: pause.kind ?? null, ...(pause.request ? { request: pause.request } : {}),
      // What the consult panel said before anyone was asked, and its wording of the question for the operator.
      ...(pause.consult ? { consult: { outcome: pause.consult.outcome, reason: pause.consult.reason ?? null } } : {}), ...(pause.brief ? { brief: pause.brief } : {}) } } : {}),
    ...(failure ? { failure: { class: failure.class ?? null, message: clip(failure.message ?? failure.error ?? null, 500) } } : {}),
    ...(run.ownerInput ? { ownerInput: run.ownerInput } : {}),
    ...(run.splitSuggestion ? { splitSuggestion: run.splitSuggestion } : {}),
    ...(run.acceptCheck ? { acceptCheck: run.acceptCheck } : {}),
    ...(run.checkAcceptanceRequest ? { checkAcceptanceRequest: run.checkAcceptanceRequest } : {}),
    ...(run.checkAcceptanceRefusal ? { checkAcceptanceRefusal: run.checkAcceptanceRefusal } : {}),
    ...(r ? { reconciliation: { n: r.n, state: r.state, by: r.by ?? null, endedAt: r.endedAt ?? null, revision: r.revision ?? null, conflicts: r.conflicts ?? [], error: r.error ?? null, ...(r.noDrive ? { noDrive: r.noDrive } : {}), ...(r.checks ? { checks: { dir: r.checks.dir ?? null, result: r.checks.result ?? null, gating: r.checks.gating ?? null, reason: r.checks.reason ?? null } } : {}) } } : {}),
    ...(run.landed ? { landed: run.landed } : {}),
    ...(delivery ? { delivery: { action: delivery.action ?? null, completedAt: delivery.completedAt ?? null, verified: delivery.verified ?? null, state: delivery.application?.state ?? null, error: clip(delivery.error ?? null, 500) } } : {}),
    ...(run.artifactApplication ? { artifactApplication: { state: run.artifactApplication.state ?? null, verified: run.artifactApplication.verified ?? null } } : {}),
    ...(integration ? { integration: { phase: integration.phase ?? null, targetBranch: integration.targetBranch ?? null, mergeCommit: integration.mergeCommit ?? null, error: clip(integration.error ?? null, 500) } } : {}),
    ...(recovery?.required ? { recovery: { required: true } } : {}),
    ...(latestSubstitution ? { substitution: latestSubstitution } : {}),
    detail: 'A delta. Detail, only when a decision depends on it: get_run {project, issueId, runId}.'
  }
}

/**
 * A review loop reached a configured count of non-approving rounds (top-supervisor.mjs, docs/top-level-supervisor.md
 * "When a review loop does not converge"): the run, the loop and the crossing round, and every recorded round of that
 * loop up to it with each blocking finding's id and location, whole. Descriptions stay behind get_run / get_step.
 */
export function reviewRoundsEvent (run, phase, crossing, threshold) {
  const delta = runDelta(run)
  const rounds = (run.reviewRounds ?? []).filter((r) => r.phase === phase && r.ordinal <= crossing.ordinal).map((r) => ({
    round: r.round, ordinal: r.ordinal, window: r.window ?? -1, approved: r.approved, verdict: r.verdict ?? null,
    ...(r.checksFailed ? { checksFailed: true } : {}), ...(r.operatorContinued ? { operatorContinued: true } : {}), ...(r.stop ? { stop: r.stop } : {}),
    seats: r.seats ?? [],
    blocking: (r.blocking ?? []).map((f) => ({ id: f.id, seat: f.seat ?? null, severity: f.severity ?? null, location: f.location ?? null, ...(f.deferred ? { deferred: true } : {}), ...(f.source ? { source: f.source } : {}) }))
  }))
  return {
    type: 'review-rounds',
    eventId: `review-rounds:${delta.runId}:${phase}:${threshold}`,
    runId: delta.runId, project: delta.project, issueId: delta.issueId,
    phase, threshold, round: crossing.round, ordinal: crossing.ordinal, nonApproving: crossing.nonApproving, window: crossing.window ?? -1,
    run: delta,
    rounds,
    detail: 'Each round of this loop so far with its blocking findings; descriptions and evidence: get_run {project, issueId, runId}, then get_step.'
  }
}
