// Engine part: completing a delivery after the loop: finalize, reconcile, a manual landing.
import { acceptanceCovers, SERVICE_SHUTDOWN } from '../run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fingerprint, FINGERPRINT_RULE, LEGACY_FINGERPRINT_RULE, workspaceProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { tierTarget } from '../baseline-cache.mjs'
import { isModulesTarget } from '../modules-tier.mjs'
import { gateReason, gatingResult } from '../baseline-failures.mjs'
import { dropReservation } from '../module-locks.mjs'
import { mergeOntoSource, keepCandidate, reconcileUnavailable } from '../source-reconcile.mjs'
import { FINALIZABLE_BLOCKS } from './basics.mjs'
import { isFull } from './check-schedule.mjs'

export class EngineFinalize {
  /**
   * A person's record that they landed this run's work by hand
   * (supervisor.markLanded). Written through the queue like every other
   * engine write; it is a claim on the record and changes no outcome, closure
   * or approval. Refused for a run that has not settled, has nothing to land,
   * was already delivered to the source by the engine, or already has one.
   */
  async recordLanding (record) {
    const refuse = (message) => { throw Object.assign(new Error(message), { status: 409 }) }
    // The record this engine loaded may predate its lock: another holder can
    // have written the run in between. Only what is read while the lock is
    // held is persisted, so the landing never restores an older outcome,
    // closure or approval, and every refusal is judged on that same reading.
    if (!this.runLock) refuse('Recording a landing needs the run lock.')
    this.run = await store.readRun(this.issuePath, this.runId)
    const run = this.run
    if (['preflighting', 'pending', 'running', 'stopping', 'paused'].includes(run.status)) refuse('The run has not settled. Let it finish, or abandon it, before recording a landing.')
    if (run.landed) refuse(`already recorded as landed by ${run.landed.by} at ${run.landed.recordedAt}`)
    if (!run.revisions?.length) refuse('This run recorded no candidate, so there is nothing it could have landed.')
    if ((run.delivery?.completedAt && ['apply-to-source', 'in-place'].includes(run.delivery.action)) ||
      run.artifactApplication?.verified === true || Boolean(run.integration?.mergeCommit)) refuse('The engine already delivered this run to the source; a landing by hand would count it twice.')
    const recordedAt = this.clock.iso()
    run.landed = { ...record, landedAt: record.landedAt ?? recordedAt, recordedAt,
      revision: run.revisions.at(-1).fingerprint, deliveryAction: run.delivery?.action ?? null }
    await this.persist({ type: 'landed', by: record.by, commit: record.commit, checkout: record.checkout })
    return run.landed
  }

  /**
   * A revision recorded under an older fingerprint rule is not a different
   * candidate. If the workspace, fingerprinted under the rule the approval was
   * taken with, is still exactly what was approved, the content is unchanged
   * and only its name is stale: re-express it under the current rule and carry
   * approvals and checks across — they examined these very bytes. Anything
   * that differs under the old rule is real drift and is left alone.
   */
  async migrateRevisionRule (approvedRevision, fresh) {
    const recorded = [...this.run.revisions].reverse().find((r) => r.fingerprint === approvedRevision)
    if (!recorded || fresh.rule !== FINGERPRINT_RULE) return false
    const rule = recorded.rule ?? LEGACY_FINGERPRINT_RULE
    if (rule === fresh.rule) return false
    const legacy = await fingerprint(this.run.workspace.path, {
      projection: workspaceProjection(this.run.workspace),
      baseCommit: this.run.workspace.baseCommit,
      baseline: this.baseline ?? new Map(),
      clock: this.clock,
      rule
    })
    if (legacy.fingerprint !== approvedRevision) return false
    const at = this.clock.iso()
    for (const a of this.run.approvals) if (a.revision === approvedRevision) { a.revision = fresh.fingerprint; a.migratedFrom = approvedRevision }
    for (const c of this.run.checkResults) if (c.revision === approvedRevision) { c.revision = fresh.fingerprint; c.migratedFrom = approvedRevision }
    for (const step of this.run.steps) if (step.revision === approvedRevision) step.revision = fresh.fingerprint
    for (const a of [this.run.closure?.acceptedCheckRisk, this.run.checkAcceptanceRequest]) if (a?.revision === approvedRevision) { a.revision = fresh.fingerprint; a.migratedFrom = approvedRevision }
    this.run.revisions.push({ fingerprint: fresh.fingerprint, byStep: recorded.byStep, at, rule: fresh.rule, migratedFrom: approvedRevision, migratedRule: rule, ...this.revisionModules(fresh) })
    await this.persist({ type: 'revision-migrated', from: approvedRevision, to: fresh.fingerprint, rule: fresh.rule, previousRule: rule })
    return true
  }

  /**
   * Finish a run that stopped at delivery. The approved candidate is still in
   * the retained worktree; nothing about the reviews has changed. Closure is
   * evaluated again from the disk exactly as it was the first time — the
   * fingerprint is re-derived, approvals must still name it, delivery must
   * still rebuild it — so this can only complete what was already earned, never
   * bypass a condition. An operator asks for it after the cause was fixed.
   *
   * `mayReturnDelivery`: the caller drives the run on when this answers
   * 'returned'. Then a text conflict with the source goes back to the author as
   * it does at the drive loop's own closure (returnFromDelivery): the run is
   * live again, on the current source, and nothing is finished here. Only that
   * return is opened; an unmet confirmation still blocks, as a finalize always did.
   */
  async finalize ({ mayReturnDelivery = false, budgets = {} } = {}) {
    if (this.run.status !== 'blocked' || !FINALIZABLE_BLOCKS.includes(this.run.blockedReason)) {
      throw Object.assign(new Error(`this run is not waiting at delivery (status ${this.run.status}, ${this.run.blockedReason ?? 'no block'})`), { status: 409 })
    }
    if (!this.run.workspace?.path || this.run.workspace.state === 'removed') {
      throw Object.assign(new Error('the worktree is gone; nothing is left to deliver'), { status: 409 })
    }
    await fs.access(this.run.workspace.path).catch(() => { throw Object.assign(new Error(`the worktree ${this.run.workspace.path} no longer exists`), { status: 409 }) })
    const limits = this.finalizeLimits({ budgets })
    const previousLimits = this.run.budgets.limits
    this.run.budgets.limits = limits
    const previous = this.run.blockedReason
    // The time the run stood blocked is a stop, not its wall clock (as a Resume or Continue counts it), whether
    // this finalize completes it, leaves it blocked or returns it to its author: a later continuation of the run
    // would otherwise find every hour it waited here charged to its budget.
    const stoppedAt = Date.parse(this.run.endedAt ?? '')
    const suspendedMs = Number.isFinite(stoppedAt) ? Math.max(0, this.clock.now() - stoppedAt) : 0
    this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + suspendedMs
    this.run.finalizations = [...(this.run.finalizations ?? []), { at: this.clock.iso(), previousBlock: previous, previousDelivery: this.run.delivery ?? null, suspendedMs,
      ...(Object.keys(budgets).length ? { previousLimits, limits } : {}) }]
    this.run.status = 'running'
    this.run.blockedReason = null
    this.run.endedAt = null
    delete this.run.finalizeInterrupted
    await this.persist({ type: 'finalizing', previousBlock: previous })
    // Its modules before delivery (module-locks.mjs): owed since the run ended, reserved by supervisor.finalize,
    // waited for while another run holds one. Stopped meanwhile, it delivers nothing and stands blocked as before.
    if (!await this.holdRevisionModules() || this.controller.signal.aborted) return this.finalizeStopped({ previous, previousLimits })
    if (await this.evaluateClosure({ mayReturnDelivery }) === 'returned') {
      this.run.finalizations.at(-1).returned = { deliveryReturn: this.run.deliveryReturns?.length ?? null }
      await this.persist({ type: 'finalize-returned', suspendedMs })
      return 'returned'
    }
    this.run.endedAt = this.clock.iso()
    await this.persist({ type: 'finished', reason: 'finalize', outcome: this.run.outcome, blockedReason: this.run.blockedReason })
    return this.run
  }

  /**
   * A finalize stopped before closure (while it waited for its modules): blocked again where it was, nothing
   * delivered. A service shutdown marks it `finalizeInterrupted`, so the next start finalizes it again
   * (supervisor.resumeInterrupted) and its module reservation stands until then.
   */
  async finalizeStopped ({ previous, previousLimits }) {
    const shutdown = this.abortReason === SERVICE_SHUTDOWN
    this.run.status = 'blocked'
    this.run.blockedReason = previous
    this.run.endedAt = this.clock.iso()
    this.run.budgets.limits = previousLimits
    this.run.finalizations.at(-1).stopped = { at: this.clock.iso(), by: shutdown ? SERVICE_SHUTDOWN : 'operator' }
    if (shutdown) this.run.finalizeInterrupted = { at: this.clock.iso() }
    else await dropReservation(this.run.moduleLocks?.pool, this.runId).catch(() => {})
    await this.persist({ type: 'finalize-stopped', previousBlock: previous, stoppedBy: shutdown ? SERVICE_SHUTDOWN : 'operator' })
    return this.run
  }

  /**
   * Reconcile a delivery refused for drift on the approved patch's own paths
   * (source-reconcile.mjs). The approved patch is merged onto the source as
   * delivery reads it; a merge that carries the reviewed delta unaltered
   * outside the project's declared append paths is revalidated by the
   * configured checks, takes the approvals (`reconciledFrom`) and is delivered
   * by closure like any candidate. When all the drift is on paths declared
   * inert and every other path is byte-identical to the approved revision, no
   * check runs: the approved revision's passing result is carried (`carriedFrom`,
   * `entry.noDrive`). Anything else is journaled in `run.reconciliations` and
   * the run stays blocked exactly as it was.
   */
  async reconcileDelivery ({ policy = {}, actor = 'operator' } = {}) {
    await this.assertJournal()
    const refusal = reconcileUnavailable(this.run)
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 })
    if (!this.run.closure?.authorised || !Object.entries(this.run.closure.conditions ?? {}).every(([k, v]) => k === 'deliveryCompleted' || v === true)) {
      throw Object.assign(new Error('only a candidate that met every closure condition but delivery is reconciled'), { status: 409 })
    }
    await fs.access(this.run.workspace.path).catch(() => { throw Object.assign(new Error(`the worktree ${this.run.workspace.path} no longer exists`), { status: 409 }) })
    const runDir = store.runDir(this.issuePath, this.runId)
    // Every attempt starts from the approved patch on its own base, never from an earlier merge.
    const approved = this.run.reconciliations?.[0]?.approved ?? { revision: this.run.closure.revision, artifactRef: this.run.delivery.artifactRef, baseCommit: this.run.workspace.baseCommit }
    const n = (this.run.reconciliations?.length ?? 0) + 1
    const entry = { n, at: this.clock.iso(), by: actor, from: approved.revision, approved, policy, state: 'merging', previousBlock: this.run.blockedReason, previousDelivery: this.run.delivery ?? null }
    // The whole reconcile writes into the source (refs, then its delivery): it waits for a full verification
    // that snapshots any of those repositories, then holds its ticket to the end (cycle-gates.mjs).
    const reconcileTicket = await this.cycleWrite(this.sourceRepositories(), { action: 'reconcile' })
    this.heldWriteTicket = reconcileTicket
    try {
      return await this.reconcileHeld({ policy, actor, runDir, approved, n, entry })
    } finally {
      this.heldWriteTicket = null
      reconcileTicket.release()
    }
  }

  async reconcileHeld ({ policy, actor, runDir, approved, n, entry }) {
    this.run.reconciliations = [...(this.run.reconciliations ?? []), entry]
    await this.persist({ type: 'reconcile-started', n, from: approved.revision })
    const merge = await mergeOntoSource({ workspace: this.run.workspace, baseline: this.baseline ?? new Map(), revision: approved.revision, patchFile: path.join(runDir, approved.artifactRef),
      policy, ref: `refs/devpanel/reconciled/${this.runId}-${n}`, runDir, clock: this.clock })
    const refuse = async (state, error = null) => {
      Object.assign(entry, { state, endedAt: this.clock.iso(), ...(error ? { error } : {}) })
      // Decided: the attempt is the record now (supervisor.mjs announceEnd releases who waits).
      delete this.run.autoReconcile
      await this.persist({ type: 'reconcile-refused', n, state, conflicts: entry.conflicts })
      return this.run
    }
    try {
      Object.assign(entry, { mergeBase: merge.mergeBase, sourceBase: merge.sourceBase, publicationBase: merge.publicationBase, merged: merge.merged, appended: merge.appended, conflicts: merge.conflicts, error: merge.error })
      if (merge.state !== 'merged') return await refuse(merge.state)
      const { candidate } = merge
      const revision = candidate.fingerprint.fingerprint
      entry.revision = revision
      const kept = await keepCandidate({ candidate, workspace: this.run.workspace, revision, runDir, dir: path.join('reconcile', String(n)), clock: this.clock })
      entry.patch = kept.patch
      if (kept.reconstruction?.verified !== true) return await refuse('unverifiable', `the merged candidate's patch does not rebuild it: ${kept.reconstruction?.detail ?? 'unverified'}`)

      // Only inert paths drifted, by proof: the approved revision's passing full drive stands, gated on the base it ran on.
      if (merge.inert) entry.inert = merge.inert
      const passing = merge.inert?.proved ? this.run.checkResults.filter((c) => c.revision === approved.revision && isFull(c)).at(-1) : null
      const carried = passing && gatingResult(passing, this.run) === 'passed' ? passing : null
      if (merge.inert?.proved && !carried) entry.inert.notCarried = 'the approved revision has no full check result that passes the gate'

      let check = null
      let configured = null
      if (carried) {
        const detail = `Every drifted path is declared inert (${merge.inert.paths.slice(0, 5).join(', ')}${merge.inert.paths.length > 5 ? ', …' : ''}) and the ${merge.inert.compared} other paths are byte-identical to the approved revision, so its check result carries and no check ran.`
        entry.noDrive = { reason: 'inert-drift-only', detail, paths: merge.inert.paths, compared: merge.inert.compared, check: { revision: carried.revision, result: carried.result, at: carried.at, dir: carried.dir ?? null } }
        entry.checks = { result: 'not-run', gating: 'passed', carriedFrom: approved.revision, reason: detail }
      } else {
        // Revalidation: the configured checks on the merged candidate, judged as closure judges them.
        configured = this.run.checkRefresh?.target ?? this.snapshot.checks?.target ?? null
        const target = isModulesTarget(configured) ? (configured.modules ? this.modulesDriveFor(configured, candidate.fingerprint).target : null) : configured?.tiers ? tierTarget(configured, 'full') : configured
        const requirement = this.snapshot.checks.requirement
        const runs = Boolean(target) && (target.kind === 'local' || requirement === 'required')
        check = runs ? await this.checkCandidate({ target, revision, fingerprint: candidate.fingerprint, baseCommit: candidate.baseCommit, baseline: candidate.baseline, workspacePath: candidate.path }) : null
        const gateRun = { ...this.run, workspace: { ...this.run.workspace, baseCommit: candidate.baseCommit } }
        const gating = check ? gatingResult(check, gateRun) : 'unavailable'
        // The whole record: a refused check never joins checkResults (closure reads those), so its commands stay readable from here (check-log.mjs).
        entry.checks = check ? { ...check, gating, reason: gateReason(check, gateRun), error: check.error ?? null }
          : { result: 'not-run', gating, reason: target ? 'the staging drive runs on a reconciled candidate only when checks are required' : 'no check target' }
        const satisfied = requirement === 'none' ? true : requirement === 'optional' ? gating !== 'failed' : gating === 'passed'
        // A failure the operator accepted on the approved revision stays accepted on its merge; one nobody named does not.
        const accepted = this.run.closure.acceptedCheckRisk
        if (!satisfied && check && accepted?.revision === approved.revision && acceptanceCovers(accepted, check, gateRun)) entry.acceptedCheckRisk = true
        // The raw result alone misleads: a drive can pass while a selftest new against the baseline still gates it.
        else if (!satisfied) return await refuse('revalidation-failed', `the checks on the merged candidate did not pass the gate (gating ${gating}; drive result ${check?.result ?? 'not run'}): ${entry.checks.reason}`)
        // The gate ignored a failure on this drive: the auditors hear of it before anything is carried or delivered.
        const unheard = check?.baselineComparison?.selftest?.unstable?.length ? await this.noticeAuditors({ check, gating, entry, approved, kept, runDir }) : null
        if (unheard) return await refuse(unheard.state, unheard.error)
      }

      // Accepted: the merged candidate is the run's revision, with the approvals carried.
      const original = this.run.approvals.filter((a) => a.revision === approved.revision && !a.reconciledFrom)
      this.run.approvals = [...original, ...original.map((a) => ({ ...a, revision, reconciledFrom: approved.revision }))]
      const driven = check ? [{ ...check, ...(configured?.tiers ? { tier: 'full' } : isModulesTarget(configured) ? { tier: 'modules' } : {}), reconciledFrom: approved.revision, step: null }] : []
      const result = carried ? [{ ...carried, revision, reconciledFrom: approved.revision, carriedFrom: approved.revision, carriedBecause: 'inert-drift-only', carriedAt: this.clock.iso(), step: null }] : driven
      this.run.checkResults = [...this.run.checkResults.filter((c) => c.revision === approved.revision), ...result]
      this.run.revisions.push({ fingerprint: revision, byStep: this.run.revisions.find((r) => r.fingerprint === approved.revision)?.byStep ?? null, at: this.clock.iso(),
        rule: candidate.fingerprint.rule, reconciledFrom: approved.revision, baseCommit: candidate.baseCommit, ...this.revisionModules(candidate.fingerprint) })
      Object.assign(entry, { state: 'accepted', endedAt: this.clock.iso() })
      this.run.status = 'running'
      this.run.blockedReason = null
      this.run.endedAt = null
      delete this.run.autoReconcile
      await this.persist({ type: 'reconciled', n, from: approved.revision, revision, merged: entry.merged, appended: entry.appended, ...(carried ? { noDrive: true } : {}) })
    } catch (error) {
      // Before acceptance nothing of the run changed: the attempt is the record.
      if (entry.state !== 'accepted') return await refuse('failed', error.message)
      throw error
    } finally {
      await merge.release?.()
    }
    await this.evaluateClosure()
    this.run.endedAt = this.clock.iso()
    await this.persist({ type: 'finished', reason: 'reconcile', outcome: this.run.outcome, blockedReason: this.run.blockedReason })
    return this.run
  }
}
