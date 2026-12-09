// When a revision's checks run relative to its reviews, read from the snapshot: concurrent, after approval, tiered,
// and which reviews count as accepted.
import { countsForClosure, isModulesTarget, modulesTiming } from '../modules-tier.mjs'
import { activeStepsOf, stepSpec } from './steps.mjs'
import { priorFindings, criterionIds, reviewProblem, priorBefore } from './findings.mjs'

/*
 * A review turn of a consensus loop. Every occupied reviewer examines the same
 * revision against the same context, and none reads another's verdict from the
 * same round, so they may run at once: the round's consensus is folded only
 * after all of them are recorded, exactly as when they ran one after another.
 */
export const concurrentReview = (t) => t?.kind === 'turn' && t.phase.loop?.consensus === true && t.step.output === 'reviewResult' && !t.step.recordsRevision

/*
 * A single-step phase whose step declares `concurrent: true` (the triage
 * investigators): consecutive ones run at once, as a review round's seats do.
 * The loader guarantees none writes code, records a revision, transitions, or
 * reads another's output, so their order changes nothing that is recorded.
 */
export const concurrentStep = (t) => t?.kind === 'turn' && !t.phase.loop && t.step.concurrent === true

/*
 * A check target with `timing: approved` is too expensive to run on every
 * revision (a staging test drive is ~20 minutes): reviews go first, and only
 * the revision they approved is checked. A failure then sends the author
 * another round exactly as a failure beside the reviews would.
 */
export const checksAfterApproval = (snapshot) => snapshot.checks?.requirement !== 'none' && (approvalTimed(snapshot.checks?.target) || tiered(snapshot))

// A target that waits for approval: `timing: approved`, or a modules tier declaring it in `modules`.
const approvalTimed = (target) => target?.timing === 'approved' || modulesTiming(target) === 'approved'

/*
 * The modules tier under `timing: approved` (execution-contract.md "The modules tier"):
 * a round reads only its own recording's drive (ofRecording in plan), a rejected round's
 * revision is never driven, and a drive that cannot run is recorded once per recording.
 */
export const modulesApproved = (snapshot) => snapshot.checks?.requirement !== 'none' && modulesTiming(snapshot.checks?.target) === 'approved'

/*
 * A target with tiers (`tiers.smoke`): the smoke tier runs on every recorded
 * revision beside the reviews, as an every-revision target does, and the full
 * drive waits for approval, as `timing: approved` does. Only a full result
 * counts for closure; a record without a tier is a full one.
 */
export const tiered = (snapshot) => Array.isArray(snapshot.checks?.target?.tiers?.smoke)

// The tier a check of `target` records: modules for the modules tier, one of a
// tiered target's (full unless the smoke or a targeted run with names is asked
// for), none for an untiered target.
export const levelOf = (target, tier, { selection = null, fromRun = false } = {}) => isModulesTarget(target) ? (tier === 'targeted' ? 'targeted' : 'modules')
  : target?.tiers ? ((fromRun && tier === 'targeted' && !selection?.tests ? 'smoke' : tier) ?? 'full') : null

// What closure and the gates read: the full drive, or the modules tier where it is the target.
export const isFull = countsForClosure

// Only a revision that an OCCUPIED reviewer of its loop will approve can wait:
// one from a phase without a review loop (the Prompt playbook), or from a loop
// whose reviewer seats are all empty, is checked at once, or nobody would.
export const deferredIn = (snapshot, phase) => checksAfterApproval(snapshot) &&
  Boolean(phase?.loop?.steps?.some((s) => s.output === 'reviewResult' && snapshot.participants?.[s.role]))

/**
 * The reviews the engine ACCEPTED, oldest first, with the prior findings that bound them and the
 * latest one's round (`group`, one per seat under a tactic). One that is being repaired — a
 * contradiction, a missing or duplicated disposition — is not evidence of anything yet, however
 * well-formed its JSON was. Pure: applyReviewOutcomes derives outstanding findings and approvals
 * from it, and the start preview (retained-work.mjs) reads which review each finding came from.
 */
export function acceptedReviews ({ snapshot, run, outputs }) {
  const policy = snapshot.reviewPolicy
  const steps = snapshot.tactic ? activeStepsOf(run) : (run.steps ?? [])
  const prior = priorFindings(steps, outputs, policy)
  const criteria = criterionIds(steps, outputs)
  const expectsPrior = (stepId) => (stepSpec(snapshot, stepId)?.context ?? []).includes('findings.plan')
  const reviews = steps
    .map((s) => ({ step: s, out: outputs[s.number] }))
    .filter((x) => x.out?.contract === 'reviewResult' && x.out.valid && !x.step.reconcileNotice)
    .filter((x) => reviewProblem(x.out.output, policy, priorBefore(prior, x.step.number), expectsPrior(x.step.stepId), criteria) === null)
  const latest = reviews.at(-1) ?? null
  const group = latest && snapshot.tactic ? reviews.filter(x => x.step.phase === latest.step.phase && x.step.round === latest.step.round) : latest ? [latest] : []
  return { prior, reviews, latest, group }
}

/*
 * When a resolved playbook checks each recorded revision, phase by phase, as the engine's own
 * predicates decide it (checksAfterApproval, deferredIn, tiered, modulesApproved): a default and the
 * exceptions the engine applies to it, each a fixed sentence. A description, never a promise of a
 * time; whether checks run at all (in place, no target, an undeclared modules tier) is the caller's
 * to say first (retained-work.mjs checksOutlook).
 */
const SCHEDULE_EXCEPTIONS = {
  // Engine plan: only while no check of the reviewed revision has failed (verdictOfChecks !== 'failed'), outside the last round.
  'awaits-check-early': ({ tieredTarget }) => `A revision is also checked before approval when every substantial finding of its round awaits the check, unless a check of that revision already failed${tieredTarget ? ' (a failed smoke gets no full drive here; only the last allowed round drives it)' : ''}.`,
  'last-round-drive': () => 'In the last allowed round, a revision is also checked when any finding awaits the check. When every substantial finding of that round awaits it and the drive does not fail, the seats that raised them review again in the same round; with other blocking findings beside them there is no re-review, and the next round\'s brief carries the result.',
  'targeted-on-repair': () => 'A repair revision whose failing tests the previous drive or an open finding names runs the targeted tier instead of the smoke; it never counts for closure.',
  'modules-targeted-on-repair': () => 'A repair revision runs named checks before review. A first revision editing a browser scenario that failed on multiple accumulated revisions checks it alongside review when concurrent checks are enabled. The full modules drive remains required for closure.',
  // The modules branch (checkCandidate) passes no earlier revisions, so only its own two skips apply there.
  'retry-failed': ({ retries, modules }) => modules
    // failedInTests and syncFailedForGood are read on the first drive only; retryFailedCheck's loop does not read them again.
    ? `A failed modules drive is retried up to ${retries} time${retries === 1 ? '' : 's'} on the same revision (a later pass is recorded as flaky). Only the first drive can skip the retries: when its tests ran and failed, or the stage reported its dependency install failed, nothing is retried; once a retry has started, a failing retry is retried again within the limit, whatever failed.`
    : `A failed check is retried up to ${retries} time${retries === 1 ? '' : 's'} on the same revision (a later pass is recorded as flaky), unless an earlier revision of the run already failed the same way.`,
  'no-retry': () => 'A failed check is not retried (retryFailed: 0).',
  'environmental-retry': () => 'A drive another run\'s stage change stopped (environmental) runs once more, whatever the retry setting says.'
}

/** Checks beside reviews unless the strategy keeps them first (Engine#concurrentChecks, `checks.concurrent: false`). */
export const checksConcurrent = (snapshot) => snapshot.checks?.concurrent !== false && snapshot.reviewPolicy?.concurrentReviews !== false

export function checkSchedule (snapshot) {
  const target = snapshot.checks?.target
  if (!target) return []
  const modules = isModulesTarget(target)
  const retries = Number.isInteger(target.retryFailed) ? target.retryFailed : 1
  const concurrent = checksConcurrent(snapshot)
  return (snapshot.phases ?? []).filter((phase) => (phase.loop ? phase.loop.steps : [phase.step]).some((s) => s?.recordsRevision)).map((phase) => {
    const deferred = deferredIn(snapshot, phase)
    const tieredTarget = tiered(snapshot)
    const reviewed = (phase.loop?.steps ?? []).some((s) => s.output === 'reviewResult' && snapshot.participants?.[s.role])
    const ids = []
    let fallback
    if (!deferred) fallback = !reviewed ? 'when-recorded' : concurrent ? 'beside-reviews' : 'before-reviews'
    else if (tieredTarget) fallback = concurrent ? 'smoke-beside-reviews-full-after-approval' : 'smoke-before-reviews-full-after-approval'
    else fallback = 'after-approval'
    if (deferred) {
      ids.push('awaits-check-early')
      if (!modules) ids.push('last-round-drive')
      if (tieredTarget && target.tiers?.targeted) ids.push('targeted-on-repair')
      if (target.modules?.targeted) ids.push('modules-targeted-on-repair')
    }
    ids.push(retries >= 1 ? 'retry-failed' : 'no-retry')
    if (modules) ids.push('environmental-retry')
    return { phase: phase.id, default: fallback, concurrent, retries, exceptions: ids.map((id) => ({ id, sentence: SCHEDULE_EXCEPTIONS[id]({ retries, modules, tieredTarget }) })) }
  })
}
