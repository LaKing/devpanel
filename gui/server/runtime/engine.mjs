/*
 * The phase interpreter.
 *
 * The next turn is DERIVED by replaying the recorded steps rather than read from
 * a stored cursor. That is what makes a crash between persisting a step and
 * advancing harmless: the replay simply yields the turn after the last recorded
 * step, so recovery never repeats completed work.
 *
 * The Engine class is kept in parts (class-parts.mjs): this file holds its
 * construction, loading and persistence, and installs the parts under
 * engine/. The replay itself is engine/replay.mjs. Every name the engine
 * exported from here still is.
 */
import { systemClock } from './clock.mjs'
import { hostPlatform } from './platform.mjs'
import { enterRecovery } from './run-control.mjs'
import * as store from './store.mjs'
import { extractOutput } from './structured-output.mjs'
import { interruptedFromEvents, wallClockElapsedMs } from './wall-clock.mjs'
import { plan } from './engine/replay.mjs'
import { settledRounds, reviewRoundKey } from './engine/plan-artifacts.mjs'
import { EngineIntegrity } from './engine/integrity.mjs'
import { EngineTurnSupport } from './engine/turn-support.mjs'
import { EngineCycleWaits } from './engine/cycle-waits.mjs'
import { EngineRecovery } from './engine/recovery.mjs'
import { EngineFence } from './engine/fence.mjs'
import { EngineCheckTiming } from './engine/check-timing.mjs'
import { EngineCheckCandidate } from './engine/check-candidate.mjs'
import { EngineStageInstance } from './engine/stage-instance.mjs'
import { EngineRevisionModules } from './engine/revision-modules.mjs'
import { EngineStoredDrive } from './engine/stored-drive.mjs'
import { EngineRunTurn } from './engine/run-turn.mjs'
import { EngineTurnPrompt } from './engine/turn-prompt.mjs'
import { EngineTurnBriefs } from './engine/turn-briefs.mjs'
import { EngineTurnLaunch } from './engine/turn-launch.mjs'
import { EngineControl } from './engine/control.mjs'
import { EngineOperatorActions } from './engine/operator-actions.mjs'
import { EngineConsult } from './engine/consult.mjs'
import { EngineFailures } from './engine/failures.mjs'
import { EngineReviews } from './engine/reviews.mjs'
import { EngineCoordinatorEffects } from './engine/coordinator-effects.mjs'
import { EngineDrive } from './engine/drive.mjs'
import { EngineDriveGuards } from './engine/drive-guards.mjs'
import { EngineDriveTurn } from './engine/drive-turn.mjs'
import { EngineDriveRelease } from './engine/drive-release.mjs'
import { EngineFinalize } from './engine/finalize.mjs'
import { EngineReturns } from './engine/returns.mjs'
import { EngineClosure } from './engine/closure.mjs'
import { EngineClosureEvidence } from './engine/closure-evidence.mjs'
import { EngineClosureRecord } from './engine/closure-record.mjs'
import { EngineClosureDelivery } from './engine/closure-delivery.mjs'
import { installParts } from '../class-parts.mjs'
export { revisionPreflight } from './engine/preflight.mjs'
export { attemptRecord, HARNESS_LOAD_FAILURES, harnessUnavailable, FINALIZABLE_BLOCKS, Crash } from './engine/basics.mjs'
export { evaluate } from './engine/expressions.mjs'
export { planFindings, closureFindings, priorFindings, MAX_CLOSURE_RETURNS, MAX_WORKER_RETURNS, confirmationProblem, triageProblem } from './engine/findings.mjs'
export { firstBriefAfterTriage, activeStepsOf, decisionsOf, continueKey, returnKey, acceptCheckKey, agentSteps, effectiveAgentSteps } from './engine/steps.mjs'
export { acceptedReviews, checkSchedule } from './engine/check-schedule.mjs'
export { plan } from './engine/replay.mjs'
export { settledRounds, reviewRoundKey, appendReviewRounds, planOf, planOfRun, releaseAssessmentAccepted } from './engine/plan-artifacts.mjs'
export { windowSummary, boundedReports, previousWindowReports, buildContext, materializeContext, contextKey } from './engine/context.mjs'

export { extractOutput }

// --- the engine -------------------------------------------------------------

const noopHooks = {}

export class Engine {
  constructor ({ issuePath, runId, harnesses, steps: stepStore, clock = systemClock, hooks = noopHooks, emit = null, deliveryProvider = null, configRoot = undefined, availability = null, platform = hostPlatform() }) {
    // The host's OS probes (platform.mjs): the cleanup proof scans through it.
    this.platform = platform
    this.deliveryProvider = deliveryProvider
    // Host-wide memory of exhausted models; optional, so tests and the CLI run without it.
    this.availability = availability
    this.configRoot = configRoot
    this.issuePath = issuePath
    this.runId = runId
    this.harnesses = harnesses          // { [harnessId]: adapter }
    this.stepStore = stepStore          // { create({ name, response }) => { id, number, slug } }
    this.clock = clock
    this.hooks = hooks
    this.emit = emit
    this.controller = new AbortController()
    this.openDriveWaits ??= new Map()
    this.workspaceReleasedAt = null
    this.invocationStoppedAt = null
    // The top-level supervisor's admission of a newly recorded non-approving review round
    // (supervisor.mjs armAutoReconcile wires it); waited for at most this long.
    this.admitReviewRounds = null
    this.reviewRoundAdmissionMs = 15_000
  }

  participantSpec (role) {
    const original = this.snapshot.participants[role]
    const replacement = this.run.modelOverrides?.[role]
    return replacement ? { ...original, model: replacement.model, effort: replacement.effort } : original
  }

  async hook (name) { if (this.hooks[name]) await this.hooks[name](this) }

  async load () {
    this.run = await store.readRun(this.issuePath, this.runId)
    this.snapshot = await store.readSnapshot(this.issuePath, this.runId)
    this.outputs = await store.readOutputs(this.issuePath, this.runId)
    // A record from before interrupted turns were kept: read them off its journal, once.
    if (!Array.isArray(this.run.interruptedTurns)) this.run.interruptedTurns = interruptedFromEvents((await store.inspectRunJournal(this.issuePath, this.runId)).events, this.run)
    this.applyControlOverrides()
    // A run started by older code names no collections for the rule that keeps a seat-written result out of its candidate.
    const ws = this.run.workspace
    if (ws?.path && !ws.resultCollections) {
      const collections = (this.run.checkRefresh?.target ?? this.snapshot?.checks?.target)?.modules?.collections ?? this.run.modules?.base?.collections
      if (collections) ws.resultCollections = collections
    }
    // A run first loaded by code that records review rounds: the rounds it had already decided are
    // never counted (only rounds decided from now on are). Read before recovery can adopt a turn.
    if (this.run.reviewRounds === undefined && this.snapshot?.reviewPolicy) {
      let baseline = []
      try {
        const decided = []
        const next = plan(this.snapshot, this.activeSteps(), this.outputs, { ...this.planEvidence(), decided })
        baseline = settledRounds(decided, next).map((row) => reviewRoundKey(this.run.windowResetAfter, row.phase, row.round))
      } catch (error) { console.warn('[devpanel] review rounds baseline not read', { runId: this.runId, error: error.message }) }
      this.run.reviewRounds = []
      this.run.reviewRoundsBaseline = baseline
    }
    return this
  }

  /*
   * One queue for everything this engine writes to the run directory. With a
   * single turn in flight writes never overlapped; with concurrent review turns
   * two run.json renames could land out of order (a stale snapshot last), and a
   * journal read could meet another turn's half-appended event line and take it
   * for damage. Callbacks queued here only touch the store — never the queue —
   * so it cannot deadlock.
   */
  serialWrite (fn) {
    const next = (this.writeQueue ?? Promise.resolve()).then(fn)
    this.writeQueue = next.catch(() => {})
    return next
  }

  saveRun () { return this.serialWrite(() => store.writeRun(this.issuePath, this.runId, this.run)) }

  appendEvent (event) { return this.serialWrite(() => store.appendEvent(this.issuePath, this.runId, event, { clock: this.clock, emit: this.emit })) }

  async persist (event = null) {
    await this.serialWrite(async () => {
      await this.checkJournal()
      await store.writeRun(this.issuePath, this.runId, this.run)
      if (event) await store.appendEvent(this.issuePath, this.runId, event, { clock: this.clock, emit: this.emit })
    })
  }

  assertJournal () { return this.serialWrite(() => this.checkJournal()) }

  async checkJournal () {
    try { await store.requireCompleteEvents(this.issuePath, this.runId) } catch (error) {
      if (error.journal) {
        const { events, ...journal } = error.journal
        this.run.journal = journal
        // Dated by the persisted finding when there is one, so a loaded engine names the same occurrence as a read.
        enterRecovery(this.run, { status: this.run.status, reason: journal.message }, journal.finding?.detectedAt ?? this.clock.iso())
      }
      throw error
    }

  }

  cancel (reason = 'requested') {
    this.abortReason = reason
    this.controller.abort()
  }

  /** What the wall-clock budget has used so far (wall-clock.mjs). */
  wallClockElapsed () {
    const since = [this.checkRunningSince, ...[...this.openDriveWaits.values()].map((w) => w.from)].filter((t) => t != null)
    return wallClockElapsedMs(this.run, this.clock.now(), { liveCheckSince: since.length ? Math.min(...since) : null })
  }

  /** A drive is not on the record until it ends; the wall clock reads it from here. */
  async whileChecking (drive) {
    const outer = this.checkRunningSince ?? null
    this.checkRunningSince = outer ?? this.clock.now()
    try { return await drive() } finally { this.checkRunningSince = outer }
  }

  /** Drive turns until a terminal state, cancellation, or the budget runs out. */
  /** Statuses from which a run must never resume of its own accord. */
  static TERMINAL = ['cancelled', 'completed', 'failed']

  refusalReason () {
    if (this.run.integrity?.status === 'quarantined' || this.run.integrity?.status === 'abandoned') return 'source integrity requires recovery'
    if (this.run.status === 'stopping') return 'run is stopping'
    if (Engine.TERMINAL.includes(this.run.status)) return `run is ${this.run.status}`
    if (this.run.status === 'blocked') return `run is blocked: ${this.run.blockedReason}`
    if (this.run.status === 'paused') return 'run is paused for an operator decision'
    if (Object.values(this.run.participants).some((p) => p.state === 'recovery-required')) {
      return 'a participant is recovery-required'
    }
    if (this.controller.signal.aborted) return 'run was cancelled'
    return null
  }
}

installParts(Engine, EngineIntegrity, EngineTurnSupport, EngineCycleWaits, EngineRecovery, EngineFence, EngineCheckTiming, EngineCheckCandidate, EngineStageInstance, EngineRevisionModules, EngineStoredDrive, EngineRunTurn, EngineTurnPrompt, EngineTurnBriefs, EngineTurnLaunch, EngineControl, EngineOperatorActions, EngineConsult, EngineFailures, EngineReviews, EngineCoordinatorEffects, EngineDrive, EngineDriveGuards, EngineDriveTurn, EngineDriveRelease, EngineFinalize, EngineReturns, EngineClosure, EngineClosureEvidence, EngineClosureRecord, EngineClosureDelivery)
