// Run supervisor part: the full verification freeze: admission closed to writing runs of the cycle's scope, the
// writes still in admission, the thaw, and the gates a contained run waits at.
import fs from 'node:fs/promises'
import path from 'node:path'
import { LockHeld, acquire, ownerLiveness } from '../runtime/lock.mjs'
import { wholeFreezeQuick } from '../run-exclusivity.mjs'
import { createCycleGates } from '../cycle-gates.mjs'
import { sweepPendingIntegration } from '../runtime/integrate.mjs'
import * as store from '../runtime/store.mjs'
import { err } from './basics.mjs'

export function freezePart (sup) {
  /*
   * The full verification's admission freeze (server/full-verification.mjs,
   * execution-contract.md "Full verification freeze"). It holds only the projects the
   * cycle verifies (its scope: infrastructure.staging plus their module pools, fixed at
   * freeze time); a run of any other project is never asked, refused or waited for.
   * Within the scope, no writing run starts, continues or delivers except the cycle's
   * own; every live writing run is asked to pause at its next step boundary, and no seat
   * turn of it begins. A run that only reads (run-exclusivity.mjs writesCheckout: no
   * delivery, no release, not in place) is left alone and may start.
   */
  sup.freeze = null

  // The projects the cycle verifies (full-verification.mjs cycleScope), fixed when it froze; null: every project.
  let frozenProjects = null

  // Drives and checkout writes of contained runs wait at these (cycle-gates.mjs); everything else is as before.
  const gates = createCycleGates()

  const freezeRefusal = () => Object.assign(err(409, `Admission is closed to writing runs of the projects the full verification verifies (cycle ${sup.freeze?.cycleId ?? 'ending'}, since ${sup.freeze?.at ?? 'now'}): no run of those that can write the checkout starts, continues or delivers until the cycle ends.`, { code: 'FULL_VERIFICATION_FREEZE', cycleId: sup.freeze?.cycleId ?? null }), { started: false, retryable: true })

  const freezeAsk = (cycleId) => ({ cycleId, at: new Date().toISOString() })

  /** Whether a project is in the scope of the cycle that froze; a project outside it is never frozen, asked or waited for. */
  const inScope = (project) => !frozenProjects || frozenProjects.has(project)

  /** Whether admission is closed for this project's writing runs. */
  const frozenFor = (project) => Boolean(sup.freeze) && inScope(project)

  /** Only the runs of the cycle that closed admission are exempt; an earlier cycle's run is frozen like any other. */
  const ofCycle = (record) => Boolean(sup.freeze && record.cycleId && record.cycleId === sup.freeze.cycleId)

  /** Whether a record this process drives can write the checkout; one that does not say is taken to write. */
  const writes = (record) => record.writes !== false

  /*
   * Writing operations admitted but not in `active` yet (a start, a finalize or a reconcile still
   * preparing), from `starting.add` to `active.set`, keyed like `active`: the freeze lists them
   * and the cycle waits for them, so none is invisible when it takes its snapshot. A finalize that
   * reaches its delivery after the freeze began is refused there (finalize's re-check).
   */
  const pendingWrites = new Map()

  // Automatic reconciles a freeze refused: run once each when admission opens again.
  const deferredReconciles = new Map()

  /** Ask one run this process drives to stop at its next boundary for the cycle. Synchronous for an engine. */
  function freezeRecord (record) {
    // Only a record this cycle classified whole is asked: one left unclassified by a cycle change is never asked for the newer cycle.
    if (!sup.freeze || !sup.wholeForNow(record)) return null
    if (record.engine) return record.engine.requestFreeze(sup.freeze.cycleId)
    record.freezeRequested = freezeAsk(sup.freeze.cycleId)
    record.reservation.run.freezeRequested ??= record.freezeRequested
    return writeReservation(record)
  }

  /**
   * The reservation's run.json, written in order: each write serializes the reservation as it stands when its turn
   * comes, so a freeze request's write can never land after the thaw's clearing write (incomplete-cycle-bound).
   */
  function writeReservation (record) {
    const next = (record.reservationWrites ?? Promise.resolve()).catch(() => {}).then(() => store.writeRun(record.issuePath, record.runId, record.reservation.run))
    record.reservationWrites = next
    return next
  }

  /** Close admission for a cycle and ask every live writing run to pause; returns the runs and pending writing operations asked. */
  async function freezeAdmission (cycleId, { projects, hosts = [], snapshotted = null } = {}) {
    if (sup.freeze && sup.freeze.cycleId !== cycleId) throw err(409, `admission is already closed for cycle ${sup.freeze.cycleId}`)
    if (gates.thawed.has(cycleId)) return []
    if (!sup.freeze || projects !== undefined) frozenProjects = Array.isArray(projects) ? new Set(projects) : null
    sup.freeze = { ...freezeAsk(cycleId), projects: frozenProjects ? [...frozenProjects] : null }
    gates.setFreeze({ cycleId, projects: frozenProjects ? [...frozenProjects] : null, hosts, snapshotted })
    // Each live writing run of the scope: classified now (whole or contained), and only a whole one is asked to stop.
    const records = [...sup.active.values()].filter((record) => !ofCycle(record) && writes(record) && inScope(record.project))
    const asked = []
    const persisted = []
    const ask = (record) => {
      persisted.push(Promise.resolve(freezeRecord(record)).catch((error) => console.warn(`[devpanel] the freeze request of ${record.project}/${record.issueId} run ${record.runId} was not persisted: ${error.message}`)))
      asked.push({ project: record.project, issueId: record.issueId, runId: record.runId })
    }
    // Whole without any reading (in place, release, unreadable, unconfined): asked to stop now, synchronously, before any
    // classification awaits, as before this freeze waited for anything (whole-freeze-installation). The others wait at
    // the gates while they are read (`classifying`), none passing as if whole.
    const reading = []
    for (const record of records) {
      if (sup.quickWhole(sup.snapshotOf(record))) { Object.assign(record, { whole: true, classifiedFor: cycleId }); ask(record) } else { delete record.whole; record.classifying = cycleId; reading.push(record) }
    }
    for (const record of reading) {
      // Applied only while this cycle is the active one (classifyFor); a thaw meanwhile leaves the record alone.
      const whole = await sup.classifyFor(record, cycleId)
      if (whole && !gates.thawed.has(cycleId)) ask(record)
    }
    // A freeze the cycle's bound interrupted meanwhile announces nothing; what it asked is taken back by the thaw.
    if (gates.thawed.has(cycleId)) { await Promise.all(persisted); return [] }
    for (const p of pendingWrites.values()) if (inScope(p.project)) asked.push({ project: p.project, issueId: p.issueId, runId: p.runId, phase: p.phase, pending: true })
    await Promise.all(persisted)
    if (!gates.thawed.has(cycleId)) sup.emit?.({ type: 'admission-frozen', cycleId })
    return asked
  }

  function thawAdmission (cycleId = null) {
    if (sup.freeze && cycleId && sup.freeze.cycleId !== cycleId) return false
    const ended = cycleId ?? sup.freeze?.cycleId ?? null
    // The cycle's waits end, in the order they began; nothing of it is applied any more (cycle-gates.mjs).
    if (ended) gates.thaw(ended)
    sup.freeze = null
    frozenProjects = null
    if (ended) for (const record of sup.active.values()) clearFreezeRequest(record, ended)
    sup.emit?.({ type: 'admission-thawed', cycleId })
    // What the freeze put off, once each.
    const deferred = [...deferredReconciles.values()]
    deferredReconciles.clear()
    for (const d of deferred) sup.autoReconcile(d.project, d.issueId, d.runId, d.at)
    // Held automatic integration recoveries: their wait ends with the thaw's stamps and the recovery runs again.
    const integrations = [...deferredIntegrations.values()]
    deferredIntegrations.clear()
    for (const d of integrations) resumeIntegration(d)
    return true
  }

  /**
   * After the thaw, one held integration recovery (integration-recovery): its wait's end is written under the issue's run
   * lock, after the wait's start has landed (the sweep that held it wrote the start under that lock and released it only
   * after), so the open wait can never be written after its end; then the recovery runs again. A lock held by another
   * owner (the sweep that held it, still unwinding, or a live run) is waited for and asked again, never given up after one try.
   */
  const lockRetries = 12

  const lockDelay = (i) => new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** i, 30_000)).unref?.())

  function resumeIntegration (d) {
    ;(async () => {
      await d.recorded
      for (let i = 0; ; i++) {
        let lock
        try {
          lock = await acquire(path.join(d.issuePath, '.run.lock'), { purpose: 'integration-recovery-wait', runId: d.runId, mkdir: false, platform: sup.platform })
        } catch (error) {
          if (!(error instanceof LockHeld) || i + 1 >= lockRetries) throw error
          await lockDelay(i)
          continue
        }
        try {
          await noteOperatorWait({ project: d.project, issueId: d.issueId, runId: d.runId, action: 'integration-recovery', repositories: d.repositories, token: d.token, phase: 'end' })
        } finally {
          await lock.release().catch(() => {})
        }
        break
      }
      let swept
      for (let i = 0; ; i++) {
        swept = await sweepPendingIntegration({ issuePath: d.issuePath, runId: d.runId, platform: sup.platform, hooks: { cycleGate: sweepGate(d.project, d.issueId, d.runId, d.issuePath) } })
        // Held by another owner of the lock: asked again. Held by a newer cycle: that cycle's thaw runs it (sweepGate).
        if (!(swept?.held && swept.settled?.refused?.code === 'RUN_LOCKED') || i + 1 >= lockRetries) break
        await lockDelay(i)
      }
      sup.noteIntegrationSweep(swept, d.project, { id: d.issueId, path: d.issuePath }, d.runId)
    })().catch((error) => console.warn(`[devpanel] the held integration recovery of ${d.project}/${d.issueId} run ${d.runId} could not run after the thaw: ${error.message}`))
  }

  /**
   * The writing runs this process drives, and the writing operations still being admitted: until none is
   * left, a seat turn or a delivery may write the checkout. Read-only runs are not waited for.
   */
  const busy = () => [
    // Runs the cycle waits for whole (a contained run in seat turns is never listed: its turns write only its worktree).
    ...[...sup.active.values()].filter((r) => !ofCycle(r) && writes(r) && inScope(r.project) && sup.wholeRecord(r)).map((r) => ({ project: r.project, issueId: r.issueId, runId: r.runId, phase: r.phase, kind: 'run' })),
    ...[...pendingWrites.values()].filter((p) => inScope(p.project)).map((p) => ({ project: p.project, issueId: p.issueId, runId: p.runId, phase: p.phase, pending: true, kind: 'admission', since: p.since })),
    // A write into a repository the cycle snapshots, under way; a drive in flight on a staging host it drives on, of any run.
    ...gates.pending().filter((t) => (t.kind === 'write' && inScope(t.project) && gates.touchesSnapshot(t.repositories)) || (t.kind === 'drive' && gates.isCycleHost(t.host)))
      .map((t) => ({ project: t.project, issueId: t.issueId, runId: t.runId, phase: t.kind, kind: t.kind, since: t.since, ...(t.host ? { host: t.host } : {}), ...(t.action ? { action: t.action } : {}) }))
  ]

  /**
   * What a freeze of these projects would ask now, read-only (the Full verification preview): the live writing runs of
   * the scope whole without any reading (in place, release, unreadable, unconfined) would pause; the others are
   * classified at the freeze (paused only if they reach what the cycle snapshots); pending writing starts are waited for.
   */
  function freezeCandidates (projects) {
    const scope = new Set(projects ?? [])
    const named = (r) => ({ project: r.project, issueId: r.issueId, runId: r.runId })
    const wouldPause = []
    const mayContinue = []
    for (const record of sup.active.values()) {
      if (!writes(record) || !scope.has(record.project) || ofCycle(record)) continue
      const quick = wholeFreezeQuick({ snapshot: sup.snapshotOf(record), frozen: null, fence: sup.seatFencePolicy(sup.platform), platform: sup.platform, env: process.env })
      if (quick) wouldPause.push({ ...named(record), reason: quick.reason })
      else mayContinue.push({ ...named(record), reason: 'decided at the freeze: paused only if it reaches what the cycle snapshots' })
    }
    const pending = [...pendingWrites.values()].filter((p) => scope.has(p.project)).map((p) => ({ project: p.project, issueId: p.issueId, runId: p.runId, phase: p.phase }))
    return { wouldPause, mayContinue, pending }
  }

  /**
   * Committing project actions of the scope still holding their action lock (project-actions.mjs records the
   * effect in the lock itself, so one is visible from the moment it holds it, from the panel or the CLI).
   */
  async function busyActions () {
    if (!sup.freeze || !sup.issues.ISSUES_DIR) return []
    const projects = frozenProjects ? [...frozenProjects] : (await sup.issues.listProjects().catch(() => [])).map((p) => p.id ?? p)
    const found = []
    for (const project of projects) {
      const file = path.join(sup.issues.ISSUES_DIR, project, '.actions', '.lock')
      const held = await fs.readFile(file, 'utf8').then(JSON.parse, () => null)
      if (!held || held.purpose !== 'project-action') continue
      if (held.effect !== undefined && held.effect !== 'commit-checkout') continue
      if (await ownerLiveness(held.owner, { platform: sup.platform }).catch(() => 'unknown') === 'dead') continue
      found.push({ project, kind: 'project-action', action: held.action ?? null, since: held.acquiredAt ?? null })
    }
    return found
  }

  /** At a thaw: the ended cycle's freeze request leaves every place it sits (a live engine, a reservation in preflight). */
  function clearFreezeRequest (record, cycleId) {
    if (record.engine) {
      Promise.resolve(record.engine.clearFreeze?.(cycleId)).catch((error) => console.warn(`[devpanel] the freeze request of run ${record.runId} could not be cleared: ${error.message}`))
      if (record.freezeRequested?.cycleId === cycleId) delete record.freezeRequested
      return
    }
    let changed = false
    if (record.freezeRequested?.cycleId === cycleId) { delete record.freezeRequested; changed = true }
    if (record.reservation?.run?.freezeRequested?.cycleId === cycleId) { delete record.reservation.run.freezeRequested; changed = true }
    if (changed && record.reservation) writeReservation(record).catch((error) => console.warn(`[devpanel] the freeze request of run ${record.runId} could not be cleared: ${error.message}`))
  }

  /**
   * The write gate of an operator's operation on a run's candidate (integrate, integration recovery, apply-artifact):
   * `(repositories) => ticket`, waiting for a full verification that snapshots one of them; `onWait(token)` hears a wait begin.
   */
  function writeGateFor ({ project, issueId, runId, action }, onWait = null) {
    const gate = gates.gateFor({ project, issueId, runId, writes: true, whole: false })
    // `held`: a ticket of the same operation already admitted (a nested write passes on it when the cycle drains it).
    return async (repositories, { held = null } = {}) => {
      for (;;) {
        const answer = gate.tryWrite(repositories, { action, held })
        if (answer.ticket) return answer.ticket
        const token = answer.wait
        onWait?.(token)
        // On the run record and in its explanation while it lasts, and among its excused waits once it ends (original AC3).
        await noteOperatorWait({ project, issueId, runId, action, repositories, token, phase: 'start' })
        try {
          await gates.waitFor(token)
        } finally {
          await noteOperatorWait({ project, issueId, runId, action, repositories, token, phase: 'end' })
        }
      }
    }
  }

  /**
   * The automatic integration sweep's gate: it never waits. A publication whose checkouts a cycle snapshots is left for a
   * later sweep (FULL_VERIFICATION_WAIT, held like a locked run), so the sweep loop goes on and nothing is written.
   */
  // Held automatic integration recoveries, re-run by the thaw (as deferred reconciles are), each wait on its run record.
  const deferredIntegrations = new Map()

  function sweepGate (project, issueId, runId, issuePath) {
    const gate = gates.gateFor({ project, issueId, runId, writes: true, whole: false })
    return async (repositories) => {
      const answer = gate.tryWrite(repositories, { action: 'integration-sweep' })
      if (answer.ticket) return answer.ticket
      const key = `${project}/${issueId}/${runId}`
      if (!deferredIntegrations.has(key)) {
        // Written under the sweep's run lock, which is released only after it lands; the thaw awaits it before the end.
        const entry = { project, issueId, runId, issuePath, repositories, token: answer.wait }
        entry.recorded = noteOperatorWait({ project, issueId, runId, action: 'integration-recovery', repositories, token: answer.wait, phase: 'start' })
        deferredIntegrations.set(key, entry)
        await entry.recorded
      }
      throw Object.assign(new Error('a full verification snapshots this checkout: the publication is settled after it ends'), { code: 'FULL_VERIFICATION_WAIT' })
    }
  }

  /** Whether an open wait is the one `id` opened (one recorded before ids were kept: by its cycle). */
  const ownsWait = (open, id, cycleId) => Boolean(open) && (open.id ? open.id === id : open.cycleId === cycleId)

  /** An operator operation's cycle wait, recorded through the run's live engine when it has one, else on its stored record. */
  async function noteOperatorWait ({ project, issueId, runId, action, repositories, token, phase }) {
    const stamps = { from: token.from, to: token.ended?.to ?? null, cycleId: token.cycleId, endSeq: token.ended?.endSeq ?? null }
    const live = [...sup.active.values()].find((r) => r.runId === runId && r.engine?.noteCycleWait)
    try {
      const id = `operator:${token.cycleId}:${token.seq}`
      if (live) return await live.engine.noteCycleWait({ phase, id, action, repositories, ...stamps })
      const holder = await sup.holderOf(project, issueId)
      const run = await store.readRun(holder.path, runId)
      if (phase === 'start') run.cycleWait = { kind: 'write', action, cycleId: token.cycleId, repositories, since: token.from, id }
      else {
        // Only the wait this token opened is closed: a newer cycle's open wait, written meanwhile, stays (integration-recovery).
        if (ownsWait(run.cycleWait, id, token.cycleId)) run.cycleWait = null
        if (!(run.cycleWaits ?? []).some((w) => w.id === id)) (run.cycleWaits ??= []).push({ kind: 'write', action, repositories, ...stamps, id, to: stamps.to ?? new Date().toISOString(), outcome: token.ended ? 'thawed' : 'stopped' })
      }
      await store.writeRun(holder.path, runId, run)
      sup.emit?.({ type: 'run-cycle-wait', project, issueId, runId, phase })
    } catch (error) {
      console.warn(`[devpanel] the full verification wait of run ${runId} (${action}) could not be recorded: ${error.message}`)
    }
  }

  /** Whether the freeze holds a stored run whole, read from its snapshot and record (an unreadable one is). */
  async function wholeStoredRun (project, issueId, runId) {
    const holder = await sup.holderOf(project, issueId).catch(() => null)
    const snapshot = holder ? await store.readSnapshot(holder.path, runId).catch(() => null) : null
    const stored = holder ? await store.readRun(holder.path, runId).catch(() => null) : null
    return sup.wholeOf(snapshot, stored?.workspace ?? null)
  }

  /** A request whose cycle is no longer the active freeze is never applied (after a thaw, or read back after a restart). */
  const activeRequest = (request) => Boolean(request && gates.isActive(request.cycleId))

  /** Before a contained run's drive waits, everything it holds on staging goes (AC6): the idle runs of the scope, at the freeze. */
  async function releaseIdle () {
    const failed = []
    // Only what stands on the hosts the cycle drives on: an instance on another host may be in use by a permitted drive.
    const hosts = (gates.current()?.hosts ?? []).map((h) => h.host).filter(Boolean)
    if (!hosts.length) return failed
    for (const record of [...sup.active.values()]) {
      if (!sup.freeze || !record.engine || sup.wholeRecord(record) || !inScope(record.project)) continue
      // Read again for each run, right before its cleanup: a drive admitted before the freeze (a ticket on a cycle host) keeps what it drives.
      if (gates.pending().some((t) => t.kind === 'drive' && t.runId === record.runId && hosts.includes(t.host))) continue
      const ok = await Promise.resolve(record.engine.releaseHeld?.('full-verification', { hosts })).catch(() => false)
      if (ok === false) failed.push({ project: record.project, issueId: record.issueId, runId: record.runId, pendingRemovals: record.engine.run?.pendingRemovals ?? [] })
    }
    return failed
  }

  return {
    gates, freezeRefusal, frozenFor, ofCycle, writes, pendingWrites, deferredReconciles, freezeRecord, writeReservation, freezeAdmission,
    thawAdmission, busy, freezeCandidates, busyActions, writeGateFor, sweepGate, wholeStoredRun, activeRequest, releaseIdle
  }
}
