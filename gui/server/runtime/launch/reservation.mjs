// Reserving a run before it spends: the run record, its lock, the recorded preflight, and giving a reservation up.
import { stagedRelease } from '../release.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { engineOnlyRefusal, resolvePlaybook } from '../../config/load.mjs'
import { systemClock } from '../clock.mjs'
import { requireUnarchived } from '../../issue-archive.mjs'
import { acquireIssueLock } from '../../issue-locks.mjs'
import { hostPlatform } from '../platform.mjs'
import { isModulesTarget } from '../modules-tier.mjs'
import { fencePolicy, unfencedRecord } from '../confinement-policy.mjs'
import { readBarrier, barrierRefusal } from '../cleanup-barrier.mjs'
import * as store from '../store.mjs'
import { readRecord } from '../persistence.mjs'
import { run } from './basics.mjs'

/**
 * What differs between the configuration a preview showed and the one resolved now, by the names of its inputs
 * (config/load/resolve-snapshot.mjs). `previewed` is the preview's `configInputs` as the caller sent it back: it only
 * words the refusal, the hash decides it. A caller that sent none, or none that differs, is told both hashes instead.
 */
function configDifference (previewed, resolved, expected) {
  const now = resolved.configInputs
  const before = previewed && typeof previewed === 'object' ? previewed : {}
  const names = Object.keys(before).filter((name) => /^[\w .()-]{1,200}$/.test(name))
  if (names.length) {
    const parts = [
      ['changed', names.filter((name) => Object.hasOwn(now, name) && now[name] !== before[name])],
      ['not in the preview', Object.keys(now).filter((name) => !Object.hasOwn(before, name))],
      ['only in the preview', names.filter((name) => !Object.hasOwn(now, name))]
    ].filter(([, list]) => list.length)
    if (parts.length) return parts.map(([what, list]) => `${what}: ${list.join(', ')}`).join('; ')
  }
  return `previewed ${String(expected).slice(0, 80)}, now ${resolved.configHash}; the start named no input of the preview that differs`
}

/** The issue's earlier runs, by their folders. */
async function priorRunIds (issuePath) {
  const prior = await fs.readdir(store.runsDir(issuePath), { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return prior.filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-')).map((e) => e.name)
}

/** The issue's run records that are there and cannot be read: `[{runId, file, error}]`. No start goes past one: it may hold an unresolved quarantine. */
export async function unreadableRunRecords (issuePath) {
  const out = []
  for (const runId of await priorRunIds(issuePath)) {
    const { unreadable } = await readRecord(path.join(store.runsDir(issuePath), runId, 'run.json'))
    if (unreadable) out.push({ runId, ...unreadable })
  }
  return out
}

export const RUN_RECORD_NEEDS = 'an operator restores the unreadable run record, or removes that run once sure nothing of it is needed'

/** The refusal for them: nothing started, and the same start can pass once an operator has repaired the file. */
export const runRecordRefusal = (records) => Object.assign(
  new Error(`${records.map((r) => `the record of run ${r.runId} of this issue, ${r.file}, cannot be read (${r.error})`).join('; ')}, so whether it blocks a new run is not known: ${RUN_RECORD_NEEDS}`),
  { status: 409, code: 'RUN_RECORD_UNREADABLE', resolvableBy: 'operator', started: false, retryable: true, records })

/**
 * Reserve a run: resolve the playbook, take ownership, write durable state.
 *
 * Nothing here spends anything. It exists so that everything which follows —
 * probing at model depth, which costs a call per model — happens inside a run
 * that can be inspected, attributed and stopped. A reservation whose preflight
 * is refused stays on disk as a failed run carrying what it spent; deleting it
 * would erase the only record that money went out.
 */
export async function reserveRun ({
  playbookId,
  supervisorLaunchId = null,
  startOverlap = null,
  issue,
  issuePath,
  configRoot,
  clock = systemClock,
  status = 'preflighting',
  expectConfigHash = null,
  // The preview's `configInputs`, when the caller has them: what a refusal names as different.
  expectConfigInputs = null,
  runOptions = {},
  // The staged release a production start was filled with (release-selection.mjs),
  // resolved again here so the snapshot names the release the start was shown.
  stagedRelease = null,
  platform = hostPlatform(),
  // Open cleanup entries the barrier file could not be written with (the
  // supervisor holds them): they bar an in-place start like the file's own.
  unrecordedBarrier = [],
  // The full verification cycle that starts this run ({ cycleId }), or null.
  fullVerification = null,
  // Chosen by the caller when it took the run's module locks first (module-locks.mjs),
  // so the locks name the run that is about to exist.
  runId: presetRunId = null,
  moduleLocks = null,
  modulePool = null,
  // `{ shown, atStart }`: the modules under check as the start's preview showed them, and as the start read them.
  modulesPreview = null
}) {
  const resolution = await resolvePlaybook(playbookId, { root: configRoot, runOptions, projectId: issue?.project, stagedRelease })
  if (!resolution.ok) {
    const error = new Error(resolution.errors.map((e) => `${e.field}: ${e.message}`).join('; '))
    error.status = 422
    error.errors = resolution.errors
    throw error
  }
  // The only place a run is created: an engine-only playbook never gets one (config/load.mjs).
  const engineOnly = engineOnlyRefusal(resolution.resolved)
  if (engineOnly) throw engineOnly

  if (Object.keys(runOptions).length && !expectConfigHash) {
    throw Object.assign(new Error('preview the run settings before starting'), { status: 400 })
  }

  // The caller may pin the configuration it was shown. A playbook edited between
  // the preview and the start would otherwise run as something nobody read.
  if (expectConfigHash && resolution.resolved.configHash !== expectConfigHash) {
    throw Object.assign(
      new Error(`the configuration changed since it was previewed (${configDifference(expectConfigInputs, resolution.resolved, expectConfigHash)}) — review it again before starting`),
      { status: 409, expected: expectConfigHash, actual: resolution.resolved.configHash }
    )
  }

  const runId = presetRunId ?? store.newRunId(clock)

  // One active run per issue. Taken before any durable state exists, so a refused
  // acquisition cannot leave a stray run directory behind. Never with mkdir: a folder packed or
  // deleted meanwhile is ISSUE_MOVED, one a lifecycle operation holds ISSUE_BUSY (issue-locks.mjs).
  const runLock = await acquireIssueLock(path.join(issuePath, '.run.lock'), { purpose: 'run', runId, clock, doing: 'Starting a run' })
    .catch((error) => { throw Object.assign(error, { started: false }) })

  try {
    await requireUnarchived(issuePath)
    // A new run must not sidestep an unresolved integrity quarantine on this
    // issue. Check under the issue lock, before creating any new run state.
    const broken = await unreadableRunRecords(issuePath)
    if (broken.length) throw runRecordRefusal(broken)
    for (const priorId of await priorRunIds(issuePath)) {
      const previous = await store.readRun(issuePath, priorId).catch((error) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (previous?.abandonment && previous.status === 'cancelled') continue
      if (previous?.journal?.recoveryRequired) throw Object.assign(new Error(`run ${previous.runId} requires event journal recovery before starting another run`), { status: 409 })
      if (previous?.integrity?.status === 'quarantined') throw Object.assign(new Error(`run ${previous.runId} requires a source integrity recovery disposition before starting another run`), { status: 409 })
    }
    // An in-place workspace is the project checkout, which every issue shares:
    // no new writer while a run's escaped descendants are unproved (cleanup-barrier.mjs).
    if (resolution.resolved.workspace?.isolation === 'in-place') {
      const refusal = barrierRefusal(await readBarrier(path.dirname(issuePath)), { unrecorded: unrecordedBarrier })
      if (refusal) throw refusal
    }
    const run = await store.initRun(issuePath, { runId, issue, resolved: resolution.resolved, clock, supervisorLaunchId })
    run.status = status
    // The host it runs on, and what that host cannot do (platform.mjs).
    run.host = platform.describe()
    // What another live run was touching as this start went ahead (path-overlap.mjs).
    if (startOverlap) run.startOverlap = startOverlap
    if (fullVerification) run.fullVerification = { cycleId: fullVerification.cycleId }
    // A run this code starts may use its framework's stored selftest results (engine/stored-drive.mjs), and keeps the
    // list of modules its start was shown beside the one the start read itself (supervisor/start.mjs).
    if (isModulesTarget(resolution.resolved.checks?.target)) run.modules = { stored: true, ...(modulesPreview ? { preview: modulesPreview } : {}) }
    // The module pool as this start read it, and the locks the start took (execution-contract.md "Module locks").
    if (modulePool) run.modulePool = modulePool
    if (moduleLocks) run.moduleLocks = moduleLocks
    // A run on a host without the fence, under the install's opt-in, says so
    // from its first record (confinement-policy.mjs; result.md, the run page).
    const fence = fencePolicy({ platform })
    if (fence.mode === 'unfenced') run.unfenced = unfencedRecord(fence, clock.iso())
    run.preflight = {
      state: 'pending',
      depth: null,
      startedAt: clock.iso(),
      endedAt: null,
      attempts: 0,
      usage: null,
      summary: null,
      detail: null
    }
    await store.writeRun(issuePath, runId, run)
    return { runId, runLock, resolution, run, issuePath, clock }
  } catch (error) {
    await runLock.release()
    throw error
  }
}

/**
 * Record what preflight cost and what it concluded, whatever it concluded.
 *
 * Attempts and usage are written on refusal and cancellation too: the calls were
 * made, so the run has to say so.
 */
export async function recordPreflight (reservation, { state, result = null, usage = null, detail = null, depth = null }) {
  const { run, issuePath, runId, clock } = reservation
  run.preflight = {
    ...run.preflight,
    state,
    depth,
    endedAt: clock.iso(),
    attempts: usage?.invocations ?? run.preflight?.attempts ?? 0,
    usage: usage
      ? { tokens: usage.tokens ?? 0, costUsd: usage.costUsd ?? 0, costUnknownCalls: usage.costUnknownCalls ?? 0 }
      : run.preflight?.usage ?? null,
    summary: result
      ? `${result.failures?.length ?? 0} failure(s), ${result.unknowns?.length ?? 0} unproven`
      : run.preflight?.summary ?? null,
    // The same counts as numbers: a refusal with no failure only lacked proof (a probe timed out or was
    // cancelled), and the supervisor's start gate does not block an unchanged retry of that (supervisor-starts.mjs).
    ...(result ? { counts: { failures: result.failures?.length ?? 0, unproven: result.unknowns?.length ?? 0 } } : {}),
    detail,
    // Unfenced operation, as preflight found it (macOS under its opt-in).
    ...(result?.fence ? { fence: result.fence } : {})
  }
  await store.writeRun(issuePath, runId, run)
  return run
}

/**
 * Settle a reservation that will never run, keeping the record and releasing the
 * issue. The workspace does not exist yet at this point, so there is nothing to
 * preserve but the reason.
 */
export async function abandonReservation (reservation, { status = 'failed', blockedReason = null, outcome = 'unresolved' } = {}) {
  const { run, issuePath, runId, runLock, clock } = reservation
  run.status = status
  run.outcome = outcome
  run.blockedReason = blockedReason
  run.endedAt = clock.iso()
  await store.writeRun(issuePath, runId, run)
  await runLock.release()
  return run
}

/**
 * A shutdown stopped a reservation with a pause pending: recorded as that pause
 * (engine.pauseForShutdown, for a run that has an engine). Resume does the setup.
 */
export async function pauseReservation (reservation) {
  const { run, issuePath, runId, runLock, clock } = reservation
  // The full verification's freeze wins over an operator's pause, and keeps it (engine.pauseAtBoundary).
  const freeze = run.freezeRequested
  const pause = freeze
    ? { id: crypto.randomUUID(), key: `full-verification:${crypto.randomUUID()}`, question: `Paused for the full verification (cycle ${freeze.cycleId}). ${run.pauseRequested ? 'An operator pause was also requested, so the cycle leaves it paused: resume it by hand.' : 'It resumes when the cycle ends.'}`, options: null, askedBy: null, kind: 'full-verification', cycleId: freeze.cycleId, manualPending: Boolean(run.pauseRequested), at: clock.iso() }
    : { id: crypto.randomUUID(), key: `manual:${crypto.randomUUID()}`, question: 'Paused by the operator. Resume to run the setup and continue.', options: null, askedBy: null, kind: 'manual', at: clock.iso() }
  run.status = 'paused'
  run.blockedReason = null
  run.pauseRequested = null
  run.freezeRequested = null
  run.pause = pause
  await store.writeRun(issuePath, runId, run)
  await store.appendEvent(issuePath, runId, { type: 'paused', pauseId: pause.id, key: pause.key, question: pause.question, options: null, askedBy: null }, { clock })
  await store.appendEvent(issuePath, runId, { type: 'stopped-for-pause', stoppedBy: 'service-shutdown', between: 'preflight-and-provisioning' }, { clock })
  await runLock.release()
  return run
}
