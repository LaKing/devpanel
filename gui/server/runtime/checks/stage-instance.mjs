// A drive on the run's own stage instance: create or reuse, the waits it excuses, the dependency sync revert,
// and destroying an instance left in doubt.
import { controlDir, discardInstanceCommand } from '../remote-check-process.mjs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pinConnection, sshConnection, shellQuote } from '../ssh.mjs'
import { runProcess } from '../process.mjs'
import { driveCommands, instanceTimings, instanceVerdict } from '../instance-drive.mjs'
import { manifestsKey, syncOf } from '../dependency-sync.mjs'
import { instanceCap, destroyInstance, holdInstance, heldInstanceSlot, holdsInstance, liveBaseIdentity, liveManifests, liveStageMark, markLive, releaseInstance } from '../stage-instances.mjs'
import { awaitCycle } from '../../cycle-gates.mjs'
import { foreignEvents, holdsSync, revertOwnSync, stageEvents, stageMark } from '../sync-records.mjs'

// The panel's journal covers its own dependency operations. A separate
// operator may also have replaced the base while this instance was in use.
// Run the configured reader outside the candidate, on the pinned connection.
async function readBaseIdentity (target, host, connection, signal) {
  const script = target.stageInstance.baseIdentity
  const limit = AbortSignal.timeout(10_000)
  try {
    const invocation = target.kind === 'ssh'
      ? { command: connection.command, args: [...connection.args, 'sh -c ' + shellQuote(script)] }
      : { command: '/bin/sh', args: ['-c', script] }
    const answer = await runProcess({ ...invocation, signal: signal ? AbortSignal.any([signal, limit]) : limit, maxBuffer: 4096 })
    if (answer.code !== 0 || answer.cancelled || !answer.stdout.trim()) return null
    return crypto.createHash('sha256').update(JSON.stringify([host, script, answer.stdout.trim()])).digest('hex')
  } catch { return null }
}

/**
 * One drive on the run's stage instance (stage-instances.mjs). The instance is taken
 * before any command: a slot of its host, waited for, and `fresh` when this process
 * does not hold it yet, in which case the drive creates and starts it instead of
 * loading into it. What the drive leaves decides its fate (instanceVerdict): up, it
 * stays for the run's next drive; in doubt, it is destroyed here, so a retry of the
 * drive starts from a new one. `result.stageInstance` records all of it.
 *
 * The stage's dependency set is shared (sync-records.mjs). A drive that installed its
 * revision's dependencies destroys its instance and reverts them as it ends, whatever
 * its outcome. A held instance whose stage another run synced or reverted since its last
 * drive began is not loaded into: it is replaced (`replaced.by`). A drive that failed
 * while another run synced or reverted the stage under it is `unavailable` and
 * environmental (`result.environmental`): the failure is the stage's, not the candidate's.
 */
export async function withStageInstance ({ target, host, connection = null, result, runId, runDir, clock, signal, onWait, driveTiming, entries = [], onInstanceHeld = null, onInstanceReady = null, gate = null, beforeCycleWait = null }, run) {
  const instance = target.stageInstance
  if (!instance) return run(target)
  const sync = syncOf(instance, entries)
  // Only a private modules drive with no stage-wide installation can overlap a cycle.
  // Bind the admission and the command to the very same manifest selection.
  if (gate && target.kind === 'ssh' && ['modules', 'targeted'].includes(target.tier) &&
      !sync?.files.length && !holdsSync(instance.name) && !instance.name.startsWith('dp-fv-')) {
    const original = gate
    const identity = { name: instance.name, root: path.dirname(instance.root), cap: instanceCap(instance) }
    gate = { ...original, tryDrive: host => original.tryDrive(host, { instance: { ...identity, slot: heldInstanceSlot(instance.name) } }) }
  }
  const slotsDir = driveTiming.slotsDir ?? null
  // The full verification (cycle-gates.mjs). A drive on an instance it already holds is admitted once here; refused,
  // it removes the instance (confirmed) before it waits, and then starts again as a fresh drive, which holdInstance
  // admits before every slot attempt. Only the replacement below, by a drive already admitted, passes its ticket.
  let admitted = null
  if (gate && holdsInstance(instance.name)) {
    const answer = gate.tryDrive(host)
    if (answer.ticket) admitted = answer.ticket
    else {
      let open = null
      const beginWait = async (reason, { from = null, cycleId = null } = {}) => { open = { id: crypto.randomUUID(), from: from ?? clock.iso(), reason, cycleId }; await onWait?.({ phase: 'start', id: open.id, host, reason, from: open.from, dir: result.dir, ...(cycleId ? { cycleId } : {}) }) }
      const endWait = async ({ to = null, endSeq = null } = {}) => { if (!open) return; const o = open; open = null; await onWait?.({ phase: 'end', id: o.id, host, reason: o.reason, from: o.from, to: to ?? clock.iso(), dir: result.dir, ...(o.cycleId ? { cycleId: o.cycleId } : {}), ...(endSeq ? { endSeq } : {}) }) }
      const removeHeld = async (token) => {
        const destroyed = await destroyInstance(instance.name, { reason: 'full-verification-wait', clock })
        result.cycleWaitRemoval = { instance: instance.name, passed: Boolean(destroyed?.passed), ...(destroyed?.error ? { error: destroyed.error } : {}) }
        if (!destroyed?.passed) return false
        return beforeCycleWait ? beforeCycleWait(token) : true
      }
      const waited = await awaitCycle(answer.wait, { gates: gate, signal, beginWait, endWait, beforeWait: removeHeld })
      if (!waited) throw Object.assign(new Error('a held stage instance could not be removed before waiting for the full verification, so this drive did not wait and holds nothing'), { code: 'HELD_INSTANCE_NOT_REMOVED' })
    }
  }
  const hold = (held) => holdInstance({ instance, host, kind: target.kind, ssh: target.ssh ?? null, connection, runId, runDir, clock, signal, onWait, dir: result.dir,
    ...(driveTiming.pollMs ? { pollMs: driveTiming.pollMs } : {}), slotsDir, gate, heldTicket: held, beforeCycleWait })
  let slot
  try {
    slot = await hold(admitted)
  } catch (error) {
    admitted?.release()
    throw error
  }
  admitted ??= slot.ticket ?? null
  // The ticket is released however this drive ends, a failed replacement or journal reading included (instance-ticket-leak).
  try {
  if (admitted?.parallelCycle) result.parallelCycle = admitted.parallelCycle
  if (slot.fresh && onInstanceHeld) onInstanceHeld({ host, name: instance.name, root: path.dirname(instance.root), cap: slot.cap })
  // The drive's journal mark is taken before the instance's history is read, so the two readings overlap: an event
  // either reaches the replacement below or lies at or after the mark and so in `disturbedBy`, never neither.
  let mark = await stageMark(host, slotsDir)
  // A revision whose changed dependency manifests are not the ones the instance was made with is not loaded into it.
  const manifests = manifestsKey(instance, entries)
  // This drive's own stage-wide dependency installation deliberately
  // replaces the environment. It never qualifies for inheritance.
  const observeBase = instance.baseIdentity && ['modules', 'targeted'].includes(target.tier) && !sync?.files?.length
  let baseIdentity = observeBase ? await readBaseIdentity(target, host, connection, signal) : null
  let replaced = null
  if (!slot.fresh) {
    // Nor an instance whose stage another run's sync or revert stopped since its last drive began.
    const since = liveStageMark(instance.name)
    const by = Number.isInteger(since) ? foreignEvents(await stageEvents(host, { from: since, slotsDir }), instance.name) : []
    await driveTiming.afterStageRead?.()
    if (by.length) replaced = { ...await destroyInstance(instance.name, { reason: 'stage-dependencies-replaced', clock }), by }
    else if (baseIdentity && liveBaseIdentity(instance.name) !== baseIdentity) replaced = await destroyInstance(instance.name, { reason: 'stage-base-changed', clock })
    else if (manifests !== null && liveManifests(instance.name) !== manifests) replaced = await destroyInstance(instance.name, { reason: 'dependencies-changed', clock })
    // A replaced instance is created by this drive, after everything the journal holds now.
    // The replacement is this admitted drive's own: it passes its ticket and never waits on the cycle.
    if (replaced) {
      slot = await hold(admitted)
      mark = await stageMark(host, slotsDir)
      if (observeBase) baseIdentity = await readBaseIdentity(target, host, connection, signal)
    }
  }
  const record = result.stageInstance = { name: instance.name, root: instance.root, host, slot: slot.slot, cap: slot.cap, fresh: slot.fresh, ...(slot.waitMs ? { slotWaitMs: slot.waitMs } : {}), ...(replaced ? { replaced: { reason: replaced.reason, at: replaced.at, durationMs: replaced.durationMs, passed: replaced.passed, ...(replaced.error ? { error: replaced.error } : {}), ...(replaced.by ? { by: replaced.by } : {}) } } : {}) }
  try {
    const foreignWait = { ...(driveTiming.foreignSyncWaitMs ? { timeoutMs: driveTiming.foreignSyncWaitMs } : {}), ...(driveTiming.pollMs ? { pollMs: driveTiming.pollMs } : {}) }
    const holder = { kind: target.kind, ssh: target.ssh ?? null, runId, runDir, dir: result.dir, slotsDir, foreignWait, stageMark: mark }
    // A cold builder can dominate startup. Only a fresh, successful create,
    // start and readiness probe can release the other verification drives.
    let notified = false
    const afterStep = slot.fresh && onInstanceReady ? step => {
      if (notified || step.id !== instance.ids.ready || !step.passed || instanceVerdict(target, true, result) !== 'live') return
      notified = true
      onInstanceReady({ host, name: instance.name, root: path.dirname(instance.root), cap: slot.cap })
    } : null
    if (observeBase && !baseIdentity) throw new Error('The identity of the running stage base could not be read before the drive.')
    if (baseIdentity) record.baseIdentity = baseIdentity
    if (instance.expectedBaseIdentity && instance.expectedBaseIdentity !== baseIdentity) {
      record.baseChanged = true
      throw new Error('The stage base changed between checks. The module failure cannot be inherited.')
    }
    await run({ ...target, commands: driveCommands(target, slot.fresh), stageInstance: { ...instance, sync, holder } }, afterStep)
  } finally {
    Object.assign(record, instanceTimings(target, slot.fresh, result))
    if (baseIdentity && !record.baseChanged && !signal?.aborted && baseIdentity !== await readBaseIdentity(target, host, connection, signal)) {
      record.baseChanged = true
      result.result = 'unavailable'
      result.environmental = { cause: 'stage-base-changed' }
      result.error = 'The stage base changed or became unreadable during the drive. The evidence cannot be used.'
    }
    const disturbedBy = foreignEvents(await stageEvents(host, { from: mark, slotsDir }), instance.name)
    if (disturbedBy.length) record.disturbedBy = disturbedBy
    const synced = holdsSync(instance.name)
    const verdict = instanceVerdict(target, slot.fresh, result)
    if (verdict === 'live' && record.baseChanged && !synced) record.destroyed = await destroyInstance(instance.name, { reason: 'stage-base-changed', clock })
    else if (verdict === 'live' && result.diagnostic && !synced) record.destroyed = await destroyInstance(instance.name, { reason: 'diagnostic-finished', clock })
    else if (verdict === 'live' && !synced) await markLive(instance.name, { revision: result.revision ?? result.ofRevision ?? null, manifests, stageMark: mark, baseIdentity, clock })
    else if (verdict === 'doubt') record.destroyed = await destroyInstance(instance.name, { reason: slot.fresh ? 'did-not-come-up' : 'reload-failed', clock })
    // It runs on the dependencies this drive installed, which are reverted next.
    else if (verdict === 'live') record.destroyed = await destroyInstance(instance.name, { reason: 'dependencies-reverted', clock })
    else if (slot.fresh) await releaseInstance(instance.name)
    record.state = record.destroyed ? 'destroyed' : verdict === 'untouched' && slot.fresh ? 'not-created' : 'live'
    if (synced) await revertDriveSync({ record, instance, host, clock, onWait, slotsDir, dir: result.dir })
    if (record.environmental && result.result !== 'passed') result.environmental = record.environmental
    if (result.result === 'failed' && disturbedBy.length) {
      result.result = 'unavailable'
      result.environmental = { cause: 'dependency-sync', by: disturbedBy }
      const who = disturbedBy.map((d) => `${d.event} by run ${d.runId ?? 'unknown'} (${d.owner}${d.files.length ? `: ${d.files.join(', ')}` : ''})`).join(', ')
      result.error = `another run's dependency ${who} stopped every instance on ${host} during this drive, so its failure says nothing about the candidate${result.error ? ` (the drive said: ${result.error})` : ''}`
    }
  }
  } finally {
    admitted?.release()
  }
}

/** The drive that installed dependencies on the whole stage puts the deployed set back as it ends: a wait the wall clock excuses, recorded on `dependencySync.reverted`. */
async function revertDriveSync ({ record, instance, host, clock, onWait, slotsDir, dir }) {
  const wait = { id: crypto.randomUUID(), from: clock.iso() }
  await onWait?.({ phase: 'start', id: wait.id, host, reason: 'dependency-revert', from: wait.from, dir })
  let reverted
  try { reverted = await revertOwnSync(instance.name, { host, reason: 'drive-ended', clock, slotsDir }) } finally {
    await onWait?.({ phase: 'end', id: wait.id, host, from: wait.from, to: clock.iso(), dir })
  }
  if (!reverted) return
  const said = { reason: reverted.reason, at: reverted.at, durationMs: reverted.durationMs, passed: reverted.passed, ...(reverted.error ? { error: reverted.error } : {}) }
  record.dependencySync = { ...(record.dependencySync ?? { files: reverted.files, outcome: 'earlier' }), reverted: said }
}

/**
 * A command that may answer "the host is full" (`busyExitCodes`: a stage that runs its cap
 * of instances) is asked again until it answers anything else. That is a wait for
 * capacity, told to `onWait` like a wait for a drive slot, never a failure; a stopped
 * drive ends it with the busy answer on record.
 */
export async function runBusy (command, once, { clock, signal, onWait, host = null, dir = null }) {
  let record = await once()
  if (!command.busyExitCodes?.length) return record
  let wait = null
  let attempts = 1
  while (command.busyExitCodes.includes(record.exitCode) && !signal?.aborted) {
    if (!wait) {
      wait = { id: crypto.randomUUID(), startedAt: clock.now(), from: clock.iso() }
      await onWait?.({ phase: 'start', id: wait.id, host, reason: 'stage-full', from: wait.from, dir })
    }
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, (command.busyRetrySeconds ?? 20) * 1000)
      signal?.addEventListener('abort', done, { once: true })
    })
    if (signal?.aborted) break
    record = await once()
    attempts++
  }
  if (wait) {
    await onWait?.({ phase: 'end', id: wait.id, host, from: wait.from, to: clock.iso(), dir })
    Object.assign(record, { busyWaitMs: Math.max(0, clock.now() - wait.startedAt), attempts })
  }
  return record
}

/** Remove a kept smoke instance, with its own bound: the run's signal may already be aborted. */
export async function discardInstance ({ target, instance, connection = null, signal = AbortSignal.timeout(90000) }) {
  try {
    // To the host the instance runs on, whatever the reference says now.
    const reached = connection ?? await sshConnection(target.ssh)
    const { command, args } = instance.host ? pinConnection(reached, instance.host) : reached
    const removed = await runProcess({ command, args: [...args, discardInstanceCommand(instance.remoteDir, { control: controlDir(instance.remoteDir) })], signal })
    return { passed: removed.code === 0 && !removed.cancelled, exitCode: removed.code, stderr: removed.stderr?.slice(0, 2000) }
  } catch (error) { return { passed: false, error: error.message } }
}
