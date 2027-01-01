// Run supervisor part: what is live now (liveAgents), and the shutdown.
import { SERVICE_SHUTDOWN } from '../runtime/run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { sweepPendingIntegration } from '../runtime/integrate.mjs'
import * as store from '../runtime/store.mjs'
import { LIVE_STATUSES } from './basics.mjs'
import { supportedActions } from './actions.mjs'

export function livePart (sup) {
  // ------------------------------------------------------------ live agents

  /*
   * Runs last read as settled, by run.json path, with the file's signature. A settled run is read again only when its record
   * changes: open pages ask for the live agents every few seconds, and reading every record of every issue each time (89 MB
   * for 200 runs on 2026-12-28, twice per call) kept the event loop full. The signature is taken BEFORE the read, so a write
   * during it shows at the next call. A publication left unfinished, or held by another owner, is never kept: it is swept
   * again on every call.
   */
  const settledRuns = new Map()

  const recordSignature = (file) => fs.stat(file).then((s) => `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`, () => null)

  /**
   * Every agent currently invoked, across every project.
   *
   * Built from persisted state rather than from this process's memory, so a run
   * driven by another server still appears — but ownership is reported rather
   * than assumed. A run persisted as `running` whose owner is gone is not an
   * agent that is working; it is a run nobody is driving, and saying otherwise
   * would put a spinner next to something that will never move again.
   *
   * A live run with nothing in flight is included too, marked as between turns.
   * Dropping it would make a working playbook vanish from the list every time a
   * turn ends and reappear when the next one starts.
   */
  async function liveAgents () {
    const out = []
    let projects = []
    try { projects = await sup.issues.listProjects() } catch { return out }

    for (const project of projects) {
      const projectId = project.id ?? project.name ?? project
      let list = []
      // Active issues only: an archived issue cannot hold a live run, because
      // archiving refuses one.
      try { list = await sup.issues.listIssues(projectId) } catch { continue }
      list = [...list, ...await sup.holdersOf(projectId)]

      for (const issue of list) {
        let names = []
        try {
          names = (await fs.readdir(store.runsDir(issue.path), { withFileTypes: true }))
            .filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-'))
            .map((e) => e.name)
        } catch { continue }

        for (const runId of names) {
          const record = path.join(store.runDir(issue.path, runId), 'run.json')
          const signature = await recordSignature(record)
          if (signature && settledRuns.get(record) === signature) continue
          // A publication the previous process did not finish: settled under
          // the run lock first; a held lock leaves the run to a later poll.
          const swept = await sweepPendingIntegration({ issuePath: issue.path, runId, platform: sup.platform, hooks: { cycleGate: sup.sweepGate(projectId, issue.id, runId, issue.path) } }).catch(() => null)
          if (sup.noteIntegrationSweep(swept, projectId, issue, runId)) continue
          const run = swept?.run
          if (!run) continue
          if (!LIVE_STATUSES.includes(run.status)) {
            if (signature && !swept.held && !['publishing', 'published'].includes(run.integration?.phase)) settledRuns.set(record, signature)
            continue
          }
          settledRuns.delete(record)

          const owner = await sup.lockOwner(issue.path, runId)
          const driving = isActive(projectId, issue.id) && sup.active.get(sup.key(projectId, issue.id))?.runId === runId
          const ownership = driving
            ? 'this-process'
            : owner.forThisRun && owner.liveness === 'alive' ? 'another-process'
              : owner.forThisRun && owner.liveness === 'unknown' ? 'owner-unknown'
                : owner.liveness === 'alive' ? 'another-run' : 'unowned'

          const snapshot = await store.readSnapshot(issue.path, runId).catch(() => null)

          const agents = Object.entries(run.participants ?? {})
            .filter(([, p]) => p.pendingInvocation)
            .map(([role, p]) => {
              const spec = snapshot?.participants?.[role] ?? null
              return {
                role,
                model: spec?.model?.id ?? p.model ?? null,
                // The roster id is not what a runtime was invoked with; both matter.
                wireModel: spec?.model?.wire ?? null,
                harness: spec?.model?.harness ?? p.harness ?? null,
                profile: spec?.model?.profile ?? p.profile ?? null,
                effort: spec?.effort ?? p.effort ?? null,
                state: p.state,
                session: p.session?.id ?? null,
                stepId: p.pendingInvocation.cursor?.stepId ?? null,
                round: p.pendingInvocation.cursor?.round ?? null,
                attempt: p.pendingInvocation.cursor?.attempt ?? null,
                invocationId: p.pendingInvocation.invocationId,
                startedAt: p.pendingInvocation.startedAt,
                activity: p.pendingInvocation.activity ?? null
              }
            })

          out.push({
            project: projectId,
            issueId: issue.id,
            issueName: issue.name,
            runId,
            playbook: run.playbook,
            status: run.status,
            phase: run.phase,
            startedAt: run.startedAt,
            ownership,
            owner: owner.record?.owner
              ? { pid: owner.record.owner.pid, host: owner.record.owner.host }
              : null,
            budgets: run.budgets,
            steps: run.steps?.length ?? 0,
            agents,
            supportedActions: supportedActions(run, { active: driving })
          })
        }
      }
    }

    // Longest-waiting first: a turn that has been out for an hour is the one
    // somebody needs to look at.
    return out.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1))
  }

  // ------------------------------------------------------------ shutting down

  /**
   * Stop everything this process is driving, and wait for it.
   *
   * Exiting without this leaves agent processes running with nobody to attribute
   * them to, and leaves runs persisted as live whose owner is about to vanish.
   */
  async function shutdown ({ graceMs = sup.shutdownGraceMs } = {}) {
    sup.shuttingDown = true
    const records = [...sup.active.values()]

    await Promise.allSettled(records.map((r) => sup.beginStop(r, SERVICE_SHUTDOWN)))

    // Whatever does not settle in time is left for the next start-up to
    // reconcile — as recovery-required, which is what it genuinely is.
    const settled = await Promise.race([
      Promise.allSettled(records.map((r) => r.finished)).then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), graceMs))
    ])

    return { stopped: records.length, settled }
  }

  const isActive = (project, issueId) => sup.active.has(sup.key(project, issueId))

  /** When the check this process is running for that run began; null when none is. */
  const liveCheckSince = (project, issueId, runId) => {
    const record = sup.active.get(sup.key(project, issueId))
    return record?.runId === runId ? record.engine?.checkRunningSince ?? null : null
  }

  /** For tests and shutdown: wait for whatever is running to settle. */
  const settle = () => Promise.allSettled([...sup.active.values()].map((r) => r.finished))

  return { liveAgents, shutdown, isActive, liveCheckSince, settle }
}
