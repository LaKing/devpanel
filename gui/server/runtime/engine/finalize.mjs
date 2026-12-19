// Engine part: completing a delivery after the loop: finalize, reconcile, a manual landing.
import { acceptanceCovers, SERVICE_SHUTDOWN } from '../run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fingerprint, FINGERPRINT_RULE, LEGACY_FINGERPRINT_RULE, candidateProjection, strayResults, workspaceProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { tierTarget } from '../baseline-cache.mjs'
import { isModulesTarget } from '../modules-tier.mjs'
import { gateReason, gatingResult } from '../baseline-failures.mjs'
import { dropReservation, endContinuation, oweEnded, reserveModules } from '../module-locks.mjs'
import { mergeOntoSource, keepCandidate, reconcileUnavailable } from '../source-reconcile.mjs'
import { FINALIZABLE_BLOCKS, uuid } from './basics.mjs'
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
      projection: candidateProjection(this.run.workspace),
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
    for (const a of [this.run.closure?.acceptedCheckRisk, this.run.checkAcceptanceRequest, this.run.checkRefresh]) if (a?.revision === approvedRevision) { a.revision = fresh.fingerprint; a.migratedFrom = approvedRevision }
    // The same bytes, so what the framework said of them stands (readRevision).
    const now = this.revisionModules(fresh)
    const kept = (from, keys) => Object.fromEntries(keys.filter((k) => from?.[k] !== undefined).map((k) => [k, from[k]]))
    if (now.affectedModules) Object.assign(now.affectedModules, kept(recorded.affectedModules, ['viaHooks', 'dependents', 'extra']))
    this.run.revisions.push({ fingerprint: fresh.fingerprint, byStep: recorded.byStep, at, rule: fresh.rule, migratedFrom: approvedRevision, migratedRule: rule, ...now, ...kept(recorded, ['hooks', 'readAs', 'moduleLocks']) })
    await this.persist({ type: 'revision-migrated', from: approvedRevision, to: fresh.fingerprint, rule: fresh.rule, previousRule: rule })
    return true
  }

  /**
   * A revision older code recorded with a seat-written testresults.json in it names content that is never the
   * candidate's (candidateProjection). When the worktree, read as that code read it, is still exactly that
   * revision, the revision is re-expressed without the file: approvals carry (the rest is what they examined),
   * the check does not (it ran with the file in its tree). The re-expressed revision is read like a new one
   * (readRevision): its check drives its hook subscribers and dependents, and waits for the modules it needs.
   * Anything else is left for the ordinary drift rules.
   */
  async dropStoredResults () {
    const ws = this.run.workspace
    const recorded = this.run.revisions?.at(-1)
    if (!recorded || !ws?.path || !ws.resultCollections) return false
    const files = await strayResults(ws.path, ws.resultCollections, this.baseline ?? new Map())
    if (!files.length) return false
    const read = (projection) => fingerprint(ws.path, { projection, baseCommit: ws.baseCommit, baseline: this.baseline ?? new Map(), clock: this.clock })
    const fresh = await read(candidateProjection(ws))
    if (fresh.fingerprint === recorded.fingerprint || (await read(workspaceProjection(ws))).fingerprint !== recorded.fingerprint) return false
    const from = recorded.fingerprint
    for (const a of this.run.approvals) if (a.revision === from) { a.revision = fresh.fingerprint; a.migratedFrom = from }
    for (const step of this.run.steps) if (step.revision === from) step.revision = fresh.fingerprint
    // A refresh asked for before this resume names the old revision: its check runs on the re-expressed one (checksBeforeLoop).
    if (this.run.checkRefresh?.revision === from) Object.assign(this.run.checkRefresh, { revision: fresh.fingerprint, migratedFrom: from })
    this.run.checkResults = this.run.checkResults.filter((c) => c.revision !== from)
    const record = { fingerprint: fresh.fingerprint, byStep: recorded.byStep, at: this.clock.iso(), rule: fresh.rule, migratedFrom: from, storedResultsDropped: files,
      ...(recorded.baseCommit ? { baseCommit: recorded.baseCommit } : {}), readAs: `${recorded.byStep}-${this.run.revisions.length}`, ...this.revisionModules(fresh) }
    await this.readRevision(record, fresh)
    this.run.revisions.push(record)
    await this.persist({ type: 'revision-migrated', from, to: fresh.fingerprint, rule: fresh.rule, storedResultsDropped: files })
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
    await this.dropStoredResults()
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
   *
   * A merged candidate of the modules tier is read and locked like any revision before its drive (readRevision). A
   * module another run holds is waited for without the write ticket; the source may have moved meanwhile, so the same
   * attempt then merges again.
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
    const locking = { begun: false, waited: null }
    for (;;) {
      // The whole reconcile writes into the source (refs, then its delivery): it waits for a full verification
      // that snapshots any of those repositories, then holds its ticket to the end (cycle-gates.mjs).
      const reconcileTicket = await this.cycleWrite(this.sourceRepositories(), { action: 'reconcile' })
      this.heldWriteTicket = reconcileTicket
      let done
      try {
        done = await this.reconcileHeld({ policy, runDir, approved, n, entry, locking })
      } finally {
        this.heldWriteTicket = null
        reconcileTicket.release()
      }
      if (done !== 'modules') return done
      // Another run holds a module the merged candidate needs: no start takes the rest meanwhile.
      await reserveModules(this.run, { issuePath: this.issuePath, decision: 'reconcile', clock: this.clock })
      if (!await this.holdRevisionModules()) return this.refuseReconcile(entry, 'stopped', 'stopped while it waited for modules another run holds')
      locking.waited = this.run.moduleLockWaits.at(-1)
    }
  }

  /** A reconcile attempt that ends without a candidate: the attempt is the record, and nothing else of the run changed. */
  async refuseReconcile (entry, state, error = null) {
    Object.assign(entry, { state, endedAt: this.clock.iso(), ...(error ? { error } : {}) })
    // Decided (supervisor.mjs announceEnd releases who waits).
    delete this.run.autoReconcile
    // The marker stands for locks still held, which go as the run settles.
    if (!this.run.moduleLocks?.held?.length) endContinuation(this.run)
    await this.persist({ type: 'reconcile-refused', n: entry.n, state, conflicts: entry.conflicts })
    return this.run
  }

  /**
   * The merged candidate's record, read like any revision's, with the modules it needs locked; null when another run
   * holds one (they are owed then, for reconcileDelivery to wait for). The run still reads as ended here, so its locks
   * carry a continuation's marker (module-locks.mjs runEnded), and the set its end gave back is taken with them.
   */
  async readMerged (record, candidate, locking) {
    const locks = this.run.moduleLocks
    if (locks && !locking.begun) {
      locking.begun = true
      await oweEnded(this.run)
      locks.continuation = uuid()
      await this.persist({ type: 'reconcile-locks', modules: locks.owed ?? [] })
    }
    await this.readRevision(record, candidate.fingerprint, candidate)
    if (locks && !await this.takePendingModules({ record, wait: false })) return null
    if (locking.waited) record.moduleLocks = { added: locking.waited.modules, waitedFrom: locking.waited.from }
    return record
  }

  /** One pass of a reconcile under its write ticket: the run, or 'modules' when it must first wait for a module. */
  async reconcileHeld ({ policy, runDir, approved, n, entry, locking }) {
    if (!this.run.reconciliations?.includes(entry)) {
      this.run.reconciliations = [...(this.run.reconciliations ?? []), entry]
      await this.persist({ type: 'reconcile-started', n, from: approved.revision })
    }
    const merge = await mergeOntoSource({ workspace: this.run.workspace, baseline: this.baseline ?? new Map(), revision: approved.revision, patchFile: path.join(runDir, approved.artifactRef),
      policy, ref: `refs/devpanel/reconciled/${this.runId}-${n}`, runDir, clock: this.clock })
    const refuse = (state, error = null) => this.refuseReconcile(entry, state, error)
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
      const approvedStep = this.run.revisions.find((r) => r.fingerprint === approved.revision)?.byStep ?? null
      const record = { fingerprint: revision, byStep: approvedStep, at: this.clock.iso(), rule: candidate.fingerprint.rule, reconciledFrom: approved.revision, baseCommit: candidate.baseCommit,
        readAs: `${approvedStep}-r${n}`, ...this.revisionModules(candidate.fingerprint) }
      if (carried) {
        const detail = `Every drifted path is declared inert (${merge.inert.paths.slice(0, 5).join(', ')}${merge.inert.paths.length > 5 ? ', …' : ''}) and the ${merge.inert.compared} other paths are byte-identical to the approved revision, so its check result carries and no check ran.`
        entry.noDrive = { reason: 'inert-drift-only', detail, paths: merge.inert.paths, compared: merge.inert.compared, check: { revision: carried.revision, result: carried.result, at: carried.at, dir: carried.dir ?? null } }
        entry.checks = { result: 'not-run', gating: 'passed', carriedFrom: approved.revision, reason: detail }
      } else {
        // Revalidation: the configured checks on the merged candidate, judged as closure judges them.
        configured = this.run.checkRefresh?.target ?? this.snapshot.checks?.target ?? null
        const tier = isModulesTarget(configured) && configured.modules ? { configured, record } : null
        if (tier) {
          if (!await this.readMerged(record, candidate, locking)) return 'modules'
          tier.stored = await this.storedFor(configured, { root: candidate.path, reading: record.hooks?.file })
          tier.drive = this.modulesDriveFor(configured, candidate.fingerprint, null, null, tier.stored, record)
        }
        const target = isModulesTarget(configured) ? tier?.drive.target ?? null : configured?.tiers ? tierTarget(configured, 'full') : configured
        const requirement = this.snapshot.checks.requirement
        const runs = Boolean(target) && (target.kind === 'local' || requirement === 'required')
        check = runs ? await this.checkCandidate({ target, revision, fingerprint: candidate.fingerprint, baseCommit: candidate.baseCommit, baseline: candidate.baseline, workspacePath: candidate.path, record }) : null
        if (check && tier) this.describeModules(check, tier)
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
      this.run.revisions.push(record)
      Object.assign(entry, { state: 'accepted', endedAt: this.clock.iso() })
      this.run.status = 'running'
      this.run.blockedReason = null
      this.run.endedAt = null
      delete this.run.autoReconcile
      endContinuation(this.run)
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
