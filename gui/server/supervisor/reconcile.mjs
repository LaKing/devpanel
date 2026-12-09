// Run supervisor part: the startup reconcile: runs left live by a dead owner, and runs a shutdown interrupted.
import { awaitsAutoFinalize, awaitsAutoResume, enterRecovery } from '../runtime/run-control.mjs'
import { resumeArchivedCoverageNotes, resumeCoverageNotes } from '../staging-coverage.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { LockHeld, acquire, ownerLiveness } from '../runtime/lock.mjs'
import { withIssueLock } from '../issue-locks.mjs'
import { noteLostTags } from '../runtime/cleanup-barrier.mjs'
import { sweepPendingIntegration } from '../runtime/integrate.mjs'
import * as store from '../runtime/store.mjs'
import { LIVE_STATUSES, err } from './basics.mjs'

export function reconcilePart (sup) {
  // ----------------------------------------------------------- reconciliation

  /**
   * Who holds this issue, and whether they hold it for the run being asked about.
   *
   * The lock is per issue, not per run, so a live lock is only evidence about the
   * run it names. Reading it as evidence about a different run would leave a
   * stale run un-reconciled, and deleting it would strip a live owner of its lock.
   */
  /*
   * What a sweep's settling of an unfinished publication says. Only a record
   * that changed is announced: a refusal (the lock held, a journal needing
   * recovery) leaves the record as it was, and announcing it would wake every
   * dashboard into polling again into the same refusal. It is warned once.
   * True when another owner holds the issue's lock: the caller skips the run.
   */
  const integrationRefusals = new Set()

  function noteIntegrationSweep (swept, project, issue, runId) {
    const settled = swept?.settled
    if (!settled) return false
    const key = `${issue.path}\0${runId}`
    if (settled.reconciled === true) {
      for (const k of integrationRefusals) if (k.startsWith(`${key}\0`)) integrationRefusals.delete(k)
      sup.emit?.({ type: 'integration-reconciled', project, issueId: issue.id, runId, phase: settled.phase ?? null, error: settled.integration?.error ?? null })
    } else if (settled.refused) {
      const once = `${key}\0${settled.refused.code ?? 'error'}`
      if (!integrationRefusals.has(once)) {
        integrationRefusals.add(once)
        console.warn(`[devpanel] the unfinished publication of ${project}/${issue.id} run ${runId} was not reconciled: ${settled.refused.message}`)
      }
    }
    return swept.held === true
  }

  /** An owner proved alive, or one whose liveness cannot be established: never taken over. */
  const held = (owner) => owner.liveness === 'alive' || owner.liveness === 'unknown'

  async function lockOwner (issuePath, runId = null) {
    const file = path.join(issuePath, '.run.lock')
    let record = null
    try {
      record = JSON.parse(await fs.readFile(file, 'utf8'))
    } catch {
      return { record: null, liveness: 'absent', mine: false, forThisRun: false }
    }
    const liveness = await ownerLiveness(record.owner, { platform: sup.platform })
    return {
      record,
      liveness,
      // Ours only when proved to be this very process: a pid equal to ours
      // whose start time cannot be read could be an earlier holder of it.
      mine: liveness === 'alive' && record.owner?.pid === process.pid,
      forThisRun: runId != null && record.owner?.runId === runId
    }
  }

  /**
   * A run whose owner is gone. What its last invocation did is unrecorded and
   * unrecoverable from state alone, so it is marked recovery-required rather than
   * quietly cancelled — a cancelled run says "nothing further happened", and
   * nobody here knows that.
   */
  async function markUnowned (issuePath, observed, owner) {
    // Under the issue's run lock, or not at all: a dead owner's lock is taken
    // over, a live or unknown one refuses, and the record is read again under it,
    // so an owner that appeared since `owner` was read is never overwritten.
    let lock
    try {
      lock = await acquire(path.join(issuePath, '.run.lock'), { purpose: 'recovery', runId: observed.runId, platform: sup.platform, mkdir: false })
    } catch (error) {
      if (error instanceof LockHeld) return null
      throw error
    }
    try {
      const run = await store.readRun(issuePath, observed.runId).catch(() => null)
      if (!run || !LIVE_STATUSES.includes(run.status)) return null
      return await markUnownedHeld(issuePath, run, owner)
    } finally {
      await lock.release()
    }
  }

  async function markUnownedHeld (issuePath, run, owner) {
    const wasStopping = run.status === 'stopping'
    const detail = owner.liveness === 'absent'
      ? 'no lock was held for it when this server took over'
      : `the process that owned it (pid ${owner.record?.owner?.pid}) is gone`
    // An engine-program run (the full verification's) has no turn whose result is unknown: it is settled, never
    // recovery-required. The cycle's own recover() and the runner's recover() then record how the cycle ended. No
    // stoppedBy: a service shutdown's mark would make resumeInterrupted resume it as a seat run.
    if (run.engineProgram) {
      const at = new Date().toISOString()
      Object.assign(run, { status: 'cancelled', endedAt: run.endedAt ?? at, stoppedBy: null })
      run.cycleRun = { ...(run.cycleRun ?? {}), ownerLost: { detail: `the run was ${wasStopping ? 'stopping' : 'live'} when its owner disappeared — ${detail}`, at } }
      await store.writeRun(issuePath, run.runId, run)
      return run
    }

    run.outcome = 'unresolved'
    // When the owner was last seen doing something: the time from then until a
    // recovery is time nobody owned the run, not time the run spent.
    const events = await store.readEvents(issuePath, run.runId).catch(() => null)
    enterRecovery(run, {
      ownerLost: true,
      reason: `the run was ${wasStopping ? 'stopping' : 'live'} when its owner disappeared — ${detail}`,
      lastActivityAt: events?.events?.at(-1)?.at ?? null
    }, new Date().toISOString())
    // No agent is in flight: a durable application intent can be reconciled
    // from the destination by Finalize, without replaying a model invocation.
    const snapshot = await store.readSnapshot(issuePath, run.runId).catch(() => null)
    const application = await fs.readFile(path.join(store.runDir(issuePath, run.runId), 'source-application.json'), 'utf8').then(JSON.parse).catch(() => null)
    if (snapshot?.completion?.delivery?.action === 'apply-to-source' &&
      application?.revision === run.revisions?.at(-1)?.fingerprint &&
      application?.path === run.workspace?.source?.path &&
      run.integrity?.status === 'clear' && !run.journal?.recoveryRequired &&
      Object.values(run.participants ?? {}).every(p => !p.pendingInvocation)) {
      run.blockedReason = 'source-delivery-interrupted'
      run.recovery = { required: false, reason: 'Finalize must reconcile source delivery from the destination fingerprint.', detectedAt: new Date().toISOString() }
    }
    // Whatever was written is left exactly as it was found.
    if (run.workspace?.state === 'active') {
      run.workspace.state = 'retained'
      run.workspace.retainedReason = 'the owning process disappeared; the candidate is untouched'
    }
    // The lost owner's turns left their reap tags on disk: scanned now, scan
    // only. A tag that scans clean is proved; a survivor, or a scan that
    // failed, stays open. A barrier write that fails is recorded on the run,
    // never thrown (one run must not stop the reconcile of the next), and the
    // supervisor holds the barrier itself until the write succeeds.
    try {
      await noteLostTags(run, { platform: sup.platform, projectDir: path.dirname(issuePath), at: new Date().toISOString() })
    } catch (error) {
      run.recovery.cleanupNoteFailed = { at: new Date().toISOString(), error: error.message }
    }
    await store.writeRun(issuePath, run.runId, run)
    await sup.keepOnBarrier(path.dirname(issuePath), run)
    return run
  }

  /**
   * Rebuild ownership at startup.
   *
   * Every run persisted as live either belongs to a process that is still there —
   * leave it alone — or to one that is not, in which case it is recovery-required.
   * Without this, a restarted server advertises Stop on a run it cannot stop, and
   * answers "already stopped" for one it simply never knew about.
   */
  async function reconcile () {
    const recovered = []
    // What this sweep could not read; a marker in there is released once it reads.
    const unread = []
    let projects = []
    try {
      projects = await sup.issues.listProjects()
    } catch {
      sup.recoverHeldReconciles([{}])
      return recovered
    }

    for (const project of projects) {
      const projectId = project.id ?? project.name ?? project
      // Active issues only. That is safe *because* archiving refuses an issue
      // holding a live or recovery-required run — the two rules depend on each
      // other, so loosening either one without the other leaves a run persisted
      // as live that nothing will ever reconcile.
      let list = []
      try { list = await sup.issues.listIssues(projectId) } catch { unread.push({ project: projectId }); continue }
      // The full verification's run homes and cycle homes hold runs too, and a crash leaves theirs to recover like any other.
      list = [...list, ...await sup.holdersOf(projectId)]
      // Notes kept for an archived issue whose restore did not get to them.
      await sup.issues.drainArchivedNotes?.(projectId).catch((error) => console.warn(`[devpanel] could not finish the archived notes of ${projectId}: ${error.message}`))

      for (const issue of list) {
        await resumeCoverageNotes({ project: projectId, issue, issues: sup.issues }).catch((error) => console.warn(`[devpanel] could not resume the deployment notes of ${projectId}/${issue.id}: ${error.message}`))
        let names = []
        try {
          names = await sup.runNames(issue)
        } catch (error) {
          if (error.code !== 'ENOENT') unread.push({ project: projectId, issue })
          continue
        }

        for (const runId of names) {
          // A publication the previous process did not finish is settled from
          // its record, under the run lock, before anything else is offered on
          // the run (sweepPendingIntegration).
          const swept = await sweepPendingIntegration({ issuePath: issue.path, runId, platform: sup.platform, hooks: { cycleGate: sup.sweepGate(projectId, issue.id, runId, issue.path) } }).catch((error) => {
            if (error.code !== 'ENOENT') unread.push({ project: projectId, issue, runId })
            return null
          })
          // Another owner holds the issue: nothing more for this run until a
          // later sweep (the next start), so nothing is written without the lock.
          if (noteIntegrationSweep(swept, projectId, issue, runId)) continue
          const run = swept?.run
          if (!run) continue
          // No cycle and no waiting operation survive a restart: a wait left open on the record ends as stopped (the
          // operator asks again), so no run reads as waiting for an operation that no longer exists.
          // Only under the issue's run lock, and only when no live (or unknown) owner holds it: a wait another live process
          // keeps open is its own (orphaned-operator-cycle-wait).
          if (run.cycleWait && !held(await lockOwner(issue.path, runId))) {
            let lock = null
            try {
              lock = await acquire(path.join(issue.path, '.run.lock'), { purpose: 'cycle-wait-close', runId, platform: sup.platform, mkdir: false })
              const current = await store.readRun(issue.path, runId)
              if (current.cycleWait) {
                const open = current.cycleWait
                current.cycleWait = null
                ;(current.cycleWaits ??= []).push({ kind: open.kind ?? 'write', action: open.action ?? null, cycleId: open.cycleId ?? null, repositories: open.repositories ?? [], from: open.since ?? null, to: new Date().toISOString(), endSeq: null, outcome: 'stopped' })
                await store.writeRun(issue.path, runId, current)
                Object.assign(run, { cycleWait: null, cycleWaits: current.cycleWaits })
              }
            } catch (error) {
              console.warn(`[devpanel] the stale full verification wait of ${projectId}/${issue.id} run ${runId} was left: ${error.message}`)
            } finally {
              await lock?.release().catch(() => {})
            }
          }
          // The barrier as the run records say: open entries a failed write
          // left off it are put back (or held here), settled ones lifted.
          await sup.keepOnBarrier(path.dirname(issue.path), run)
          await sup.releaseIfLeftBehind(projectId, issue.id, run)
          if (!LIVE_STATUSES.includes(run.status)) {
            await resumeCoverageNotes({ project: projectId, issue, run, issues: sup.issues }).catch((error) => console.warn(`[devpanel] could not resume the coverage notes of ${projectId}/${issue.id} run ${runId}: ${error.message}`))
            continue
          }

          const owner = await lockOwner(issue.path, runId)
          const foreignLive = held(owner) && !owner.mine

          // Live and holding the lock FOR THIS RUN: it genuinely belongs to
          // someone else, so leave it entirely alone.
          if (owner.forThisRun && foreignLive) continue

          if (!await markUnowned(issue.path, run, owner)) {
            const now = await lockOwner(issue.path, runId)
            if (held(now)) console.warn(`[devpanel] reconcile skipped ${projectId}/${issue.id} run ${runId}: the issue's run lock is held (${now.liveness}, pid ${now.record?.owner?.pid ?? 'unknown'})`)
            continue
          }
          // An engine-program run is settled, not recovery work (markUnownedHeld).
          if (run.engineProgram) { sup.emit?.({ type: 'engine-run-settled', project: projectId, issueId: issue.id, runId }); continue }
          recovered.push({ project: projectId, issueId: issue.id, runId })
          sup.emit?.({ type: 'run-recovery-required', project: projectId, issueId: issue.id, runId })
        }
      }
      // A release's notes outlive its issue being archived: nothing else would come for them.
      if (sup.issues.createEngineNote) {
        for (const issue of await sup.issues.listIssues(projectId, { archived: true }).catch(() => [])) {
          await resumeArchivedCoverageNotes({ project: projectId, issue, issues: sup.issues }).catch((error) => console.warn(`[devpanel] could not resume the coverage notes of archived ${projectId}/${issue.id}: ${error.message}`))
        }
      }
    }
    if (unread.length) sup.recoverHeldReconciles(unread)
    return recovered
  }

  /**
   * Give back what the last shutdown took (host settings `resumeAfterShutdown`):
   * at start-up, after reconcile, before anything is served. Each run marked
   * `stoppedBy: 'service-shutdown'` goes through the ordinary resume, with no
   * budgets, so its limits, admission and every refusal are that resume's. One
   * attempt per mark: a refused run stays cancelled and marked with the reason on
   * `run.autoResumeRefused`, for a person; their resume clears both.
   *
   * Newest first: the slot of a project goes to what the last shutdown stopped,
   * not to an older mark left while this was switched off.
   */
  async function resumeInterrupted () {
    const found = []
    let projects = []
    try { projects = await sup.issues.listProjects() } catch (error) {
      console.warn(`[devpanel] resuming interrupted runs: the projects could not be listed: ${error.message}`)
      return { resumed: [], refused: [] }
    }
    for (const project of projects) {
      const projectId = project.id ?? project.name ?? project
      const list = await sup.issues.listIssues(projectId).catch(() => [])
      for (const issue of list) {
        const names = await sup.runNames(issue).catch(() => [])
        for (const runId of names) {
          const run = await store.readRun(issue.path, runId).catch(() => null)
          if (awaitsAutoResume(run) || awaitsAutoFinalize(run)) found.push({ project: projectId, issue, run })
        }
      }
    }
    found.sort((a, b) => String(b.run.endedAt).localeCompare(String(a.run.endedAt)))

    const resumed = []
    const refused = []
    for (const { project, issue, run } of found) {
      const { runId } = run
      const named = { project, issueId: issue.id, runId }
      try {
        // Not the run a person went on with: they started another after this one stopped.
        if (issue.latestRun?.runId !== runId) throw err(409, `a newer run of this issue exists (${issue.latestRun?.runId ?? 'unknown'})`)
        // A finalize the shutdown stopped while it waited for its modules is finalized again; anything else resumes.
        if (awaitsAutoFinalize(run)) await sup.finalize({ ...named, actor: 'service' })
        else await sup.answer({ ...named, resume: true, actor: 'service', origin: 'service-restart' })
        resumed.push(named)
      } catch (error) {
        const reason = error.message
        refused.push({ ...named, reason })
        console.warn(`[devpanel] ${project}/${issue.id} run ${runId} was not resumed after the shutdown: ${reason}`)
        await withIssueLock(path.join(issue.path, '.run.lock'), { purpose: 'auto-resume-refused', takeOverDead: false }, async () => {
          const current = await store.readRun(issue.path, runId)
          current.autoResumeRefused = { at: new Date().toISOString(), reason }
          await store.writeRun(issue.path, runId, current)
          // A journal needing recovery may be the refusal itself; the record above holds it.
          await store.appendEvent(issue.path, runId, { type: 'auto-resume-refused', reason }).catch(() => {})
        }).catch((writeError) => console.warn(`[devpanel] the refusal could not be recorded on run ${runId}, the next start tries again: ${writeError.message}`))
        sup.emit?.({ type: 'run-auto-resume-refused', ...named, reason })
      }
    }
    return { resumed, refused }
  }

  return { noteIntegrationSweep, held, lockOwner, markUnowned, reconcile, resumeInterrupted }
}
