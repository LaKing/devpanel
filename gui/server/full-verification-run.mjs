import path from 'node:path'

import { systemClock } from './runtime/clock.mjs'
import * as store from './runtime/store.mjs'
import { LockHeld, acquire } from './runtime/lock.mjs'
import { CHANGES_MS } from './full-verification.mjs'
import { cycleRecords } from './runtime/full-verification-drive.mjs'
import { readCheckouts, readGit } from './runtime/full-verification-snapshot.mjs'
import { resolveProjectPath } from './project-path.mjs'
import { SETTLED, LIVE, cycleRunView, applyView } from './full-verification-run/view.mjs'
import { entrancePart } from './full-verification-run/entrance.mjs'
import { drivePart } from './full-verification-run/drive.mjs'
export { cycleRunView } from './full-verification-run/view.mjs'

/*
 * The Full verification playbook (playbooks/full-verification.yaml, an engine-only playbook whose phases name the
 * full-verification engine program, config/engine-operations.mjs) runs the existing cycle (full-verification.mjs) as
 * one run, held on the issue it was started from. The cycle is wrapped, never changed: its record names the run
 * (`record.run`), and the run mirrors the record into `run.cycleRun` (status, a timeline of the playbook's phases,
 * what each phase holds) on every write of the record (`verification:changed`).
 *
 * - Entrances: every cycle is this playbook's run. POST /api/verification/start (the dashboard's button), the delivery
 *   check at fullVerification.afterDeliveries and the top-level supervisor's start_verification call startEntrance(),
 *   which holds the run in the day's cycle home (issues.js ensureCycleHome) of the first project of the cycle's scope
 *   (else of the first project); an issue's start dialog starts it on that issue. The cycle's `trigger` names the
 *   entrance (hand, deliveries, supervisor; playbook for the start dialog).
 * - Start: supervisor.start reserves the run (one live run per issue, its run lock) and hands it to drive().
 *   Before the cycle freezes, drive() records the preview on the first phase: the change list read now (part 1's
 *   list, full-verification.mjs cycleChanges/changeList) and the live runs the freeze would pause.
 * - Stop: the run's controller aborts; drive() forwards it to the cycle as an interruption with reason `stopped`, and
 *   the cycle ends as an interrupted cycle ends (settleInterruption, thaw, resume, instances destroyed by their drives).
 *   A service shutdown is not a Stop: the cycle is left to recover() at the next start, as before, and the run record
 *   is left `stopping` (never cancelled with stoppedBy service-shutdown, which resumeInterrupted would resume).
 * - A runner failure after the start: the cycle is interrupted with the run (stopped by `engine`), and the run stays live,
 *   reachable by Stop, until the cycle settled; only then does it read failed.
 * - Recovery: supervisor.reconcile settles a live run with a dead owner as cancelled (markUnownedHeld); after the
 *   cycle's own recover(), recover() here mirrors the record recover() left onto the run.
 * - Live output: the verification output feed (GET /api/verification/output?cycle=<id>), as on /verification.
 */

export function createCycleRuns ({
  fullVerification,
  supervisor,
  issues,
  verificationDir = path.join(issues.ISSUES_DIR, '.verification'),
  clock = systemClock,
  projectPathOf = (project) => resolveProjectPath(project),
  headOf = async (checkout) => (await readGit(['-C', checkout, 'rev-parse', 'HEAD'])).trim(),
  readCheckoutsOf = (checkouts) => readCheckouts(checkouts),
  /** The change list for these projects read now; default: cycleChanges over each checkout's HEAD and git status now. */
  changesOf = null,
  changesMs = CHANGES_MS,
  log = console
} = {}) {
  // What this function shares with its parts (./full-verification-run/): parameters first, then its own state and functions,
  // then each part's (installed below, before the set-up code that calls them). A part reads all of it as `cr.name`.
  const cr = { fullVerification, supervisor, issues, verificationDir, clock, projectPathOf, headOf, readCheckoutsOf, changesOf, changesMs, log }
  /** Runs this process drives, by cycle id: told of every write of their cycle's record. */
  const watching = new Map()
  /** Runs this process drives now, from their reservation to their end (a run still previewing has no cycle yet). */
  const driving = new Set()
  /** An entrance being admitted (startEntrance), and what each entrance-started run's cycle records: by holder key. */
  cr.starting = 0
  const entrances = new Map()

  Object.assign(cr, { watching, driving, entrances })
  Object.assign(cr, entrancePart(cr), drivePart(cr))
  const { preview, admit, busy, startEntrance, phasesOf, drive, noteChanged } = cr

  /**
   * At the panel's start, after the cycle's own recover(): each run of the newest cycle records whose run record does
   * not carry how its cycle ended gets it, under its issue's run lock (a lock a live or unknown owner holds is left).
   */
  async function recover () {
    const mirrored = []
    const records = (await cycleRecords(verificationDir).catch(() => [])).filter((r) => r.run).slice(0, 10)
    for (const record of records) {
      if (!SETTLED.includes(record.state)) continue
      const { project, issueId, runId } = record.run
      const holder = await (issues.getRunHolder ?? issues.getIssue)(project, issueId).catch(() => null)
      if (!holder?.path || holder.packed) continue
      const seen = await store.readRun(holder.path, runId).catch(() => null)
      if (!seen?.engineProgram || (seen.cycleRun?.state === record.state && !LIVE.includes(seen.status))) continue
      let lock = null
      try {
        lock = await acquire(path.join(holder.path, '.run.lock'), { purpose: 'cycle-run-recovery', runId, mkdir: false })
      } catch (error) {
        if (error instanceof LockHeld) continue
        log.warn?.(`[devpanel] full verification run ${runId} could not be recovered: ${error.message}`)
        continue
      }
      try {
        const run = await store.readRun(holder.path, runId)
        const view = cycleRunView({ record, phases: await phasesOf(holder.path, runId), preview: run.cycleRun?.preview ?? null, now: clock.iso(), startedAt: run.startedAt })
        applyView(run, view, clock.iso())
        run.stoppedBy = null
        await store.writeRun(holder.path, runId, run)
        mirrored.push({ project, issueId, runId, cycleId: record.id })
      } catch (error) {
        log.warn?.(`[devpanel] full verification run ${runId} could not be recovered: ${error.message}`)
      } finally {
        await lock.release().catch(() => {})
      }
    }
    return mirrored
  }

  /** The Full verification runs whose cycle verifies this project (its scope), newest first (AC6). */
  async function forProject (project, { limit = 10 } = {}) {
    return (await cycleRecords(verificationDir)).filter((r) => r.run && (r.scope?.projects ?? []).includes(project)).slice(0, limit)
      .map((r) => ({ cycleId: r.id, date: r.date, state: r.state, verdict: r.verdict ?? null, run: r.run }))
  }

  return { admit, busy, startEntrance, drive, preview, noteChanged, recover, forProject }
}
