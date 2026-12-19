// What may happen to a run's workspace when it ends, how a refusal reads, and which actions a run offers.
import { acceptCheckUnavailable, continueUnavailable, integrateUnavailable, refreshChecksUnavailable, resumeUnavailable, retryInputUnavailable, ownerLossRecoverable } from '../runtime/run-control.mjs'
import path from 'node:path'
import { assertLaunchable } from '../config/preflight.mjs'
import { FINALIZABLE_BLOCKS } from '../runtime/engine.mjs'
import { reconcileUnavailable } from '../runtime/source-reconcile.mjs'
import { LockHeld } from '../runtime/lock.mjs'
import { hostPlatform } from '../runtime/platform.mjs'
import { openCleanup } from '../runtime/cleanup-barrier.mjs'
import { LIVE_STATUSES, err, occupied } from './basics.mjs'

/**
 * May the worktree be deleted?
 *
 * Only when its content is provably captured elsewhere, or provably absent.
 * "Delivery completed" is not that: a `none` delivery captures nothing by
 * definition — an analysis run whose author accidentally wrote a file would
 * otherwise have that file deleted on completion — and a patch counts only when
 * reconstruction proved it. No reconstruction is no proof.
 */
export function workspaceDisposition (run, verdict) {
  if (run.workspace?.isolation === 'in-place') return { discard: false, reason: 'the workspace is the project checkout itself and is never removed' }
  if (openCleanup(run).length) return { discard: false, reason: 'processes a turn started were not proved gone; the workspace is kept until the cleanup is proved or acknowledged' }
  // A configuration violation not yet acknowledged, or a consult seat not yet
  // settled: the public recovery action needs the workspace (engine markConfigUnresolved).
  if (run.configUnresolved?.length || run.recovery?.consultPending) return { discard: false, reason: 'an interrupted guarded turn is still to be settled through recovery; the workspace is kept for it' }
  if (run.delivery?.action === 'apply-to-source' && (!run.delivery.completedAt || run.delivery.application?.verified !== true)) {
    return { discard: false, reason: 'source delivery is not verified; retain the candidate for finalization or manual application' }
  }
  if (run.workspace?.retention) {
    if (run.status !== 'completed' || run.outcome !== 'resolved') return {discard:false,reason:'unsuccessful tactical run retained for recovery'}
    if (run.workspace.retention.completed === 'retain') return {discard:false,reason:'completed workspace retained by project policy'}
  }
  if (run.journal?.recoveryRequired) return { discard: false, reason: 'event journal requires recovery; workspace retained' }
  if (run.status === 'paused') return { discard: false, reason: 'the run is paused for an operator decision and resumes in this worktree' }
  if (run.integrity?.status === 'quarantined') return { discard: false, reason: 'source integrity quarantine requires an explicit recovery disposition' }
  if (!resumeUnavailable(run)) return { discard: false, reason: 'unfinished run retained for operator resume' }
  if (verdict.unchanged && verdict.proven) return { discard: true, reason: verdict.reason }
  const delivery = run.delivery
  // Positive evidence only: a missing reconstruction, or one that says
  // anything but exactly true, is not proof the artifact rebuilds the content.
  const captured = Boolean(delivery?.completedAt) && delivery.action !== 'none' && delivery.reconstruction?.verified === true
  if (captured) return { discard: true, reason: 'the candidate is captured in the run artifacts and reconstruction was verified' }
  if (delivery?.completedAt && delivery.action !== 'none') {
    return { discard: false, reason: `delivery completed but reconstruction was not verified — ${verdict.reason}` }
  }
  if (delivery?.completedAt && delivery.action === 'none') {
    return { discard: false, reason: `the workspace changed but a "none" delivery captures nothing — ${verdict.reason}` }
  }
  return {
    discard: false,
    reason: verdict.proven
      ? `undelivered work is still here — ${verdict.reason}`
      : `kept because nothing proved it empty — ${verdict.reason}`
  }
}

/** The refusal assertLaunchable would raise, as a value. */
export function refusalOf (result) {
  try {
    assertLaunchable(result)
    return new Error('refusing to launch: preflight did not pass')
  } catch (error) {
    return error
  }
}

/** Map internal failures onto answers a caller can act on. */
export function translate (error) {
  // The admission lock is also held by an issue being archived, restored or deleted (issues.js); either way retryable.
  if (error instanceof LockHeld) return occupied(path.basename(error.file) === '.admission.lock' ? 'other starts on this project are still being admitted; try again shortly' : 'another run already holds this issue', { code: 'ISSUE_BUSY' })
  // The refusal names what was unproven. A generic message would leave the
  // operator with a button that fails for no stated reason.
  if (error.message?.startsWith('refusing to launch')) return err(422, error.message)
  if (error.errors) return err(422, error.message, { errors: error.errors })
  return error
}

/**
 * What the backend will actually accept for a run in this state. Settling an
 * unproved cleanup comes first, whatever else the run offers (an abandoned run
 * included): proving it where this host can scan, acknowledging it always.
 */
export function supportedActions (run, { active = false, refresh } = {}) {
  const base = baseActions(run, { active, refresh })
  const open = openCleanup(run)
  if (!open.length || active || LIVE_STATUSES.includes(run.status)) return base
  return [...(open.some((e) => e.structural) || !hostPlatform().descendantScan?.proved ? [] : ['prove-cleanup']), 'acknowledge-cleanup', ...base]
}

function baseActions (run, { active = false, refresh } = {}) {
  // An engine-program run (the full verification's) is stopped while live; once it ended, only a new run may follow it.
  if (run.engineProgram) return ['pending', 'preflighting', 'running'].includes(run.status) ? ['stop'] : LIVE_STATUSES.includes(run.status) ? [] : ['start-new']
  if (run.abandonment && run.status === 'cancelled') return ['start-new']
  // A restart, not a fault of the run: reconcile and continue, or give it up.
  if (!active && ownerLossRecoverable(run)) return ['recover', 'abandon']
  // Partial or unauthorised changes: inspect them and record a disposition.
  if (!active && run.integrity?.status === 'quarantined' && !run.journal?.recoveryRequired && run.workspace?.path && run.workspace.state !== 'removed') return ['resolve-integrity', 'abandon']
  if (!LIVE_STATUSES.includes(run.status) && Object.values(run.participants ?? {}).some(p => p.pendingInvocation || p.state === 'recovery-required')) return active ? ['stop'] : ['abandon']
  if (run.journal?.recoveryRequired) return active ? ['stop'] : ['abandon']
  if (run.integrity?.status === 'quarantined') return active ? ['stop'] : ['abandon']
  // Preflight spends money before the first turn. Stopping it has to be offered,
  // or the only way out of a slow probe is to wait for it to finish paying.
  if (run.status === 'preflighting' || run.status === 'pending') {
    return active ? (run.pauseRequested ? ['stop'] : ['pause', 'stop']) : []
  }
  if (run.status === 'running') return run.pauseRequested ? ['stop'] : ['pause', 'stop']
  if (run.status === 'stopping') return []
  // Manual pauses resume directly; policy questions still require an answer.
  if (run.status === 'paused') return ['manual', 'full-verification'].includes(run.pause?.kind) ? (resumeUnavailable(run) ? ['abandon'] : ['resume', 'abandon']) : ['answer', 'abandon']
  // Stopped only by failed checks on an approved revision: rerunning them is the remedy, beside resume.
  const refreshable = !refreshChecksUnavailable(run, refresh)
  const acceptable = !acceptCheckUnavailable(run, refresh)
  if (!resumeUnavailable(run)) return [...(refreshable ? ['refresh-checks'] : []), ...(acceptable ? ['accept-check-result'] : []), 'resume', 'start-new']
  if (run.status === 'blocked') {
    // Other blockers retain their specific recovery and finalization controls.
    if (run.blockedReason === 'recovery-required' || run.recovery?.required) return ['abandon']
    // Stopped at the hand-off with the approved candidate still on disk: the
    // reviews stand, so closure may be evaluated again once the cause is fixed.
    const continuable = !continueUnavailable(run)
    if (continuable || refreshable || acceptable) return [...(continuable ? ['continue'] : []), ...(refreshable ? ['refresh-checks'] : []), ...(acceptable ? ['accept-check-result'] : []), 'start-new']
    const finalizable = FINALIZABLE_BLOCKS.includes(run.blockedReason) && run.workspace?.path && run.workspace.state !== 'removed' && run.integrity?.status !== 'quarantined'
    // Refused for drift on the approved patch's own paths: merging it onto the source is the remedy.
    if (finalizable && !reconcileUnavailable(run)) return ['reconcile-delivery', 'finalize', 'start-new']
    return finalizable ? ['finalize', 'start-new'] : ['start-new']
  }
  if (!retryInputUnavailable(run)) return ['retry-input', 'start-new']
  if (['completed', 'cancelled', 'failed'].includes(run.status)) {
    // A committed, verified, not-yet-integrated candidate may be integrated.
    return integrateUnavailable(run) ? ['start-new'] : ['start-new', 'integrate']
  }
  return active ? ['stop'] : []
}
