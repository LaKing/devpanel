import { alternateAuditor } from '../runtime/model-fallback.mjs'
// Run supervisor part: starting a run (start) and an engine-only program.
import { SERVICE_SHUTDOWN } from '../runtime/run-control.mjs'
import { launchPreconditions } from '../launch-preconditions.mjs'
import { deliveryActionOf, worthRecording } from '../runtime/path-overlap.mjs'
import { projectPath as projectDir, resolveProjectPath } from '../project-path.mjs'
import path from 'node:path'
import { abandonReservation, reserveRun } from '../runtime/launch.mjs'
import { conflictMessage, exclusivityOf, writesCheckout } from '../run-exclusivity.mjs'
import * as store from '../runtime/store.mjs'
import { inspectSourceRepository, repositoryFaultError, usesSourceRepository } from '../runtime/source-repository.mjs'
import { engineOnlyRefusal, ENGINE_ONLY, loadConfig } from '../config/load.mjs'
import { resolveWithRelease, selectStagedRelease } from '../release-selection.mjs'
import { OVERRIDE_REASON_MAX, PregateHold } from '../decisions/pregate.mjs'
import { lockRefusal, locksModules, releaseModules, reservedAgainst, takeModules } from '../runtime/module-locks.mjs'
import { isModulesTarget, shownScope } from '../runtime/modules-tier.mjs'
import { LIVE_STATUSES, err, occupied } from './basics.mjs'
import { translate } from './actions.mjs'

export function startPart (sup) {
  // ---------------------------------------------------------------- starting

  /**
   * Reserve a run and return. Everything expensive happens afterwards, inside a
   * run the caller can already see and stop.
   */
  async function start ({ project, issueId, playbookId, expectConfigHash = null, expectConfigInputs = null, shownModules = null, runOptions = {}, configRoot: root = sup.configRoot, supervisorLaunchId = null, pregateOverride = null, cycle = null, signal = null }) {
    if (sup.shuttingDown) throw Object.assign(err(503, 'the server is shutting down'), { started: false, retryable: true })
    // The cycle's own runs pass; a start of another cycle never does. Whether any other start
    // writes is known once its playbook resolves, below: a read-only one is admitted while frozen.
    if (sup.freeze && cycle && cycle !== sup.freeze.cycleId) throw sup.freezeRefusal()
    const k = sup.key(project, issueId)

    // Two guards, because they fail differently: this one catches a double-click
    // in one process, the run lock catches a second process. One live run per
    // issue; other issues of the project may run beside it (run-exclusivity.mjs).
    if (sup.starting.has(k)) throw occupied('a run is already being started for this issue')
    if (sup.active.has(k)) throw occupied('a run is already active for this issue', { runId: sup.active.get(k).runId })
    sup.starting.add(k)
    // Taken to write until its playbook says otherwise: a freeze beginning now waits for it.
    if (!cycle) sup.pendingWrites.set(k, { project, issueId, runId: null, phase: 'start', since: new Date().toISOString() })

    let reservation
    let harnesses
    let projectPath
    let pregateRecord = null
    let startOverlap = null
    let home = false
    let cycleHome = false
    let modulePool = null
    let modulesPreview = null
    let moduleExpected = []
    let startContained = false
    let engineProgram = null
    // Until a run is being reserved nothing of it exists, so whatever is thrown is a definite non-start: the start gate
    // must not keep a launch reservation for an outcome that is known (supervisor-starts.mjs).
    let reserving = false
    try { await sup.admission(project, async () => {
      const issue = await sup.holderOf(project, issueId)
      // A cycle home (issues.js CYCLE_HOME_PATTERN) holds Full verification playbook runs only; checked once resolved.
      cycleHome = issue.kind === 'verification-cycle'
      home = Boolean(issue.home) && !cycleHome
      if (cycleHome && cycle) throw err(409, 'a full verification cycle home takes only Full verification playbook runs, never the cycle\'s own runs')
      if (issue.packed) throw err(409, 'This issue is archived. Restore it before starting or continuing a run.')
      // A run home takes the cycle's own runs and nothing else; only those run as the full verification.
      if (home !== Boolean(cycle)) throw err(409, home ? 'a full verification run home takes runs only from the cycle' : 'only the full verification cycle starts a run in a run home')
      if (Boolean(runOptions?.fullVerification) !== home) throw err(409, 'runOptions.fullVerification is set by the full verification cycle, for its own runs only')
      sup.inquiryAdmission(issue, { playbookId, runOptions })
      projectPath = await resolveProjectPath(project, { projectsDir: sup.projectsDir })
      harnesses = await sup.loadHarnesses()
      // A model this host has seen exhausted is not started again before its
      // recorded reset. Checked before anything is reserved, so a refused start
      // leaves no failed run behind.
      // A production release names the green staging release it promotes; when the
      // operator named none, it is filled here from the newest one whose content
      // is the checkout's (release-selection.mjs), as the preview showed.
      let stagedRelease = null
      const resolution = await resolveWithRelease(playbookId, { root, runOptions, projectId: project },
        async () => (stagedRelease = await selectStagedRelease({ project, projectPath, listIssues: (p, o) => sup.issues.listIssues(p, o) })))
      // An engine-only playbook has no seats and its engine steps are not executed yet: refused before
      // anything is locked, reserved or probed, so no run and no seat step exist (config/load.mjs).
      const engineOnly = resolution.ok ? engineOnlyRefusal(resolution.resolved) : null
      if (engineOnly) throw engineOnly
      if (cycleHome && !(resolution.ok && resolution.resolved.kind === ENGINE_ONLY && resolution.resolved.engineProgram === 'full-verification')) {
        throw err(409, 'a full verification cycle home takes only the Full verification playbook\'s runs')
      }
      // The full verification's freeze holds back what can write the checkout, nothing else.
      // Only a writing run the freeze holds whole is refused: a contained one starts, its drives and writes wait.
      // Bound to the cycle that classified it; a cycle that thawed meanwhile refuses nothing, a newer one classifies again.
      for (let c = sup.freeze?.cycleId; c && sup.frozenFor(project) && !cycle && resolution.ok && writesCheckout(resolution.resolved); c = sup.freeze?.cycleId) {
        const whole = await sup.provisionWritesSnapshot(project, projectPath, resolution.resolved) || await sup.wholeOf(resolution.resolved, null)
        if (sup.freeze?.cycleId !== c) continue
        if (whole) throw sup.freezeRefusal()
        startContained = c
        break
      }
      if (resolution.ok && (!writesCheckout(resolution.resolved) || startContained)) sup.pendingWrites.delete(k)
      // A cycle interrupted while its own start was being admitted creates no run.
      if (signal?.aborted) throw Object.assign(err(409, 'the full verification cycle was interrupted before this start registered'), { code: 'CYCLE_INTERRUPTED', started: false })
      // An engine program (config/engine-operations.mjs: the full verification): no seats, nothing to probe, lock or
      // deliver. Its runner admits it before anything is reserved; the run is reserved as running and driven by it.
      if (resolution.ok && resolution.resolved.kind === ENGINE_ONLY) {
        const runner = engineRunners.get(resolution.resolved.engineProgram)
        if (!runner) throw Object.assign(err(503, `the engine program ${resolution.resolved.engineProgram} is not available in this process`), { started: false, retryable: true })
        await runner.admit?.()
        // It never writes the checkout: no pending write of it may hold a cycle's wait (busy) once it starts one.
        sup.pendingWrites.delete(k)
        engineProgram = { id: resolution.resolved.engineProgram, runner }
        reserving = true
        reservation = await reserveRun({
          playbookId, supervisorLaunchId,
          issue: { project, id: issueId, name: issue.name ?? null, openedOn: issue.openedOn ?? null, path: issue.path },
          issuePath: issue.path, configRoot: root, expectConfigHash, expectConfigInputs, runOptions, status: 'running'
        })
        return
      }
      const noGreen = resolution.ok ? resolution.resolved.liveExecution.blockers.find((b) => b.kind === 'no-green-staging') : null
      if (noGreen) throw Object.assign(err(422, noGreen.reason, { code: 'NO_GREEN_STAGING', latestGreen: noGreen.latestGreen ?? null, unverifiable: noGreen.unverifiable ?? [] }), { started: false, retryable: false })
      if (resolution.ok) {
        // Admission serializes reservations, so what this reads cannot race another start.
        const holder = await sup.exclusiveHolder(project, issueId, exclusivityOf(resolution.resolved))
        if (holder) throw occupied(conflictMessage(holder), holder)
        // A coding run shares its project's module pool (module-locks.mjs): a module of the
        // issue another live run holds refuses the start, naming the holder, before anything
        // exists. The supervisor's ready queue shows the same as a module-lock wait.
        if (locksModules(resolution.resolved)) {
          const read = await sup.modulePoolOf(project, root)
          if (read) {
            const expected = issue.sizing?.affectedModules ?? []
            // A recorded decision of a run that waits for its set reserves it (module-locks.mjs readReservations):
            // the waiter is named first, behind whoever holds the module now, so no start overtakes it.
            const conflicting = await sup.moduleConflicts(read.pool, expected, { project, issueId })
            if (conflicting.length) throw lockRefusal(conflicting)
            modulePool = read
            moduleExpected = expected
          }
        }
        const alternatives = []
        for (const [role, participant] of Object.entries(resolution.resolved.participants)) {
          const cooling = await sup.availability.check(participant.model.id)
          if (!cooling) continue
          const next = await alternateAuditor({ snapshot: resolution.resolved, role, occupied: alternatives,
            loadModels: async () => [...(await loadConfig({ root })).roster.values()], availability: sup.availability, harnesses })
          if (next) { alternatives.push(next); continue }
          throw occupied(`model ${participant.model.id} (${role}) is exhausted until ${cooling.exhaustedUntil}${cooling.assumed ? ' (assumed hold)' : ''}: ${cooling.reason}${cooling.runId ? ` (observed in run ${cooling.runId})` : ''}. Wait, choose another model, or clear the record.`, { availability: cooling })
        }
      }
      // The source checkout is proven readable before anything is reserved or
      // probed. A checkout git refuses to read is the host's fault, not the
      // run's: no agent could act on it, and every model call preflight would
      // make first is spent on a run that cannot be provisioned. Cleanliness is
      // deliberately not judged here; that is the base policy's decision, made
      // at provisioning time against the tree as it is then.
      if (resolution.ok && usesSourceRepository(resolution.resolved)) {
        const fault = await inspectSourceRepository({ projectPath })
        if (fault) throw repositoryFaultError(fault)
        // The base and symlink policies are judged again at provisioning, which
        // stays the authority. Read here too because provisioning happens after
        // the paid preflight: 13 runs died with 0 steps on a dirty checkout or an
        // escaping link, each after paying to probe its models first.
        const blocked = await launchPreconditions({ projectPath, workspace: resolution.resolved.workspace ?? {}, configHash: resolution.resolved.configHash,
          affectedModules: issue.sizing?.affectedModules ?? [], selection: resolution.resolved.fence?.selection ?? 0 })
        if (blocked) throw Object.assign(err(422, blocked.message, { code: blocked.code }), {
          started: false, retryable: ['MOVING_WORKTREE', 'HEAD_TREE_CONFLICT', 'HEAD_TREE_UNAVAILABLE'].includes(blocked.code), class: 'environment'
        })
      }
      // The Triage pre-gate: asked before anything is reserved, so a hold leaves
      // no run behind. Only an operator may start past a hold, and only with a
      // reason; the start then goes ahead and the override is kept with the run.
      if (sup.pregate && resolution.ok && resolution.resolved.tactic === 'triage') {
        let expectKey = null
        if (pregateOverride != null) {
          const reason = typeof pregateOverride.reason === 'string' ? pregateOverride.reason.trim() : ''
          if (!reason || reason.length > OVERRIDE_REASON_MAX) throw err(400, `starting past the pre-gate needs a reason of 1-${OVERRIDE_REASON_MAX} characters`)
          if (pregateOverride.by !== 'operator') throw err(403, 'only an operator can start past the pre-gate')
          expectKey = typeof pregateOverride.expectKey === 'string' ? pregateOverride.expectKey : null
          pregateOverride = { by: 'operator', reason, at: new Date().toISOString() }
        }
        try {
          pregateRecord = await sup.pregate.check({ project, issueId })
          // An override names the hold it was shown; with none holding now there is nothing to override.
          if (expectKey) throw err(409, 'the pre-gate no longer holds this issue', { code: 'PREGATE_CHANGED' })
        } catch (error) {
          if (error instanceof PregateHold && expectKey && error.record?.key !== expectKey) {
            throw err(409, 'the pre-gate decision changed since it was shown', { code: 'PREGATE_CHANGED', pregate: error.pregate })
          }
          if (!(error instanceof PregateHold) || !pregateOverride) throw error
          pregateRecord = error.record
          pregateOverride.held = { gate: error.pregate.gate, confidence: error.pregate.confidence }
        }
      }
      // Read again at the start, whatever a preview said. It informs and refuses
      // nobody: the start goes ahead with the warning on its record.
      if (resolution.ok) {
        const overlap = await sup.pathOverlap({ project, projectPath, issuePath: issue.path, deliveryAction: deliveryActionOf(resolution.resolved) })
        if (worthRecording(overlap)) startOverlap = { ...overlap, by: supervisorLaunchId ? 'supervisor' : 'operator' }
      }
      // The modules under check: as the preview this start was made from showed them, and as they read now. Kept apart:
      // the second never stands in for the first, and every check says what changed since (engine/check-timing.mjs).
      if (resolution.ok && isModulesTarget(resolution.resolved.checks?.target)) {
        const now = await sup.modulesCoverage({ project, projectPath, issueId, issuePath: issue.path, target: resolution.resolved.checks.target })
        modulesPreview = { shown: shownScope(shownModules), atStart: now?.scope ?? null }
      }
      // The locks first, under the run id the reservation will take, so a refused set leaves no run.
      let moduleLocks = null
      const presetRunId = modulePool ? store.newRunId() : null
      if (modulePool) {
        const startedAt = new Date().toISOString()
        const got = await takeModules({ pool: modulePool.pool.id, modules: moduleExpected, runId: presetRunId, project, issueId, issuePath: issue.path, startedAt, platform: sup.platform })
        if (got.conflicts.length) throw lockRefusal(await sup.nameHolders(modulePool.pool, got.conflicts))
        // Read again once taken: a waiter reserves before its decision is recorded, so a reservation made since the
        // check above is seen here, and the start gives back what it took (it never overtakes a recorded decision).
        try {
          const reserved = reservedAgainst(await sup.standingReservations(modulePool.pool), await sup.poolLocksOf(modulePool.pool), moduleExpected)
          if (reserved.length) throw lockRefusal(reserved)
        } catch (error) {
          await releaseModules({ pool: modulePool.pool.id, held: got.held }).catch(() => {})
          throw error
        }
        moduleLocks = { pool: modulePool.pool.id, project, issueId, held: got.held, waiting: null, takenAtStart: moduleExpected }
      }
      reserving = true
      try {
      reservation = await reserveRun({
        runId: presetRunId,
        moduleLocks,
        modulePool: modulePool?.record ?? null,
        modulesPreview,
        playbookId,
        supervisorLaunchId,
        startOverlap,
        // Name, folder and date travel with the run. Prompts render them, and a
        // coordinator told to read an issue folder needs the folder to be there.
        issue: { project, id: issueId, name: issue.name ?? null, openedOn: issue.openedOn ?? null, path: issue.path },
        issuePath: issue.path,
        configRoot: root,
        expectConfigHash,
        expectConfigInputs,
        runOptions,
        stagedRelease: stagedRelease?.releaseId ? stagedRelease : null,
        unrecordedBarrier: await sup.unrecordedBarrier(path.dirname(issue.path)),
        fullVerification: cycle ? { cycleId: cycle } : null
      })
      } catch (error) {
        if (moduleLocks) await releaseModules({ pool: moduleLocks.pool, held: moduleLocks.held }).catch(() => {})
        throw error
      }
    }) } catch (error) {
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      const refused = translate(error)
      if (!reserving && refused.started === undefined) refused.started = false
      throw refused
    }

    if (engineProgram) return launchEngineProgram({ k, project, issueId, reservation, program: engineProgram })

    const record = {
      runId: reservation.runId,
      issuePath: reservation.issuePath,
      project,
      issueId,
      phase: 'preflight',
      engine: null,
      reservation,
      controller: new AbortController(),
      stopping: false,
      finished: null,
      home,
      cycleId: cycle,
      writes: writesCheckout(reservation.resolution?.resolved),
      ...(startContained ? { whole: false, classifiedFor: startContained } : {})
    }
    // Registration: a cycle's start that its bound interrupted meanwhile leaves no live run (its reservation is abandoned).
    if (signal?.aborted) {
      sup.starting.delete(k)
      sup.pendingWrites.delete(k)
      await abandonReservation(reservation, { status: 'cancelled' }).catch(() => {})
      throw Object.assign(err(409, 'the full verification cycle was interrupted before this start registered'), { code: 'CYCLE_INTERRUPTED', started: false })
    }
    sup.active.set(k, record)
    sup.starting.delete(k)
    sup.pendingWrites.delete(k)
    sup.adoptClassification(record)
    // Admitted just before a freeze closed admission: a writing one is classified for it, and asked to pause only if whole.
    if (sup.frozenFor(record.project) && !sup.ofCycle(record) && sup.writes(record)) {
      await sup.classifyNow(record, sup.snapshotOf(record), sup.workspaceOf(record))
      await Promise.resolve(sup.freezeRecord(record)).catch(() => {})
    }
    sup.emit?.({ type: 'run-reserved', project, issueId, runId: record.runId, status: 'preflighting' })

    // The record the start went ahead on, beside the run, for the agreement report.
    if (pregateRecord?.key) {
      if (pregateRecord.status === 'unavailable') console.warn(`triage pre-gate for ${k}: ${pregateRecord.failure?.class}: ${pregateRecord.failure?.message}`)
      await sup.pregate.attach({ issuePath: reservation.issuePath, runId: record.runId, record: pregateRecord, override: pregateOverride })
        .catch((error) => console.warn(`triage pre-gate for ${k} run ${record.runId} could not be attached: ${error.message}`))
    } else if (pregateRecord?.skipped === 'error') {
      console.warn(`triage pre-gate for ${k} failed, start proceeded without it: ${pregateRecord.message}`)
    }

    // Detached on purpose: the response returns now, the run continues.
    record.finished = sup.drive(record, {
      harnesses,
      configRoot: root,
      projectPath, projectAlias: projectDir(project, sup.projectsDir)
    })

    return { runId: record.runId, status: 'preflighting', ...(startOverlap ? { startOverlap } : {}) }
  }

  /*
   * Engine programs (config/engine-operations.mjs), each driven by its runner: the full verification's
   * (full-verification-run.mjs), registered by the server. A runner has `admit()` (refuses before anything is
   * reserved) and `drive(context)`, which settles the run record itself; nothing here is a seat or an engine.
   */
  const engineRunners = new Map()

  function setEngineRunner (program, runner) { engineRunners.set(program, runner) }

  /**
   * A reserved engine-program run: registered as live and driven by its runner. It writes no checkout (`writes: false`):
   * no freeze asks it, no cycle waits for it (busy). Stop aborts its controller; the runner decides what that means
   * (a service shutdown leaves the cycle to the next start's recovery). The run lock is held until the runner settled.
   */
  function launchEngineProgram ({ k, project, issueId, reservation, program }) {
    reservation.run.preflight = null
    reservation.run.workspace = { ...reservation.run.workspace, state: 'none' }
    reservation.run.engineProgram = program.id
    const record = {
      runId: reservation.runId, issuePath: reservation.issuePath, project, issueId, phase: 'engine',
      engine: null, reservation, controller: new AbortController(), stopping: false, finished: null,
      home: false, cycleId: null, writes: false, engineProgram: program.id
    }
    sup.active.set(k, record)
    sup.starting.delete(k)
    sup.pendingWrites.delete(k)
    sup.emit?.({ type: 'run-reserved', project, issueId, runId: record.runId, status: 'running' })
    const notify = (event) => sup.emit?.({ ...event, project, issueId, runId: record.runId })
    record.finished = (async () => {
      try {
        await sup.writeReservation(record)
        await program.runner.drive({
          project, issueId, runId: record.runId, issuePath: record.issuePath, run: reservation.run,
          signal: record.controller.signal,
          stoppedBy: () => record.stoppedBy ?? null,
          stopActor: () => record.stopActor ?? null,
          stopping: () => record.stopping,
          write: () => sup.writeReservation(record),
          emit: notify
        })
      } catch (error) {
        console.warn(`[devpanel] engine program ${program.id} of ${k} run ${record.runId} failed: ${error.message}`)
        if (LIVE_STATUSES.includes(reservation.run.status) && record.stoppedBy !== SERVICE_SHUTDOWN) {
          Object.assign(reservation.run, { status: 'failed', endedAt: new Date().toISOString(), failure: { class: 'runtime', message: error.message } })
          await sup.writeReservation(record).catch(() => {})
        }
      } finally {
        await record.reservationWrites?.catch(() => {})
        await reservation.runLock.release().catch(() => {})
        sup.active.delete(k)
        notify({ type: 'engine-run-ended', status: reservation.run.status })
      }
    })()
    return { runId: record.runId, status: 'running' }
  }

  return { start, setEngineRunner }
}
