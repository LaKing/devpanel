// Run supervisor part: finalize a run blocked at delivery, and record a manual landing.
import { projectPath as projectDir, resolveProjectPath } from '../project-path.mjs'
import path from 'node:path'
import { resumeRun, worktreeDiffDelivery } from '../runtime/launch.mjs'
import { reconcileUnavailable } from '../runtime/source-reconcile.mjs'
import { LockHeld } from '../runtime/lock.mjs'
import { conflictMessage, exclusivityOf } from '../run-exclusivity.mjs'
import * as store from '../runtime/store.mjs'
import { oweEnded, oweReleased, reserveModules } from '../runtime/module-locks.mjs'
import { err } from './basics.mjs'
import { translate, supportedActions } from './actions.mjs'

export function finalizePart (sup) {
  /**
   * Evaluate closure again for a run that stopped at delivery. Same exclusivity
   * as a start or an answer: one live run per issue, ownership taken through
   * the lock, the worktree settled afterwards by the same rules as any finish.
   * `reconcile` first merges the approved patch onto the drifted source under
   * the project's current `workspace.reconcile` policy (engine.reconcileDelivery).
   *
   * A finalize whose delivery meets a text conflict with the source gives it back
   * to the author (engine.returnFromDelivery), as the drive loop's own closure
   * does: the run is live again and is driven on here like an answered one. The
   * modules its end gave back are owed, never a refusal: the return is already on
   * the record, and the engine takes them before any turn, waiting for a holder.
   */
  async function finalize ({ project, issueId, runId, reconcile = false, actor = 'operator', budgets = {} }) {
    const action = reconcile ? 'reconcile-delivery' : 'finalize'
    if (sup.shuttingDown) throw Object.assign(err(503, 'the server is shutting down'), { started: false, retryable: true })
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const k = sup.key(project, issueId)
    if (sup.starting.has(k) || sup.active.has(k)) throw err(409, 'a run is already active for this issue')
    // During the full verification only a run the freeze holds whole is refused (one whose snapshot cannot be read
    // included, before anything else is read); a contained run's delivery is admitted, and its writes into what the
    // cycle snapshots wait for the thaw (cycle-gates.mjs).
    let contained = null
    for (let c = sup.freeze?.cycleId; c && sup.frozenFor(project); c = sup.freeze?.cycleId) {
      const whole = await sup.wholeStoredRun(project, issueId, runId)
      if (sup.freeze?.cycleId !== c) continue
      if (whole) throw sup.freezeRefusal()
      contained = c
      break
    }
    sup.starting.add(k)
    sup.pendingWrites.set(k, { project, issueId, runId, phase: action, since: new Date().toISOString() })
    let engine = null
    try {
      let issue
      await sup.admission(project, async () => {
        issue = await sup.issues.getIssue(project, issueId)
        if (issue.packed) throw err(409, 'This issue is archived. Restore it before starting or continuing a run.')
        const snapshot = await store.readSnapshot(issue.path, runId).catch(() => null)
        const holder = await sup.exclusiveHolder(project, issueId, exclusivityOf(snapshot))
        if (holder) throw err(409, conflictMessage(holder), holder)
        sup.inquiryAdmission(issue)
        const harnesses = await sup.loadHarnesses()
        engine = await sup.resumeEngine({
          issuePath: issue.path,
          runId,
          harnesses,
          stepStore: { create: (options) => sup.issues.createStep(project, issueId, options) },
          deliveryProvider: worktreeDiffDelivery,
          configRoot: sup.configRoot,
          projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }),
          projectAlias: projectDir(project, sup.projectsDir),
          availability: sup.availability,
          emit: (event) => sup.emit?.({ ...event, project, issueId, runId })
        })
      })
      sup.armAutoReconcile(engine, project)
      if (!supportedActions(engine.run).includes(action)) throw err(409, reconcile ? `This run cannot be reconciled: ${reconcileUnavailable(engine.run) ?? 'it is not waiting at delivery'}.` : 'This run is not waiting at delivery; there is nothing to finalize.')
      // The budget is checked like every continuation's, before the workspace is touched:
      // refused here, the run stays blocked where it was (a refusal inside would fail it).
      if (!reconcile) engine.finalizeLimits({ budgets })
      // Its modules before it delivers (module-locks.mjs): owed since the run ended, taken by engine.finalize,
      // waited for while another run holds one, never refused. The reservation is written here, outside the
      // project's admission but under this run's issue lock (resumeEngine) and before engine.finalize records the
      // finalization: from that decision on, no start takes a module it waits for. A reconcile knows its modules only once
      // the candidate is merged and read, so the engine takes and reserves them itself (reconcileDelivery).
      if (!reconcile && engine.run.moduleLocks) {
        await oweEnded(engine.run)
        await reserveModules(engine.run, { issuePath: issue.path, decision: 'finalize' })
      }
      // The policy is the project's as configured now, like a check refresh's target; it is recorded on the attempt.
      const policy = reconcile ? await sup.reconcilePolicyOf(project) : null
      if (engine.run.workspace?.state === 'retained') {
        engine.run.workspace.state = 'active'
        engine.run.workspace.retainedReason = null
        await store.writeRun(engine.issuePath, engine.runId, engine.run)
      }
      const record = { runId, issuePath: issue.path, project, issueId, phase: action, engine, reservation: null, controller: new AbortController(), stopping: false, finished: null, home: Boolean(issue.home), cycleId: engine.run.fullVerification?.cycleId ?? null, writes: true, ...(contained ? { whole: false, classifiedFor: contained } : {}) }
      // At registration the classification is the current cycle's (continuation-crosses-thaw): one made for an earlier
      // cycle, or none (a cycle that froze while the engine was loading, when this was not yet in `active`), is read
      // again against this run's workspace, until the cycle frozen after the reading is the one it was read for.
      // `pendingWrites` still names the operation meanwhile, so the cycle waits for it.
      await sup.classifyNow(record, engine.snapshot, engine.run.workspace)
      engine.cycleGate = sup.gates.gateFor(record)
      sup.active.set(k, record)
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      const settle = async () => {
        await sup.settleWorkspace(record)
        sup.active.delete(k)
        await sup.announceEnd(project, issueId, runId)
      }
      // The re-check before delivery, with nothing awaited between it and the delivery call: a freeze
      // that began while this was being prepared refuses it here, delivering nothing; otherwise the
      // delivery starts in this tick, already in `active`, and the cycle waits for it.
      if (sup.frozenFor(project) && sup.wholeRecord(record)) {
        await sup.settleWorkspace(record).catch(() => {})
        sup.active.delete(k)
        throw sup.freezeRefusal()
      }
      // The operation answers `waiting` as soon as one of its writes waits for a full verification, and goes on in
      // the background: it ends by itself at the thaw, announced like any end (cycle-gates.mjs).
      let signalWaiting
      const waiting = new Promise((resolve) => { signalWaiting = resolve })
      engine.onCycleWait = (token) => signalWaiting(token)
      // Or as soon as it waits for a module another run holds: it delivers once the set is free.
      let signalModules
      const moduleWait = new Promise((resolve) => { signalModules = resolve })
      engine.onModuleWait = (wait) => signalModules(wait)
      const delivering = (async () => {
        sup.emit?.({ type: reconcile ? 'run-reconciling' : 'run-finalizing', project, issueId, runId })
        try {
          const done = await (reconcile ? engine.reconcileDelivery({ policy, actor }) : engine.finalize({ mayReturnDelivery: true, budgets }))
          return { returned: !reconcile && done === 'returned' }
        } catch (error) {
          await sup.failRecord(record, error)
          return { returned: false }
        }
      })()
      const afterDelivery = async ({ returned }) => {
        if (returned) {
          const decision = { deliveryReturn: engine.run.deliveryReturns?.length ?? null }
          record.finished = (async () => {
            try {
              if (oweReleased(engine.run)) await store.writeRun(engine.issuePath, engine.runId, engine.run)
              sup.emit?.({ type: 'run-resumed', project, issueId, runId, decision })
              await sup.driveEngine(record, engine)
            } catch (error) {
              await sup.failRecord(record, error)
            } finally {
              await settle()
            }
          })()
          return { runId, status: 'pending', decision }
        }
        await settle()
        return { runId, status: engine.run.status, outcome: engine.run.outcome, blockedReason: engine.run.blockedReason,
          ...(reconcile ? { reconciliation: engine.run.reconciliations?.at(-1) ?? null } : {}) }
      }
      const first = await Promise.race([delivering.then((done) => ({ done })), waiting.then((token) => ({ token })), moduleWait.then((modules) => ({ modules }))])
      if (first.modules) {
        record.finished = delivering.then(afterDelivery).catch((error) => console.warn(`[devpanel] ${action} of ${project}/${issueId} run ${runId} after its module wait: ${error.message}`))
        return { runId, status: 'waiting', waitingFor: 'modules', modules: first.modules.modules, holders: first.modules.holders }
      }
      if (first.token) {
        record.finished = delivering.then(afterDelivery).catch((error) => console.warn(`[devpanel] ${action} of ${project}/${issueId} run ${runId} after the full verification: ${error.message}`))
        return { runId, status: 'waiting', cycleId: first.token.cycleId, waitingFor: reconcile ? 'reconcile' : 'delivery' }
      }
      return afterDelivery(first.done)
    } catch (error) {
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      if (engine && !sup.active.has(k)) {
        // A finalize refused before it was registered gives back its reservation (its set stays owed on the record).
        await sup.releaseEndedRunLocks(engine.run, engine.issuePath)
        await engine.runLock?.release().catch(() => {})
      }
      throw translate(error)
    }
  }

  /**
   * A person's record that they landed a run's work by hand: what was applied,
   * where it went (a commit or a checkout path), when, and what they changed
   * beyond the patch. It is a claim with evidence, nothing is read from the
   * source repository to support or refute it, and it changes no outcome,
   * closure or approval. A settled run has no engine in memory, so one is
   * loaded for it, holding the run lock, and the record is written through that
   * engine's queue (engine.recordLanding).
   */
  async function markLanded ({ project, issueId, runId, by, applied, commit = null, checkout = null, handChanges, landedAt = null }) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\0\r]/.test(value) ? value.trim() : null
    const record = { by: text(by, 200), applied: text(applied, 2000), handChanges: text(handChanges, 4000),
      commit: commit == null ? null : text(commit, 64), checkout: checkout == null ? null : text(checkout, 1000) }
    if (!record.by) throw err(400, 'who landed it is required')
    if (!record.applied) throw err(400, 'applied is required: say what was applied (the patch, a part of it, a revision)')
    if (!record.handChanges) throw err(400, 'handChanges is required: say what was changed by hand beyond the patch, or "none"')
    if (!record.commit && !record.checkout) throw err(400, 'name the commit hash or the checkout path it landed in')
    if (record.commit && !/^[0-9a-f]{7,64}$/i.test(record.commit)) throw err(400, 'commit must be a hexadecimal commit hash')
    if (record.checkout && (!path.isAbsolute(record.checkout) || /[\x00-\x1f]/.test(record.checkout))) throw err(400, 'checkout must be an absolute path')
    if (landedAt != null && !Number.isFinite(Date.parse(landedAt))) throw err(400, 'landedAt must be a date and time')
    const issue = await sup.issues.getIssue(project, issueId)
    if (issue.packed) throw err(409, 'This issue is archived. Restore it before recording a landing.')
    if (sup.active.has(sup.key(project, issueId)) || sup.starting.has(sup.key(project, issueId))) throw err(409, 'A run is active on this issue; wait for it to settle.')
    let engine = null
    try {
      engine = await resumeRun({ issuePath: issue.path, runId, harnesses: {}, configRoot: sup.configRoot, projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null) })
      const landed = await engine.recordLanding({ ...record, landedAt: landedAt ? new Date(landedAt).toISOString() : null })
      await engine.runLock?.release().catch(() => {})
      engine = null
      await sup.announceEnd(project, issueId, runId, 'run-landed')
      return { runId, landed }
    } catch (error) {
      await engine?.runLock?.release().catch(() => {})
      if (error.code === 'ENOENT') throw err(404, 'No such run')
      if (error instanceof LockHeld) throw err(409, 'Execution still owns this issue, or ownership cannot be verified. Landing not recorded.', { code: 'ISSUE_BUSY', retryable: true })
      throw error
    }
  }

  return { finalize, markLanded }
}
