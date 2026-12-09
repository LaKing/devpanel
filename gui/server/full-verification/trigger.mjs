// Full verification part: the delivery trigger: the settings, the countable stages and the check after a delivery.
import { cycleRecords } from '../runtime/full-verification-drive.mjs'
import { deliveryCounts } from '../verification-trigger.mjs'
import { stageOf, protectedHosts, verifiable } from './scope.mjs'

export function triggerPart (fv) {
  // ------------------------------------------------------------ the settings

  function readSettings () {
    try { return fv.settings() } catch (error) { fv.log.warn?.(`[devpanel] full verification: the host settings could not be read: ${error.message}`); return null }
  }

  // ----------------------------------------------------- the delivery trigger

  /** Each project's infrastructure, as the cycle reads it; a project whose configuration cannot be read is left out here. */
  async function readStages () {
    const entries = []
    const infras = new Map()
    for (const p of await fv.issues.listProjects()) {
      const id = p.id ?? p
      const infra = await fv.infrastructureOf(id).catch(() => undefined)
      if (infra === undefined) continue
      infras.set(id, infra)
      entries.push(stageOf(id, infra))
    }
    return { entries, infras }
  }

  /** The stages a cycle can verify, with their projects: what the delivery trigger counts, per stage host. */
  async function countableStages () {
    const { entries, infras } = await readStages()
    const hosts = protectedHosts(infras)
    const stages = new Map()
    for (const e of entries.filter((x) => verifiable(x, infras.get(x.project), hosts))) {
      const s = stages.get(e.host) ?? { host: e.host, stage: e.stage, projects: [] }
      s.projects.push(e.project)
      stages.set(e.host, s)
    }
    return [...stages.values()]
  }

  /**
   * Count each stage's deliveries (verification-trigger.mjs) and start a cycle when one is due.
   * Coalesced: a check asked for while one runs gets that one. Never throws.
   */
  function deliveryCheck () {
    if (fv.deliveryCheckRunning) return fv.deliveryCheckRunning
    fv.deliveryCheckRunning = (async () => {
      const threshold = fv.afterDeliveries()
      // 0: the engine never starts a cycle on its own; the timing is people's and the top-level supervisor's.
      // A Full verification run being started or driven (still previewing, before its cycle runs) is waited for.
      if (!threshold || fv.running || fv.supervisor.frozen?.() || fv.entrance?.busy?.()) return fv.lastDeliveryCheck
      const counts = await deliveryCounts({ stages: await countableStages(), deliveriesOf: fv.deliveriesOf, records: await cycleRecords(fv.verificationDir), threshold })
      fv.lastDeliveryCheck = { at: fv.clock.iso(), threshold, stages: counts.map(({ runs, ...c }) => ({ ...c, runs: runs.map((r) => ({ project: r.project, issueId: r.issueId, runId: r.runId, at: r.at })) })) }
      // A host whose last start was refused is asked again only once its count grew. Kept in this process only:
      // a restart forgets it and allows one more attempt.
      const due = counts.find((c) => c.due && !(fv.refusedAt.has(c.host) && fv.refusedAt.get(c.host) >= c.count))
      if (!due || fv.running) return fv.lastDeliveryCheck
      // The cycle starts only as a Full verification playbook run (full-verification-run.mjs startEntrance).
      if (!fv.entrance?.start) { fv.log.warn?.('[devpanel] the full verification is due, but no entrance to start its run is set; nothing started'); return fv.lastDeliveryCheck }
      const deliveries = { host: due.host, stage: due.stage, count: due.count, threshold, runs: due.runs.map((r) => ({ project: r.project, issueId: r.issueId, runId: r.runId, at: r.at })) }
      try {
        const started = await fv.entrance.start({ trigger: 'deliveries', by: 'deliveries', deliveries })
        fv.refusedAt.delete(due.host)
        if (started?.run) fv.entranceRuns.set(started.run.runId, { host: due.host, count: due.count })
      } catch (error) {
        // Already running, or the holder already has a live run: nothing to remember, the next poll looks again.
        if (error.code === 'FULL_VERIFICATION_RUNNING' || (error.status === 409 && error.retryable)) { fv.log.info?.(`[devpanel] the full verification is due on ${due.host} and already starting or running: ${error.message}`); return fv.lastDeliveryCheck }
        fv.refusedAt.set(due.host, due.count)
        fv.log.warn?.(`[devpanel] the full verification due on ${due.host} was not started: ${error.message}`)
      }
      return fv.lastDeliveryCheck
    })().catch((error) => { fv.log.warn?.(`[devpanel] the full verification's delivery check failed: ${error.message}`); return null })
      .finally(() => { fv.deliveryCheckRunning = null })
    return fv.deliveryCheckRunning
  }

  /** The delivery check every `deliveryPollMs`, beside the one after each run's end (noteRunEnded). */
  function armDeliveries () {
    fv.cancelDeliveries?.()
    fv.cancelDeliveries = null
    if (fv.stopped) return
    fv.cancelDeliveries = fv.clock.after(fv.deliveryPollMs, () => { armDeliveries(); deliveryCheck() })
  }

  return { readSettings, deliveryCheck, armDeliveries }
}
