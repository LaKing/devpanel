// Run supervisor part: pause, stop, abandon and delete a run.
import { reconcilePending, leaveRecovery } from '../runtime/run-control.mjs'
import { resolveProjectPath } from '../project-path.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { removeRunWorkspace } from '../runtime/launch.mjs'
import { planDeletedRun, retireRefs } from '../runtime/ref-retention.mjs'
import { LockHeld } from '../runtime/lock.mjs'
import { withIssueLock } from '../issue-locks.mjs'
import { unrecordedCleanup, unrecordedRefusal } from '../runtime/cleanup-barrier.mjs'
import * as store from '../runtime/store.mjs'
import { forgetRunDrives } from '../runtime/selftest-history.mjs'
import { destroyRunInstances } from '../runtime/stage-instances.mjs'
import { settleRunSyncs, syncDisposition } from '../runtime/sync-records.mjs'
import { dropReservation } from '../runtime/module-locks.mjs'
import { LIVE_STATUSES, err } from './basics.mjs'
import { supportedActions } from './actions.mjs'

export function stopPart (sup) {
  async function pauseRun ({ project, issueId, runId }) {
    const record = sup.active.get(sup.key(project, issueId))
    if (!record || record.runId !== runId || record.stopping) throw err(409, 'This run is not active here. Reload its state before pausing.')
    if (record.engine) await record.engine.requestPause()
    else {
      record.pauseRequested = true
      record.reservation.run.pauseRequested ??= { at: new Date().toISOString() }
      await store.writeRun(record.issuePath, runId, record.reservation.run)
      sup.emit?.({ type: 'pause-requested', project, issueId, runId })
    }
    return { runId, status: (record.engine ?? record.reservation).run.status, pauseRequested: true }
  }

  // ---------------------------------------------------------------- stopping

  /**
   * Ask a run to stop.
   *
   * Returns immediately with `stopping`; the run becomes `cancelled` only once
   * termination is confirmed. Repeated calls are harmless — the state is already
   * what they are asking for. A run that is preflighting stops too: the probes
   * are abandoned rather than paid for.
   */
  async function stop ({ project, issueId, runId, wait = false, actor = null, origin = 'operator' }) {
    const record = sup.active.get(sup.key(project, issueId))

    if (!record || record.runId !== runId) return stopUnowned({ project, issueId, runId })

    // Who stopped it, for a record that names it (an engine program's: the full verification's interruption).
    if (!record.stopping) {
      record.stopActor = actor || 'operator'
      record.stopOrigin = origin
    }
    await beginStop(record)

    if (wait) {
      let timer
      try {
        await Promise.race([record.finished, new Promise(resolve => { timer = setTimeout(resolve, 30000) })])
      } finally { clearTimeout(timer) }
      const current = await store.readRun(record.issuePath, runId)
      return { runId, status: current.status, settling: sup.active.has(sup.key(project, issueId)) }
    }
    return { runId, status: 'stopping' }
  }

  /**
   * The stop itself. `stoppedBy` is only for the service's own shutdown, and
   * reaches the record only if the run really ends cancelled: a run that misses
   * the grace period is recovery-required, whatever was asked of it. A run
   * already stopping keeps the reason of the stop that came first.
   */
  async function beginStop (record, stoppedBy = null) {
    if (record.stopping) return
    const { project, issueId, runId } = record
    record.stopping = true
    record.stoppedBy = stoppedBy
    const target = record.engine ?? record.reservation
    target.run.status = 'stopping'
    // Keep a request even when the interrupted writer ends in quarantine.
    // stoppedBy is reserved for automatic resumption after a service shutdown.
    const request = { at: new Date().toISOString(), actor: stoppedBy ?? record.stopActor ?? 'operator',
      origin: stoppedBy ? 'service' : record.stopOrigin ?? 'operator', phase: record.phase }
    target.run.stopRequests ??= []
    target.run.stopRequests.push(request)
    // Queue the writes in the run's usual order. Abort before yielding: a
    // completed preview could otherwise admit a cycle during the journal write.
    const saved = record.engine ? record.engine.saveRun() : sup.writeReservation(record)
    const event = { type: 'stop-requested', ...request }
    const logged = (record.engine ? record.engine.appendEvent(event) : store.appendEvent(record.issuePath, runId, event)).catch(error => {
      console.warn('[devpanel] stop request saved on the run only', { runId, error: error.message })
    })
    record.controller.abort()
    record.engine?.cancel(stoppedBy ?? 'requested')
    sup.emit?.({ type: 'stopping', project, issueId, runId, phase: record.phase })
    await Promise.all([saved, logged])
  }

  /**
   * A stop for a run this process is not driving.
   *
   * "Not in memory" is not the same as "already stopped". A run persisted as live
   * is either owned by another process — which this one cannot stop — or owned by
   * nobody, in which case what happened to its last invocation is unknown and the
   * honest answer is recovery, not a clean cancellation.
   */
  async function stopUnowned ({ project, issueId, runId }) {
    const issue = await sup.holderOf(project, issueId)
    const run = await store.readRun(issue.path, runId).catch(() => null)
    if (!run) throw err(404, 'no such run')

    // A run marked recovery-required was not stopped cleanly — what its last
    // invocation did is unknown. Reporting it as already stopped would claim
    // knowledge nobody has.
    if (run.blockedReason === 'recovery-required') {
      return {
        runId,
        status: run.status,
        blockedReason: run.blockedReason,
        recoveryRequired: true,
        detail: run.recovery?.reason ?? null
      }
    }

    if (!LIVE_STATUSES.includes(run.status)) {
      return { runId, status: run.status, alreadyStopped: true }
    }

    const owner = await sup.lockOwner(issue.path, runId)
    if (owner.forThisRun && sup.held(owner) && !owner.mine) {
      throw err(409, owner.liveness === 'alive' ? 'this run is driven by another process and cannot be stopped from here' : 'the owner of this run cannot be established, so it cannot be stopped from here', {
        owner: { pid: owner.record?.owner?.pid ?? null, host: owner.record?.owner?.host ?? null }
      })
    }

    const reconciled = await sup.markUnowned(issue.path, run, owner)
    if (!reconciled) {
      // Nothing written: the lock is held, or the run settled meanwhile.
      const now = await store.readRun(issue.path, runId).catch(() => null)
      if (now && !LIVE_STATUSES.includes(now.status)) {
        return now.blockedReason === 'recovery-required'
          ? { runId, status: now.status, blockedReason: now.blockedReason, recoveryRequired: true, detail: now.recovery?.reason ?? null }
          : { runId, status: now.status, alreadyStopped: true }
      }
      throw err(409, 'the issue\'s run lock is held by another process, so this run cannot be marked from here now')
    }
    return {
      runId,
      status: reconciled.status,
      blockedReason: reconciled.blockedReason,
      recoveryRequired: true
    }
  }

  async function abandon ({ project, issueId, runId }) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const issue = await sup.holderOf(project, issueId)
    if (sup.active.has(sup.key(project, issueId))) throw err(409, 'Stop the active run and wait for it to finish before abandoning.')
    try {
      return await withIssueLock(path.join(issue.path, '.run.lock'), { purpose: 'run-abandon', takeOverDead: false }, async () => {
        const run = await store.readRun(issue.path, runId)
        if (run.abandonment) return run
        if (LIVE_STATUSES.includes(run.status)) throw err(409, 'The run still claims to be active. Stop it before abandoning.')
        if (!['blocked', 'paused', 'failed'].includes(run.status) && !supportedActions(run).includes('abandon')) throw err(409, 'This run does not need abandonment.')
        const original = JSON.parse(await fs.readFile(path.join(store.runDir(issue.path, runId), 'run.json'), 'utf8'))
        const at = new Date().toISOString()
        // Preserve the unresolved facts before clearing the execution blockers.
        run.abandonment = { at, by: 'operator', previousStatus: run.status, recovery: original.recovery ?? null,
          blockedReason: run.blockedReason, participants: structuredClone(run.participants ?? {}),
          outcome: run.outcome, result: run.result, journal: run.journal ?? null, integrity: run.integrity ?? null }
        run.status = 'cancelled'
        run.endedAt = at
        run.outcome = 'unresolved'
        leaveRecovery(run, { how: 'abandoned', by: 'operator', at, clear: { required: false, resolution: 'abandoned', resolvedAt: at } })
        run.blockedReason = null
        for (const participant of Object.values(run.participants ?? {})) {
          participant.pendingInvocation = null
          participant.state = 'abandoned'
        }
        if (run.workspace && run.workspace.state !== 'removed') {
          run.workspace.state = 'retained'
          run.workspace.retainedReason = 'Operator abandoned interrupted work; outcomes remain unverified.'
        }
        await store.writeRun(issue.path, runId, run)
        // An abandoned run carries no decision on: a module reservation it left goes.
        await dropReservation(run.moduleLocks?.pool, runId).catch(() => {})
        await sup.announceEnd(project, issueId, runId, 'run-abandoned')
        return run
      })
    } catch (error) {
      if (error.code === 'ENOENT') throw err(404, 'No such run')
      if (error instanceof LockHeld) throw err(409, 'Execution still owns this issue, or ownership cannot be verified. Abandonment refused.', { code: 'ISSUE_BUSY', retryable: true })
      throw error
    }
  }

  /**
   * Delete a settled run: its workspace, its record under runs/<id>/ and its
   * step folders in the issue (turns, operator answers, the result entry).
   * Irreversible, and on the operator's click alone: the panel asks nothing, as
   * the trash icon promises. What stays: the step reservations, so a number is
   * never handed out twice and provenance holds; the spending ledger, which is
   * accounting. Its refs/devpanel/* go too, but only when the run would have
   * kept nothing else (ref-retention.mjs, execution-contract.md "Retiring
   * refs/devpanel/*"): the gates are read before anything is removed, the refs
   * captured with their oids, and deleted in one transaction once the record is
   * gone; a run that fails a gate keeps its refs and is deleted all the same
   * (`refs` on the result says which). A live or paused run is refused — stop or
   * abandon it first — and the issue lock is taken so no start races the delete.
   */
  async function deleteRun ({ project, issueId, runId }) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    const issue = await sup.holderOf(project, issueId)
    if (issue.packed || issue.archived) throw err(409, 'This issue is archived. Restore it before deleting a run.')
    if (sup.active.has(sup.key(project, issueId)) || sup.starting.has(sup.key(project, issueId))) throw err(409, 'A run is active on this issue; wait for it to settle.')
    try {
      // The issue's step lock straight after the run lock, before anything changes: coverage receipts check and
      // write under it (issues.js writeCoverageReceipt), and a busy one refuses (ISSUE_BUSY) with nothing touched.
      return await withIssueLock(path.join(issue.path, '.run.lock'), { purpose: 'run-delete', takeOverDead: false }, () =>
        withIssueLock(path.join(issue.path, '.step-alloc.lock'), { purpose: 'run-delete', waitMs: sup.seams.stepLockWaitMs ?? 10000, doing: 'Deleting the run' }, async () => {
        const run = await store.readRun(issue.path, runId)
        if (LIVE_STATUSES.includes(run.status) || run.status === 'paused') throw err(409, `The run is ${run.status}. Stop or abandon it before deleting.`)
        if (reconcilePending(run)) throw err(409, 'An automatic reconcile of this run is undecided; wait for it before deleting.')
        // Its record may be the only durable copy of an unproved cleanup (the barrier file refused it).
        if ((await unrecordedCleanup(path.dirname(issue.path), run)).length) throw err(409, unrecordedRefusal(run, 'deleting the run'), { code: 'CLEANUP_UNRECORDED' })
        // Before anything goes: may its refs go with it, and which, at which oids.
        const refPlan = await planDeletedRun({ issuesRoot: path.dirname(path.dirname(issue.path)), issuePath: issue.path, runId, actionsOf: (r) => supportedActions(r) })
          .catch((error) => ({ eligible: false, reason: 'error', error }))
        await removeRunWorkspace(run, await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null))
        // Its end destroyed its stage instances; one that could not be removed then is tried once more.
        await destroyRunInstances(runId, { reason: 'run-deleted' }).catch(() => [])
        // So is a dependency sync neither its drive nor its end could revert.
        if (syncDisposition(run) === 'revert') await settleRunSyncs(runId, { how: 'revert', reason: 'run-deleted' }).catch(() => [])
        let reservations = []
        try { reservations = JSON.parse(await fs.readFile(path.join(issue.path, '.step-reservations.json'), 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
        const folders = new Set((run.steps ?? []).map((s) => `${s.number}-${s.slug}`))
        for (const r of reservations) if (r.invocationId === `run-result:${runId}`) folders.add(r.folder)
        // Only folders named like steps, directly in the issue: nothing outside it can be named here.
        for (const folder of folders) if (/^\d{3}-[a-z0-9-]+$/.test(folder)) await fs.rm(path.join(issue.path, folder), { recursive: true, force: true })
        await fs.rm(store.runDir(issue.path, runId), { recursive: true, force: true })
        // Its module reservation, if one was left (a deleted run reserves nothing: module-locks.mjs readReservations).
        await dropReservation(run.moduleLocks?.pool, runId).catch(() => {})
        // What its drives told the classification of unstable selftests goes with them.
        await forgetRunDrives(issue.path, runId)
        let refs = { retired: [], kept: refPlan.eligible ? null : refPlan.reason, changed: [], error: refPlan.error?.message ?? null }
        if (refPlan.eligible && refPlan.refs.length) {
          refs = await retireRefs({ repository: refPlan.repository, selected: refPlan.refs })
            .then((r) => ({ retired: r.retired, kept: null, changed: r.changed, error: null }), (error) => ({ retired: [], kept: null, changed: [], error: error.message }))
        }
        if (refs.error) console.warn(`deleteRun ${project}/${issueId}/${runId}: its refs/devpanel/* were kept: ${refs.error}`)
        return { runId, deleted: true, steps: [...folders].sort(), refs }
      }))
    } catch (error) {
      if (error.code === 'ENOENT') throw err(404, 'No such run')
      if (error instanceof LockHeld) throw err(409, 'Execution still owns this issue, or ownership cannot be verified. Run not deleted.', { code: 'ISSUE_BUSY', retryable: true })
      throw error
    }
  }

  return { pauseRun, stop, beginStop, abandon, deleteRun }
}
