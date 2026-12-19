// Engine part: waits a run records while a drive slot, a full verification cycle or a held removal keeps it
// still (cycle-gates.mjs, drive-slots.mjs).
import { discardInstance } from '../checks.mjs'
import { destroyRunInstances } from '../stage-instances.mjs'
import { uuid } from './basics.mjs'

export class EngineCycleWaits {
  /** A drive's wait for a slot on its staging host begins or ends (drive-slots.mjs). */
  async noteDriveWait ({ phase, id, host, reason, from, to, dir, cycleId = null, endSeq = null, holders = null }) {
    const cycle = reason === 'full-verification'
    if (phase === 'start') {
      this.openDriveWaits.set(id, { from: Date.parse(from) })
      // A wait for the full verification is on the record and in the explanation while it lasts (cycle-gates.mjs).
      if (cycle) this.run.cycleWait = { kind: 'drive', cycleId, host, since: from }
      // Another run tests the same module content: which, and in what kind of drive, is on the page while it lasts (stored-results.mjs).
      if (holders) this.run.contentWait = { since: from, holders }
      await this.persist({ type: cycle ? 'cycle-wait' : 'checks-waiting', host, reason, dir, ...(holders ? { holders } : {}), ...(cycle ? { kind: 'drive', cycleId } : {}) })
      return
    }
    this.openDriveWaits.delete(id)
    if (reason === 'module-content') delete this.run.contentWait
    ;(this.run.driveSlotWaits ??= []).push({ host, from, to, dir, ...(reason ? { reason } : {}), ...(cycleId ? { cycleId } : {}) })
    if (cycle) {
      this.run.cycleWait = null
      ;(this.run.cycleWaits ??= []).push({ kind: 'drive', cycleId, host, from, to, endSeq, outcome: this.controller.signal.aborted ? 'stopped' : 'thawed' })
    }
    await this.persist({ type: cycle ? 'cycle-wait-ended' : 'checks-wait-ended', host, dir, ...(cycle ? { kind: 'drive', cycleId, endSeq } : {}) })
  }

  /**
   * A wait for the full verification before a write into a repository the cycle snapshots
   * (cycle-gates.mjs): open while it lasts, excused from the wall clock live (openDriveWaits) and once
   * closed (run.cycleWaits, read by run-metrics checkIntervals), stamped by the gate.
   */
  async noteCycleWait ({ phase, id, action = null, repositories = [], from, to = null, cycleId = null, endSeq = null }) {
    if (phase === 'start') {
      this.openDriveWaits.set(id, { from: Date.parse(from) })
      this.run.cycleWait = { kind: 'write', action, cycleId, repositories, since: from, id }
      await this.persist({ type: 'cycle-wait', kind: 'write', action, cycleId })
      return
    }
    this.openDriveWaits.delete(id)
    // Only the wait this id opened is closed; another one opened meanwhile (a newer cycle's) stays open.
    const open = this.run.cycleWait
    if (open && (open.id ? open.id === id : open.kind === 'write' && open.cycleId === cycleId)) this.run.cycleWait = null
    ;(this.run.cycleWaits ??= []).push({ kind: 'write', action, cycleId, repositories, from, to, endSeq, id, outcome: this.controller.signal.aborted ? 'stopped' : 'thawed' })
    await this.persist({ type: 'cycle-wait-ended', kind: 'write', action, cycleId, endSeq })
  }

  /**
   * The write gate handed to delivery providers and writers (`hooks.cycleGate`): before a write into
   * `repositories`, a ticket (go on; release it after the write) or a wait for the refusing cycle,
   * then a ticket. Without a gate, nothing waits.
   */
  async cycleWrite (repositories, { action = null, beforeWait = null, noWait = false } = {}) {
    const gate = this.cycleGate
    if (!gate) return { release () {} }
    let asked = false
    for (;;) {
      // An operation that already holds a write ticket (a reconcile's delivery) passes: the cycle waits for it.
      const answer = gate.tryWrite(repositories, { action, held: this.heldWriteTicket ?? null })
      if (answer.ticket) return answer.ticket
      const token = answer.wait
      // A write that must not wait at all (a check's cleanup, which would otherwise wait holding what its drive left on
      // staging): refused at once, nothing written, the caller leaves the write for later.
      if (noWait) {
        gate.cancel?.(token)
        throw Object.assign(new Error('a full verification snapshots this repository; the write was left for later'), { code: 'CYCLE_WRITE_DEFERRED', cycleId: token.cycleId })
      }
      // What must not stand while this waits (a drive's claimed smoke instance, AC6), removed first; still standing, no wait.
      if (beforeWait && !asked) {
        asked = true
        if (!(await beforeWait(token))) {
          throw Object.assign(new Error('what this run holds on staging could not be removed before waiting for the full verification, so it did not wait'), { code: 'HELD_INSTANCE_NOT_REMOVED' })
        }
      }
      const id = uuid()
      this.onCycleWait?.(token)
      await this.noteCycleWait({ phase: 'start', id, action, repositories, from: token.from, cycleId: token.cycleId })
      try {
        await gate.waitFor(token, this.controller.signal)
      } finally {
        await this.noteCycleWait({ phase: 'end', id, action, repositories, from: token.from, to: token.ended?.to ?? this.clock.iso(), cycleId: token.cycleId, endSeq: token.ended?.endSeq ?? null })
      }
    }
  }

  /** The gate a drive asks: a drive inside an operation that already holds a write ticket passes (deadlock rule). */
  gateForDrives () {
    const gate = this.cycleGate
    if (!gate) return null
    return { ...gate, tryDrive: (host, options = {}) => gate.tryDrive(host, { ...options, held: options.held ?? this.heldWriteTicket ?? null }) }
  }

  /** The repositories a write into the source touches: its common dir, a private run's source (or Git store), link owners. */
  sourceRepositories () {
    const ws = this.run.workspace ?? {}
    return [...new Set([ws.source?.repository, ws.repository?.kind === 'private' ? ws.repository.source : null,
      ...(ws.symlinks?.owners ?? []).map((o) => o.owner?.repository)].filter(Boolean))]
  }

  /** hooks.cycleGate for a writer: `await gate(repositories)` returns a ticket to release after the write. */
  writeGate (action) {
    return this.cycleGate ? (repositories, { beforeWait = null, noWait = false } = {}) => this.cycleWrite(repositories, { action, beforeWait, noWait }) : null
  }

  /**
   * Everything this run holds on staging, removed and confirmed before a drive waits for the full
   * verification (AC6): the kept smoke instance, its stage instances, and every removal an earlier
   * attempt left pending (`run.pendingRemovals`). False when any is still standing.
   */
  async releaseHeld (reason, { hosts = null } = {}) {
    // Only what stands on the named hosts (a cycle's hosts, or the host a drive waits for): a drive this run has on
    // another host keeps its instance (excess-idle-cleanup). A record that names no host is taken to be on one.
    const on = (host) => !hosts || !host || hosts.includes(host)
    if (this.run.keptInstance && on(this.run.keptInstance.host)) await this.discardKeptInstance(reason)
    for (const entry of [...(this.run.pendingRemovals ?? [])].filter((e) => e.kind === 'kept-smoke' && on(e.instance?.host))) {
      const outcome = await discardInstance({ target: this.run.checkRefresh?.target ?? this.snapshot.checks?.target, instance: entry.instance })
      await this.settleRemoval(entry, outcome)
    }
    const destroyed = await destroyRunInstances(this.runId, { reason, clock: this.clock, hosts }).catch((error) => [{ passed: false, error: error.message }])
    let ok = true
    for (const d of destroyed) {
      const entry = (this.run.stageInstances ?? []).findLast((i) => i.name === d.name && !i.destroyed?.passed)
      if (entry) entry.destroyed = { reason: d.reason, at: d.at, durationMs: d.durationMs, passed: d.passed, ...(d.error ? { error: d.error } : {}) }
      this.run.pendingRemovals = (this.run.pendingRemovals ?? []).filter((e) => !(e.kind === 'stage-instance' && e.name === d.name))
      if (!d.passed) {
        ok = false
        ;(this.run.pendingRemovals ??= []).push({ kind: 'stage-instance', name: d.name ?? null, host: d.host ?? null, since: this.clock.iso(), lastError: d.error ?? null })
      }
    }
    if (destroyed.length) await this.persist({ type: 'held-released', reason, passed: ok })
    return ok && !(this.run.pendingRemovals ?? []).some((e) => on(e.host ?? e.instance?.host))
  }

  /**
   * The hosts a full verification wait must leave free: a drive's own host, or, for a write (the check reconstruction's,
   * which names no host), every host the cycle drives on; an instance on another host stays (excess-idle-cleanup).
   */
  cycleWaitHosts (token) {
    if (token?.host) return [token.host]
    return this.cycleGate?.hosts?.() ?? null
  }

  /** A removal a drive could not confirm (checks.mjs onRemovalPending): on the record until a later attempt confirms it. */
  async keepPendingRemoval (entry) {
    ;(this.run.pendingRemovals ??= []).push({ ...entry, since: this.clock.iso() })
    await this.persist({ type: 'removal-pending', kind: entry.kind, reason: entry.reason ?? null })
  }

  async settleRemoval (entry, outcome) {
    if (outcome?.passed) this.run.pendingRemovals = (this.run.pendingRemovals ?? []).filter((e) => e !== entry)
    else entry.lastError = outcome?.error ?? outcome?.stderr ?? 'not removed'
    await this.persist({ type: 'removal-retried', kind: entry.kind, passed: Boolean(outcome?.passed) })
  }
}
