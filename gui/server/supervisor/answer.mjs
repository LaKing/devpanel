// Run supervisor part: operator actions on a run that is not live (answer): resume, continue, refresh checks,
// recover and the integrity dispositions.
import { awaitsSetup } from '../runtime/run-control.mjs'
import { modulesTarget, projectInfrastructure, stagingTarget } from '../infrastructure.mjs'
import { isModulesTarget } from '../runtime/modules-tier.mjs'
import { projectPath as projectDir, resolveProjectPath } from '../project-path.mjs'
import path from 'node:path'
import { resumeRun, worktreeDiffDelivery } from '../runtime/launch.mjs'
import { conflictMessage, exclusivityOf, writesCheckout } from '../run-exclusivity.mjs'
import * as store from '../runtime/store.mjs'
import { captureIntegrity, integrityChanges, readIntegrity } from '../runtime/integrity.mjs'
import { endContinuation, lockRefusal, oweEnded, reclaimRunLocks, reserveModules, yieldForPause } from '../runtime/module-locks.mjs'
import { err } from './basics.mjs'
import { translate } from './actions.mjs'

export function answerPart (sup) {
  /**
   * Answer the question a paused run asked, and drive it on.
   *
   * The answer is recorded by the engine as an operator step before anything
   * resumes, so a crash right after leaves the decision on disk. The same
   * exclusivity applies as for a start: one live run per issue, and none beside
   * a run this one cannot share the project with.
   */
  async function answer ({ project, issueId, runId, text, actor, origin, pauseId, retryInput = false, refreshChecks = false, resume = false, strategy = null, recover = false, integrity = null, budgets = {}, continueRun = false, acceptCheck = null, acceptShortWallClock = false }) {
    if (sup.shuttingDown) throw Object.assign(err(503, 'the server is shutting down'), { started: false, retryable: true })
    const k = sup.key(project, issueId)
    if (sup.starting.has(k) || sup.active.has(k)) throw err(409, 'a run is already active for this issue')
    sup.starting.add(k)
    // Taken to write until its snapshot says otherwise: a freeze beginning now waits for it.
    sup.pendingWrites.set(k, { project, issueId, runId, phase: 'continue', since: new Date().toISOString() })
    let engine = null
    let answerContained = false
    try {
      let issue
      await sup.admission(project, async () => {
        issue = await sup.holderOf(project, issueId)
        const snapshot = await store.readSnapshot(issue.path, runId).catch(() => null)
        // No writing run continues during the cycle but the cycle's own; the cycle resumes what it paused itself.
        if (sup.frozenFor(project) && origin !== 'full-verification' && writesCheckout(snapshot)) {
          const stored = await store.readRun(issue.path, runId).catch(() => null)
          // Read again after each await: a cycle that thawed meanwhile refuses nothing (continuation-crosses-thaw).
          for (let c = sup.freeze?.cycleId; c && sup.frozenFor(project) && stored?.fullVerification?.cycleId !== c; c = sup.freeze?.cycleId) {
            const whole = await sup.wholeOf(snapshot, stored?.workspace ?? null)
            if (sup.freeze?.cycleId !== c) continue
            if (whole) throw sup.freezeRefusal()
            answerContained = c
            break
          }
        }
        if (!writesCheckout(snapshot) || answerContained) sup.pendingWrites.delete(k)
        if (issue.packed) throw err(409, 'This issue is archived. Restore it before starting or continuing a run.')
        const holder = await sup.exclusiveHolder(project, issueId, exclusivityOf(snapshot))
        if (holder) throw err(409, conflictMessage(holder), holder)
        sup.inquiryAdmission(issue)
        const harnesses = await sup.loadHarnesses()
        engine = await resumeRun({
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
        // Its modules again (module-locks.mjs). A paused run gave its locks up at the pause and owes them;
        // an ended run's resume, continue, refresh of checks, accepted check result or input retry owes the
        // set its end gave back. Neither is refused for a lock: the decision is recorded and the engine takes
        // the set before anything goes on, waiting for a holder (takePendingModules). The reservation is
        // written first, under this run's issue lock, so from the moment the decision exists no start can
        // take a module the run waits for. One paused before that rule still names locks of an earlier
        // process: they become owed here. An integrity restore or accept-partial, and a recovery, re-take the
        // set first, and a module another run took meanwhile refuses them, naming the holder; an abandon takes none.
        if (engine.run.moduleLocks && !integrity && !recover) {
          // A paused run's yield is written now; an ended run's owed set goes to disk with its decision, so a
          // refused one leaves the record as it was (only the reservation is dropped, releaseEndedRunLocks).
          if (engine.run.status === 'paused') { if (await yieldForPause(engine.run)) await store.writeRun(issue.path, runId, engine.run) } else await oweEnded(engine.run)
          await reserveModules(engine.run, { issuePath: issue.path, decision: resume ? 'resume' : continueRun ? 'continue' : refreshChecks ? 'refresh-checks' : acceptCheck ? 'accept-check' : retryInput ? 'retry-input' : 'answer' })
        } else if (engine.run.moduleLocks && integrity?.disposition !== 'abandon') {
          const { conflicts } = await reclaimRunLocks(engine.run, { project, issueId, issuePath: issue.path, platform: sup.platform, persist: (run) => store.writeRun(issue.path, runId, run) })
          await store.writeRun(issue.path, runId, engine.run)
          if (conflicts.length) throw lockRefusal(await sup.nameHolders((await sup.modulePoolOf(project).catch(() => null))?.pool, conflicts))
        }
      })
      sup.armAutoReconcile(engine, project)
      if (integrity) {
        // Pinned to the state the operator inspected; the engine refuses a
        // disposition for a workspace that changed since, or one that is not
        // allowed for what the quarantined turn did.
        try {
          await engine.resolveIntegrity({ disposition: integrity.disposition, expectedStateHash: integrity.expectedStateHash, reason: integrity.reason, actor: actor ?? 'operator' })
        } catch (error) { throw err(409, error.message) }
        if (integrity.disposition === 'abandon') {
          await sup.releaseEndedRunLocks(engine.run, issue.path)
          await engine.runLock?.release().catch(() => {})
          sup.starting.delete(k)
          sup.pendingWrites.delete(k)
          await sup.announceEnd(project, issueId, runId)
          return { runId, status: engine.run.status, integrity: engine.run.integrity.status }
        }
      }
      if (!resume && !recover && !integrity && !retryInput && !refreshChecks && !continueRun && !acceptCheck && engine.run.status !== 'paused') throw err(409, 'this run is not waiting for a decision')
      if (recover) {
        const outcome = await engine.recoverOwnerLoss({ budgets, actor, origin })
        if (!outcome.resumed) {
          // Reconciliation is recorded; what is left needs a person. The locks re-taken for it go back
          // (still required on the record, so the next recovery takes them again).
          await sup.releaseEndedRunLocks(engine.run, issue.path)
          await engine.runLock?.release().catch(() => {})
          sup.starting.delete(k)
          sup.pendingWrites.delete(k)
          sup.emit?.({ type: 'run-recovery-required', project, issueId, runId })
          return { runId, status: engine.run.status, recovered: false, reason: outcome.reason }
        }
      }
      const setup = resume && awaitsSetup(engine.run)
      const decision = integrity ? { integrity: integrity.disposition } : recover ? { recovered: true } : resume ? await engine.resumeExecution({ budgets, strategy, unrecordedBarrier: await sup.unrecordedBarrier(path.dirname(issue.path)), actor, origin, acceptShortWallClock }) : acceptCheck ? await engine.acceptCheckResult({ ...acceptCheck, actor }) : continueRun ? await engine.continueRun({ text, actor, budgets, acceptShortWallClock }) : refreshChecks ? await engine.refreshClosureChecks(await projectInfrastructure(project, { root: sup.configRoot }).then((infra) => infra ? (isModulesTarget(engine.snapshot.checks?.target) ? modulesTarget(infra) : stagingTarget(infra)) : null)) : retryInput ? await engine.retryInputFailure() : await engine.answer({ text, actor, pauseId })
      // The continuation went on (the run reads live again): its re-taken locks no longer need the marker.
      endContinuation(engine.run)
      // Stopped before it had a workspace: the setup it never finished, from its
      // own snapshot, and the turns after it, as a start would have gone on.
      if (setup) {
        engine.run.status = 'preflighting'
        engine.run.preflight = { ...engine.run.preflight, state: 'pending', startedAt: engine.clock.iso(), endedAt: null }
        await store.writeRun(engine.issuePath, engine.runId, engine.run)
        const reservation = { runId, runLock: engine.runLock, resolution: { resolved: engine.snapshot }, run: engine.run, issuePath: issue.path, clock: engine.clock }
        const record = { runId, issuePath: issue.path, project, issueId, phase: 'preflight', engine: null, reservation, controller: new AbortController(), stopping: false, finished: null, home: Boolean(issue.home), cycleId: engine.run.fullVerification?.cycleId ?? null, writes: writesCheckout(engine.snapshot), ...(answerContained ? { whole: false, classifiedFor: answerContained } : {}) }
        const harnesses = await sup.loadHarnesses()
        const projectPath = await resolveProjectPath(project, { projectsDir: sup.projectsDir })
        sup.active.set(k, record)
        sup.starting.delete(k)
        sup.pendingWrites.delete(k)
        sup.adoptClassification(record)
        // Admitted just before a freeze closed admission: a writing one is classified for it, and asked to pause only if whole.
        if (sup.frozenFor(record.project) && !sup.ofCycle(record) && sup.writes(record)) {
          await sup.classifyNow(record, sup.snapshotOf(record), sup.workspaceOf(record))
          await Promise.resolve(sup.freezeRecord(record)).catch(() => {})
        }
        sup.emit?.({ type: 'run-resumed', project, issueId, runId, decision })
        record.finished = sup.drive(record, { harnesses, configRoot: sup.configRoot, projectPath, projectAlias: projectDir(project, sup.projectsDir) })
        return { runId, status: 'preflighting', decision }
      }
      // The worktree was handed back when the run paused; it is ours again.
      if (engine.run.workspace?.state === 'retained') {
        engine.run.workspace.state = 'active'
        engine.run.workspace.retainedReason = null
        await store.writeRun(engine.issuePath, engine.runId, engine.run)
      }
      const record = { runId, issuePath: issue.path, project, issueId, phase: 'run', engine, reservation: null, controller: new AbortController(), stopping: false, finished: null, home: Boolean(issue.home), cycleId: engine.run.fullVerification?.cycleId ?? null, writes: writesCheckout(engine.snapshot), ...(answerContained ? { whole: false, classifiedFor: answerContained } : {}) }
      sup.active.set(k, record)
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      sup.adoptClassification(record)
      // Admitted just before a freeze closed admission: a writing one is classified for it, and asked to pause only if whole.
      if (sup.frozenFor(record.project) && !sup.ofCycle(record) && sup.writes(record)) {
        await sup.classifyNow(record, sup.snapshotOf(record), sup.workspaceOf(record))
        await Promise.resolve(sup.freezeRecord(record)).catch(() => {})
      }
      sup.emit?.({ type: 'run-resumed', project, issueId, runId, decision })
      record.finished = (async () => {
        try {
          await sup.driveEngine(record, engine)
        } catch (error) {
          await sup.failRecord(record, error)
        } finally {
          await sup.settleWorkspace(record)
          sup.active.delete(k)
          await sup.announceEnd(project, issueId, runId)
        }
      })()
      return { runId, status: 'pending', decision }
    } catch (error) {
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      if (engine && !sup.active.has(k)) {
        // Locks taken for a continuation that did not go on are given back: an ended run's stay required, a paused one's owed.
        await sup.releaseEndedRunLocks(engine.run, engine.issuePath)
        await engine.runLock?.release().catch(() => {})
      }
      throw translate(error)
    }
  }

  /**
   * What a quarantined run's workspace holds now, against the state the turn
   * received: the evidence a disposition is pinned to. Read-only; takes no lock.
   */
  async function inspectIntegrity ({ project, issueId, runId }) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const issue = await sup.holderOf(project, issueId)
    const engine = await resumeRun({ issuePath: issue.path, runId, harnesses: {}, takeLock: false, configRoot: sup.configRoot, projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null) })
    const report = engine.run.integrity?.latest ?? null
    if (engine.run.integrity?.status !== 'quarantined') throw err(409, 'this run has no source-integrity quarantine')
    const before = report?.before ? await readIntegrity(engine.integrityDir(), report.before) : null
    const current = await captureIntegrity(engine.run.workspace, { clock: engine.clock, trackedPaths: before?.trackedPaths })
    const changes = before ? integrityChanges(before, current) : null
    const acceptable = Boolean(report?.writesCode && report.outcome !== 'completed' && changes && !changes.head)
    return {
      runId,
      workspace: engine.run.workspace?.path ?? null,
      reason: report?.reason ?? null,
      role: report?.role ?? null,
      outcome: report?.outcome ?? null,
      cause: engine.run.recovery?.cause ?? null,
      stateHash: current.hash,
      restored: Boolean(before && current.hash === before.hash),
      changes: changes ? { head: changes.head, index: changes.index, paths: changes.paths.slice(0, 500), pathCount: changes.paths.length } : null,
      dispositions: [...(acceptable ? ['accept-partial'] : []), 'restored', 'abandon']
    }
  }

  return { answer, inspectIntegrity }
}
