// Engine part: the main loop that drives a run turn by turn, and how a run ends.
import { executeRelease, recoverRelease } from '../release.mjs'
import { fullVerificationDrive } from '../full-verification-drive.mjs'
import { issuesRoot } from '../../project-path.mjs'
import path from 'node:path'
import * as store from '../store.mjs'
import { gatingResult } from '../baseline-failures.mjs'
import { holdGatesTurn, openOwnerHolds, openPlanReviewHold } from '../owner-holds.mjs'
import { plan } from './replay.mjs'
import { concurrentReview, isFull } from './check-schedule.mjs'
import { releaseAssessmentAccepted } from './plan-artifacts.mjs'
import { uuid } from './basics.mjs'
import { effectiveAgentSteps, activeStepsOf, agentSteps } from './steps.mjs'

export class EngineDrive {
  async drive ({ maxTurns } = {}) {
    const explicitMax = maxTurns !== undefined
    const turnLimit = maxTurns ?? 200
    await this.assertJournal()
    // A persisted cancellation must survive a restart. Resetting status here is
    // how a cancelled run silently came back to life and invoked an agent.
    const refusal = this.refusalReason()
    if (refusal) {
      await this.appendEvent({ type: 'drive-refused', reason: refusal })
      return this.run
    }

    // A drive still `running` here lost its owner: it proves nothing and is not run again.
    for (const d of this.run.diagnosticDrives ?? []) {
      if (d.status === 'running') Object.assign(d, { status: 'interrupted', result: 'unavailable', error: 'the panel stopped during this drive; its result was lost, and a remote directory or service may remain until its lifetime limit' })
    }
    this.run.status = 'running'
    await this.persist({ type: 'running' })
    // What the run owes (a pause, or an ended run's continuation: module-locks.mjs) is taken before anything
    // else, the refresh of checks included: a refresh stopped while it waits keeps its request.
    if (!await this.holdRevisionModules()) {
      await this.settleAbort()
      return this.run
    }
    if (this.run.checkRefresh?.pending) {
      await this.maybeRunChecks({ force: true, target: this.run.checkRefresh.target })
      this.run.checkRefresh.pending = false
      this.run.checkRefresh.completedAt = this.clock.iso()
      const latest = this.run.checkResults.at(-1)
      if (latest?.revision !== this.run.checkRefresh.revision || gatingResult(latest, this.run) !== 'passed') {
        // The refreshed result may decide a round left open (now vetoed): recorded and admitted while the run is live.
        await this.recordReviewRounds()
        this.run.status = 'blocked'; this.run.blockedReason = 'refreshed-checks-failed'; this.run.endedAt = this.clock.iso()
        await this.persist({ type: 'checks-refresh-failed' }); return this.run
      }
      await this.persist({ type: 'checks-refresh-completed', revision: latest.revision })
    }
    // A restored candidate needs fresh check evidence before its next review.
    // Partial author work that no longer matches a revision is skipped here.
    if (this.run.integrity?.dispositions?.length) await this.maybeRunChecks()

    try {
    for (let i = 0; i < turnLimit; i++) {
      // Rounds the last turn or check decided, before anything can stop the run (a cancel, a budget, a pause, a hold).
      await this.recordReviewRounds()
      if (this.controller.signal.aborted) {
        // Aborted between turns: nothing is in flight, so termination is already
        // true and the run settles without waiting for a process to die.
        await this.settleAbort()
        break
      }

      // Escaped descendants not proved gone: no turn, check or delivery starts.
      if (this.cleanupHold()) { await this.blockForCleanup(); break }
      if (await this.pauseAtBoundary()) break
      // A revision whose modules another live run holds: nothing goes on until they are this run's.
      if (!await this.holdRevisionModules()) continue
      // A hold a seat stated in plan review goes to the consult panel before anything
      // else: the loop's next turn, an end of rounds or a budget block (owner-holds.mjs).
      if (openPlanReviewHold(this.snapshot, this.run.steps, this.outputs)) {
        if (await this.settlePlanReviewHolds() !== 'answered') break
        continue
      }

      // A finished triage needs no further paid turn, even if the last answer
      // used the remaining turn/token allowance. Publish and finish its result.
      if (this.snapshot.completion.requires.includes('reportDispositionRecorded')) {
        if (!await this.applyOperatorRequests()) break
        if (!await this.applyCoordinatorEffects()) break
        const completed = plan(this.snapshot, this.activeSteps(), this.outputs, this.planEvidence())
        if (completed.kind === 'terminal') {
          await this.finish(completed)
          break
        }
      }
      const exceeded = this.budgetExceeded()
      // The budget ran out with the latest candidate approved and confirmed: closure needs
      // no turn, so it runs, with no author round after it (no return, no automatic reconcile).
      if (exceeded && this.snapshot.tactic && !this.checksInFlight && this.confirmedLatest()) {
        if (!await this.applyOperatorRequests()) break
        if (!await this.applyCoordinatorEffects()) break
        await this.recordOwnerHolds()
        // Stop wins, as in the budget block below after the same write.
        if (this.controller.signal.aborted) { await this.settleAbort(); break }
        const ending = plan(this.snapshot, this.activeSteps(), this.outputs, this.planEvidence())
        if (ending.kind === 'terminal' && ['complete', 'rounds-exhausted'].includes(ending.reason)) {
          if (this.run.keptInstance) await this.discardKeptInstance('no-full-drive-follows')
          this.closingWithoutTurns = true
          try { await this.finish(await this.confirmedEnding(ending)) } finally { this.closingWithoutTurns = false }
          break
        }
      }
      if (exceeded) {
        // The hold record as it stands now: a hold answered just before (top of the loop, or the owner) reads answered.
        await this.recordOwnerHolds()
        // A Stop signalled meanwhile (that write included) settles as a cancellation, not as the block.
        if (this.controller.signal.aborted) { await this.settleAbort(); break }
        this.run.status = 'blocked'
        this.run.blockedReason = 'budget-exhausted'
        this.run.endedAt = this.clock.iso()
        this.run.outcome = 'unresolved'
        await this.persist({ type: 'budget-exhausted', budget: exceeded })
        break
      }

      // Requests first: a window decision on the same handoff would otherwise
      // block the run, or move windowResetAfter past the step that asked, and
      // the ask would be lost without ever being made.
      if (!await this.applyOperatorRequests()) break
      if (this.snapshot.tactic && !await this.applyCoordinatorEffects()) break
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
        break
      }

      if (next.kind !== 'turn' && this.checksInFlight) {
        await this.settleChecks()
        continue
      }
      // A kept smoke instance waits only for the full drive of its round: anything
      // but that drive or another review of the round means nothing will continue it.
      if (this.run.keptInstance && !this.checksInFlight && next.kind !== 'checks' && !concurrentReview(next)) await this.discardKeptInstance('no-full-drive-follows')
      if (next.kind === 'terminal') {
        if (await this.finish(await this.confirmedEnding(next)) === 'returned') continue
        break
      }
      if (next.kind === 'pause') {
        await this.pauseFor(next)
        break
      }
      if (next.kind === 'diagnostic') {
        await this.runDiagnosticDrive(next)
        continue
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
        continue
      }

      // A seat left this to the owner: no brief, implementation or confirmation goes
      // past it, and nothing the coordinator wrote is read here. Holds stated in plan
      // review were settled at the top of the loop.
      const hold = holdGatesTurn(this.snapshot, next) ? openOwnerHolds(this.run.steps, this.outputs)[0] : null
      if (hold) {
        if (await this.pauseForOwnerHold(hold, next) === 'answered') continue
        break
      }

      if (this.snapshot.tactic && ['staging','deployment'].includes(this.snapshot.tactic) && next.step.id === 'investigate-release-operator') {
        const preparation=this.activeSteps().filter(s=>s.stepId==='investigate-release-plan').at(-1)
        const prepared=preparation && this.outputs[preparation.number]
        if(!releaseAssessmentAccepted(prepared)) {
          this.run.status='blocked';this.run.blockedReason='release-preparation-unresolved';this.run.outcome='unresolved';await this.persist();break
        }
        // No release mutation starts once the full verification closed admission.
        if (await this.pauseAtBoundary()) break
        this.run.release = await executeRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),workspace:this.run.workspace,snapshot:this.snapshot,signal:this.controller.signal,coverage:this.releaseCoverage?args=>this.releaseCoverage({...args,snapshotAt:this.run.startedAt}):null,onUpdate:async state=>{this.run.release=structuredClone(state);await this.persist({type:'release-command',command:state.commands.at(-1)?.id,status:state.commands.at(-1)?.status})},verifySource:async()=>{
          if(!await this.beginIntegrity('release-operator',{invocationId:`release-${uuid()}`}))throw new Error('release source integrity changed')
        }})
        await this.persist({type:'release-operation',status:this.run.release.status})
        if (this.run.release.status !== 'completed') {
          this.run.status='blocked';this.run.blockedReason=`release-${this.run.release.status}`;this.run.outcome='unresolved';await this.persist();break
        }
        // A full verification run: the project's full tier on this snapshot, judged
        // against the previous green cycle, before anyone assesses the release. Once per run.
        if (this.snapshot.fullVerification && !this.run.fullVerification?.check) {
          const drive = this.fullVerificationDrive ?? fullVerificationDrive
          const check = await this.whileChecking(() => drive({ target: this.snapshot.fullVerification.target, workspace: this.run.workspace, runDir: store.runDir(this.issuePath, this.runId), runId: this.runId,
            project: this.run.issue.project, stage: this.snapshot.infrastructure?.staging?.id ?? null, verificationDir: this.verificationDir ?? path.join(issuesRoot(), '.verification'),
            clock: this.clock, signal: this.controller.signal, platform: this.platform, onDriveWait: (wait) => this.noteDriveWait(wait),
            // The cycle's own stage drive connects to the host the cycle pinned at its freeze (cycle-gates.mjs).
            resolved: this.cycleGate?.pinned?.(this.snapshot.fullVerification.target?.ssh?.hostRef) ?? null }))
          this.run.fullVerification = { ...(this.run.fullVerification ?? {}), check }
          await this.persist({ type: 'full-verification-check', result: check.result?.result ?? null, gating: check.gating, baseline: check.baseline })
          if (check.gating !== 'passed') {
            // The stage keeps what was released, for people to look at: no restore.
            this.run.status = 'blocked'; this.run.blockedReason = 'full-verification-checks-failed'; this.run.outcome = 'unresolved'; this.run.endedAt = this.clock.iso()
            await this.persist({ type: 'blocked', reason: 'full-verification-checks-failed' })
            break
          }
        }
      }
      // staging-then-production: production only after this run's staging release
      // completed and every staging assessment accepted it. Anything less recovers
      // staging and ends the run; production is never touched.
      // A replay after a crash reaches here again: the receipt on disk is returned
      // (an interrupted one as recovery-required), never a second production release.
      if (this.snapshot.tactic === 'deployment' && next.step.id === 'investigate-production-operator' && this.run.productionRelease?.status !== 'completed') {
        if (!this.run.release?.gate?.passed) {
          const assessments=this.releaseAssessments('staging')
          const passed=this.run.release?.status==='completed' && assessments.length>0 && assessments.every(s=>releaseAssessmentAccepted(this.outputs[s.number]))
          if (!passed) {
            await this.recoverUnacceptedRelease('Staging did not pass its release assessments; production was not touched')
            this.run.status='blocked';this.run.blockedReason='release-staging-not-passed';this.run.outcome='unresolved';await this.persist();break
          }
          this.run.release={...this.run.release,gate:{passed:true,at:this.clock.iso(),assessments:assessments.map(s=>s.number)}}
          await this.persist({type:'release-gate',passed:true})
        }
        this.run.productionRelease = await executeRelease({issuePath:this.issuePath,runId:this.runId,hostDir:this.hostDir(),workspace:this.run.workspace,snapshot:this.snapshot,signal:this.controller.signal,stage:'production',onUpdate:async state=>{this.run.productionRelease=structuredClone(state);await this.persist({type:'release-command',stage:'production',command:state.commands.at(-1)?.id,status:state.commands.at(-1)?.status})},verifySource:async()=>{
          if(!await this.beginIntegrity('release-operator',{invocationId:`release-${uuid()}`}))throw new Error('release source integrity changed')
        }})
        await this.persist({type:'release-operation',stage:'production',status:this.run.productionRelease.status})
        if (this.run.productionRelease.status !== 'completed') {
          this.run.status='blocked';this.run.blockedReason=`release-production-${this.run.productionRelease.status}`;this.run.outcome='unresolved';await this.persist();break
        }
      }
      if (next.step.id === 'confirm' && (this.run.productionRelease?.status === 'completed' || (this.run.release?.status === 'completed' && !this.run.release.gate?.passed))) {
        const concerns=this.releaseAssessments(this.run.productionRelease ? 'production' : 'all').filter(s=>!releaseAssessmentAccepted(this.outputs[s.number]))
        if (concerns.length) await this.recoverUnacceptedRelease('Release verifiers reported unresolved concerns')
      }
      // Checks run beside review turns only. Anything else — a coordinator's
      // brief or confirmation, closure — decides with their result in hand, so
      // it waits for them and plans again (a failed check changes the round).
      if (await this.adoptTriageHandoff(next)) continue
      // A targeted result is what its audit is there to read, so that audit waits for it.
      if (this.checksInFlight && !(this.concurrentChecks() && concurrentReview(next) && !this.reviewNeedsTargetedResult())) {
        await this.settleChecks()
        continue
      }
      const early = this.earlyChecks(next.phase)
      if (concurrentReview(next) && early && (this.concurrentChecks() || early.tier === 'targeted')) this.startChecks(early.tier)   // e.g. lost to a restart
      if (this.checksInFlight && (this.reviewNeedsTargetedResult() || !this.concurrentChecks() && this.checksTier === 'targeted')) {
        await this.settleChecks()
        if (this.controller.signal.aborted) continue
      }
      const batch = this.reviewBatch(next)
      const outcome = batch.length === 1 ? await this.runTurn(next) : await this.runConcurrently(batch)
      if (this.checksInFlight && concurrentReview(next)) await this.settleChecks()
      if (outcome.cancelled || outcome.blocked) break
      // A turn the freeze withheld: the boundary at the top of the loop pauses the run.
      if (outcome.withheld) { await this.persist(); continue }
      if (outcome.retried) continue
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
        if (!await this.holdRevisionModules()) continue
        if (this.concurrentChecks()) this.startChecks(recorded.tier)
        else await this.maybeRunChecks({ tier: recorded.tier })
      }
    }
    } catch (error) {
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
      throw error
    }
    await this.settleChecks()
    // A round the drive's last turn decided, however the loop ended (its turn limit included).
    await this.recordReviewRounds()
    await this.settleEnding({ explicitMax })
    // However the drive ended: a pause has no time limit, and nothing here waits on staging.
    await this.discardKeptInstance('run-ended')
    if (['blocked','failed','cancelled'].includes(this.run.status) || (this.run.status === 'completed' && this.run.outcome !== 'resolved')) await this.recoverUnacceptedRelease(`Run ended ${this.run.status}/${this.run.outcome}`)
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
