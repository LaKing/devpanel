// Run supervisor part: what an ended run leaves: the cleanup proof, module locks, stage instances and the workspace.
import { awaitsRestart, restoreConfigRecovery } from '../runtime/run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { discardWorkspace, releaseOwnership, workspaceUnchanged } from '../runtime/launch.mjs'
import { withIssueLock } from '../issue-locks.mjs'
import { runProcess, terminatePids } from '../runtime/process.mjs'
import { openCleanup, proveEntries, cleanupRefusal, readBarrier, liftBarrierEntries } from '../runtime/cleanup-barrier.mjs'
import * as store from '../runtime/store.mjs'
import { destroyRunInstances } from '../runtime/stage-instances.mjs'
import { settleRunSyncs, syncDisposition } from '../runtime/sync-records.mjs'
import { dropReservation, releaseRunLocks, yieldForPause } from '../runtime/module-locks.mjs'
import { LIVE_STATUSES, err } from './basics.mjs'
import { workspaceDisposition } from './actions.mjs'

export function cleanupPart (sup) {
  /**
   * The run whose cleanup is being settled, refused while live. `run` is null
   * when its record is gone; `issuePath` is null when the issue itself is gone
   * (deleted, or packed by archiving): its barrier entries are then all there
   * is, and they are settled from their own metadata.
   */
  async function cleanupTarget ({ project, issueId, runId }) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw err(400, 'Invalid run id')
    if (typeof issueId !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(issueId) || issueId.startsWith('.')) throw err(400, 'Invalid issue id')
    await sup.issues.requireProject(project)
    const projectDir = path.join(sup.issues.ISSUES_DIR, project)
    const issue = await sup.holderOf(project, issueId).catch((error) => { if (error.status === 404) return null; throw error })
    if (!issue?.path) {
      if (!sup.unrecorded.get(path.resolve(projectDir))?.has(runId) && !(await readBarrier(projectDir)).entries.some((e) => e.issueId === issueId && e.runId === runId)) {
        throw err(404, issue ? 'This issue is archived and its run has no barrier entry to settle.' : 'No such issue, and no barrier entry of this run remains.')
      }
      return { issuePath: null, projectDir, run: null }
    }
    if (sup.active.get(sup.key(project, issueId))?.runId === runId) throw err(409, 'This run is active here. Stop it and wait for it to settle first.')
    const run = await store.readRun(issue.path, runId).catch((error) => { if (error.code === 'ENOENT') return null; throw error })
    if (run && LIVE_STATUSES.includes(run.status)) throw err(409, 'The run still claims to be active. Stop it before settling its cleanup.')
    const owner = await sup.lockOwner(issue.path, runId)
    if (owner.forThisRun && sup.held(owner)) throw err(409, `The run's lock is held by ${owner.liveness === 'alive' ? 'a live process' : 'a process whose liveness cannot be established'}.`)
    return { issuePath: issue.path, projectDir, run }
  }

  /*
   * A person's word that a run's escaped descendants are gone (OP-1): the run's
   * open cleanup entries and its barrier entries are lifted, recorded with who,
   * when and why. The only way for a structural entry (darwin, OP-2). Refused
   * while the run is live; a run whose record or issue is gone is settled from
   * the barrier alone.
   */
  async function acknowledgeCleanup ({ project, issueId, runId, reason, actor = 'operator' }) {
    const text = typeof reason === 'string' ? reason.trim() : ''
    if (!text || text.length > 2000) throw err(400, 'A reason of at most 2000 characters is required: say what you checked.')
    return sup.admission(project, async () => {
      const { issuePath, projectDir, run } = await cleanupTarget({ project, issueId, runId })
      const at = new Date().toISOString()
      const acknowledgement = { by: actor, at, reason: text }
      let current = null
      const tags = !run ? [] : await withIssueLock(path.join(issuePath, '.run.lock'), { purpose: 'cleanup-acknowledgement', takeOverDead: false }, async () => {
        current = await store.readRun(issuePath, runId)
        const open = openCleanup(current)
        for (const entry of open) Object.assign(entry, { acknowledgedAt: at, acknowledgement })
        if (open.length) {
          // Configuration recovery takes precedence over the settled hold (run-control.mjs).
          if (current.blockedReason === 'cleanup-unproved') restoreConfigRecovery(current, at)
          await store.writeRun(issuePath, runId, current)
          await store.appendEvent(issuePath, runId, { type: 'cleanup-acknowledged', by: actor, reason: text, tags: open.map((e) => e.tag) })
        }
        return open.map((e) => e.tag)
      })
      // What this server held for the run because the barrier file refused it.
      const dir = path.resolve(projectDir)
      const heldTags = openCleanup(sup.unrecorded.get(dir)?.get(runId)?.run).map((e) => e.tag)
      sup.unrecorded.get(dir)?.delete(runId)
      if (!sup.unrecorded.get(dir)?.size) sup.unrecorded.delete(dir)
      const lifted = await liftBarrierEntries(projectDir, { issueId, runId, type: 'acknowledged', by: actor, at, reason: text })
      if (current) await sup.keepOnBarrier(projectDir, current)
      if (!tags.length && !lifted.length && !heldTags.length) throw err(409, 'Nothing to acknowledge: this run has no unproved cleanup.')
      sup.emit?.({ type: 'cleanup-acknowledged', project, issueId, runId })
      return { runId, acknowledged: { ...acknowledgement, tags: [...new Set([...tags, ...lifted.map((e) => e.tag), ...heldTags])] } }
    })
  }

  /**
   * Prove a run's unproved cleanup on demand (Resume does it on its own): its
   * tags are scanned again, survivors of its own reaping stopped. Refused where
   * the entry is structural (darwin) or the scan unproved, and while the run is live.
   */
  async function proveCleanup ({ project, issueId, runId, actor = 'operator' }) {
    return sup.admission(project, async () => {
      const { issuePath, projectDir, run } = await cleanupTarget({ project, issueId, runId })
      const at = new Date().toISOString()
      const settle = async (open) => {
        if (!open.length) return { still: [], proved: [] }
        const still = await proveEntries(open, { platform: sup.platform, at, terminate: terminatePids })
        const proved = open.filter((e) => e.provedAt)
        if (proved.length) await liftBarrierEntries(projectDir, { issueId, runId, tags: proved.map((e) => e.tag), type: 'proved', by: actor, at })
        return { still, proved }
      }
      if (!run) {
        // The run's record (or its issue) is gone: its barrier entries carry the tags.
        const entries = (await readBarrier(projectDir)).entries.filter((e) => e.issueId === issueId && e.runId === runId).map((e) => ({ ...e }))
        const { still, proved } = await settle(entries)
        if (still.length) throw cleanupRefusal(still)
        return { runId, proved: true, tags: proved.map((e) => e.tag) }
      }
      return withIssueLock(path.join(issuePath, '.run.lock'), { purpose: 'cleanup-proof', takeOverDead: false }, async () => {
        const current = await store.readRun(issuePath, runId)
        const open = openCleanup(current)
        let outcome
        try {
          outcome = await settle(open)
          if (!outcome.still.length && current.blockedReason === 'cleanup-unproved') restoreConfigRecovery(current, at)
        } finally { await store.writeRun(issuePath, runId, current) }
        // Barrier entries of tags the record has settled (proved before, or
        // written ahead of a record a crash lost) are lifted too.
        await sup.keepOnBarrier(projectDir, current)
        const { still, proved } = outcome
        await store.appendEvent(issuePath, runId, { type: still.length ? 'cleanup-still-unproved' : 'cleanup-proved', by: actor, tags: (still.length ? still : proved).map((e) => e.tag) })
        if (still.length) throw cleanupRefusal(still)
        return { runId, proved: true, tags: proved.map((e) => e.tag) }
      })
    })
  }

  /**
   * A run's module locks go at its end and at a pause (module-locks.mjs): a paused run waits for
   * a person, so it holds nothing meanwhile and owes its set, which the engine takes again before
   * the run goes on. Written to the run record, and the release is announced so the supervisor's
   * ready queue reads the freed modules.
   */
  async function releaseEndedRunLocks (run, issuePath) {
    await destroyStageInstances(run, issuePath)
    if (!run?.moduleLocks) return
    try {
      // Its reservation goes too, unless the next start carries its decision on (a service shutdown).
      if (!awaitsRestart(run)) await dropReservation(run.moduleLocks.pool, run.runId)
      const paused = run.status === 'paused'
      if (paused ? await yieldForPause(run) : await releaseRunLocks(run)) {
        await store.writeRun(issuePath, run.runId, run)
        sup.emit?.({ type: 'module-locks-released', project: run.issue?.project ?? null, issueId: run.issue?.id ?? null, runId: run.runId, modules: run.moduleLocks.released?.modules ?? [], ...(paused ? { paused: true } : {}) })
      }
    } catch (error) { console.warn(`module locks of run ${run.runId} could not be released: ${error.message}`) }
  }

  /**
   * A run's stage instances go whenever it stops driving (stage-instances.mjs): at every
   * end, and at a pause too. An idle instance holds gigabytes of its staging host and one
   * of its few instance slots for a wait of unknown length, while a new one costs minutes:
   * the run's next drive after a resume creates it again from the revision it then checks.
   * The destroy is written to the run's record (`stageInstances[].destroyed`).
   *
   * Dependencies the run installed on the stage (sync-records.mjs) are reverted by the
   * drive that installed them as it ends. One still standing here (that revert failed, or
   * the drive was cut short) is reverted now, after the instance is gone, at every end and
   * at a pause, delivered or not: the stage stays on its deployed set
   * (`dependencySyncs[].settled`).
   */
  async function destroyStageInstances (run, issuePath) {
    if (!run?.runId) return
    try {
      const reason = run.status === 'paused' ? 'run-paused' : `run-${run.status ?? 'ended'}`
      const destroyed = await destroyRunInstances(run.runId, { reason })
      const settled = syncDisposition(run) === 'revert' ? await settleRunSyncs(run.runId, { how: 'revert', reason }) : []
      for (const s of settled) {
        const entry = (run.dependencySyncs ?? []).findLast((d) => d.name === s.owner && d.outcome === 'synced' && !d.settled?.passed)
        const { owner, host, runId, files, ...rest } = s
        if (entry) entry.settled = rest
        if (s.passed === false) console.warn(`the dependencies run ${run.runId} installed on ${s.host} could not be reverted; the record stays and the run's deletion or the next panel start tries again: ${s.error}`)
      }
      if (!destroyed.length && !settled.length) return
      for (const d of destroyed) {
        const entry = (run.stageInstances ?? []).findLast((i) => i.name === d.name && !i.destroyed?.passed)
        if (entry) entry.destroyed = { reason: d.reason, at: d.at, durationMs: d.durationMs, passed: d.passed, ...(d.error ? { error: d.error } : {}) }
        if (!d.passed) console.warn(`stage instance ${d.name} of run ${run.runId} could not be destroyed on ${d.host}; it keeps its slot until a later attempt removes it: ${d.error}`)
      }
      await store.writeRun(issuePath, run.runId, run)
    } catch (error) { console.warn(`stage instances of run ${run.runId} could not be destroyed: ${error.message}`) }
  }

  /**
   * Removing a legacy linked worktree writes its registration into the project's own repository: a write ticket for that
   * repository, taken at the gate with nothing awaited between it and the removal, so the cycle sees the removal in flight
   * (busy) or the removal sees the cycle (linked-delivery-writes-before-gate). A cycle that snapshots the repository
   * refuses at once: the worktree is kept (retained, removable later), never removed without a ticket and never waited for.
   * `{ ticket }` (release it after the removal), `{ kept: reason }`, or `{}` when the removal writes no shared repository.
   */
  async function removalAdmission (record, ws, projectPath) {
    if (!ws?.path || ws.state === 'removed' || ws.isolation !== 'git-worktree' || ws.repository?.kind === 'private') return {}
    const out = await runProcess({ command: 'git', args: ['-C', projectPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'] }).catch(() => null)
    const dir = out?.code === 0 ? String(out.stdout ?? '').trim() : ''
    const common = dir ? await fs.realpath(dir).catch(() => dir) : projectPath
    // Kept for any run but the cycle's own, whole or contained: a settling run is not one the cycle drains.
    if (sup.frozenFor(record.project) && !sup.ofCycle(record) && sup.gates.touchesSnapshot([common])) {
      return { kept: `${record.engine?.run?.status ?? 'ended'}: kept while full verification ${sup.freeze.cycleId} snapshots its repository; its registration there is removed by a later removal of the workspace` }
    }
    const answer = sup.gates.gateFor(record).tryWrite([common], { action: 'workspace-removal' })
    if (answer.ticket) return { ticket: answer.ticket }
    sup.gates.cancel(answer.wait)
    return { kept: `${record.engine?.run?.status ?? 'ended'}: kept while full verification ${answer.wait.cycleId} snapshots its repository` }
  }

  async function settleWorkspace (record) {
    const { engine, reservation } = record

    // Never provisioned: there is no workspace, only the lock, which
    // abandonReservation has already released.
    if (!engine) {
      await releaseEndedRunLocks(reservation.run, reservation.issuePath)
      await reservation.runLock.release().catch(() => {})
      return
    }

    const run = engine.run
    await releaseEndedRunLocks(run, engine.issuePath)
    // A barrier write that failed during a turn leaves the entry on the run
    // only: held here until the file takes it.
    await sup.keepOnBarrier(path.dirname(engine.issuePath), run)

    try {
      const verdict = await workspaceUnchanged(engine).catch((error) => ({
        unchanged: false, proven: false, reason: `the comparison itself failed: ${error.message}`
      }))
      const disposition = workspaceDisposition(run, verdict)
      // A legacy linked worktree is registered in the project's own repository: removing it writes there. While a cycle
      // snapshots that repository the worktree is kept (retained, removable later) instead of removed without a ticket
      // (linked-delivery-writes-before-gate). A private run's directories are its own and go as before.
      const admitted = disposition.discard ? await removalAdmission(record, run.workspace, engine.projectPath) : {}
      if (disposition.discard && !admitted.kept) {
        try { await discardWorkspace(engine) } finally { admitted.ticket?.release() }
      } else await releaseOwnership(engine, { reason: admitted.kept ?? `${run.status}: ${disposition.reason}` })
    } catch { /* ownership still goes back below */ }
    await engine.runLock?.release().catch(() => {})
  }

  return { acknowledgeCleanup, proveCleanup, releaseEndedRunLocks, settleWorkspace }
}
