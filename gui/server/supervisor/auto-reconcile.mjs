// Run supervisor part: the automatic reconcile of a delivery that drifted, armed per run and released at its end.
import { reconcilePending } from '../runtime/run-control.mjs'
import { stagingRunCoverage } from '../staging-coverage.mjs'
import { resolveProjectPath } from '../project-path.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { autoReconcileRefusal } from '../runtime/auto-reconcile.mjs'
import { withIssueLock } from '../issue-locks.mjs'
import * as store from '../runtime/store.mjs'
import { loadConfig } from '../config/load.mjs'

export function autoReconcilePart (sup) {
  /**
   * Hand the issue back, and decide — explicitly — whether the candidate goes
   * with it.
   *
   * The deletion is a `git worktree remove --force`, so the decision has to be
   * made on evidence about the FILES, not about the run's records. A recorded
   * revision is fingerprinted from a response; an author that wrote code and was
   * then cancelled, killed, or failed before answering has recorded nothing and
   * written plenty. Reading "no revisions" as "no work" is how that work is lost.
   *
   * So: delete only when the content is captured elsewhere, or when comparing the
   * workspace against its persisted baseline PROVES nothing changed. A comparison
   * that cannot be made is not a licence to delete.
   */
  /*
   * A run ended (or was abandoned): write its account into the issue folder
   * (run-result-step.mjs), then say so. The account is for people; failing to
   * write it is logged and changes nothing about the run.
   */
  const reconcilePolicyOf = async (project) => (await loadConfig({ root: sup.configRoot })).projects.get(project)?.workspace?.reconcile ?? {}

  const armAutoReconcile = (engine, project) => {
    engine.reconcilePolicy = () => reconcilePolicyOf(project)
    engine.reconcileOwner = sup.instanceId
    engine.releaseCoverage = async (args) => stagingRunCoverage({ ...args, project, projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null), listIssues: (p, o) => sup.issues.listIssues(p, o) })
    // A newly recorded non-approving review round goes to the top-level supervisor before the run goes on (engine.recordReviewRounds).
    engine.admitReviewRounds = sup.onReviewRounds ? (a) => sup.onReviewRounds({ ...a, project, issueId: engine.run?.issue?.id, runId: engine.runId }) : null
  }

  // No record is left to hold a decision, so nothing is left to wait on.
  const recordGone = (error) => error.status === 404 || error.code === 'ENOENT'

  const announceFinished = (project, issueId, runId) => sup.emit?.({ type: 'run-finished', project, issueId, runId })

  /*
   * Try until `attempt` stops throwing: whether a run may be announced can only
   * be read from its record, and a guess in either direction is wrong (told
   * settled while a reconcile is coming, or waiting for ever). No limit: a retry
   * is one read and one lock attempt. The first try is awaited, so a readable
   * record keeps its order; a restart picks up what a shutdown drops (reconcile()).
   */
  async function retryUntilEstablished (what, attempt, tries = 0) {
    if (tries > 0 && sup.shuttingDown) return
    try {
      await attempt()
    } catch (error) {
      if (tries % 30 === 0) console.warn(`[devpanel] ${what} could not be established, trying again: ${error.message}`)
      setTimeout(() => retryUntilEstablished(what, attempt, tries + 1), sup.reconcileRetryMs).unref()
    }
  }

  /*
   * A run blocked at delivery only by drift on paths the project declares
   * reconcilable (its changelog) is reconciled at once (auto-reconcile.mjs), not
   * left for a person. Not awaited: the run has ended and its account is written.
   * Only a marked run comes here (engine.evaluateClosure), and it is not announced
   * until the attempt decides it. An attempt that cannot run (the project became
   * busy, the record moved on) is recorded and announced by the release, leaving
   * the run blocked as it was, with Reconcile still offered.
   */
  function autoReconcile (project, issueId, runId, at) {
    const mark = `${runId}:${at}`
    // The full verification's freeze puts it off, never spends it: it runs once admission opens again.
    // Queued only while a cycle is frozen for the project now: the thaw that drains the queue clears the freeze in the same
    // tick, so one that thawed meanwhile (during the refusal's own cleanup, say) gets it run again at once, never left
    // behind a queue nobody drains (continuation-crosses-thaw).
    const defer = () => {
      sup.attemptedReconciles.delete(mark)
      if (sup.frozenFor(project)) sup.deferredReconciles.set(mark, { project, issueId, runId, at })
      else autoReconcile(project, issueId, runId, at)
    }
    ;(async () => {
      // A run the freeze holds whole is put off as before; a contained run's reconcile is admitted and waits at its gate.
      for (let c = sup.freeze?.cycleId; c && sup.frozenFor(project); c = sup.freeze?.cycleId) {
        const whole = await sup.wholeStoredRun(project, issueId, runId)
        if (sup.freeze?.cycleId !== c) continue
        // Put off only while the cycle that read it is still frozen; one that thawed meanwhile has drained its queue.
        if (whole) return defer()
        break
      }
      if (sup.attemptedReconciles.has(mark)) throw new Error('the attempt ended without deciding it')
      const issue = await sup.issues.getIssue(project, issueId)
      if (issue.packed) throw new Error('the issue was archived')
      const refusal = autoReconcileRefusal(await store.readRun(issue.path, runId), await reconcilePolicyOf(project))
      if (refusal) throw new Error(refusal)
      if (sup.attemptedReconciles.size >= 2000) sup.attemptedReconciles.delete(sup.attemptedReconciles.values().next().value)
      sup.attemptedReconciles.add(mark)
      try {
        await sup.finalize({ project, issueId, runId, reconcile: true, actor: 'engine' })
      } catch (error) {
        if (error?.code === 'FULL_VERIFICATION_FREEZE') return defer()
        throw error
      }
    })().catch((error) => {
      console.warn(`[devpanel] automatic reconcile of ${project}/${issueId} run ${runId} did not run: ${error.message}`)
      return releaseAutoReconcile(project, issueId, runId, at, error.message)
    })
  }

  /*
   * An attempt that never ran is an ending too. Written under the issue's lock, on
   * the record as it reads then, so the outcome depends only on what a holder left:
   * a marker already decided or re-marked has its own announcement and gets none
   * here. A held lock is tried again; no holder is trusted to decide (markLanded
   * holds it and leaves the marker). A dead owner's lock is taken over (the default):
   * after a crash mid-attempt nothing else would ever free it.
   */
  function releaseAutoReconcile (project, issueId, runId, at, reason) {
    return retryUntilEstablished(`the automatic reconcile of ${project}/${issueId} run ${runId}`, async () => {
      let released = true
      try {
        const issue = await sup.issues.getIssue(project, issueId)
        if (!issue.packed) {
          released = await withIssueLock(path.join(issue.path, '.run.lock'), { purpose: 'auto-reconcile-release', runId }, async () => {
            const run = await store.readRun(issue.path, runId)
            if (!reconcilePending(run) || run.autoReconcile.at !== at) return false
            run.autoReconcile = { state: 'not-run', reason, at: new Date().toISOString() }
            await store.writeRun(issue.path, runId, run)
            // The record is the decision; an incomplete journal must not hold it (store.mjs requireCompleteEvents).
            await store.appendEvent(issue.path, runId, { type: 'reconcile-not-run', reason }, { emit: (event) => sup.emit?.({ ...event, project, issueId, runId }) })
              .catch((error) => console.warn(`[devpanel] could not journal the automatic reconcile of ${project}/${issueId} run ${runId}: ${error.message}`))
            return true
          })
        }
      } catch (error) {
        if (!recordGone(error)) throw error
      }
      if (!released) return
      await sup.writeResult(project, issueId, runId)
      announceFinished(project, issueId, runId)
    })
  }

  /* A marker left by an earlier server: nothing is coming for it, so it ends here. */
  function releaseIfLeftBehind (project, issueId, run) {
    if (!reconcilePending(run) || run.autoReconcile.owner === sup.instanceId) return null
    return releaseAutoReconcile(project, issueId, run.runId, run.autoReconcile.at, 'the server restarted before it was decided')
  }

  /** The run folders of an issue, as the issue's own listing reads them. */
  const runNames = async (issue) => (await fs.readdir(store.runsDir(issue.path), { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-'))
    .map((e) => e.name)

  /*
   * What the startup sweep could not read may hold a marker, and a marker nobody
   * reads waits for ever: the scopes it skipped are read again, and only those,
   * until they read. This only looks for markers. The startup handling a record
   * missed is not repeated, and a record that is not pending announces nothing.
   */
  function recoverHeldReconciles (scopes) {
    let left = scopes
    return retryUntilEstablished('a read the startup sweep could not make', async () => {
      const queue = left
      const failed = []
      let failure = null
      left = failed
      while (queue.length) {
        const scope = queue.pop()
        try {
          if (!scope.project) queue.push(...(await sup.issues.listProjects()).map((p) => ({ project: p.id ?? p.name ?? p })))
          else if (!scope.issue) queue.push(...(await sup.issues.listIssues(scope.project)).map((issue) => ({ ...scope, issue })))
          else if (!scope.runId) queue.push(...(await runNames(scope.issue)).map((runId) => ({ ...scope, runId })))
          else await releaseIfLeftBehind(scope.project, scope.issue.id, await store.readRun(scope.issue.path, scope.runId))
        } catch (error) {
          if (error.code === 'ENOENT') continue
          failed.push(scope)
          failure = error
        }
      }
      if (failure) throw failure
    })
  }

  return {
    reconcilePolicyOf, armAutoReconcile, recordGone, announceFinished, retryUntilEstablished, autoReconcile, releaseIfLeftBehind, runNames,
    recoverHeldReconciles
  }
}
