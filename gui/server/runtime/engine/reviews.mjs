// Engine part: review rounds: concurrent reviewers, accepted reviews, approvals and the rounds reported to the
// top-level supervisor.
import fs from 'node:fs/promises'
import path from 'node:path'
import { plan } from './replay.mjs'
import { settledRounds, appendReviewRounds } from './plan-artifacts.mjs'
import { concurrentStep, concurrentReview, acceptedReviews } from './check-schedule.mjs'
import { agentSteps, turnKey, terminal } from './steps.mjs'
import { summariseReview, priorBefore, isSubstantial, classifiesUnmet, confirmationProblem } from './findings.mjs'

export class EngineReviews {
  /**
   * Record the review rounds the engine has decided and moved past (settledRounds) on run.reviewRounds,
   * once each, and wait (bounded) for the top-level supervisor to admit a new non-approving one before
   * anything else happens: its next turn, a stop, finish. It observes and decides nothing, so a failure
   * here is logged, never the run's.
   */
  async recordReviewRounds () {
    try {
      if (!this.snapshot?.reviewPolicy) return
      const decided = []
      const next = plan(this.snapshot, this.activeSteps(), this.outputs, { ...this.planEvidence(), decided })
      const settled = settledRounds(decided, next, { checkingRevision: this.checksInFlight ? this.checksRevision : null })
      const { list, added } = appendReviewRounds(this.run.reviewRounds ?? [], settled, { windowResetAfter: this.run.windowResetAfter, baseline: this.run.reviewRoundsBaseline ?? [], at: this.clock.iso() })
      if (!added.length) return
      this.run.reviewRounds = list
      await this.persist({ type: 'review-round-decided', rounds: added.map((r) => ({ key: r.key, phase: r.phase, round: r.round, approved: r.approved, nonApproving: r.nonApproving ?? null })) })
      if (!this.admitReviewRounds || added.every((r) => r.approved)) return
      let timer
      const outcome = await Promise.race([
        Promise.resolve().then(() => this.admitReviewRounds({ rows: added })).then((o) => o ?? { state: 'admitted' }, (error) => ({ state: 'failed', error: error.message })),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'timeout' }), this.reviewRoundAdmissionMs) })
      ]).finally(() => clearTimeout(timer))
      const admission = { state: outcome.state ?? 'admitted', at: this.clock.iso(), ...(outcome.thresholds ? { thresholds: outcome.thresholds } : {}), ...(outcome.error ? { error: outcome.error } : {}) }
      for (const row of added) if (!row.approved) row.admission = admission
      await this.persist({ type: 'review-round-admission', keys: added.filter((r) => !r.approved).map((r) => r.key), ...admission })
    } catch (error) {
      console.warn('[devpanel] review rounds not recorded', { runId: this.runId, error: error.message })
    }
  }

  /**
   * The review turns that may run with `next`: the following reviewers of the
   * same round of the same consensus loop, each a different seat, within the
   * remaining step budget. Serial when the strategy opts out.
   */
  reviewBatch (next) {
    const batch = [next]
    const steps = concurrentStep(next)
    if (!steps && (!concurrentReview(next) || this.snapshot.reviewPolicy?.concurrentReviews === false)) return batch
    const limit = this.run.budgets.limits?.maxSteps
    const room = limit ? Math.max(1, limit - agentSteps(this.run.steps).length) : Infinity
    const skip = new Set([turnKey(next.phase, next.step, next.round, next.recheck, next.recheckDrive)])
    while (batch.length < room) {
      const more = plan(this.snapshot, this.activeSteps(), this.outputs, { skip, ...this.planEvidence() })
      if (batch.some((b) => b.step.role === more?.step?.role)) break
      if (steps ? !concurrentStep(more) : (!concurrentReview(more) || more.phase.id !== next.phase.id || more.round !== next.round || more.recheck !== next.recheck || more.recheckDrive !== next.recheckDrive)) break
      // Never batch past a release gate, even on a retry where the operator
      // already answered and only a verifier remains in the staging batch.
      if (steps && (next.phase.when !== more.phase.when ||
        (this.snapshot.tactic === 'deployment' &&
          next.step.id.startsWith('investigate-production-') !== more.step.id.startsWith('investigate-production-')))) break
      batch.push(more)
      skip.add(turnKey(more.phase, more.step, more.round, more.recheck, more.recheckDrive))
    }
    return batch
  }

  /**
   * Run review turns at once. Every one is awaited before anything is decided —
   * a failure in one seat does not orphan another still running — and the
   * outcome is the most restrictive of theirs.
   */
  async runConcurrently (batch) {
    await this.appendEvent({ type: concurrentStep(batch[0]) ? 'concurrent-steps' : 'concurrent-reviews', phase: batch[0].phase.id, round: batch[0].round, steps: batch.map((t) => ({ stepId: t.step.id, role: t.step.role, attempt: t.attempt })) })
    let settled
    // A snapshot can identify who noticed a change, but cannot distinguish
    // which of the simultaneous readers of the same workspace made it.
    this.concurrentBatch = batch.map((t) => t.step.role)
    try { settled = await Promise.allSettled(batch.map((t) => this.runTurn(t))) } finally { this.concurrentBatch = null }
    const failure = settled.find((r) => r.status === 'rejected')
    const outcomes = settled.map((r) => r.value ?? {})
    if (failure?.reason?.injected) throw failure.reason
    // A sibling's unproved cleanup blocks the run only now that none is in
    // flight (a cancelled run stays cancelled, its entries open); a sibling's
    // failure is already on the run's record.
    if (this.cleanupHold() && !outcomes.some((o) => o.cancelled) && this.run.status !== 'cancelled') {
      await this.blockForCleanup()
      return { cancelled: false, blocked: true, retried: false }
    }
    if (failure) throw failure.reason
    return {
      cancelled: outcomes.some((o) => o.cancelled),
      byDeadline: outcomes.some((o) => o.byDeadline),
      blocked: outcomes.some((o) => o.blocked),
      withheld: outcomes.some((o) => o.withheld),
      retried: outcomes.some((o) => o.retried)
    }
  }

  /** Sleep on the injected clock, waking early on cancellation. */
  waitFor (ms) {
    if (ms <= 0 || this.controller.signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const onAbort = () => resolve()
      this.controller.signal.addEventListener('abort', onAbort, { once: true })
      this.clock.sleep(ms).then(() => { this.controller.signal.removeEventListener('abort', onAbort); resolve() })
    })
  }

  /** The reviews the engine ACCEPTED, with the plan findings they answer and the policy they were read under. */
  acceptedReviews () {
    // Only reviews the engine ACCEPTED count (the module's acceptedReviews, which leaves out reconcile notices).
    const { prior, reviews } = acceptedReviews({ snapshot: this.snapshot, run: this.run, outputs: this.outputs })
    return { policy: this.snapshot.reviewPolicy, prior, reviews }
  }

  /** Apply the consequences of a completed review to run state. */
  applyReviewOutcomes () {
    const accepted = this.acceptedReviews()
    const { policy, prior, reviews } = accepted
    const latest = reviews.at(-1)
    if (!latest) return

    let review = summariseReview(latest.out.output, policy, priorBefore(prior, latest.step.number))
    if (this.snapshot.tactic) {
      const group = reviews.filter(x => x.step.phase === latest.step.phase && x.step.round === latest.step.round)
      const byRole = new Map(group.map(x => [x.step.role, x]))
      review = { ...review, findings: [...byRole.values()].flatMap(x => summariseReview(x.out.output, policy, priorBefore(prior, x.step.number)).findings) }
    }
    // Outstanding = substantial findings of the latest review, including the plan
    // findings it deferred, and the closure findings of a return no review has
    // examined yet. Recomputed rather than accumulated, so a withdrawn finding
    // disappears and an addressed plan or closure finding stops being owed.
    const unexamined = prior.filter((f) => f.source === 'closure-confirmation' && Number(f.raisedInStep) > Number(latest.step.number))
    this.run.outstandingFindings = [...review.findings.filter((f) => isSubstantial([f], policy)), ...unexamined]
    this.run.approvals = this.derivedApprovals(accepted)
  }

  /** The approvals the accepted reviews give the current candidate. */
  derivedApprovals ({ policy, prior, reviews } = this.acceptedReviews()) {
    // Derived, never accumulated: an approval exists only while the revision it
    // names is still the candidate. Accumulating let an invalidated approval be
    // re-added by a later pass.
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    // A seat's re-review of a drive it had not read replaces its review of that round, as replay reads
    // it (plan()): the earlier approval must not stand beside a later verdict.
    const replaced = ({ step }) => reviews.some(({ step: later }) => later.recheckDrive && Number(later.number) > Number(step.number) &&
      later.role === step.role && later.phase === step.phase && later.stepId === step.stepId && later.round === step.round)
    return reviews
      .filter((x) => !replaced(x))
      .map(({ step, out }) => ({ step, review: summariseReview(out.output, policy, priorBefore(prior, step.number)) }))
      // `current` may be null before anything is fingerprinted; a null-to-null
      // match would let a plan approval stand in for approval of the code.
      .filter(({ step }) => !this.snapshot.tactic || Number(step.number) > Number(this.run.steps.filter(s => s.revision).at(-1)?.number ?? -1))
      .filter(({ review: r }) => r.verdict === 'approved' && !r.substantial && r.revision != null && r.revision === current)
      .map(({ step, review: r }) => ({ role: step.role, revision: r.revision, step: step.number, at: this.clock.iso() }))
  }

  /**
   * The approvals closure may read: the derived ones, plus a persisted approval that
   * still stands (same candidate, its step in the window, recorded after the candidate,
   * no later accepted review of that seat). A record older code left without an approval
   * the engine accepted gets it back; nothing the engine did not accept is added. An
   * approval a reconcile carried to the merged candidate stands: the reconcile's own
   * notice is not an accepted review (acceptedReviews), so it replaces nothing.
   */
  effectiveApprovals () {
    const accepted = this.acceptedReviews()
    const derived = this.derivedApprovals(accepted)
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    const steps = this.snapshot.tactic ? this.activeSteps() : this.run.steps
    const inWindow = new Set(steps.map((s) => s.number))
    const candidateStep = Number(this.run.steps.filter((s) => s.revision).at(-1)?.number ?? -1)
    const reviewedLater = (a) => accepted.reviews.some(({ step }) => step.role === a.role && Number(step.number) > Number(a.step))
    const acceptedStep = (a) => accepted.reviews.some(({ step }) => step.number === a.step && step.role === a.role)
    const standing = (this.run.approvals ?? []).filter((a) => current != null && a.revision === current && inWindow.has(a.step) && acceptedStep(a) &&
      (!this.snapshot.tactic || Number(a.step) > candidateStep) && !derived.some((d) => d.role === a.role) && !reviewedLater(a))
    return [...derived, ...standing]
  }

  recoverApprovals () { this.run.approvals = this.effectiveApprovals() }

  /**
   * Whether the coordinator's confirmation in force is one replay accepts, confirms the
   * latest candidate, and was recorded after the step that recorded it.
   */
  confirmedLatest () {
    if (!this.snapshot.tactic) return false
    const latest = this.run.revisions?.at(-1)
    if (!latest?.fingerprint) return false
    const [number, out] = this.activeConfirmation()
    if (!out) return false
    if (classifiesUnmet(this.snapshot) && confirmationProblem(out.output) !== null) return false
    if (!this.coordinatorConfirmed(out.output, { identities: new Set([latest.fingerprint]), hasCandidate: true })) return false
    return Number(number) > Number(latest.byStep)
  }

  /**
   * A loop that reads as exhausted after its latest candidate was approved and confirmed
   * goes to closure, which judges every condition again; recorded each time.
   */
  async confirmedEnding (ending) {
    if (ending.reason !== 'rounds-exhausted' || !this.confirmedLatest()) return ending
    await this.persist({ type: 'confirmed-after-exhaustion', revision: this.run.revisions.at(-1).fingerprint })
    return terminal('complete', 'pending-closure')
  }

  /**
   * The auditors' turn on a reconcile's drive that ignored an unstable failure:
   * reconcileDelivery runs outside drive() and replay never sees the merged
   * revision, so the turns run here. Null when each approved; otherwise why the
   * attempt is refused, with the run standing exactly as it did before it. A seat's
   * own finding refuses the reconcile: a reconcile has no author round to send it to.
   */
  async noticeAuditors ({ check, gating, entry, approved, kept, runDir }) {
    const approvals = this.run.approvals.filter((a) => a.revision === approved.revision && !a.reconciledFrom)
    const reviewed = this.run.steps.find((s) => approvals.some((a) => a.step === s.number))
    if (!reviewed) return null   // No auditor is seated: closure already records that nobody reviewed.
    const patch = path.join(runDir, 'evidence', 'reconcile', String(entry.n), 'merged.patch')
    await fs.mkdir(path.dirname(patch), { recursive: true })
    await fs.copyFile(path.join(runDir, kept.patch), patch)
    const before = { status: this.run.status, blockedReason: this.run.blockedReason, endedAt: this.run.endedAt, outcome: this.run.outcome, failure: this.run.failure ?? null }
    const stand = (state, error) => {
      Object.assign(this.run, before)
      return { state, error }
    }
    Object.assign(this.run, { status: 'running', blockedReason: null, endedAt: null })
    this.noticeCheck = { check, gating, entry, patch, approved: approved.revision }
    await this.persist({ type: 'reconcile-notice', n: entry.n, drive: check.dir })
    try {
      for (;;) {
        if (this.cleanupHold()) return stand('notice-unfinished', 'a turn\'s escaped processes are not proved gone, so no auditor could read this drive')
        const next = plan(this.snapshot, this.activeSteps(), this.outputs, { ...this.planEvidence(), notice: { phase: reviewed.phase, round: reviewed.round, revision: entry.revision, drive: check.dir } })
        if (next.kind === 'notice-complete') {
          const findings = next.reviews.filter((r) => r.output.verdict !== 'approved').flatMap((r) => r.output.findings ?? [])
          const refused = next.reviews.some((r) => r.output.verdict !== 'approved')
          if (!refused) return null
          entry.auditorFindings = findings
          return stand('auditor-finding', `an auditor found a defect in the merged candidate: ${findings.map((f) => `${f.id}: ${f.description}`).join('; ') || 'no finding named'}`)
        }
        if (next.kind !== 'turn') return stand('notice-unfinished', `no auditor could answer on this drive (${next.reason ?? next.kind})`)
        const outcome = await this.runTurn(next)
        if (outcome.cancelled) return stand('notice-unfinished', 'the auditor\'s turn on this drive was cancelled')
        if (outcome.withheld) return stand('notice-unfinished', 'the full verification closed admission before the auditor\'s turn on this drive')
        if (outcome.blocked) return stand('notice-unfinished', `the auditor\'s turn on this drive could not finish (${this.refusalReason() ?? this.run.blockedReason ?? 'blocked'})`)
      }
    } catch (error) {
      return stand('notice-failed', `the auditor\'s turn on this drive failed: ${error.message}`)
    } finally {
      this.noticeCheck = null
    }
  }
}
