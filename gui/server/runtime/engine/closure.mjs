// Engine part: closure: the confirmation in force and the checklist that closes a run (closeOn).
import { acceptanceCovers } from '../run-control.mjs'
import { planOf as releasePlanOf } from '../../config/release-plan.mjs'
import path from 'node:path'
import { fingerprint, gitIdentity, workspaceProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { gateReason, gatingResult, testedNothing } from '../baseline-failures.mjs'
import { rebuildReconciled } from '../source-reconcile.mjs'
import { autoReconcileRefusal } from '../auto-reconcile.mjs'
import { LEFT_TO_RECONCILE, deliveryReturnRefusal } from '../delivery-return.mjs'
import { buildContext } from './context.mjs'
import { effectiveAgentSteps } from './steps.mjs'
import { releaseAssessmentAccepted } from './plan-artifacts.mjs'
import { uuid } from './basics.mjs'
import { isFull } from './check-schedule.mjs'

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

    // Re-derive the fingerprint NOW. An approval names the content it examined;
    // if the workspace has moved since, that approval describes something else.
    // Trusting the last recorded revision is how unreviewed content slipped
    // through: nothing had asked the disk what the candidate actually is.
    let current = approvedRevision
    let drifted = false
    let fresh = null
    // Every name the CURRENT content has carried: its fingerprint, plus the
    // name a rule migration retired. A confirmation or completion that names
    // one of these names this content; one that names a revision the
    // workspace has since moved away from does not.
    const identities = new Set()
    // The approved revision a reconciliation merged names this content too.
    if (candidate) identities.add(candidate.reconciliation.from)
    if (ws?.path) {
      fresh = await fingerprint(ws.path, {
      projection: workspaceProjection(ws),
        baseCommit: ws.baseCommit,
        baseline,
        clock: this.clock
      })
      current = fresh.fingerprint
      drifted = approvedRevision !== null && fresh.fingerprint !== approvedRevision
      if (drifted && !candidate && await this.migrateRevisionRule(approvedRevision, fresh)) {
        drifted = false
        identities.add(approvedRevision)
      }
      if (drifted) {
        // Same rule as any other new candidate: approvals and checks do not carry.
        this.run.approvals = this.run.approvals.filter((a) => a.revision === current)
        this.run.checkResults = this.run.checkResults.filter((c) => c.revision === current)
        this.run.revisions.push({ fingerprint: current, byStep: null, at: this.clock.iso(), detectedAt: 'closure', ...this.revisionModules(fresh) })
      }
    }

    if (current) identities.add(current)
    const approvals = this.run.approvals.filter((a) => a.revision === current)
    // Only the full drive counts: a smoke result never stands in for it.
    const check = this.run.checkResults.filter((c) => c.revision === current && isFull(c)).at(-1) ?? { result: 'unavailable' }
    const requirement = this.snapshot.checks.requirement
    // Failures the unchanged base of the same source revision has too do not
    // block (baseline-known); a new one, or a comparison not made, does.
    // A carried result is judged on the base it was driven on, the run's, not B′.
    const gateRun = candidate && !check.carriedFrom ? { ...this.run, workspace: ws } : this.run
    const gating = gatingResult(check, gateRun)
    const inherited = check.baselineComparison?.failures ?? null

    const checksSatisfied =
      requirement === 'none' ? true
        : requirement === 'optional' ? gating !== 'failed'
          : gating === 'passed'

    // An acceptance speaks for the content it named (or that content merged onto
    // the source), and only for the failures it named.
    const acceptanceApplies = (a) => Boolean(a) && gating !== 'passed' && identities.has(a.revision) && acceptanceCovers(a, check, gateRun)
    const priorAcceptance = this.run.closure?.acceptedCheckRisk ?? null
    let acceptance = acceptanceApplies(priorAcceptance) ? priorAcceptance : null
    let acceptedNow = false

    const [confirmationStep = null, confirmationOutput] = this.activeConfirmation()
    const confirmation = confirmationOutput?.output

    // A strategy that never fingerprints a candidate (analysis work) has no
    // revision for the confirmation to name; one that does must name the exact
    // content it confirmed.
    if ((this.run.release?.status === 'completed' || this.run.productionRelease?.status === 'completed') && confirmation?.satisfied !== true) {
      await this.recoverUnacceptedRelease('Coordinator did not accept release')
    }
    const hasCandidate = this.run.revisions.length > 0
    const disposition = this.run.reportDisposition
    const dispositionStep = this.activeSteps().find(s => s.number === disposition?.byStep)
    const dispositionOutput = dispositionStep && this.outputs[dispositionStep.number]
    const dispositionRecorded = ['triage', 'analysis'].includes(this.snapshot.tactic) && !hasCandidate &&
      disposition?.windowId === this.run.currentWindow?.id &&
      dispositionOutput?.valid === true &&
      ['reportDisposition', 'triageDisposition'].includes(dispositionOutput.contract) &&
      dispositionOutput.output.disposition === disposition.disposition
    // A seat that reports its own outcome: the latest valid result of the
    // writing role says whether the task is done. Nobody else can say it here.
    const writerRole = Object.keys(this.snapshot.participants).find((r) => this.snapshot.participants[r].writesCode) ?? null
    const workerTurn = writerRole
      ? [...this.activeSteps()].reverse().map((s) => ({ step: s, out: this.outputs[s.number] })).find(({ step, out }) => step.role === writerRole && out?.valid && out.contract === 'singleSeatResult') ?? null
      : null
    const workerResult = workerTurn?.out?.output ?? null
    // The seat's word is about the candidate its turn produced, and no other:
    // a completion recorded on one revision does not describe a workspace that
    // moved afterwards. The turn's recorded revision must be the current one
    // (under any name a migration gave it), exactly as an approval must.
    const workerCompletion = workerResult?.completed === true && workerTurn.step.revision != null && identities.has(workerTurn.step.revision)
    const conditions = {
      ...(this.snapshot.completion.requires.includes('reportDispositionRecorded') ? { reportDispositionRecorded: Boolean(dispositionRecorded) } : {}),
      ...(this.snapshot.completion.requires.includes('workerCompletion') ? { workerCompletion } : {}),
      sameRevisionApproval: Boolean(current) && (this.snapshot.tactic
        ? Object.keys(this.snapshot.participants).filter(role => role.startsWith('auditor-')).every(role => approvals.some(a => a.role === role))
        : approvals.length > 0),
      checksSatisfied: checksSatisfied || Boolean(acceptance),
      noOutstandingBlockingFindings: (this.run.outstandingFindings ?? []).every((f) => !f.blocking),
      coordinatorConfirmation: this.coordinatorConfirmed(confirmation, { identities, hasCandidate }),
      deliveryCompleted: false
    }

    // Asked to accept: decided here, with every other condition known. Committed only
    // when all of them but the checks and delivery are met; the record is on the closure
    // before delivery starts (below). Otherwise it is refused and the checks stay unmet,
    // which also keeps an unmet confirmation from going back to the author (closureReturn).
    if (this.run.checkAcceptanceRequest) {
      const request = this.run.checkAcceptanceRequest
      const unmet = this.snapshot.completion.requires.filter((c) => !['checksSatisfied', 'deliveryCompleted'].includes(c) && !conditions[c])
      const covered = !checksSatisfied && !drifted && acceptanceApplies(request)
      if (!unmet.length && covered) {
        const { previousBlock: _previous, ...accepted } = request
        acceptance = { ...accepted, acceptedAt: this.clock.iso(), confirmationStep }
        acceptedNow = true
        conditions.checksSatisfied = true
        delete this.run.checkAcceptanceRequest
      } else {
        const criteria = (confirmation?.criteria ?? []).filter((c) => c.met !== true).map((c) => ({ id: c.id, evidence: c.evidence ?? null }))
        this.refuseAcceptanceRequest(unmet.length ? `closure conditions unmet: ${unmet.join(', ')}` : checksSatisfied ? 'the checks now pass; nothing needs accepting' : 'the check no longer matches the named failures', criteria)
      }
    }

    const verificationLevel = gating === 'passed' ? 'verified' : 'review-only'
    const authorised = this.snapshot.autoClose.minimumVerification === 'review-only'
      ? true
      : verificationLevel === 'verified' || Boolean(acceptance)

    const preDelivery = this.snapshot.completion.requires
      .filter((c) => c !== 'deliveryCompleted')
      .every((c) => conditions[c])

    let blockedReason = null
    let notReturned = null
    let workerNotReturned = null
    let deliveryNotReturned = null

    // Written whole, because a crash during delivery must leave a true record.
    const reportOnly = this.snapshot.completion.requires.includes('reportDispositionRecorded')
    const writeClosure = () => {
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
    // An acceptance that no longer applies (the check passes now, the content moved, a failure nobody named).
    if (priorAcceptance && !acceptance) this.withdrawAcceptance(gating === 'passed' ? 'the check now passes' : 'it no longer describes this check')
    if (acceptedNow) {
      writeClosure()
      await this.persist({ type: 'check-result-accepted', revision: acceptance.revision, failures: acceptance.failures.map((f) => f.key), by: acceptance.by, authority: acceptance.authority, step: acceptance.step })
    }

    if (!preDelivery || !authorised) {
      blockedReason = drifted
        ? 'candidate-changed-since-approval'
        : (!authorised && preDelivery) ? 'closure-not-authorised'
          : (conditions.workerCompletion === false) ? 'task-incomplete' : 'closure-conditions-unmet'
      // Work the author can still do goes back to the author, in this run,
      // instead of ending it (execution-contract.md "The engine returns an
      // unmet confirmation to review").
      const back = blockedReason === 'closure-conditions-unmet' && !acceptance ? this.closureReturn({ conditions, authorised, confirmation, identities }) : null
      if (back?.refusal) notReturned = back.refusal
      else if (back && mayReturn) {
        await this.returnToReview({ ...back, confirmationStep })
        return 'returned'
      }
      // A single seat has no review loop to go back to: its own step gets the turn.
      const again = !back && !acceptance && !drifted && ['task-incomplete', 'closure-conditions-unmet'].includes(blockedReason)
        ? this.workerReturn({ conditions, check, gating, gateRun, workerTurn, workerResult, current }) : null
      if (again?.refusal) workerNotReturned = again.refusal
      else if (again && mayReturn) {
        await this.returnToWorker(again)
        return 'returned'
      }
    } else if (this.run.workspace?.isolation === 'in-place') {
      // The candidate already is the project checkout: there is nothing to hand
      // off. What is recorded is what changed, so the run says what it did.
      conditions.deliveryCompleted = true
      this.run.delivery = { action: 'in-place', revision: current, revalidated: true, completedAt: this.clock.iso(), artifactRef: null, bytes: null, reconstruction: null, repository: null, branch: null, commit: null, error: null, path: this.run.workspace.path, changedPaths: (fresh?.entries ?? []).filter((e) => e.status !== 'unchanged').map((e) => e.path),
        // An in-place run has no patch: what it left, in a patch's terms, so a staging release can be compared with it (staging-coverage.mjs).
        content: await Promise.all((fresh?.entries ?? []).filter((e) => e.status !== 'unchanged').map(async (e) => {
          const id = e.status === 'deleted' ? null : await gitIdentity(path.join(this.run.workspace.path, e.path))
          return { path: e.path, post: id ? { blob: id.sha1, mode: id.mode } : null, ...(e.status === 'added' ? { pre: null } : {}) }
        })) }
    } else if (this.snapshot.completion.delivery.action === 'none') {
      // Nothing leaves the run: the deliverable is what the steps recorded.
      conditions.deliveryCompleted = true
      this.run.delivery = { action: 'none', revision: current, revalidated: true, completedAt: this.clock.iso(), artifactRef: null, bytes: null, reconstruction: null, error: null }
    } else if (!this.deliveryProvider) {
      // Delivery is an action, not a flag. Without something that can perform it,
      // the run stops short rather than reporting a completion that never happened.
      blockedReason = 'delivery-unavailable'
    } else {
      const action = this.snapshot.completion.delivery.action
      let receipt = null
      let failure = null
      await this.assertJournal()
      try {
        receipt = await this.deliveryProvider.deliver({
          action,
          label: `devpanel: ${this.run.issue?.name ?? this.run.issue?.id ?? 'issue'} (run ${this.runId})`,
          revision: current,
          fingerprint: fresh,
          baseCommit: ws.baseCommit,
          baseline,
          workspacePath: ws.path,
          workspace: ws,
          runDir: store.runDir(this.issuePath, this.runId),
          clock: this.clock,
          // A write into a repository the full verification snapshots waits for its thaw (cycle-gates.mjs).
          hooks: { cycleGate: this.writeGate('delivery') }
        })
      } catch (error) {
        failure = error
      }

      // Revalidate after the delivery action: integration may have changed the
      // candidate, and an approval for the pre-delivery content would not apply.
      const after = await fingerprint(ws.path, {
      projection: workspaceProjection(ws),
        baseCommit: ws.baseCommit,
        baseline,
        clock: this.clock
      })

      const reconstruction = receipt?.reconstruction ?? null
      const record = {
        action,
        revision: current,
        revalidated: after.fingerprint === current,
        // Lets a later reader rule this delivery out for a path without opening its patch (staging-coverage.mjs).
        changedPaths: (after.entries ?? []).filter((e) => e.status !== 'unchanged').map((e) => e.path),
        completedAt: null,
        artifactRef: receipt?.artifactRef ?? null,
        bytes: receipt?.bytes ?? null,
        // The digest of the bytes the receipt wrote and verified (launch.mjs), from the same buffer:
        // what the start preview's patch link proves a retained artifact against (retained-work.mjs).
        patchHash: receipt?.patchHash ?? null,
        reconstruction,
        ...(action === 'apply-to-source' ? { application: receipt?.application ?? null } : {}),
        // A three-way merge with edits in the source (source-merge.mjs): what merged, what conflicted, the merged tree.
        ...(receipt?.application?.merged ? { merged: receipt.application.merged.map(({ path: p, hunks, identical, applied }) => ({ path: p, hunks, ...(identical ? { identical } : {}), ...(applied === false ? { applied } : {}) })) } : {}),
        ...(receipt?.application?.conflicts ? { conflicts: receipt.application.conflicts } : {}),
        ...(receipt?.application?.mergedFrom ? { mergedFrom: receipt.application.mergedFrom, mergeCheck: receipt.application.mergeCheck ?? null } : {}),
        // What a reconciliation merged: the approved revision, its base, the source it was merged onto.
        ...(candidate ? { reconciliation: (({ n, from, mergeBase, sourceBase, merged, appended, noDrive }) => ({ n, from, mergeBase, sourceBase, merged, appended, ...(noDrive ? { noDrive } : {}) }))(candidate.reconciliation) } : {}),
        repository: receipt?.repository ?? null,
        branch: receipt?.branch ?? null,
        commit: receipt?.commit ?? null,
        error: failure?.message ?? null
      }

      if (failure) {
        blockedReason = 'delivery-failed'
      } else if (after.fingerprint !== current) {
        blockedReason = 'candidate-changed-during-delivery'
      } else if (reconstruction && reconstruction.verified !== true) {
        // The artifact exists but does not rebuild the candidate. Marking that
        // complete would license deleting the only faithful copy — the worktree.
        blockedReason = 'delivery-unverifiable'
      } else if (action === 'apply-to-source' && (reconstruction?.verified !== true ||
        reconstruction.fingerprint !== current || receipt?.application?.verified !== true ||
        // Applied beside foreign drift (source-delivery.mjs `composed`) or merged
        // with edits in the source (`mergedFrom`), the
        // checkout's fingerprint is not the revision's: there the per-path proof
        // recorded by the application stands in for the whole-tree equality.
        receipt.application.revision !== current ||
        (receipt.application.fingerprint !== current && !((receipt.application.composed || receipt.application.mergedFrom) && receipt.application.state === 'complete')) ||
        receipt.application.path !== this.run.workspace.source?.path)) {
        blockedReason = 'source-delivery-blocked'
        record.error = receipt?.application?.error ?? 'Source application did not verify the approved revision at the bound destination.'
      } else {
        conditions.deliveryCompleted = true
        record.completedAt = this.clock.iso()
      }
      this.run.delivery = record
    }

    // Read before the status changes, so nothing waits between the block and its marker below.
    const reconcilePolicy = blockedReason === 'source-delivery-blocked' ? await Promise.resolve(this.reconcilePolicy?.()).catch(() => null) : null

    // A text conflict with the source is the author's to reconcile, in this run
    // (execution-contract.md "The engine returns a delivery conflict to the author").
    if (blockedReason === 'source-delivery-blocked') {
      const refusal = deliveryReturnRefusal({ run: this.run, application: this.run.delivery?.application, policy: reconcilePolicy, reconciled: Boolean(candidate) })
      const target = refusal ? null : this.deliveryReturnTarget()
      if (refusal) deliveryNotReturned = refusal === LEFT_TO_RECONCILE ? null : refusal
      else if (!target) deliveryNotReturned = 'no author step of this run produced the candidate'
      else if (mayReturnDelivery) {
        const back = await this.returnFromDelivery({ ...target, policy: reconcilePolicy, approved: { revision: current, artifactRef: this.run.delivery.artifactRef, patchHash: this.run.delivery.patchHash ?? this.run.delivery.application?.patchHash ?? null } })
        if (back.returned) return 'returned'
        if (back.interrupted) return
        deliveryNotReturned = back.refusal
      } else deliveryNotReturned = this.closingWithoutTurns ? 'the budget is spent, so no author round can follow' : 'this closure ran outside the drive loop (a finalize nothing drives on), which gives no author round'
    }

    if (conditions.deliveryCompleted) {
      this.run.status = 'completed'
      this.run.outcome = 'resolved'
      this.run.blockedReason = null
    } else {
      this.run.status = 'blocked'
      this.run.blockedReason = blockedReason
      this.run.outcome = 'unresolved'
    }

    writeClosure()

    // An automatic reconcile comes next: on the record in the same write as the
    // block (every caller's `finished` persist), so no reader sees the block without it.
    // Not with the budget spent: a reconcile may spend an audit turn.
    if (reconcilePolicy && !this.closingWithoutTurns && !autoReconcileRefusal(this.run, reconcilePolicy)) this.run.autoReconcile = { state: 'pending', at: this.clock.iso(), owner: this.reconcileOwner ?? null }
    else if (this.run.autoReconcile?.state === 'pending') delete this.run.autoReconcile
  }
}
