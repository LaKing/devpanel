// Full verification part: the control of a running cycle: its abort signal, pinned hosts, bounded waits and
// the interruption.
import { hostSettings } from '../config/host-settings.mjs'

export function controlPart (fv) {
  // Each cycle's own cancellation, interruption and pinned hosts (controlOf), bound to its record: a task of an earlier
  // cycle still settling never reads a later cycle's signal or pins (late-cycle-work). `tasks`: what its bounded awaits
  // still run, followed through the interruption's grace and named when admission opens.
  const controls = new WeakMap()

  const NEVER = new Promise(() => {})

  const controlOf = (record) => controls.get(record) ?? { abort: null, interrupted: NEVER, notify: null, tasks: new Map(), pinned: new Map() }

  const signalOf = (record) => controlOf(record).abort?.signal ?? null

  const pinOf = (record, hostRef) => controlOf(record).pinned.get(hostRef) ?? null

  // Per project, how this cycle's entry snapshot was taken (checkout, policy, where): the recheck before the chain takes it
  // again. The cycle's own (cross-cycle-checkpoint-input): a stage of an earlier cycle that sets its input after the bound
  // writes into its own cycle's map, never into the one a later cycle's recheck reads.
  const snapshotInputsOf = (record) => controls.get(record)?.snapshotInputs ?? null

  /** An await the frozen cycle races against its interruption only (no bound of its own: what it waits for is bounded elsewhere). */
  const orInterrupted = (record, promise) => Promise.race([promise, controlOf(record).interrupted])

  const maxWait = () => fv.maxWaitMs ?? (hostSettings().verificationTrigger?.maxWaitMinutes ?? 240) * 60_000

  class CycleInterrupted extends Error {}

  /** An error that is the cycle's own interruption (its bound, or a start the supervisor refused for it): the stage reads interrupted. */
  const cutByInterruption = (error) => error instanceof CycleInterrupted || error?.code === 'CYCLE_INTERRUPTED'

  const RERUN_INTERRUPTED = 'the cycle was interrupted; no further rerun drive was started'

  /**
   * A bound reached (note 001), or a Stop of the run that wraps the cycle (full-verification-run.mjs, reason `stopped`):
   * the whole cycle is interrupted; its stage runs are asked to stop and nothing starts after.
   */
  function interrupt (record, label, { reason = 'wait-bound', by = null } = {}) {
    if (record.interruption) return
    record.interruption = reason === 'wait-bound'
      ? { reason: 'wait-bound', label, at: fv.clock.iso(), boundMinutes: Math.round(maxWait() / 60_000) }
      : { reason, label, at: fv.clock.iso(), by }
    controlOf(record).abort?.abort()
    for (const e of record.projects ?? []) {
      if (e.runId && ['running', 'starting'].includes(e.state)) Promise.resolve(fv.supervisor.stop?.({ project: e.project, issueId: e.issueId, runId: e.runId })).catch(() => {})
    }
    controlOf(record).notify?.()
  }

  /** An await of the frozen cycle, bounded from its start: at the bound the cycle is interrupted and this await abandoned. */
  async function bounded (record, label, promise) {
    const c = controlOf(record)
    const task = Promise.resolve(promise)
    const id = Symbol(label)
    c.tasks.set(id, { label, since: fv.clock.iso() })
    const done = () => { c.tasks.delete(id) }
    task.then(done, done)
    const disarm = fv.clock.after(maxWait(), () => interrupt(record, label))
    try {
      return await Promise.race([task, c.interrupted])
    } finally {
      disarm?.()
    }
  }

  const wait = (ms) => new Promise((resolve) => fv.clock.after(ms, resolve))

  const changed = (record) => fv.emit?.({ type: 'verification:changed', id: record.id, state: record.state })

  return {
    controls, controlOf, signalOf, pinOf, snapshotInputsOf, orInterrupted, maxWait, CycleInterrupted, cutByInterruption, RERUN_INTERRUPTED,
    interrupt, bounded, wait, changed
  }
}
