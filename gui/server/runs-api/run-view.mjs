// runs-api part: the sections of one run's view, in the order getRun returns them. Each reads the
// `view` object getRun creates and returns its fields; getRun spreads them in this order.
import fs from 'node:fs/promises'
import path from 'node:path'
import { acceptableCheck, reconcilePending, resumeUnavailable } from '../runtime/run-control.mjs'
import * as store from '../runtime/store.mjs'
import { resumeRequirement } from '../runtime/resume-strategy.mjs'
import { runMetrics } from '../runtime/run-metrics.mjs'
import { wallClockStanding } from '../runtime/wall-clock.mjs'
import { triageSuggestion } from '../runtime/triage-suggestion.mjs'
import { refusedAcceptance, runResult } from '../runtime/run-result.mjs'
import { explainRun } from '../runtime/run-explanation.mjs'
import { closureWithAcceptances } from '../runtime/residual-risks.mjs'
import { openCleanup, unrecordedCleanup } from '../runtime/cleanup-barrier.mjs'
import { writesCheckout } from '../run-exclusivity.mjs'
import { readAutoStart } from '../auto-start.mjs'

/** A recovery still owed: the same facts issues.js markArchived refuses an archive for. */
export const recoveryPending = (run) => Boolean(run.recovery?.required || run.blockedReason === 'recovery-required' ||
  Object.values(run.participants ?? {}).some((p) => p.pendingInvocation || p.state === 'recovery-required'))

export async function runHeader ({ issuePath, run, snapshot, outputs, active, ownership, acceptedRisks, liveCheckSince, classify }) {
  return {
    runId: run.runId,
    supervisorLaunchId: run.supervisorLaunchId ?? null,
    ...(run.startOverlap ? { startOverlap: run.startOverlap } : {}),
    issue: run.issue,
    playbook: run.playbook,
    status: run.status,
    outcome: run.outcome,
    ...runResult(run, outputs),
    // A Full verification run (full-verification-run.mjs): the cycle it wraps, a timeline of its phases and its scope.
    engineProgram: run.engineProgram ?? null,
    cycleRun: run.cycleRun ?? null,
    blockedReason: run.blockedReason,
    reconcilePending: reconcilePending(run),
    recoveryPending: recoveryPending(run),
    cleanupUnrecorded: (await unrecordedCleanup(path.dirname(issuePath), run)).length > 0,
    // What a full verification's freeze refuses for this run (supervisor.mjs answer :770): whether it writes the
    // checkout (an unreadable snapshot counts as writing) and the cycle it belongs to; the freeze is on the issue read.
    // `whole`: whether a full verification's freeze holds it whole (supervisor wholeOf; unreadable: true); a contained run's
    // continuation, finalize and reconcile are admitted during a cycle and wait at the gates (cycle-gates.mjs).
    admission: { writesCheckout: writesCheckout(snapshot), cycleId: run.fullVerification?.cycleId ?? null,
      ...(classify ? { whole: await Promise.resolve().then(() => classify(snapshot, run.workspace ?? null)).catch(() => true) } : {}) },
    explanation: explainRun(run, { outputs, active, ownership, acceptedRisks, liveCheckSince })
  }
}

export async function runControls ({ issuePath, runId, run, actions }) {
  return {
    // Only what the backend will actually accept. A button for anything else
    // would promise something the server refuses.
    actions,
    // The same list under its older name, for the panel and supervisor sessions that read it.
    supportedActions: actions,
    // What Accept check result has to name, while it is offered.
    ...(actions.includes('accept-check-result') ? { acceptCheck: (({ revision, failures, notRun }) => ({ revision, failures, notRun }))(acceptableCheck(run)) } : {}),
    ...(run.checkAcceptanceRequest ? { checkAcceptanceRequest: run.checkAcceptanceRequest } : {}),
    ...(refusedAcceptance(run) ? { checkAcceptanceRefusal: refusedAcceptance(run) } : {}),
    recovery: run.recovery,
    // Which unproved cleanup entries an acknowledgement would cover now: the page binds its dialog to them.
    openCleanup: openCleanup(run).map((e) => e.tag),
    abandonment: run.abandonment ? { at: run.abandonment.at, by: run.abandonment.by } : null,
    pause: run.pause ?? null,
    pauseRequested: run.pauseRequested ?? null,
    stoppedBy: run.stoppedBy ?? null,
    autoResumeRefused: run.autoResumeRefused ?? null,
    resumeUnavailable: resumeUnavailable(run),
    resumeHistory: run.resumeHistory ?? [],
    resumeRequirement: resumeRequirement(run),
    stopRequests: run.stopRequests ?? [],
    suspendedMs: (run.controlSuspendedMs ?? 0) + (run.inputRetrySuspendedMs ?? 0) + (run.checkRefreshSuspendedMs ?? 0),
    failure: run.failure ?? null,
    failures: run.failures ?? [],
    // Ran without the seat fence, under the install's opt-in (confinement-policy.mjs).
    unfenced: run.unfenced ?? null,
    modelSubstitutions: run.modelSubstitutions ?? [],
    modelFallbackChecks: run.modelFallbackChecks ?? [],
    integrity: run.integrity ?? null,
    currentWindow: run.currentWindow ?? null,
    reportDisposition: run.reportDisposition ?? null,
    // What a triage's autoStart did once the run ended (auto-start.mjs), or null.
    autoStart: await readAutoStart(issuePath, runId),
    release: run.release ?? null,
    // The production half of staging-then-production, after staging passed.
    productionRelease: run.productionRelease ?? null,
    // What the paid probes cost, kept even when they refused the launch.
    preflight: run.preflight ?? null,
    startedAt: run.startedAt,
    endedAt: run.endedAt
  }
}

export function runMeasures ({ run, snapshot, outputs, counted, active, liveCheckSince }) {
  return {
    // Convergence measurements read off the record: rounds and restarts, the
    // time split, and distinct findings versus confirmations.
    metrics: runMetrics(counted, { outputs }),
    // Review rounds the engine decided, once each (engine.mjs recordReviewRounds): the top-level supervisor's
    // review-rounds wake counts them and carries their blocking findings.
    reviewRounds: run.reviewRounds ?? [],
    ...(run.extensionDenied ? { extensionDenied: run.extensionDenied } : {}),
    // What the wall-clock budget has used, as Resume and Continue will read it.
    wallClock: counted.budgets?.limits?.wallClockMinutes
      ? { ...wallClockStanding(counted, outputs, Date.now(), { liveCheckSince, stoppedAt: Date.parse(run.pause?.at ?? run.endedAt ?? '') || null }), startedUnderRule: run.wallClockRule ?? null,
          // While only a check runs the clock stands still: the panel holds this reading instead of ticking on.
          waitingOnCheckAlone: liveCheckSince != null && !Object.values(run.participants ?? {}).some((p) => p?.pendingInvocation) }
      : null,
    phase: run.phase,
    active,
    // Another run tests the module content this run's check needs (stored-results.mjs).
    contentWait: run.contentWait ?? null,
    participants: Object.fromEntries(Object.entries(run.participants).map(([role, p]) => [role, {
      role,
      model: p.model,
      harness: p.harness,
      profile: p.profile,
      effort: p.effort,
      sessionAssignment: p.sessionAssignment,
      session: p.session?.id ?? null,
      state: p.state,
      turns: p.turns
    }])),
    runOptions: snapshot?.runOptions ?? {},
    budgets: run.budgets,
    timing: run.timing ?? null,
    workspace: run.workspace && {
      path: run.workspace.path,
      isolation: run.workspace.isolation,
      baseCommit: run.workspace.baseCommit,
      base: run.workspace.base ?? null,
      state: run.workspace.state,
      // A retained workspace still holds work nothing else captured.
      retainedReason: run.workspace.retainedReason ?? null
    }
  }
}

export async function runEvidence ({ issuePath, runId, run, snapshot, outputs, currentRevision, approvals, checkResults, acceptedRisks }) {
  return {
    // Each revision carries the modules tier's `modules` and `affectedModules`; the base's checksums once.
    revisions: run.revisions,
    modulesBase: run.modules?.base ? { at: run.modules.base.at, modules: Object.keys(run.modules.base.checksums).length } : null,
    currentRevision,
    approvals,
    checkResults,
    // Every drive's gate verdict: checkResults holds only the current revision's evidence.
    checkHistory: run.checkHistory ?? [],
    // Full drives that failed where the targeted tier had passed on the same revision.
    ...(run.targetedMisses?.length ? { targetedMisses: run.targetedMisses } : {}),
    // Drives of a variant, not of a revision: nothing above counts them.
    diagnosticDrives: run.diagnosticDrives ?? [],
    outstandingFindings: run.outstandingFindings ?? [],
    delivery: run.delivery,
    artifactApplication: run.artifactApplication ?? null,
    // A person's record that they landed the work by hand (supervisor.markLanded).
    landed: run.landed ?? null,
    reconciliations: run.reconciliations ?? [],
    integration: run.integration ?? null,
    ownerInput: run.ownerInput ?? null,
    closure: closureWithAcceptances(run, acceptedRisks),
    checks: snapshot?.checks ?? null,
    autoClose: snapshot?.autoClose ?? null,
    completion: snapshot?.completion ?? null,
    triageSuggestion: triageSuggestion(snapshot, run, outputs, await fs.readFile(path.join(store.runDir(issuePath, runId), 'triage-suggestion.json'), 'utf8').then(JSON.parse).catch(() => null))
  }
}
