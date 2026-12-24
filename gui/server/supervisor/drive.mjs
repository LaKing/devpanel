// Run supervisor part: driving a run's engine to its end, and what happens then: the result step, the
// announcement, an automatic start of the triage's recommendation.
import { reconcilePending } from '../runtime/run-control.mjs'
import { writeRunResultStep } from '../run-result-step.mjs'
import { writeRunCoverageNotes } from '../staging-coverage.mjs'
import { resolveProjectPath } from '../project-path.mjs'
import { loadConfig } from '../config/load.mjs'
import { auditorPreflight, allowsAuditorFallback, createQuotaFallback } from '../runtime/model-fallback.mjs'

import { abandonReservation, pauseReservation, gitWorktreeProvider, provisionRun, recordPreflight, worktreeDiffDelivery } from '../runtime/launch.mjs'
import * as store from '../runtime/store.mjs'
import { routeAutoStart } from '../auto-start.mjs'
import { HOME_PATTERN } from './basics.mjs'
import { refusalOf } from './actions.mjs'

const rosterAt = root => async () => [...(await loadConfig({ root })).roster.values()]

export function drivePart (sup) {
  /** Preflight, provision, run, settle. Everything after the response is sent. */
  async function drive (record, { harnesses, configRoot: root, projectPath, projectAlias }) {
    const { project, issueId, reservation } = record
    const k = sup.key(project, issueId)
    const probe = sup.probeFor(harnesses)

    try {
      // ---- paid phase, inside a run that already exists and can be stopped ----
      let result = null
      let failure = null
      try {
        result = await auditorPreflight({ reservation, harnesses, availability: sup.availability, loadModels: rosterAt(root),
          options: { probe, depth: 'model', root, signal: record.controller.signal, projectPath } })
      } catch (error) {
        failure = error
      }

      const state = failure
        ? 'errored'
        : result.launchReady === true ? 'passed' : result.cancelled ? 'cancelled' : 'refused'

      // The refusal text, not just a count: "1 failure" tells an operator nothing
      // they can act on, and this is the only place the reason survives.
      const refusal = failure ?? (state === 'passed' ? null : refusalOf(result))

      // Written whatever the verdict: the probes were made, so what they cost is
      // part of this run's history even when it never runs.
      // A freeze request's reservation write (or the thaw's) lands before the preflight's own writes of the same file.
      await record.reservationWrites?.catch(() => {})
      await recordPreflight(reservation, {
        state, result, usage: probe.spent, detail: refusal?.message ?? null, depth: 'model'
      })
      sup.emit?.({
        type: 'preflight', project, issueId, runId: record.runId, state, attempts: probe.spent.invocations
      })

      if (state !== 'passed') {
        const stopped = state === 'cancelled' || record.controller.signal.aborted
        record.refusal = refusal
        if (reservation.run.freezeRequested && !sup.activeRequest(reservation.run.freezeRequested)) delete reservation.run.freezeRequested
        if (stopped && record.stoppedBy && (reservation.run.pauseRequested || reservation.run.freezeRequested)) {
          await pauseReservation(reservation)
          return
        }
        if (stopped && record.stoppedBy) reservation.run.stoppedBy = record.stoppedBy
        await abandonReservation(reservation, {
          status: stopped ? 'cancelled' : 'failed',
          blockedReason: stopped ? null : 'preflight-refused'
        })
        return
      }

      if (record.controller.signal.aborted) {
        await settleStopped(record)
        return
      }

      // ---- provisioning ----
      await record.reservationWrites?.catch(() => {})
      let engine
      let provisioning = null
      try {
        provisioning = await sup.provisionTicket(record, projectPath)
        await record.reservationWrites?.catch(() => {})
        engine = await provisionRun(reservation, {
          projectPath, projectAlias,
          gitStore: provisioning.store,
          harnesses,
          stepStore: { create: (options) => sup.issues.createStep(project, issueId, options) },
          workspaceProvider: gitWorktreeProvider,
          deliveryProvider: worktreeDiffDelivery,
          configRoot: root,
          availability: sup.availability,
          signal: record.controller.signal,
          emit: (event) => sup.emit?.({ ...event, project, issueId, runId: record.runId })
        })
      } catch (error) {
        // Stopped while its base snapshot waited for a delivery or the cycle: nothing exists yet.
        if (error.name !== 'AbortError' || !record.controller.signal.aborted) throw error
        await settleStopped(record)
        return
      } finally {
        provisioning?.release()
      }

      await driveEngine(record, engine)
    } catch (error) {
      await failRecord(record, error)
    } finally {
      await sup.settleWorkspace(record)
      sup.active.delete(k)
      await announceEnd(project, issueId, record.runId)
    }
  }

  /** A reservation stopped before any workspace exists: paused if a pause was asked for, else cancelled. */
  async function settleStopped ({ reservation, stoppedBy }) {
    if (reservation.run.freezeRequested && !sup.activeRequest(reservation.run.freezeRequested)) delete reservation.run.freezeRequested
    if (stoppedBy && (reservation.run.pauseRequested || reservation.run.freezeRequested)) {
      await pauseReservation(reservation)
      return
    }
    if (stoppedBy) reservation.run.stoppedBy = stoppedBy
    await abandonReservation(reservation, { status: 'cancelled' })
  }

  /** The agent phase proper, shared by a fresh start and a resume after a decision. */
  async function driveEngine (record, engine) {
    if (sup.failureAdvisor) engine.failureAdvisor = sup.failureAdvisor
    // The full verification's gates (cycle-gates.mjs): this run's drives and checkout writes ask them.
    engine.cycleGate = sup.gates.gateFor(record)
    if (record.freezeRequested && !sup.activeRequest(record.freezeRequested)) delete record.freezeRequested
    await engine.dropStaleFreeze()
    if (sup.consult) engine.consult = sup.consult
    sup.armAutoReconcile(engine, record.project)
    if (engine.snapshot.fallbackModels?.length) {
      const root = engine.configRoot ?? sup.configRoot
      const fallback = createQuotaFallback({ loadModels: rosterAt(root), availability: sup.availability, probeFor: sup.probeFor, root })
      engine.quotaFallback = args => allowsAuditorFallback(engine.snapshot, args.role) ? fallback(args) : null
    }
    record.engine = engine
    record.phase = 'run'
    // A stop that arrived during preflight still applies: the engine inherits it.
    if (record.stopping || record.controller.signal.aborted) {
      engine.cancel(record.stoppedBy ?? 'requested')
      if (record.stoppedBy && record.pauseRequested) engine.run.pauseRequested ??= { at: engine.clock.iso() }
      if (record.stoppedBy && sup.activeRequest(record.freezeRequested)) engine.run.freezeRequested ??= record.freezeRequested
      if (await engine.pauseForShutdown({ between: 'provisioning-and-drive' })) return
      // No invocation has begun. drive() refuses an already-aborted controller,
      // so settle here instead of leaving a permanent "stopping" record.
      engine.run.status = 'cancelled'
      engine.run.outcome = 'unresolved'
      engine.run.endedAt = engine.clock.iso()
      if (record.stoppedBy) engine.run.stoppedBy = record.stoppedBy
      await engine.persist({ type: 'cancelled', between: 'provisioning-and-drive', stoppedBy: record.stoppedBy })
      return
    }
    if (record.pauseRequested && !engine.run.pauseRequested) await engine.requestPause()
    // Only a writing run is held by the full verification's freeze; a read-only one admitted during it runs on.
    sup.adoptClassification(record)
    // Against the real workspace now, whatever was decided before it existed: admission and a preflight freeze classify with
    // no workspace, and its writable paths (worktree, scratch, mounts) can lie inside a snapshotted checkout
    // (provisional-workspace-classification). Only a whole decision stands as it is.
    await sup.classifyNow(record, engine.snapshot, engine.run.workspace, { recheck: true })
    // Asked only for a cycle that classified it whole: an unclassified record is never asked for a newer cycle.
    const request = sup.activeRequest(record.freezeRequested) ? record.freezeRequested.cycleId : (sup.wholeForNow(record) ? sup.freeze.cycleId : null)
    if (request && !engine.run.freezeRequested) await engine.requestFreeze(request)
    await engine.drive()
  }

  async function failRecord (record, error) {
    const { engine, reservation } = record
    try {
      if (engine) {
        if (engine.run.integrity?.status === 'quarantined') return
        // An unacknowledged configuration violation keeps the recoverable state (engine markConfigUnresolved).
        if (engine.run.recovery?.configUnresolved || engine.run.configUnresolved?.length || engine.run.recovery?.consultPending) return
        engine.run.status = 'failed'
        engine.run.blockedReason = error.message
        engine.run.outcome = 'unresolved'
        engine.run.endedAt ??= engine.clock.iso()
        await store.writeRun(engine.issuePath, engine.runId, engine.run)
      } else {
        await abandonReservation(reservation, { blockedReason: error.message })
      }
    } catch { /* the failure itself must not throw */ }
  }

  /** The run's account in the issue folder, for people. Failing to write it is logged and changes nothing about the run. */
  async function writeResult (project, issueId, runId) {
    try {
      const issue = await sup.holderOf(project, issueId)
      // Before the account, and never in its way: a release's notes on the issues it carried.
      await writeRunCoverageNotes({ project, issue, run: await store.readRun(issue.path, runId).catch(() => null), issues: sup.issues })
        .catch((error) => console.warn(`[devpanel] could not write the coverage notes of ${project}/${issueId} run ${runId}: ${error.message}`))
      await writeRunResultStep({ issuePath: issue.path, runId, projectPath: await resolveProjectPath(project, { projectsDir: sup.projectsDir }).catch(() => null) })
      return { written: true, inquiry: issue.kind === 'inquiry' }
    } catch (error) {
      console.warn(`[devpanel] could not write the result of ${project}/${issueId} run ${runId}: ${error.message}`)
      return { written: false, inquiry: false }
    }
  }

  async function announceEnd (project, issueId, runId, type = 'run-finished') {
    let { written, inquiry } = await writeResult(project, issueId, runId)
    if (type !== 'run-finished') sup.emit?.({ type, project, issueId, runId })
    // The record says whether it may be said: a failed read is not permission to.
    else {
      await sup.retryUntilEstablished(`the end of ${project}/${issueId} run ${runId}`, async () => {
        let run = null
        try {
          const issue = await sup.holderOf(project, issueId)
          if (!issue.packed) run = await store.readRun(issue.path, runId)
        } catch (error) {
          if (!sup.recordGone(error)) throw error
        }
        if (!written) ({ written } = await writeResult(project, issueId, runId))
        if (reconcilePending(run)) sup.autoReconcile(project, issueId, runId, run.autoReconcile.at)
        else sup.announceFinished(project, issueId, runId)
      })
    }
    // An answered inquiry (row 4) packs itself once its run is settled; every
    // other ending waits for a close or an acknowledgement.
    if (inquiry) {
      await sup.admission(project, () => sup.packInquiryLocked(project, issueId))
        .then((r) => { if (r.packed) sup.emit?.({ type: 'inquiry-packed', project, issueId, runId }) })
        .catch((error) => console.warn(`[devpanel] inquiry ${project}/${issueId} was not packed: ${error.message}`))
    }
    // A triage started with autoStart that closed autonomous starts its
    // recommended playbook now that the issue is free (auto-start.mjs).
    if (type === 'run-finished' && !inquiry) await autoStartAfter(project, issueId, runId)
    // A triage that ended with questions for the owner: the consult panel is asked
    // first (consult/owner-questions.mjs). Not awaited: the run has ended and holds nothing.
    if (type === 'run-finished' && !inquiry && afterEnd && !HOME_PATTERN.test(issueId)) {
      Promise.resolve().then(() => afterEnd({ project, issueId, runId })).catch((error) => console.warn(`[devpanel] consult after ${project}/${issueId} run ${runId} failed: ${error.message}`))
    }
  }

  /** What the server runs after a run's end was announced (the consult of a triage's owner questions). */
  let afterEnd = null

  function setAfterEnd (hook) { afterEnd = hook }

  /** The top-level supervisor's start gate, when one is attached (top-supervisor-service.mjs). */
  let supervisorAutoStart = null

  function setAutoStartGate (gate) { supervisorAutoStart = gate }

  async function autoStartAfter (project, issueId, runId) {
    try {
      // A run home's cycle run starts nothing after it.
      if (HOME_PATTERN.test(issueId)) return
      const issue = await sup.issues.getIssue(project, issueId)
      if (issue.packed) return
      await routeAutoStart({ project, issueId, issuePath: issue.path, runId }, {
        getIssue: (p, id) => sup.issues.getIssue(p, id),
        startOperator: ({ project: p, issueId: id, playbookId }) => sup.start({ project: p, issueId: id, playbookId }),
        supervisorGate: supervisorAutoStart,
        shuttingDown: () => sup.shuttingDown,
        emit: sup.emit
      })
    } catch (error) {
      console.warn(`[devpanel] autoStart after ${project}/${issueId} run ${runId} failed: ${error.message}`)
    }
  }

  return { drive, driveEngine, failRecord, writeResult, announceEnd, setAfterEnd, setAutoStartGate }
}
