// Full verification run part: driving the cycle as the run's engine program, and mirroring the cycle record into
// the run.
import * as store from '../runtime/store.mjs'
import { SERVICE_SHUTDOWN } from '../runtime/run-control.mjs'
import { PROGRAM, SETTLED, cycleRunView, applyView } from './view.mjs'

export function drivePart (cr) {
  /** The playbook's phases, from the run's own snapshot. */
  const phasesOf = async (issuePath, runId) => (await store.readSnapshot(issuePath, runId).catch(() => null))?.phases ?? []

  /** Drive one run (supervisor.mjs launchEngineProgram): start the cycle, mirror it, settle the run. */
  async function drive (context) {
    cr.driving.add(context.runId)
    const entrance = cr.entrances.get(`${context.project}/${context.issueId}`) ?? null
    cr.entrances.delete(`${context.project}/${context.issueId}`)
    try {
      await driveRun(context, entrance)
    } finally {
      cr.driving.delete(context.runId)
      if (entrance) cr.fullVerification.noteEntranceRunEnded?.({ runId: context.runId, refused: Boolean(context.run.cycleRun?.refused) })
    }
  }

  async function driveRun ({ project, issueId, runId, issuePath, run, signal, stoppedBy, stopActor, stopping, write, emit }, entrance) {
    const phases = await phasesOf(issuePath, runId)
    const observed = {}
    const started = run.startedAt
    const shown = (record, extra = {}) => cycleRunView({ record, phases, preview: run.cycleRun?.preview ?? null, stopping: stopping(), observed, now: cr.clock.iso(), startedAt: started, ...extra })
    const progress = () => emit?.({ type: 'cycle-run-progress', status: run.status, phase: run.phase?.id ?? null })

    // A service shutdown leaves the cycle to the next start's recovery and the run record as beginStop wrote it.
    let detached = false
    let letGo = null
    const leaving = new Promise((resolve) => { letGo = resolve })
    const stopCycle = new AbortController()
    const onAbort = () => {
      if (stoppedBy() === SERVICE_SHUTDOWN) { detached = true; letGo(); return }
      stopCycle.abort({ by: stopActor() ?? 'operator' })
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    if (detached) return

    // The run can spend a full change-list budget here, before any cycle
    // exists. Show that wait without claiming to have frozen a checkout.
    const showPreview = async preview => {
      if (detached) return
      run.cycleRun = { ...(run.cycleRun ?? {}), program: PROGRAM, preview }
      applyView(run, shown(null), cr.clock.iso())
      await write()
      if (!detached) progress()
    }
    await showPreview({ state: 'reading', readAt: cr.clock.iso(), changesMs: cr.changesMs })
    if (detached) return
    await showPreview(await cr.preview({ signal }))
    if (detached) return

    let begun
    try {
      // The entrance that started the run names the cycle's trigger; an issue's start dialog is `playbook`.
      begun = await cr.fullVerification.startForRun({
        by: entrance?.by ?? 'operator', trigger: entrance?.trigger ?? 'playbook', deliveries: entrance?.deliveries ?? null,
        run: { project, issueId, runId }, signal: stopCycle.signal
      })
    } catch (error) {
      if (detached) return
      // Nothing was frozen: the cycle refused (one already running, a scope that cannot be read).
      Object.assign(run, { status: 'failed', endedAt: cr.clock.iso(), failure: { class: 'environment', code: error.code ?? null, message: error.message } })
      run.cycleRun = { ...run.cycleRun, refused: { code: error.code ?? null, message: error.message } }
      await write()
      progress()
      return
    }

    // Mirrors, one write in flight and the newest record pending, in order.
    let latest = begun.cycle
    let chain = Promise.resolve()
    let queued = false
    // The runner itself failed after the start: nothing more is mirrored onto the run (the supervisor records the failure).
    let failed = false
    const mirror = () => {
      if (queued) return chain
      queued = true
      chain = chain.then(async () => {
        queued = false
        if (detached || failed) return
        applyView(run, shown(latest), cr.clock.iso())
        await write()
        progress()
      }).catch((error) => cr.log.warn?.(`[devpanel] full verification run ${runId}: the record could not be mirrored: ${error.message}`))
      return chain
    }
    const watcher = async () => { latest = (await cr.fullVerification.recordOf(begun.cycle.id).catch(() => null)) ?? latest; if (!SETTLED.includes(latest.state)) mirror() }
    cr.watching.set(begun.cycle.id, watcher)
    try {
      mirror()
      const ended = await Promise.race([begun.done, leaving])
      if (detached) return
      latest = ended ?? latest
      await chain
      if (detached) return
      applyView(run, shown(latest), cr.clock.iso())
      await write()
      progress()
    } catch (error) {
      if (detached) throw error
      // risk-7460361803f8: a run that fails while its cycle is live would leave the cycle frozen and out of Stop's reach. The
      // cycle is interrupted with the run (stopped by the engine) and the run stays live, with Stop's listener, until the cycle
      // settled; only then does the failure reach the supervisor, which records it. A service shutdown meanwhile lets go as
      // before (the cycle is left to the next start's recovery, and the shutdown is not made a failure).
      failed = true
      stopCycle.abort({ by: 'engine' })
      await Promise.race([begun.done.catch(() => null), leaving])
      const settled = async () => { const record = await cr.fullVerification.recordOf(begun.cycle.id).catch(() => null); return !record || SETTLED.includes(record.state) }
      while (!detached && !(await settled())) await Promise.race([new Promise((resolve) => cr.clock.after(1000, resolve)), leaving])
      if (detached) return
      await chain
      throw error
    } finally {
      cr.watching.delete(begun.cycle.id)
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** A cycle's record was written (full-verification.mjs `verification:changed`): mirror it onto its run. */
  function noteChanged (event) {
    const watcher = event?.id ? cr.watching.get(event.id) : null
    if (watcher) watcher().catch(() => {})
  }

  return { phasesOf, drive, noteChanged }
}
