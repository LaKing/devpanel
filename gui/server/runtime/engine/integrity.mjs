// Engine part: cleanup proofs for escaped descendants and the workspace integrity checkpoints around a turn
// (cleanup-barrier.mjs, integrity.mjs, fence stubs).
import { hostConfigDir, DEFAULT_CONFIG_ROOT } from '../../config/host-config.mjs'
import path from 'node:path'
import { terminatePids } from '../process.mjs'
import { openCleanup, proveEntries, cleanupRefusal, addBarrierEntries, syncBarrier } from '../cleanup-barrier.mjs'
import { leaveRecovery, recoveryOccurrence, restoreConfigRecovery } from '../run-control.mjs'
import { fenceStubSet } from '../fingerprint.mjs'
import { captureIntegrity, integrityChanges, readIntegrity, writeIntegrity } from '../integrity.mjs'
import * as store from '../store.mjs'
import { fenceStubsPresent, removeFenceStubs } from '../tooling-mounts.mjs'
import { uuid, PARTIAL_CHANGES } from './basics.mjs'

export class EngineIntegrity {
  /** Open cleanup entries: escaped descendants not proved gone (cleanup-barrier.mjs). */
  cleanupHold () { return openCleanup(this.run).length > 0 }

  /** Keep a turn's unproved cleanup on the run; an in-place run also bars the shared checkout. */
  async recordCleanup (entry) {
    this.run.cleanup ??= { entries: [] }
    this.run.cleanup.entries.push(entry)
    if (this.run.workspace?.isolation === 'in-place') {
      await addBarrierEntries(path.dirname(this.issuePath), { issueId: this.run.issue.id, runId: this.runId, checkout: this.run.workspace.path }, [entry])
    }
  }

  /**
   * Hand the workspace to nobody: no next turn, retry, replacement, check or
   * delivery. Wins over a pause or anything else the same commit would start.
   */
  async blockForCleanup () {
    // A review the turn just committed may have decided a round: recorded and admitted while the run is live.
    // A check running beside that review decides the round too, so it settles first. Its own failure is
    // logged, not raised: the run blocks for its cleanup either way, and a resume drives the revision again.
    if (this.checksInFlight) await this.settleChecks().catch((error) => console.warn('[devpanel] check before cleanup block failed', { runId: this.runId, error: error.message }))
    await this.recordReviewRounds()
    this.run.status = 'blocked'
    this.run.blockedReason = 'cleanup-unproved'
    this.run.outcome = 'unresolved'
    this.run.endedAt = this.clock.iso()
    await this.persist({ type: 'cleanup-unproved', entries: openCleanup(this.run).map((e) => ({ role: e.role, tag: e.tag, reason: e.reason })) })
  }

  /**
   * Scan each open entry's tag again (proveEntries). Survivors of a turn's own
   * reaping are terminated and scanned once more; an owner-lost tag is only
   * scanned. Anything left refuses, and the run stays as it is.
   */
  async proveCleanup ({ by = 'operator' } = {}) {
    const open = openCleanup(this.run)
    const at = this.clock.iso()
    // Nothing open: the barrier must not hold this run either (a tag written
    // there ahead of a run record that a crash then lost, proved since).
    if (!open.length) return syncBarrier(path.dirname(this.issuePath), this.run, { at, by })
    let still
    try { still = await proveEntries(open, { platform: this.platform, at, terminate: terminatePids }) } catch (error) {
      if (error.code === 'SCAN_UNAVAILABLE') await this.persist({ type: 'cleanup-still-unproved', reason: 'structural' })
      throw error
    }
    const proved = open.filter((e) => e.provedAt)
    if (proved.length) await syncBarrier(path.dirname(this.issuePath), this.run, { at, by })
    if (still.length) {
      await this.persist({ type: 'cleanup-still-unproved', tags: still.map((e) => e.tag) })
      throw cleanupRefusal(still)
    }
    await this.persist({ type: 'cleanup-proved', tags: proved.map((e) => e.tag), by })
  }

  /**
   * Adapter ledgers live in run metadata, outside the deliverable tree. Inside the
   * workspace they would be fingerprinted with the candidate and delivered with it.
   */
  ledgerDir () { return path.join(store.runDir(this.issuePath, this.runId), 'adapters') }

  // The host-config directory of this engine's config root, where installed release procedures read their targets.
  hostDir () { return hostConfigDir({ root: this.configRoot ?? DEFAULT_CONFIG_ROOT }) }

  integrityDir () { return store.runDir(this.issuePath, this.runId) }

  async initialiseIntegrity () {
    if (this.run.integrity) return
    const state = await captureIntegrity(this.run.workspace, { clock: this.clock })
    await writeIntegrity(this.integrityDir(), 'initial', state)
    this.run.integrity = { status: 'clear', checkpoint: 'initial', latest: null, dispositions: [], gitDirectories: state.repository ? [...new Set([state.repository.gitDir, state.repository.commonDir])] : [] }
    await this.persist()
  }

  async quarantineIntegrity (report) {
    report.status = 'quarantined'
    this.noteConcurrentObservation(report)
    if (!report.reportRef) {
      report.reportRef = `integrity/${report.invocationId}-quarantine.json`
      await writeIntegrity(this.integrityDir(), `${report.invocationId}-quarantine`, report)
    }
    // Siblings may have reached the same conclusion during the disk write.
    // Keep the first evidence and its recovery disposition stable.
    if (this.run.integrity?.status === 'quarantined') {
      await this.appendEvent({ type: report.outcome ? 'turn-integrity' : 'integrity-blocked', ...report })
      return
    }
    this.run.integrity = { ...this.run.integrity, status: 'quarantined', latest: report }
    this.run.approvals = []
    this.run.checkResults = []
    if (this.run.closure) {
      this.run.closure.authorised = false
      this.run.closure.conditions = Object.fromEntries(Object.keys(this.run.closure.conditions).map((key) => [key, false]))
    }
    this.run.outcome = 'unresolved'
    await this.blockForRecovery(report.role, `Source integrity: ${report.reason}. Workspace retained at ${this.run.workspace.path}; inspect ${report.reportRef ?? 'the integrity records'} and record a recovery disposition before continuing.`)
    await this.appendEvent({ type: report.outcome ? 'turn-integrity' : 'integrity-blocked', ...report })
  }

  noteConcurrentObservation (report) {
    if (!Array.isArray(this.concurrentBatch) || report.attribution) return
    report.attribution = 'concurrent-observation'
    report.concurrentRoles = this.concurrentBatch
  }

  async beginIntegrity (role, pending) {
    try {
      if (!this.run.integrity) {
        // Old runs with work already attempted have no trustworthy turn baseline.
        if (this.run.steps.length || Object.values(this.run.participants).some((p) => p.pendingInvocation)) throw new Error('no pre-invocation integrity baseline exists')
        await this.initialiseIntegrity()
      }
      const before = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
      await this.recordFenceStubs(pending)
      const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: before.trackedPaths })
      const changes = integrityChanges(before, current)
      pending.integrityBefore = `${pending.invocationId}-before`
      await writeIntegrity(this.integrityDir(), pending.integrityBefore, current)
      const uncaptured = this.run.integrity.uncaptured ?? []
      if (changes.changed) {
        const last = uncaptured.at(-1)
        await this.quarantineIntegrity({
          role: last?.role ?? role, invocationId: pending.invocationId, reason: 'workspace changed between turns', changes,
          before: this.run.integrity.checkpoint, after: pending.integrityBefore, stateHash: current.hash,
          // Tool-free turns take no capture; if any ran since the checkpoint the
          // change is attributed to the latest of them — inferred, and said so.
          ...(uncaptured.length ? { attribution: 'inferred-from-uncaptured-turns', uncapturedTurns: uncaptured, nextRole: role } : {})
        })
        return false
      }
      if (uncaptured.length) this.run.integrity.uncaptured = []
      return this.run.integrity.status !== 'quarantined'
    } catch (error) {
      await this.quarantineIntegrity({ role, invocationId: pending.invocationId, reason: `cannot establish source integrity: ${error.message}` })
      return false
    }
  }

  /**
   * What this turn received. Seats of one round overlap: a path a seat already in
   * flight did not find may be that seat's own stub, so it is not this turn's to
   * keep, and the last of them to end still removes it. Read after the disk: a
   * stub seen there came from a turn whose record is already up.
   */
  async recordFenceStubs (pending) {
    const ws = this.run.workspace
    if (!ws?.fenceStubs) return
    const found = await fenceStubsPresent(ws.path, ws.fenceStubs)
    const inFlight = Object.values(this.run.participants).map((p) => p.pendingInvocation?.fenceStubsPresent).filter(Boolean)
    pending.fenceStubsPresent = found.filter((rel) => inFlight.every((theirs) => theirs.includes(rel)))
  }

  /**
   * Take away what the fence left when a turn ends, however it ended; after a
   * lost owner, recovery ends the turn and so gets here too. Seats of one round
   * run side by side, and unlinking a mount target detaches it from a command
   * still running under it, so the last of them to end does this.
   */
  async sweepFenceStubs (pending) {
    const ws = this.run.workspace
    if (!ws?.fenceStubs || !pending.fenceStubsPresent) return []
    this.endedTurns ??= new Set()
    this.endedTurns.add(pending.invocationId)
    const running = Object.values(this.run.participants).some(({ pendingInvocation: other }) => other && other.integrity !== 'not-applicable' && !this.endedTurns.has(other.invocationId))
    if (running) pending.fenceSweepDeferred = true
    return running ? [] : removeFenceStubs(ws.path, ws.fenceStubs, pending.fenceStubsPresent)
  }

  /**
   * What the sweep took and what the projection still leaves out, standing after
   * it (kept because the turn found it there, a failed removal, a sweep left to a
   * seat still running: `fenceSweepDeferred`), as report fields, and added to the
   * run's account across turns (`integrity.fenceStubs`).
   */
  async accountFenceStubs (role, pending, fenceStubsRemoved) {
    const ws = this.run.workspace
    const fenceStubsLeft = ws?.fenceStubs ? [...await fenceStubSet(ws.path, ws.fenceStubs, this.baseline)] : []
    if (!fenceStubsRemoved.length && !fenceStubsLeft.length) return {}
    const fields = {
      ...(fenceStubsRemoved.length ? { fenceStubsRemoved } : {}),
      ...(fenceStubsLeft.length ? { fenceStubsLeft, ...(pending.fenceSweepDeferred ? { fenceSweepDeferred: true } : {}) } : {})
    }
    if (this.run.integrity) this.run.integrity.fenceStubs = [...(this.run.integrity.fenceStubs ?? []), { role, invocationId: pending.invocationId, at: this.clock.iso(), ...fields }]
    return fields
  }

  async endIntegrity (role, pending, outcome, failure = null, { acceptPartial = null } = {}) {
    if (pending.integrity === 'not-applicable') return this.run.integrity?.status !== 'quarantined'
    const fenceStubs = await this.accountFenceStubs(role, pending, await this.sweepFenceStubs(pending))
    // A turn ending in a quarantined run still gets its report, under a name of its
    // own so it overwrites none, and is accepted by nothing: `integrity.latest` and
    // the checkpoint stay the quarantine's. Ending again with nothing new adds none.
    const quarantined = this.run.integrity?.status === 'quarantined'
    if (quarantined && !Object.keys(fenceStubs).length && (pending.quarantinedReport || this.run.integrity.latest?.invocationId === pending.invocationId)) return false
    const report = {
      role, invocationId: pending.invocationId, outcome, failure, ...fenceStubs,
      writesCode: this.snapshot.participants[role].writesCode === true && (!this.snapshot.tactic || pending.cursor?.recordsRevision === true),
      before: pending.integrityBefore ?? null, after: quarantined ? `${pending.invocationId}-quarantined-${uuid()}` : `${pending.invocationId}-after`, at: this.clock.iso()
    }
    try {
      if (!pending.integrityBefore) throw new Error('no pre-invocation integrity baseline exists')
      const before = await readIntegrity(this.integrityDir(), pending.integrityBefore)
      const after = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: before.trackedPaths })
      const previous = this.run.integrity?.latest
      if (!quarantined && previous?.invocationId === pending.invocationId && previous.status === 'clear') {
        const recorded = await readIntegrity(this.integrityDir(), previous.after)
        if (integrityChanges(recorded, after).changed) report.reason = 'workspace changed after the invocation completed'
        report.after = `${pending.invocationId}-recovery-${uuid()}`
      }
      await writeIntegrity(this.integrityDir(), report.after, after)
      report.stateHash = after.hash
      report.changes = integrityChanges(before, after)
      const { paths, head, index, changed } = report.changes
      // Authors may edit and stage source; history belongs to engine delivery.
      if (report.changes.entry) report.reason = 'the worktree\'s .git entry was replaced: its repository link is no longer the one provisioned (engine-git.mjs)'
      else if (report.changes.nested?.length) report.reason = `a repository was created inside the worktree (${report.changes.nested.slice(0, 3).join(', ')}): the host never resolves a repository the engine did not provision`
      else if (head || (!report.writesCode && (paths.length || index))) report.reason = this.concurrentBatch
        ? 'unauthorized source or Git changes detected during concurrent turns'
        : 'role made unauthorized source or Git changes'
      else if (changed && outcome !== 'completed' && acceptPartial && report.writesCode && !report.reason && !quarantined) report.partialAccepted = { reason: acceptPartial, paths: paths.map((c) => c.path), index }
      else if (changed && outcome !== 'completed') report.reason = PARTIAL_CHANGES
      if (quarantined) report.reason ??= 'the run was already quarantined when this turn ended; nothing from it is accepted'
      report.status = report.reason ? 'quarantined' : 'clear'
    } catch (error) {
      report.status = 'quarantined'
      report.reason = `cannot verify source integrity: ${error.message}`
    }
    if (report.status === 'quarantined') this.noteConcurrentObservation(report)
    report.reportRef = `integrity/${report.after}-report.json`
    await writeIntegrity(this.integrityDir(), `${report.after}-report`, report)
    // Re-read after the last await. A clean capture that started before a
    // sibling's quarantine must not advance the checkpoint or replace it.
    if (quarantined || this.run.integrity?.status === 'quarantined') {
      if (report.status !== 'quarantined') {
        report.status = 'quarantined'
        delete report.partialAccepted
        report.reason = 'the run was already quarantined when this turn ended; nothing from it is accepted'
        this.noteConcurrentObservation(report)
        await writeIntegrity(this.integrityDir(), `${report.after}-report`, report)
      }
      pending.quarantinedReport = report.reportRef
      await this.persist({ type: 'turn-integrity', ...report })
      return false
    }
    if (report.status === 'quarantined') {
      await this.quarantineIntegrity(report)
      return false
    }
    this.run.integrity = { ...this.run.integrity, checkpoint: report.after, latest: report }
    await this.persist({ type: 'turn-integrity', ...report })
    return true
  }

  /** Operator disposition, pinned to the inspected state. Never deletes partial work. */
  async resolveIntegrity ({ disposition, expectedStateHash, reason, actor }) {
    await this.assertJournal()
    const integrity = this.run.integrity
    if (integrity?.status !== 'quarantined') throw new Error('no integrity quarantine to resolve')
    if (!reason?.trim() || !actor?.trim()) throw new Error('recovery requires an actor and reason')
    if (!['accept-partial', 'restored', 'abandon'].includes(disposition)) throw new Error('unknown integrity disposition')
    const report = integrity.latest
    const before = report.before ? await readIntegrity(this.integrityDir(), report.before) : null
    const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: before?.trackedPaths })
    if (current.hash !== expectedStateHash) throw new Error('workspace changed since inspection; inspect it again')
    if (disposition === 'restored' && (!before || current.hash !== before.hash)) throw new Error('source and Git state have not been restored to the pre-turn state')
    if (disposition === 'accept-partial' && (!report.writesCode || report.outcome === 'completed' || !report.changes || !before || integrityChanges(before, current).head)) throw new Error('only a failed author’s partial source/index work may be accepted; restore unauthorized changes or abandon the run')
    const record = { disposition, expectedStateHash, reason, actor, invocationId: report.invocationId, at: this.clock.iso() }
    const checkpoint = `recovery-${uuid()}`
    await writeIntegrity(this.integrityDir(), checkpoint, current)
    // The time the run stood quarantined was a wait for this disposition, not its wall clock (as a Resume counts a
    // stop). Recorded as an interval on resumeHistory, so a check lying inside it is not taken for an unplaced stop
    // (run-metrics.mjs timeSplit). A quarantine found only at a restart is counted from when it was found: less is excused, never more.
    const quarantinedAt = Date.parse(this.run.recovery?.detectedAt ?? this.run.endedAt ?? '')
    // One instant ends this credited interval and, when configuration recovery continues, starts the next
    // one (its detectedAt): the integrity write above is counted once.
    const resumedAtMs = this.clock.now()
    if (disposition !== 'abandon' && Number.isFinite(quarantinedAt)) {
      record.suspendedMs = Math.max(0, resumedAtMs - quarantinedAt)
      this.run.resumeHistory = [...(this.run.resumeHistory ?? []), { at: record.at, actor, origin: 'integrity-disposition', previousStatus: this.run.status, previousReason: this.run.blockedReason, suspendedMs: record.suspendedMs }]
      this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + record.suspendedMs
    }
    // The occurrence a continuing configuration recovery keeps (no second alert, one waiting interval).
    const carried = recoveryOccurrence(this.run)
    const continuing = disposition !== 'abandon' && this.run.configUnresolved?.length > 0
    record.recoveryDetectedAt = carried
    this.run.integrity = { ...integrity, status: disposition === 'abandon' ? 'abandoned' : 'clear', checkpoint, dispositions: [...(integrity.dispositions ?? []), record] }
    if (continuing) this.run.recovery = { required: false, reason: null, detectedAt: null }
    else leaveRecovery(this.run, { how: `integrity-${disposition}`, by: actor, at: record.at })
    // Retry the unaccepted step with a fresh session. No response or approval
    // from the quarantined invocation is adopted as successful work.
    for (const [role, p] of Object.entries(this.run.participants)) {
      if (p.pendingInvocation) this.recordInterruptedTurn(role, p.pendingInvocation, 'quarantined')
      if (p.pendingInvocation?.sessionScope === 'read') p.readSession = null
      p.pendingInvocation = null
      p.session = null
      p.state = 'uninitialised'
    }
    this.run.status = disposition === 'abandon' ? 'failed' : 'pending'
    this.run.blockedReason = disposition === 'abandon' ? 'integrity-abandoned' : null
    if (disposition !== 'abandon') { this.run.endedAt = null; this.run.failure = null }
    // A configuration violation the adapter has not acknowledged survives the
    // disposition (run.configUnresolved): the run goes to the recovery that replays it,
    // written in the same record so no cleared recovery is ever on disk in between.
    if (continuing) restoreConfigRecovery(this.run, new Date(resumedAtMs).toISOString(), { continuesFrom: carried ?? undefined, freshClock: true })
    await this.persist({ type: 'integrity-disposition', ...record })
    return this.run
  }
}
