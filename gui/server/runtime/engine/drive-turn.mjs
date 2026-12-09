// Engine part: the steps of drive (drive.mjs) from the plan of the next turn to the checks after it, and how a
// drive leaves its loop. A loop step returns 'break' or 'continue' for drive to act on, or nothing to go on.
import { holdGatesTurn, openOwnerHolds } from '../owner-holds.mjs'
import { plan } from './replay.mjs'
import { concurrentReview, isFull } from './check-schedule.mjs'

export class EngineDriveTurn {
  /**
   * The next turn, and what it is when it is not one: `{ next }` to go on with it, else `{ to }`.
   * One step, so nothing awaits between the plan and the reads of `checksInFlight` that judge it.
   */
  async planNextTurn () {
    // Requests first: a window decision on the same handoff would otherwise
    // block the run, or move windowResetAfter past the step that asked, and
    // the ask would be lost without ever being made.
    if (!await this.applyOperatorRequests()) return { to: 'break' }
    if (this.snapshot.tactic && !await this.applyCoordinatorEffects()) return { to: 'break' }
    await this.recordOwnerHolds()
    const next = plan(this.snapshot, this.activeSteps(), this.outputs, this.planEvidence())

    // An acceptance buys one confirmation of this revision. A replay that wants any
    // other turn (a re-review awaiting the drive, say) refuses it: no author round, no
    // new revision, and the run stands where it stopped.
    if (next.kind === 'turn' && this.run.checkAcceptanceRequest && next.step.output !== 'closureConfirmation' && !next.recheckDrive) {
      const previous = this.refuseAcceptanceRequest(`replay needs a ${next.step.id} turn before the coordinator can confirm`)
      this.run.status = 'blocked'
      this.run.blockedReason = previous
      this.run.outcome = 'unresolved'
      this.run.endedAt = this.clock.iso()
      await this.persist({ type: 'check-acceptance-refused', stepId: next.step.id })
      return { to: 'break' }
    }

    if (next.kind !== 'turn' && this.checksInFlight) {
      await this.settleChecks()
      return { to: 'continue' }
    }
    // A kept smoke instance waits only for the full drive of its round: anything
    // but that drive or another review of the round means nothing will continue it.
    if (this.run.keptInstance && !this.checksInFlight && next.kind !== 'checks' && !concurrentReview(next)) await this.discardKeptInstance('no-full-drive-follows')
    if (next.kind === 'terminal') {
      if (await this.finish(await this.confirmedEnding(next)) === 'returned') return { to: 'continue' }
      return { to: 'break' }
    }
    if (next.kind === 'pause') {
      await this.pauseFor(next)
      return { to: 'break' }
    }
    if (next.kind === 'diagnostic') {
      await this.runDiagnosticDrive(next)
      return { to: 'continue' }
    }
    if (next.kind === 'checks') {
      await this.maybeRunChecks()
      // Checks that cannot run here (in place, quarantined, no target) leave
      // no result; `not-run` lets the round be decided, and closure judges it.
      // Under modules timing approved the round asked for its own recording (`recordedBy`): only a record of
      // that recording answers it, and the not-run names the recording, so the round that asked reads it.
      const ofAsked = next.recordedBy != null ? (c) => c.step != null && c.step >= next.from && c.step <= next.recordedBy : () => true
      if (!this.checkEvidence().some((c) => c.revision === next.revision && isFull(c) && ofAsked(c))) {
        this.run.checkHistory ??= []
        this.run.checkHistory.push({ revision: next.revision, result: 'not-run', at: this.clock.iso(), step: next.recordedBy ?? null })
        await this.persist({ type: 'checks', revision: next.revision, result: 'not-run', commands: 0 })
      }
      return { to: 'continue' }
    }
    return { next }
  }

  /** A hold a seat left to the owner, before the turn it gates. */
  async ownerHoldGate (next) {
    // A seat left this to the owner: no brief, implementation or confirmation goes
    // past it, and nothing the coordinator wrote is read here. Holds stated in plan
    // review were settled at the top of the loop.
    const hold = holdGatesTurn(this.snapshot, next) ? openOwnerHolds(this.run.steps, this.outputs)[0] : null
    if (hold) {
      if (await this.pauseForOwnerHold(hold, next) === 'answered') return 'continue'
      return 'break'
    }
  }

  /** The adopted triage handoff, and the checks a turn waits for or starts beside it. */
  async checksBeforeTurn (next) {
    // Checks run beside review turns only. Anything else — a coordinator's
    // brief or confirmation, closure — decides with their result in hand, so
    // it waits for them and plans again (a failed check changes the round).
    if (await this.adoptTriageHandoff(next)) return 'continue'
    // A targeted result is what its audit is there to read, so that audit waits for it.
    if (this.checksInFlight && !(this.concurrentChecks() && concurrentReview(next) && !this.reviewNeedsTargetedResult())) {
      await this.settleChecks()
      return 'continue'
    }
    const early = this.earlyChecks(next.phase)
    if (concurrentReview(next) && early && (this.concurrentChecks() || early.tier === 'targeted')) this.startChecks(early.tier)   // e.g. lost to a restart
    if (this.checksInFlight && (this.reviewNeedsTargetedResult() || !this.concurrentChecks() && this.checksTier === 'targeted')) {
      await this.settleChecks()
      if (this.controller.signal.aborted) return 'continue'
    }
  }

  /** The turn, or the batch of concurrent review turns. */
  async takeTurn (next) {
    const batch = this.reviewBatch(next)
    const outcome = batch.length === 1 ? await this.runTurn(next) : await this.runConcurrently(batch)
    if (this.checksInFlight && concurrentReview(next)) await this.settleChecks()
    if (outcome.cancelled || outcome.blocked) return 'break'
    // A turn the freeze withheld: the boundary at the top of the loop pauses the run.
    if (outcome.withheld) { await this.persist(); return 'continue' }
    if (outcome.retried) return 'continue'
  }

  /** The turn's review outcomes, and the checks of the revision it recorded. The last step of an iteration. */
  async checksAfterTurn (next) {
    this.applyReviewOutcomes()
    await this.persist()
    // Checks run right after a candidate exists, so the next turn's
    // `checks.latest` names a result for the revision it is reviewing.
    // Not while the author is asking for a diagnostic drive: this revision is not its answer yet.
    const asking = this.outputs[this.run.steps.at(-1)?.number]?.output?.diagnosticDrive
    // Read again: the revision this turn recorded did not exist when `early` was.
    const recorded = next.step.recordsRevision && !asking ? this.earlyChecks(next.phase) : null
    if (recorded) {
      // The revision's modules first: no check or subscriber drive runs on modules another run holds.
      if (!await this.holdRevisionModules()) return 'continue'
      if (this.concurrentChecks()) this.startChecks(recorded.tier)
      else await this.maybeRunChecks({ tier: recorded.tier })
    }
  }

  /** A drive that threw: what it started is settled before drive rethrows the error. */
  async abandonDrive (error) {
    // Background checks belong to this drive: never left running past it.
    await this.settleChecks().catch(() => {})
    if (!error.injected) await this.recordReviewRounds()
    // A batch cut at the deadline ends as the cut turn would have; a crash leaves it live for recovery.
    if (!error.injected && this.deadlineCuts?.length && this.run.status === 'running') await this.blockAtDeadline(this.deadlineCuts).catch(() => {})
    this.deadlineCuts = null
    // A failed runtime cannot leave an unaccepted release looking complete.
    // Injected crash tests model process death: recovery must remain explicit.
    if (!error.injected) {
      await this.discardKeptInstance('run-ended').catch(() => {})
      try { await this.recoverUnacceptedRelease(error.message) }
      catch (recoveryError) {
        error.recoveryError = recoveryError.message
        error.message += `; release recovery also failed: ${recoveryError.message}`
      }
    }
  }

  /** A drive that left its loop: checks settled, the ending recorded, what is left released. */
  async closeDrive ({ explicitMax }) {
    await this.settleChecks()
    // A round the drive's last turn decided, however the loop ended (its turn limit included).
    await this.recordReviewRounds()
    await this.settleEnding({ explicitMax })
    // However the drive ended: a pause has no time limit, and nothing here waits on staging.
    await this.discardKeptInstance('run-ended')
    if (['blocked','failed','cancelled'].includes(this.run.status) || (this.run.status === 'completed' && this.run.outcome !== 'resolved')) await this.recoverUnacceptedRelease(`Run ended ${this.run.status}/${this.run.outcome}`)
  }
}
