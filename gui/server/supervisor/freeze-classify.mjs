// Run supervisor part: whether a run writes into what a full verification cycle snapshots (a whole run) or is
// contained (run-exclusivity.mjs), decided at provisioning and kept on the run.
import fs from 'node:fs/promises'
import { wholeFreeze, wholeFreezeQuick } from '../run-exclusivity.mjs'
import { runProcess } from '../runtime/process.mjs'

export function freezeClassifyPart (sup) {
  /** Whether the freeze holds a writing run whole (run-exclusivity.mjs wholeFreeze), from its snapshot and workspace. */
  const wholeOf = async (snapshot, workspace = null) => (await wholeFreeze({ snapshot, workspace, frozen: sup.gates.current(), fence: sup.seatFencePolicy(sup.platform), platform: sup.platform, env: process.env })).whole

  /** Whether a new writing run here could be contained: its turns fenced, no fallback to unfenced, and what the cycle snapshots readable. */
  const startsConfined = () => sup.seatFencePolicy(sup.platform)?.mode === 'fence' && !(sup.platform?.bubblewrap && process.env.DEVPANEL_FENCE_UNPROVED === 'run') && !sup.gates.current()?.unknown

  const snapshotOf = (record) => record.engine?.snapshot ?? record.reservation?.resolution?.resolved ?? record.snapshot ?? null

  const workspaceOf = (record) => record.engine?.run?.workspace ?? record.reservation?.run?.workspace ?? null

  /** Whole without any I/O (wholeFreezeQuick): asked synchronously, before any classification awaits. */
  const quickWhole = (snapshot) => Boolean(wholeFreezeQuick({ snapshot, frozen: sup.gates.current(), fence: sup.seatFencePolicy(sup.platform), platform: sup.platform, env: process.env }))

  /**
   * A record's classification for the cycle frozen now, bound to it (continuation-crosses-thaw): applied only while that
   * cycle is still the active one; a cycle that thawed or was replaced meanwhile leaves the record unclassified for the
   * next. While it is read the record's drives and writes wait at the gates (`classifying`); found whole, its waits end.
   */
  async function classifyFor (record, cycleId, snapshot = snapshotOf(record), workspace = workspaceOf(record)) {
    if (!cycleId) return null
    if (quickWhole(snapshot)) { Object.assign(record, { whole: true, classifiedFor: cycleId }); sup.gates.release(record.runId); return true }
    record.classifying = cycleId
    let whole
    try { whole = await wholeOf(snapshot, workspace) } catch { whole = true }
    if (record.classifying === cycleId) delete record.classifying
    if (sup.gates.thawed.has(cycleId) || !sup.gates.isActive(cycleId)) return null
    Object.assign(record, { whole, classifiedFor: cycleId })
    if (whole) sup.gates.release(record.runId)
    return whole
  }

  /** At registration: a classification made for another cycle (or none) is not this one's. */
  function adoptClassification (record) {
    if (record.whole !== undefined && record.classifiedFor !== (sup.freeze?.cycleId ?? null)) { delete record.whole; delete record.classifiedFor }
  }

  /**
   * The record's classification for the cycle frozen now, read until it belongs to that cycle (continuation-crosses-thaw,
   * handoff-requests-new-cycle-before-classification): one made for an earlier cycle, or none (a cycle that froze or
   * was replaced during the reading), is read again. `recheck` reads a contained decision once more against `workspace`
   * (provisional-workspace-classification); a whole one stands. Not applicable although that cycle is still the frozen
   * one: held whole, never read again in a loop. Nothing is awaited after its last look at `freeze`.
   */
  async function classifyNow (record, snapshot, workspace, { recheck = false } = {}) {
    let reread = recheck
    for (;;) {
      adoptClassification(record)
      const c = sup.freeze?.cycleId
      if (!c || !sup.frozenFor(record.project) || sup.ofCycle(record) || !sup.writes(record)) return
      if (record.whole === true || (record.whole === false && !reread)) return
      reread = false
      await classifyFor(record, c, snapshot, workspace)
      if (record.whole === undefined && sup.freeze?.cycleId === c) Object.assign(record, { whole: true, classifiedFor: c })
    }
  }

  /** Whether the cycle frozen now classified this record whole: the only freeze request a handoff makes of its own. */
  const wholeForNow = (record) => sup.frozenFor(record.project) && !sup.ofCycle(record) && sup.writes(record) && record.whole === true && record.classifiedFor === sup.freeze?.cycleId

  /**
   * Original AC7: a start may proceed during a cycle only if it needs no write before its delivery. Provisioning pins the
   * base (refs/devpanel/base/<run>), writes its objects and registers a worktree in its destination repository: the
   * host's Git store for a private-repository run (fence.repository 1) when it keeps one, else the project's own
   * repository (launch.mjs cut, privateRepositories). A start whose destination is in what the cycle snapshots is
   * refused; one that cannot be read counts as in it (snapshot-preflight-writes).
   */
  async function provisionDestination (project, projectPath, resolved) {
    const store = resolved?.fence?.repository === 1 ? await sup.gitStoreOf(project, resolved) : null
    if (store) return { destination: store, store }
    const out = await runProcess({ command: 'git', args: ['-C', projectPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'] }).catch(() => null)
    const dir = out?.code === 0 ? String(out.stdout ?? '').trim() : ''
    return { destination: dir ? await fs.realpath(dir).catch(() => null) : null, store: null }
  }

  async function provisionWritesSnapshot (project, projectPath, resolved) {
    const { destination } = await provisionDestination(project, projectPath, resolved)
    return destination ? sup.gates.touchesSnapshot([destination]) : true
  }

  /**
   * Provisioning of a run already reserved (admitted before the cycle, or resumed in preflight): a write ticket for its
   * destination, taken at the gate with nothing awaited between it and provisionRun, so the cycle drains it (busy) or it
   * waits for the cycle (snapshot-preflight-writes). The wait is on the reservation's record, excused like any cycle wait;
   * a stop meanwhile ends it. An unreadable destination is asked as the project checkout itself.
   */
  async function provisionTicket (record, projectPath) {
    const { destination, store } = await provisionDestination(record.project, projectPath, snapshotOf(record))
    const gate = sup.gates.gateFor(record)
    const run = record.reservation.run
    for (;;) {
      const answer = gate.tryWrite([destination ?? projectPath], { action: 'provisioning' })
      // Pin the destination through provisioning. A settings change during
      // the reservation write must not redirect a ticket to a frozen repo.
      if (answer.ticket) return { store, release: answer.ticket.release }
      const token = answer.wait
      const id = `provisioning:${token.cycleId}:${token.seq}`
      run.cycleWait = { kind: 'write', action: 'provisioning', cycleId: token.cycleId, repositories: token.repositories, since: token.from, id }
      await sup.writeReservation(record).catch(() => {})
      sup.emit?.({ type: 'run-cycle-wait', project: record.project, issueId: record.issueId, runId: record.runId, phase: 'start' })
      try {
        await sup.gates.waitFor(token, record.controller.signal)
      } finally {
        if (run.cycleWait?.id === id) run.cycleWait = null
        ;(run.cycleWaits ??= []).push({ kind: 'write', action: 'provisioning', cycleId: token.cycleId, repositories: token.repositories, from: token.from, to: token.ended?.to ?? new Date().toISOString(), endSeq: token.ended?.endSeq ?? null, id, outcome: token.ended ? 'thawed' : 'stopped' })
        await sup.writeReservation(record).catch(() => {})
        sup.emit?.({ type: 'run-cycle-wait', project: record.project, issueId: record.issueId, runId: record.runId, phase: 'end' })
      }
    }
  }

  /** A record the freeze waits for whole: in place, release, unreadable, reaching the snapshot; or not classified. */
  const wholeRecord = (record) => record.whole !== false

  return {
    wholeOf, startsConfined, snapshotOf, workspaceOf, quickWhole, classifyFor, adoptClassification, classifyNow, wholeForNow,
    provisionWritesSnapshot, provisionTicket, wholeRecord
  }
}
