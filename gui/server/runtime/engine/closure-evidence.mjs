// Engine part: closure: the evidence closeOn judges, as steps sharing its `c`: the content and its
// names, the checks, the conditions, an acceptance asked for and the authority to act.
import { acceptanceCovers } from '../run-control.mjs'
import { fingerprint, candidateProjection } from '../fingerprint.mjs'
import { gatingResult, requirementMet } from '../baseline-failures.mjs'
import { isFull } from './check-schedule.mjs'

/** The names the content has before the disk is read: the approved revision, and what a reconciliation merged. */
export function closureIdentities ({ candidate, approvedRevision }) {
  // Re-derive the fingerprint NOW. An approval names the content it examined;
  // if the workspace has moved since, that approval describes something else.
  // Trusting the last recorded revision is how unreviewed content slipped
  // through: nothing had asked the disk what the candidate actually is.
  const current = approvedRevision
  const drifted = false
  const fresh = null
  // Every name the CURRENT content has carried: its fingerprint, plus the
  // name a rule migration retired. A confirmation or completion that names
  // one of these names this content; one that names a revision the
  // workspace has since moved away from does not.
  const identities = new Set()
  // The approved revision a reconciliation merged names this content too.
  if (candidate) identities.add(candidate.reconciliation.from)
  return { current, drifted, fresh, identities }
}

/** Whether closure has the authority to act on the evidence, and whether everything but delivery is met. */
export function closureAuthority ({ gating, acceptance, conditions }, snapshot) {
  const verificationLevel = gating === 'passed' ? 'verified' : 'review-only'
  const authorised = snapshot.autoClose.minimumVerification === 'review-only'
    ? true
    : verificationLevel === 'verified' || Boolean(acceptance)

  const preDelivery = snapshot.completion.requires
    .filter((c) => c !== 'deliveryCompleted')
    .every((c) => conditions[c])

  return { verificationLevel, authorised, preDelivery }
}

export class EngineClosureEvidence {
  /** The workspace read now: its fingerprint, and whether it moved away from the approved revision. */
  async closureFingerprint (c) {
    const { candidate, ws, baseline, approvedRevision, identities } = c
    const fresh = await fingerprint(ws.path, {
    projection: candidateProjection(ws),
      baseCommit: ws.baseCommit,
      baseline,
      clock: this.clock
    })
    const current = fresh.fingerprint
    let drifted = approvedRevision !== null && fresh.fingerprint !== approvedRevision
    if (drifted && !candidate && await this.migrateRevisionRule(approvedRevision, fresh)) {
      drifted = false
      identities.add(approvedRevision)
    }
    if (drifted) {
      // Same rule as any other new candidate: approvals and checks do not carry.
      this.run.approvals = this.run.approvals.filter((a) => a.revision === current)
      this.run.checkResults = this.run.checkResults.filter((c) => c.revision === current)
      // Read like any revision, so a check asked for later tests its hook subscribers and waits for its modules.
      const record = { fingerprint: current, byStep: null, at: this.clock.iso(), detectedAt: 'closure', readAs: `closure-${this.run.revisions.length}`, ...this.revisionModules(fresh) }
      await this.readRevision(record, fresh, { path: ws.path, baseCommit: ws.baseCommit, baseline })
      this.run.revisions.push(record)
    }
    Object.assign(c, { fresh, current, drifted })
  }

  /** The approvals and the check of the current content, as closure counts them, and an acceptance that still applies. */
  closureChecks ({ candidate, ws, current, identities }) {
    const approvals = this.run.approvals.filter((a) => a.revision === current)
    // Only the full drive counts: a smoke result never stands in for it.
    const check = this.run.checkResults.filter((c) => c.revision === current && isFull(c)).at(-1) ?? { result: 'unavailable' }
    const requirement = this.snapshot.checks.requirement
    // A targeted failure left to the full drive stays owed until that drive passes the gate, also when it could not run or is missing.
    const owed = (this.run.checkHistory ?? []).some((h) => h.revision === current && h.awaitsModules)
    // Failures the unchanged base of the same source revision has too do not
    // block (baseline-known); a new one, or a comparison not made, does.
    // A carried result is judged on the base it was driven on, the run's, not B′.
    const gateRun = candidate && !check.carriedFrom ? { ...this.run, workspace: ws } : this.run
    const gating = gatingResult(check, gateRun)
    const inherited = check.baselineComparison?.failures ?? null

    const checksSatisfied = requirementMet(requirement, gating, owed ? { ...check, unproven: true } : check)

    // An acceptance speaks for the content it named (or that content merged onto
    // the source), and only for the failures it named.
    const acceptanceApplies = (a) => Boolean(a) && gating !== 'passed' && identities.has(a.revision) && acceptanceCovers(a, check, gateRun)
    const priorAcceptance = this.run.closure?.acceptedCheckRisk ?? null
    const acceptance = acceptanceApplies(priorAcceptance) ? priorAcceptance : null
    const acceptedNow = false
    return { approvals, check, gateRun, gating, inherited, checksSatisfied, acceptanceApplies, priorAcceptance, acceptance, acceptedNow }
  }

  /** The closure conditions the playbook's completion names, with the single seat's own word. */
  closureConditions ({ current, approvals, checksSatisfied, acceptance, confirmation, identities }) {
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
    return { workerTurn, workerResult, conditions }
  }

  /** A pending request to accept the check result: committed into `c`, or refused. */
  closureAcceptance (c) {
    const { conditions, checksSatisfied, drifted, acceptanceApplies, confirmationStep, confirmation } = c
    const request = this.run.checkAcceptanceRequest
    const unmet = this.snapshot.completion.requires.filter((c) => !['checksSatisfied', 'deliveryCompleted'].includes(c) && !conditions[c])
    const covered = !checksSatisfied && !drifted && acceptanceApplies(request)
    if (!unmet.length && covered) {
      const { previousBlock: _previous, ...accepted } = request
      c.acceptance = { ...accepted, acceptedAt: this.clock.iso(), confirmationStep }
      c.acceptedNow = true
      conditions.checksSatisfied = true
      delete this.run.checkAcceptanceRequest
    } else {
      const criteria = (confirmation?.criteria ?? []).filter((c) => c.met !== true).map((c) => ({ id: c.id, evidence: c.evidence ?? null }))
      this.refuseAcceptanceRequest(unmet.length ? `closure conditions unmet: ${unmet.join(', ')}` : checksSatisfied ? 'the checks now pass; nothing needs accepting' : 'the check no longer matches the named failures', criteria)
    }
  }
}
