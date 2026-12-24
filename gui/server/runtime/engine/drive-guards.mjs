// Engine part: the steps of drive (drive.mjs) that open a drive and the guards at the top of its loop.
// A loop step returns 'break' or 'continue' for drive to act on, or nothing to go on.
import { gatingResult } from '../baseline-failures.mjs'
import { openPlanReviewHold } from '../owner-holds.mjs'
import { plan } from './replay.mjs'

export class EngineDriveGuards {
  /** The drive's opening: false when the drive returns the run at once. */
  async beginDrive () {
    await this.assertJournal()
    // A persisted cancellation must survive a restart. Resetting status here is
    // how a cancelled run silently came back to life and invoked an agent.
    const refusal = this.refusalReason()
    if (refusal) {
      await this.appendEvent({ type: 'drive-refused', reason: refusal })
      return false
    }

    // A drive still `running` here lost its owner: it proves nothing and is not run again.
    for (const d of this.run.diagnosticDrives ?? []) {
      if (d.status === 'running') Object.assign(d, { status: 'interrupted', result: 'unavailable', error: 'the panel stopped during this drive; its result was lost, and a remote directory or service may remain until its lifetime limit' })
    }
    this.run.status = 'running'
    // A wait the last process recorded ended with it (cycle-waits.mjs).
    delete this.run.contentWait
    await this.persist({ type: 'running' })
    await this.dropStoredResults()
    // What the run owes (a pause, or an ended run's continuation: module-locks.mjs) is taken before anything
    // else, the refresh of checks included: a refresh stopped while it waits keeps its request.
    if (!await this.holdRevisionModules()) {
      await this.settleAbort()
      return false
    }
    return true
  }

  /** A requested refresh of checks, and fresh evidence for a restored candidate: false when the drive returns the run. */
  async checksBeforeLoop () {
    if (this.run.checkRefresh?.pending) {
      const before = this.run.checkHistory?.length ?? 0
      await this.maybeRunChecks({ force: true, target: this.run.checkRefresh.target })
      // Stopped before a drive answered, such as in a wait for modules that the new hook reading added: the request stays.
      if (this.controller.signal.aborted && (this.run.checkHistory?.length ?? 0) === before) { await this.settleAbort(); return false }
      this.run.checkRefresh.pending = false
      this.run.checkRefresh.completedAt = this.clock.iso()
      const latest = this.run.checkResults.at(-1)
      if (latest?.revision !== this.run.checkRefresh.revision || gatingResult(latest, this.run) !== 'passed') {
        // The refreshed result may decide a round left open (now vetoed): recorded and admitted while the run is live.
        await this.recordReviewRounds()
        this.run.status = 'blocked'; this.run.blockedReason = 'refreshed-checks-failed'; this.run.endedAt = this.clock.iso()
        await this.persist({ type: 'checks-refresh-failed' }); return false
      }
      await this.persist({ type: 'checks-refresh-completed', revision: latest.revision })
    }
    // A restored candidate needs fresh check evidence before its next review.
    // Partial author work that no longer matches a revision is skipped here.
    if (this.run.integrity?.dispositions?.length) await this.maybeRunChecks()
    return true
  }

  /** A cancel, an unproved cleanup, a pause or freeze, modules another run holds, a hold stated in plan review. */
  async boundaryGuards () {
    if (this.controller.signal.aborted) {
      // Aborted between turns: nothing is in flight, so termination is already
      // true and the run settles without waiting for a process to die.
      await this.settleAbort()
      return 'break'
    }

    // Escaped descendants not proved gone: no turn, check or delivery starts.
    if (this.cleanupHold()) { await this.blockForCleanup(); return 'break' }
    if (await this.pauseAtBoundary()) return 'break'
    // A revision whose modules another live run holds: nothing goes on until they are this run's.
    if (!await this.holdRevisionModules()) return 'continue'
    // A hold a seat stated in plan review goes to the consult panel before anything
    // else: the loop's next turn, an end of rounds or a budget block (owner-holds.mjs).
    if (openPlanReviewHold(this.snapshot, this.run.steps, this.outputs)) {
      if (await this.settlePlanReviewHolds() !== 'answered') return 'break'
      return 'continue'
    }
  }

  /** A finished triage: its result is published and the run finishes. */
  async triageFinished () {
    // A finished triage needs no further paid turn, even if the last answer
    // used the remaining turn/token allowance. Publish and finish its result.
    if (this.snapshot.completion.requires.includes('reportDispositionRecorded')) {
      if (!await this.applyOperatorRequests()) return 'break'
      if (!await this.applyCoordinatorEffects()) return 'break'
      const completed = plan(this.snapshot, this.activeSteps(), this.outputs, this.planEvidence())
      if (completed.kind === 'terminal') {
        await this.finish(completed)
        return 'break'
      }
    }
  }

  /** A spent budget: closure without turns when the latest candidate is confirmed, else the budget block. */
  async budgetGuards () {
    const exceeded = this.budgetExceeded()
    // The budget ran out with the latest candidate approved and confirmed: closure needs
    // no turn, so it runs, with no author round after it (no return, no automatic reconcile).
    if (exceeded && this.snapshot.tactic && !this.checksInFlight && this.confirmedLatest()) {
      if (!await this.applyOperatorRequests()) return 'break'
      if (!await this.applyCoordinatorEffects()) return 'break'
      await this.recordOwnerHolds()
      // Stop wins, as in the budget block below after the same write.
      if (this.controller.signal.aborted) { await this.settleAbort(); return 'break' }
      const ending = plan(this.snapshot, this.activeSteps(), this.outputs, this.planEvidence())
      if (ending.kind === 'terminal' && ['complete', 'rounds-exhausted'].includes(ending.reason)) {
        if (this.run.keptInstance) await this.discardKeptInstance('no-full-drive-follows')
        this.closingWithoutTurns = true
        try { await this.finish(await this.confirmedEnding(ending)) } finally { this.closingWithoutTurns = false }
        return 'break'
      }
    }
    if (exceeded) {
      // The hold record as it stands now: a hold answered just before (top of the loop, or the owner) reads answered.
      await this.recordOwnerHolds()
      // A Stop signalled meanwhile (that write included) settles as a cancellation, not as the block.
      if (this.controller.signal.aborted) { await this.settleAbort(); return 'break' }
      this.run.status = 'blocked'
      this.run.blockedReason = 'budget-exhausted'
      this.run.endedAt = this.clock.iso()
      this.run.outcome = 'unresolved'
      await this.persist({ type: 'budget-exhausted', budget: exceeded })
      return 'break'
    }
  }
}
