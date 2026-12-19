// Engine part: operator control of a live run: pause, freeze, limits and resume.
import { awaitsSetup, resumeUnavailable, SERVICE_SHUTDOWN } from '../run-control.mjs'
import path from 'node:path'
import { readBarrier, barrierRefusal } from '../cleanup-barrier.mjs'
import { captureIntegrity, readIntegrity } from '../integrity.mjs'
import * as store from '../store.mjs'
import { openPlanReviewHold } from '../owner-holds.mjs'
import { wallClockRefusal, wallClockStanding } from '../wall-clock.mjs'
import { uuid } from './basics.mjs'
import { resumeRequirement, resumeStrategy } from '../resume-strategy.mjs'
import { agentSteps } from './steps.mjs'

export class EngineControl {
  applyControlOverrides () {
    const overrides = this.run.controlOverrides ?? {}
    if (overrides.repairAttempts != null) this.snapshot.reviewPolicy.protocolRepair.maxAttempts = overrides.repairAttempts
    for (const phase of this.snapshot.phases) {
      if (phase.loop && overrides.rounds?.[phase.id] != null) phase.loop.maxRounds = overrides.rounds[phase.id]
    }
  }

  async requestPause () {
    if (!['running', 'pending'].includes(this.run.status)) throw Object.assign(new Error('Only an active run can be paused'), { status: 409 })
    if (!this.run.pauseRequested) {
      this.run.pauseRequested = { at: this.clock.iso() }
      await this.persist({ type: 'pause-requested' })
    }
  }

  /**
   * The full verification closed admission (supervisor freeze): no seat turn
   * of this run begins after this (the gate in runTurn) and it pauses at its next
   * boundary as `full-verification`. Its own field, so a pending operator pause
   * cannot hide it. The assignment is synchronous; the returned promise persists it.
   */
  requestFreeze (cycleId) {
    if (!['running', 'pending', 'preflighting'].includes(this.run.status) || this.run.freezeRequested) return null
    // A cycle that has thawed asks nothing any more (a late request of an interrupted installation).
    if (this.cycleGate && !this.cycleGate.isActive(cycleId)) return null
    this.run.freezeRequested = { cycleId, at: this.clock.iso() }
    return this.persist({ type: 'freeze-requested', cycleId })
  }

  /** Whether the freeze request this run holds is still the active cycle's (no gate: as before, it is). */
  freezeActive () {
    const request = this.run.freezeRequested
    if (!request) return false
    return this.cycleGate ? this.cycleGate.isActive(request.cycleId) : true
  }

  /** The thaw of `cycleId` takes back its request (supervisor thaw). */
  async clearFreeze (cycleId) {
    if (!this.run.freezeRequested || this.run.freezeRequested.cycleId !== cycleId) return false
    this.run.freezeRequested = null
    await this.persist({ type: 'freeze-request-cleared', cycleId })
    return true
  }

  /** A request whose cycle is no longer active is dropped, never applied (after a thaw, or read back after a restart). */
  async dropStaleFreeze () {
    const request = this.run.freezeRequested
    if (!request || this.freezeActive()) return false
    this.run.freezeRequested = null
    await this.persist({ type: 'freeze-request-dropped', cycleId: request.cycleId ?? null })
    return true
  }

  /** A turn prepared but not started because the freeze arrived: no step, nothing in flight. */
  async withholdTurn ({ role, step, invocationId, pending, p }) {
    this.unreachedAttempt(p, invocationId, pending)
    if (!await this.endIntegrity(role, pending, 'withheld', 'the full verification closed admission before the turn started')) {
      p.state = 'ready'
      p.pendingInvocation = null
      await this.persist({ type: 'turn-withheld', role, stepId: step.id, invocationId, reason: 'full-verification' })
      return { blocked: true }
    }
    p.state = 'ready'
    p.pendingInvocation = null
    await this.persist({ type: 'turn-withheld', role, stepId: step.id, invocationId, reason: 'full-verification', cycleId: this.run.freezeRequested?.cycleId ?? null })
    return { withheld: true }
  }

  async pauseAtBoundary () {
    await this.dropStaleFreeze()
    if (!this.run.pauseRequested && !this.run.freezeRequested) return false
    const freeze = this.run.freezeRequested
    const manual = Boolean(this.run.pauseRequested)
    this.run.pauseRequested = null
    this.run.freezeRequested = null
    if (freeze) {
      // An operator's pause pending beside the freeze is kept: the cycle does not resume this run.
      await this.pauseFor({ key: `full-verification:${uuid()}`, question: `Paused for the full verification (cycle ${freeze.cycleId}). ${manual ? 'An operator pause was also requested, so the cycle leaves it paused: resume it by hand.' : 'It resumes when the cycle ends.'}`, options: null, askedBy: null, decisionKind: 'full-verification', cycleId: freeze.cycleId, manualPending: manual })
      return true
    }
    await this.pauseFor({ key: `manual:${uuid()}`, question: 'Paused by the operator. Resume to continue from the next unfinished step.', options: null, askedBy: null, decisionKind: 'manual' })
    return true
  }

  /**
   * A service shutdown stopped this run while a pause was pending: the stop the
   * operator asked for is what it records, not a cancellation. Siblings of one
   * consensus round each end here; the first takes the request, the rest find the pause.
   */
  async pauseForShutdown (event) {
    if (this.abortReason !== SERVICE_SHUTDOWN) return false
    if (this.run.pauseRequested || this.run.freezeRequested) await this.pauseAtBoundary()
    else if (this.run.status !== 'paused') return false
    await this.persist({ type: 'stopped-for-pause', stoppedBy: SERVICE_SHUTDOWN, ...event })
    return true
  }

  /**
   * The budget limits a continued run (resume, Continue) gets: raised by the
   * operator, never lowered, and the time it stood still not counted. Refuses
   * when a limit is still exhausted after the raise, or when the wall clock left
   * is below the run's mean round, unless that was explicitly accepted.
   */
  /** The run's limits with an operator's raise applied: positive integers, never lower than they were. */
  raisedLimits (budgets = {}) {
    const limits = { ...this.run.budgets.limits }
    if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets)) throw Object.assign(new Error('budgets must be an object'), { status: 400 })
    for (const [key, value] of Object.entries(budgets)) {
      if (!['maxSteps', 'wallClockMinutes', 'maxTokens'].includes(key) || !Number.isSafeInteger(value) || value <= 0 || (limits[key] != null && value < limits[key])) {
        throw Object.assign(new Error('Resume budgets must be positive integer limits and cannot reduce existing allowances.'), { status: 400 })
      }
      limits[key] = value
    }
    return limits
  }

  /** Whether the step or token allowance is spent under these limits. */
  stepsOrTokensSpent (limits) {
    return Boolean((limits.maxSteps && agentSteps(this.run.steps).length >= limits.maxSteps) ||
        (limits.maxTokens && (this.run.budgets.used.tokens ?? 0) >= limits.maxTokens))
  }

  /**
   * The limits a Finalize gets: it checks the step and token budget like every other
   * continuation (an automatic reconcile it arms may spend an audit turn), and refuses with
   * the same error while one is spent; the operator raises it here. The wall clock is not
   * checked: the time the run stood blocked is excused, and Finalize starts no turn.
   */
  finalizeLimits ({ budgets = {} } = {}) {
    const limits = this.raisedLimits(budgets)
    if (this.stepsOrTokensSpent(limits)) throw Object.assign(new Error('Increase the exhausted budget before resuming. Recorded usage is preserved.'), { status: 422 })
    return limits
  }

  async continuationLimits ({ budgets = {}, stoppedAt = null, acceptShortWallClock = false, guardShortWallClock = true } = {}) {
    const limits = this.raisedLimits(budgets)
    const events = (await store.readEvents(this.issuePath, this.runId)).events
    // A recovery of a lost owner that these limits refused left the run `owner-lost` with no pause or end:
    // it stopped when its owner was last seen, and a Resume raising the limit must be able to say so.
    const lostOwnerAt = this.run.blockedReason === 'owner-lost' ? this.run.ownerRecoveries?.at(-1)?.lostAt ?? this.run.ownerRecoveries?.at(-1)?.detectedAt : null
    const stopped = stoppedAt ?? this.run.pause?.at ?? this.run.endedAt ?? lostOwnerAt ?? events.filter(e => ['budget-exhausted', 'failed', 'cancelled', 'finished'].includes(e.type)).at(-1)?.at
    if (!stopped || !Number.isFinite(Date.parse(stopped))) throw Object.assign(new Error('No reliable stop time is recorded for this run.'), { status: 409 })
    const suspendedMs = Math.max(0, this.clock.now() - Date.parse(stopped))
    const standing = limits.wallClockMinutes ? wallClockStanding(this.run, this.outputs, this.clock.now(), { limitMinutes: limits.wallClockMinutes, stoppedAt: Date.parse(stopped) }) : null
    const refusal = standing ? wallClockRefusal(standing) : null
    const refuse = () => { throw Object.assign(new Error(refusal.message), { status: 422, code: refusal.code, detail: refusal.detail }) }
    // A hold a seat stated in plan review and nobody has asked yet is not a turn: the
    // continuation may go on to put it to the panel whatever the budget, and drive()'s
    // budget check then stops every worker turn after it. Only an exhausted budget is
    // let through this way; a short clock still needs the operator's consent.
    const consultOnly = Boolean(openPlanReviewHold(this.snapshot, this.run.steps, this.outputs))
    const exhaustedClock = refusal?.code === 'WALL_CLOCK_EXHAUSTED'
    const exhaustedBudget = this.stepsOrTokensSpent(limits)
    if (exhaustedClock && !consultOnly) refuse()
    if (exhaustedBudget && !consultOnly) {
      // Short of wall clock as well: said here, and the override does not get past this.
      throw Object.assign(new Error(`${refusal ? `${refusal.numbers} ` : ''}Increase the exhausted budget before resuming. Recorded usage is preserved.`), { status: 422, ...(refusal ? { detail: refusal.detail } : {}) })
    }
    const short = refusal?.code === 'WALL_CLOCK_SHORT'
    if (short && guardShortWallClock && acceptShortWallClock !== true) refuse()
    const wallClock = standing ? { rule: standing.rule, remainingMs: standing.remainingMs, meanRoundMs: standing.meanRoundMs, rounds: standing.rounds, overridden: Boolean(short && guardShortWallClock) } : null
    return { limits, suspendedMs, wallClock, ...(consultOnly && (exhaustedClock || exhaustedBudget) ? { consultOnly: true } : {}) }
  }

  /** Keep the immutable launch snapshot and record explicit continuation allowances separately. */
  async resumeExecution ({ budgets = {}, strategy = null, stoppedAt = null, unrecordedBarrier = [], actor = 'operator', origin = 'panel', acceptShortWallClock = false, guardShortWallClock = true } = {}) {
    await this.assertJournal()
    const refusal = resumeUnavailable(this.run)
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 })
    const enteredClosure = this.run.blockedReason === 'rounds-exhausted' && this.confirmedLatest()
    const plan = enteredClosure ? null : resumeStrategy(resumeRequirement(this.run), strategy)
    // Escaped descendants first: no writer resumes until they are proved gone
    // or a person acknowledged them, nor onto a checkout another run bars
    // (in the barrier file, or held by the supervisor when it could not be written).
    await this.proveCleanup({ by: 'resume' })
    // The cleanup is settled; a configuration pointer still open goes back to
    // the recovery that replays it rather than being resumed past.
    if (this.run.configUnresolved?.length) {
      await this.markConfigUnresolved()
      throw Object.assign(new Error('An interrupted guarded turn still has to be settled: recover the run first.'), { status: 409 })
    }
    if (this.run.workspace?.isolation === 'in-place') {
      const barred = barrierRefusal(await readBarrier(path.dirname(this.issuePath)), { exceptRunId: this.runId, unrecorded: unrecordedBarrier })
      if (barred) throw barred
    }
    if (!awaitsSetup(this.run)) {
      const checkpoint = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
      const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: checkpoint.trackedPaths })
      if (current.hash !== checkpoint.hash) throw Object.assign(new Error('The retained workspace changed; resolve integrity before resuming.'), { status: 409 })
    }
    const { limits, suspendedMs, wallClock, consultOnly } = await this.continuationLimits({ budgets, stoppedAt, acceptShortWallClock, guardShortWallClock })
    const previousStatus = this.run.status
    const previousReason = this.run.blockedReason
    const overrides = structuredClone(this.run.controlOverrides ?? {})
    // Older code could block an approved revision the coordinator then confirmed as
    // rounds-exhausted: no round is owed, replay goes on to closure.
    if (previousReason === 'rounds-exhausted' && !enteredClosure) {
      // The loop the run stopped in; a run whose last turn was outside it (the confirmation)
      // names it through the step that recorded its candidate, else its last loop turn.
      const loopOf = (id) => this.snapshot.phases.find(p => p.loop && p.id === id)
      const byStep = this.run.steps.find((s) => s.number === this.run.revisions?.at(-1)?.byStep)
      const phase = loopOf(this.run.phase?.id) ?? loopOf(byStep?.phase) ?? loopOf(this.activeSteps().filter((s) => loopOf(s.phase)).at(-1)?.phase)
      if (!phase) throw Object.assign(new Error('Cannot identify the exhausted review phase.'), { status: 409 })
      overrides.rounds ??= {}
      // One more than the rounds that actually ran: an extend-if-converging
      // loop may already have run one past its cap.
      const ran = Math.max(0, ...this.activeSteps().filter((s) => s.phase === phase.id && Number.isInteger(s.round)).map((s) => s.round + 1))
      overrides.rounds[phase.id] = Math.max(phase.loop.maxRounds, ran) + 1
    }
    if (previousReason === 'protocol-repair-exhausted') overrides.repairAttempts = this.snapshot.reviewPolicy.protocolRepair.maxAttempts + 1
    this.run.controlOverrides = overrides
    this.applyControlOverrides()
    const entry = { at: this.clock.iso(), actor, origin, previousStatus, previousReason, previousLimits: this.run.budgets.limits, limits, suspendedMs, overrides, ...(wallClock ? { wallClock } : {}), ...(consultOnly ? { consultOnly } : {}), ...(enteredClosure ? { enteredClosure } : {}) }
    if (plan) entry.strategy = { ...plan, targetRound: overrides.rounds[plan.phase] - 1 }
    this.run.resumeHistory ??= []
    this.run.resumeHistory.push(entry)
    this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + suspendedMs
    this.run.budgets.limits = limits
    this.run.pause = null
    this.run.pauseRequested = null
    this.run.freezeRequested = null
    // Answered: a later stop of this run says who made that one.
    delete this.run.stoppedBy
    delete this.run.autoResumeRefused
    this.run.status = 'pending'
    this.run.blockedReason = null
    this.run.endedAt = null
    this.run.failure = null
    this.controller = new AbortController()
    this.openDriveWaits ??= new Map()
    await this.persist({ type: 'operator-resumed', ...entry })
    return entry
  }

  /** Stop at a boundary for an operator decision or a manual resume. */
  async pauseFor (next) {
    this.run.status = 'paused'
    this.run.blockedReason = null
    // `request` is what the asker wants done, when the ask is for work rather
    // than for a decision: the reason, and the project action that would do it.
    this.run.pause = { id: uuid(), key: next.key, question: next.question, options: next.options, askedBy: next.askedBy, kind: next.decisionKind, ...(next.request ? { request: next.request } : {}),
      ...(next.cycleId ? { cycleId: next.cycleId, manualPending: Boolean(next.manualPending) } : {}),
      // What the consult panel said before a person was asked, and its question for them (consultFirst).
      ...(next.consult ? { consult: next.consult } : {}), ...(next.brief ? { brief: next.brief } : {}),
      at: next.at ?? this.clock.iso() }
    await this.persist({ type: 'paused', pauseId: this.run.pause.id, key: next.key, question: next.question, options: next.options, askedBy: next.askedBy, ...(next.request ? { request: next.request } : {}),
      ...(next.consult ? { consult: next.consult.outcome } : {}) })
  }
}
