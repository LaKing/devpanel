// Engine part: closure: the confirmation in force and the checklist that closes a run (closeOn), as a
// sequence of named steps sharing one `c` object. The evidence is in closure-evidence.mjs, the record
// and the turns given back in closure-record.mjs, delivery in closure-delivery.mjs.
import { planOf as releasePlanOf } from '../../config/release-plan.mjs'
import * as store from '../store.mjs'
import { rebuildReconciled } from '../source-reconcile.mjs'
import { buildContext } from './context.mjs'
import { effectiveAgentSteps } from './steps.mjs'
import { releaseAssessmentAccepted } from './plan-artifacts.mjs'
import { uuid } from './basics.mjs'
import { closureIdentities, closureAuthority } from './closure-evidence.mjs'

export class EngineClosure {
  /** The coordinator's closure confirmation in force: `[step, output]`, or empty. */
  activeConfirmation () {
    return Object.entries(this.outputs).filter(([number]) => !(this.run.supersededSteps ?? []).includes(number) && (!this.snapshot.tactic || Number(number) > (this.run.windowResetAfter ?? -1)))
      .filter(([, o]) => o.contract === 'closureConfirmation' && o.valid)
      .at(-1) ?? []
  }

  /** The `coordinatorConfirmation` closure condition; accepting a check result reads the same one. */
  coordinatorConfirmed (confirmation, { identities, hasCandidate }) {
    return (!this.snapshot.tactic || buildContext(this.snapshot,this.run,this.activeSteps(),this.outputs).acceptanceCriteria.every(c => confirmation?.criteria?.some(r => r.id === c.id && r.met === true))) && (!['staging','deployment'].includes(this.snapshot.tactic) || (this.run.release?.status === 'completed' && (releasePlanOf(this.snapshot).mode !== 'staging-then-production' || this.run.productionRelease?.status === 'completed') && effectiveAgentSteps(this.activeSteps()).filter(s => s.role !== 'coordinator').every(s => releaseAssessmentAccepted(this.outputs[s.number])))) && confirmation?.satisfied === true && (hasCandidate ? identities.has(confirmation?.revision) : true)
  }

  /**
   * The five closure conditions, plus the authority to act on the evidence.
   * After an accepted reconciliation (reconcileDelivery) the candidate is the
   * merged one over B′, rebuilt from its kept patch; otherwise the worktree.
   */
  async evaluateClosure (options = {}) {
    const latest = this.run.revisions.at(-1)?.fingerprint ?? null
    const reconciled = latest ? (this.run.reconciliations ?? []).findLast((r) => r.state === 'accepted' && r.revision === latest) ?? null : null
    if (!reconciled) return this.closeOn(null, options)
    const candidate = await rebuildReconciled({ workspace: this.run.workspace, reconciliation: reconciled, runDir: store.runDir(this.issuePath, this.runId), writeGate: this.writeGate('reconciled-rebuild') })
    try {
      return await this.closeOn({ ...candidate, reconciliation: reconciled }, options)
    } finally {
      await candidate.release()
    }
  }

  async closeOn (candidate, { mayReturn = false, mayReturnDelivery = mayReturn } = {}) {
    await this.assertJournal()
    if (this.run.integrity?.status === 'quarantined' || this.run.integrity?.status === 'abandoned' || this.run.recovery?.required) return
    // A delivery return the process died in: the worktree may be half moved, so
    // nothing below can read it. The move is done again from what was kept.
    if (this.run.pendingDeliveryReturn) return this.resumeDeliveryReturn({ mayReturn: mayReturnDelivery })
    if (this.run.integrity && !this.run.revisions.length) {
      const role = this.run.integrity.latest?.role ?? Object.keys(this.run.participants)[0]
      if (!await this.beginIntegrity(role, { invocationId: `closure-${uuid()}` })) return
    }
    // A private repository publishes a reconciled candidate translated onto A′
    // (the source base with the same drift); identity only where A was S.
    const ws = candidate ? { ...this.run.workspace, path: candidate.path, baseCommit: candidate.baseCommit,
      ...(this.run.workspace.repository ? { sourceBase: candidate.reconciliation.publicationBase ?? candidate.baseCommit } : {}) } : this.run.workspace
    const baseline = candidate?.baseline ?? this.baseline ?? new Map()
    const approvedRevision = this.run.revisions.at(-1)?.fingerprint ?? null
    // What the steps below share, passed to each: created here, never kept on the engine.
    const c = { candidate, mayReturn, mayReturnDelivery, ws, baseline, approvedRevision, blockedReason: null, notReturned: null, workerNotReturned: null, deliveryNotReturned: null }

    // The current content and its names: read from the disk when there is one.
    Object.assign(c, closureIdentities(c))
    if (ws?.path) await this.closureFingerprint(c)

    if (c.current) c.identities.add(c.current)
    Object.assign(c, this.closureChecks(c))

    const [confirmationStep = null, confirmationOutput] = this.activeConfirmation()
    Object.assign(c, { confirmationStep, confirmation: confirmationOutput?.output })

    // A strategy that never fingerprints a candidate (analysis work) has no
    // revision for the confirmation to name; one that does must name the exact
    // content it confirmed.
    if ((this.run.release?.status === 'completed' || this.run.productionRelease?.status === 'completed') && c.confirmation?.satisfied !== true) {
      await this.recoverUnacceptedRelease('Coordinator did not accept release')
    }
    Object.assign(c, this.closureConditions(c))

    // Asked to accept: decided here, with every other condition known. Committed only
    // when all of them but the checks and delivery are met; the record is on the closure
    // before delivery starts (below). Otherwise it is refused and the checks stay unmet,
    // which also keeps an unmet confirmation from going back to the author (closureReturn).
    if (this.run.checkAcceptanceRequest) this.closureAcceptance(c)

    Object.assign(c, closureAuthority(c, this.snapshot))

    // An acceptance that no longer applies (the check passes now, the content moved, a failure nobody named).
    if (c.priorAcceptance && !c.acceptance) this.withdrawAcceptance(c.gating === 'passed' ? 'the check now passes' : 'it no longer describes this check')
    if (c.acceptedNow) {
      this.writeClosure(c)
      await this.persist({ type: 'check-result-accepted', revision: c.acceptance.revision, failures: c.acceptance.failures.map((f) => f.key), by: c.acceptance.by, authority: c.acceptance.authority, step: c.acceptance.step })
    }

    if (!c.preDelivery || !c.authorised) {
      const back = this.closureBlock(c)
      if (back?.review) {
        await this.returnToReview({ ...back.review, confirmationStep })
        return 'returned'
      }
      if (back?.worker) {
        await this.returnToWorker(back.worker)
        return 'returned'
      }
    } else if (this.run.workspace?.isolation === 'in-place') {
      await this.deliverInPlace(c)
    } else if (this.snapshot.completion.delivery.action === 'none') {
      this.deliverNothing(c)
    } else if (!this.deliveryProvider) {
      // Delivery is an action, not a flag. Without something that can perform it,
      // the run stops short rather than reporting a completion that never happened.
      c.blockedReason = 'delivery-unavailable'
    } else {
      await this.deliverCandidate(c)
    }

    // Read before the status changes, so nothing waits between the block and its marker below.
    const reconcilePolicy = c.blockedReason === 'source-delivery-blocked' ? await Promise.resolve(this.reconcilePolicy?.()).catch(() => null) : null

    // A text conflict with the source is the author's to reconcile, in this run
    // (execution-contract.md "The engine returns a delivery conflict to the author").
    if (c.blockedReason === 'source-delivery-blocked') {
      const target = this.deliveryReturnRequest(c, reconcilePolicy)
      if (target) {
        const back = await this.returnFromDelivery({ ...target, policy: reconcilePolicy, approved: { revision: c.current, artifactRef: this.run.delivery.artifactRef, patchHash: this.run.delivery.patchHash ?? this.run.delivery.application?.patchHash ?? null } })
        if (back.returned) return 'returned'
        if (back.interrupted) return
        c.deliveryNotReturned = back.refusal
      }
    }

    this.settleClosure(c, reconcilePolicy)
  }
}
