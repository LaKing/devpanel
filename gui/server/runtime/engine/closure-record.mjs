// Engine part: closure: the record closeOn writes and the turns it may give back, as steps sharing its
// `c`: the closure record, a block and its return to the author or seat, a delivery return, the settlement.
import { gateReason, testedNothing } from '../baseline-failures.mjs'
import { autoReconcileRefusal } from '../auto-reconcile.mjs'
import { LEFT_TO_RECONCILE, deliveryReturnRefusal } from '../delivery-return.mjs'

export class EngineClosureRecord {
  /** `run.closure` from `c` as it stands when called. */
  writeClosure ({ current, verificationLevel, authorised, conditions, drifted, confirmation, notReturned, workerNotReturned, deliveryNotReturned, check, gating, gateRun, inherited, workerResult, acceptance }) {
    // Written whole, because a crash during delivery must leave a true record.
    const reportOnly = this.snapshot.completion.requires.includes('reportDispositionRecorded')
    this.run.closure = {
      revision: reportOnly ? null : current,
      verificationLevel,
      ...(this.snapshot.tactic ? { independentAudit: Object.keys(this.snapshot.participants).some(r => r.startsWith('auditor-') || r.startsWith('verifier-')), windowId:this.run.currentWindow?.id ?? null } : {}),
      authorised,
      conditions: reportOnly ? Object.fromEntries(this.snapshot.completion.requires.map(key => [key, conditions[key]])) : conditions,
      drifted,
      // What the coordinator said remains unfixed or was accepted as-is. Carried
      // into the record so a closing report cannot quietly treat every finding
      // as repaired.
      residualRisks: confirmation?.residualRisks ?? [],
      // Why an unmet confirmation was not returned to the author.
      ...(notReturned ? { notReturned } : {}),
      // Why a single seat's failed check or unfinished task got no further turn.
      ...(workerNotReturned ? { workerNotReturned } : {}),
      // Why a delivery refused by the source did not go back to the author (returnFromDelivery).
      ...(deliveryNotReturned ? { deliveryNotReturned } : {}),
      // The checks as closure counted them, with the inherited-failure comparison.
      ...(check.revision ? { checks: { result: check.result, gating, ...(check.carriedFrom ? { carriedFrom: check.carriedFrom } : {}),
        // The modules tier has no comparison to explain its gate: the gate's own words.
        ...(check.tier === 'modules' && gating !== 'passed' ? { gate: gateReason(check, gateRun), ...(testedNothing(check) ? { testedNothing: true } : {}) } : {}),
        ...(inherited ? { comparison: inherited.verdict, reason: inherited.reason, baselineKnown: inherited.baselineKnown, newFailures: inherited.newFailures, notRun: inherited.notRun } : {}),
        ...(check.baselineComparison?.selftest ? { selftest: (({ verdict, reason, newFailures, baselineKnown, unstable, flakyFailures }) => ({ verdict, reason, newFailures, baselineKnown, ...(unstable ? { unstable } : {}), ...(flakyFailures ? { flakyFailures } : {}) }))(check.baselineComparison.selftest) } : {}) } } : {}),
      // What the seat said stopped it, kept where closure explains itself.
      ...(workerResult ? { workerCompleted: workerResult.completed === true, blockers: workerResult.blockers ?? [], unverified: workerResult.unverified ?? [] } : {}),
      // Who accepted which check failures on this revision (acceptCheckResult).
      ...(acceptance ? { acceptedCheckRisk: acceptance } : {}),
      at: this.clock.iso()
    }
  }

  /**
   * Why closure is blocked short of delivery, into `c.blockedReason`. Returns the turn to give back
   * (`{ review }` or `{ worker }`), which closeOn takes, or null; a refused return is put on `c`.
   */
  closureBlock (c) {
    const { drifted, authorised, preDelivery, conditions, acceptance, confirmation, identities, mayReturn, check, gating, gateRun, workerTurn, workerResult, current } = c
    c.blockedReason = drifted
      ? 'candidate-changed-since-approval'
      : (!authorised && preDelivery) ? 'closure-not-authorised'
        : (conditions.workerCompletion === false) ? 'task-incomplete' : 'closure-conditions-unmet'
    // Work the author can still do goes back to the author, in this run,
    // instead of ending it (execution-contract.md "The engine returns an
    // unmet confirmation to review").
    const back = c.blockedReason === 'closure-conditions-unmet' && !acceptance ? this.closureReturn({ conditions, authorised, confirmation, identities }) : null
    if (back?.refusal) c.notReturned = back.refusal
    else if (back && mayReturn) return { review: back }
    // A single seat has no review loop to go back to: its own step gets the turn.
    const again = !back && !acceptance && !drifted && ['task-incomplete', 'closure-conditions-unmet'].includes(c.blockedReason)
      ? this.workerReturn({ conditions, check, gating, gateRun, workerTurn, workerResult, current }) : null
    if (again?.refusal) c.workerNotReturned = again.refusal
    else if (again && mayReturn) return { worker: again }
    return null
  }

  /**
   * A source delivery blocked by the source: the author step to return it to when this closure may
   * return it, else null with the reason it is not returned on `c.deliveryNotReturned`.
   */
  deliveryReturnRequest (c, reconcilePolicy) {
    const refusal = deliveryReturnRefusal({ run: this.run, application: this.run.delivery?.application, policy: reconcilePolicy, reconciled: Boolean(c.candidate) })
    const target = refusal ? null : this.deliveryReturnTarget()
    if (refusal) c.deliveryNotReturned = refusal === LEFT_TO_RECONCILE ? null : refusal
    else if (!target) c.deliveryNotReturned = 'no author step of this run produced the candidate'
    else if (c.mayReturnDelivery) return target
    else c.deliveryNotReturned = this.closingWithoutTurns ? 'the budget is spent, so no author round can follow' : 'this closure ran outside the drive loop (a finalize nothing drives on), which gives no author round'
    return null
  }

  /** The run's status, outcome and block, the closure record, and an automatic reconcile to come. */
  settleClosure (c, reconcilePolicy) {
    if (c.conditions.deliveryCompleted) {
      this.run.status = 'completed'
      this.run.outcome = 'resolved'
      this.run.blockedReason = null
    } else {
      this.run.status = 'blocked'
      this.run.blockedReason = c.blockedReason
      this.run.outcome = 'unresolved'
    }

    this.writeClosure(c)

    // An automatic reconcile comes next: on the record in the same write as the
    // block (every caller's `finished` persist), so no reader sees the block without it.
    // Not with the budget spent: a reconcile may spend an audit turn.
    if (reconcilePolicy && !this.closingWithoutTurns && !autoReconcileRefusal(this.run, reconcilePolicy)) this.run.autoReconcile = { state: 'pending', at: this.clock.iso(), owner: this.reconcileOwner ?? null }
    else if (this.run.autoReconcile?.state === 'pending') delete this.run.autoReconcile
  }
}
