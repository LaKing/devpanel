// Engine part: the main loop that drives a run turn by turn, and how a run ends. The loop's steps are in
// drive-guards.mjs (the drive's opening and the guards at the top of the loop), drive-turn.mjs (the next turn,
// its checks, and how a drive leaves its loop) and drive-release.mjs (the releases before an operator's turn).
import { recoverRelease } from '../release.mjs'
import { openPlanReviewHold } from '../owner-holds.mjs'
import { effectiveAgentSteps, activeStepsOf, agentSteps } from './steps.mjs'

export class EngineDrive {
  async drive ({ maxTurns } = {}) {
    const explicitMax = maxTurns !== undefined
    const turnLimit = maxTurns ?? 200
    // The journal, a persisted refusal, then running and what the run owes (drive-guards.mjs).
    if (!await this.beginDrive()) return this.run
    // A requested refresh of checks, and fresh evidence for a restored candidate.
    if (!await this.checksBeforeLoop()) return this.run

    try {
    for (let i = 0; i < turnLimit; i++) {
      // Rounds the last turn or check decided, before anything can stop the run (a cancel, a budget, a pause, a hold).
      await this.recordReviewRounds()
      // A cancel, an unproved cleanup, a pause, modules held elsewhere, a hold stated in plan review: in that order.
      let to = await this.boundaryGuards()
      if (to === 'break') break
      if (to === 'continue') continue
      // A finished triage, then a spent budget: neither needs another paid turn.
      if (await this.triageFinished() === 'break') break
      if (await this.budgetGuards() === 'break') break
      // Operator requests, coordinator effects and holds, then the plan; what is not a turn ends here (drive-turn.mjs).
      const planned = await this.planNextTurn()
      if (planned.to === 'break') break
      if (planned.to === 'continue') continue
      const { next } = planned
      // A hold left to the owner gates the turn before any release or check is started for it.
      to = await this.ownerHoldGate(next)
      if (to === 'break') break
      if (to === 'continue') continue
      // Releases before a release operator's turn, and recovery before a release's confirmation (drive-release.mjs).
      if (await this.driveReleaseOperator(next) === 'break') break
      if (await this.driveProductionRelease(next) === 'break') break
      await this.recoverBeforeConfirm(next)
      // The checks the turn waits for or starts beside it, the turn, then the checks of what it recorded.
      to = await this.checksBeforeTurn(next)
      if (to === 'continue') continue
      to = await this.takeTurn(next)
      if (to === 'break') break
      if (to === 'continue') continue
      await this.checksAfterTurn(next)
    }
    } catch (error) {
      await this.abandonDrive(error)
      throw error
    }
    await this.closeDrive({ explicitMax })
    return this.run
  }

  /**
   * The release this run may still undo: the production half of a two-stage run
   * when it completed, else the run's (staging or production) release, unless it
   * is a staging release that already passed its gate into production.
   */
  async recoverUnacceptedRelease (reason) {
    if (this.run.productionRelease?.status === 'completed') {
      this.run.productionRelease=await recoverRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),snapshot:this.snapshot,reason,stage:'production'})
      await this.persist({type:'release-recovery',stage:'production',status:this.run.productionRelease.status})
      return
    }
    if (this.run.release?.status !== 'completed' || this.run.release.gate?.passed) return
    this.run.release=await recoverRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),snapshot:this.snapshot,reason})
    await this.persist({type:'release-recovery',status:this.run.release.status})
  }

  /** Release assessments of this run: of its staging release, of its production half, or all. */
  releaseAssessments (which) {
    return effectiveAgentSteps(this.activeSteps()).filter((s) => ['releaseAssessment','investigationResult'].includes(this.outputs[s.number]?.contract) &&
      (which === 'all' || (which === 'production') === String(s.stepId).startsWith('investigate-production-')))
  }

  activeSteps () {
    return activeStepsOf(this.run)
  }

  /** A batch whose seats the wall-clock deadline cut: blocked as each cut turn would have blocked it. */
  async blockAtDeadline (cuts) {
    this.run.status = 'blocked'
    this.run.blockedReason = 'budget-exhausted'
    this.run.outcome = 'unresolved'
    this.run.endedAt = this.clock.iso()
    await this.persist({ type: 'budget-exhausted', budget: 'wallClockMinutes', ...cuts[0], cuts })
  }

  /**
   * Where every drive that leaves its loop running ends: at the turn cap, or after a
   * batch cut at the wall-clock deadline. An operator Stop comes first, then a turn's
   * unproved cleanup, then a pending pause or freeze (the hold is then asked at the next
   * drive, before any turn); otherwise
   * a hold stated in plan review is put to the panel before the run is blocked.
   */
  async settleEnding ({ explicitMax }) {
    const cuts = this.deadlineCuts ?? []
    this.deadlineCuts = null
    const stopRequested = () => this.controller.signal.aborted && this.abortReason !== 'deadline'
    if (this.run.status === 'running' && !stopRequested() && openPlanReviewHold(this.snapshot, this.run.steps, this.outputs)) {
      await this.recordOwnerHolds()
      // A Stop signalled meanwhile (that write included) wins over every early ending below, and over the consult.
      if (stopRequested()) { await this.settleAbort(); return }
      // A turn's unproved cleanup, then a pending operator pause or full-verification freeze, as at the top of the
      // loop: the next drive's gate asks. A Stop that arrives while either is written still settles as cancelled.
      await this.dropStaleFreeze()
      if (this.cleanupHold() || this.run.pauseRequested || this.run.freezeRequested) {
        if (this.cleanupHold()) await this.blockForCleanup()
        else await this.pauseAtBoundary()
        if (stopRequested()) await this.settleAbort()
        return
      }
      // The deadline's abort was for the turns it cut; a Stop since then keeps the controller aborted.
      if (cuts.length && this.abortReason === 'deadline') this.controller = new AbortController()
      await this.settlePlanReviewHolds()
    }
    // An operator Stop wins over every other ending, a resolved last consult included.
    if (['running', 'stopping'].includes(this.run.status) && stopRequested()) { await this.recordOwnerHolds(); await this.settleAbort(); return }
    if (this.run.status !== 'running') return
    if (cuts.length) { await this.blockAtDeadline(cuts); return }
    if (!explicitMax) {
      this.run.status = 'blocked'
      this.run.blockedReason = 'max-turns-reached'
      this.run.endedAt = this.clock.iso()
      await this.persist({ type: 'blocked', reason: 'max-turns-reached' })
    }
  }

  /** Which budget, if any, is spent. Steps are not the only way a run runs away. */
  budgetExceeded () {
    const limits = this.run.budgets.limits ?? {}
    const used = this.run.budgets.used ?? {}
    if (limits.maxSteps && agentSteps(this.run.steps).length >= limits.maxSteps) return 'maxSteps'
    if (limits.maxTokens && (used.tokens ?? 0) >= limits.maxTokens) return 'maxTokens'
    // Known cost only. Steps whose provider reports no price are counted in
    // used.costUnknownSteps and cannot be capped; the closure report says so.
    // maxCostUsd is reporting metadata, not evidence of provider quota exhaustion.
    if (limits.wallClockMinutes) {
      if (this.wallClockElapsed() >= limits.wallClockMinutes * 60_000) return 'wallClockMinutes'
    }
    return null
  }

  async finish (result) {
    // What the last ending said about the extra round; an earlier ending's goes with it.
    if (result.repeated) this.run.repeatedChecks = result.repeated
    else delete this.run.repeatedChecks
    if (result.extensionDenied) this.run.extensionDenied = result.extensionDenied
    else delete this.run.extensionDenied
    if (result.driveNotRun) this.run.driveNotRun = result.driveNotRun
    else delete this.run.driveNotRun
    // The loop or the confirmation ended some other way: no valid confirmation, no acceptance.
    if (result.reason !== 'complete' && this.run.checkAcceptanceRequest) this.refuseAcceptanceRequest(`the run ended (${result.reason}) with no valid confirmation of this revision`)
    if (result.reason === 'complete') {
      // Approvals the engine accepted and older code left off the record count again.
      this.recoverApprovals()
      // An automatic return reopened the review loop: the run goes on. With the budget
      // spent no author round can follow, so nothing returns.
      const options = this.closingWithoutTurns ? { mayReturn: false, mayReturnDelivery: false } : { mayReturn: true }
      if (await this.evaluateClosure(options) === 'returned') return 'returned'
    } else if (result.reason === 'abort') {
      // A designed early exit — triage judged the playbook a poor fit.
      this.run.status = 'completed'
      this.run.outcome = 'unresolved'
    } else if (result.reason === 'ask-owner') {
      // Triage judged that one run cannot finish this on its own. Nothing was
      // started; the owner's answer starts a fresh run (server/owner-input.mjs).
      this.run.status = 'completed'
      this.run.outcome = 'unresolved'
      this.run.ownerInput = { ...result.ownerInput, at: this.clock.iso(), answer: null }
    } else {
      this.run.status = 'blocked'
      this.run.blockedReason = result.reason === 'protocol-blocked' ? 'protocol-repair-exhausted' : result.reason
      this.run.outcome = 'unresolved'
    }
    this.run.endedAt = this.clock.iso()
    await this.persist({ type: 'finished', reason: result.reason, outcome: this.run.outcome })
  }
}
