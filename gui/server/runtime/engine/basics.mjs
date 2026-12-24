// Small values the engine's parts share: the injected crash, the harness load failure lookup, check attempt records
// and the constants of blocks and deadlines.
import crypto from 'node:crypto'
import { attemptStats } from '../check-timings.mjs'

/*
 * Why an adapter is missing from a harness map loaded by the supervisor
 * (supervisor.mjs loadHarnesses): the import error it kept under this symbol,
 * or null when the adapter simply does not exist.
 */
export const HARNESS_LOAD_FAILURES = Symbol.for('devpanel.harnessLoadFailures')

export function harnessUnavailable (harnesses, id) {
  const failure = harnesses?.[HARNESS_LOAD_FAILURES]?.[id]
  return failure ? `harness "${id}" failed to load: ${failure.message} (an adapter changed on disk after the service started needs a restart: systemctl restart devpanel)` : null
}

/** One check attempt as kept on the check that replaced or outlived it (check-log.mjs reads its logs). */
export const attemptRecord = (c) => ({ dir: c.dir, result: c.result, at: c.at, durationMs: c.durationMs, error: c.error ?? null, ...attemptStats(c),
  ...(c.driveSlot ? { driveSlot: c.driveSlot } : {}), ...(c.stageInstance ? { stageInstance: c.stageInstance } : {}), ...(c.environmental ? { environmental: c.environmental } : {}),
  failed: (c.commands ?? []).filter((x) => x.passed === false && x.required !== false).map((x) => x.id),
  commands: (c.commands ?? []).map((x) => ({ id: x.id, required: x.required, passed: x.passed, exitCode: x.exitCode, log: x.log,
    durationMs: x.durationMs ?? null, ...(x.timedOut ? { timedOut: true } : {}), ...(x.fromSmoke ? { fromSmoke: x.fromSmoke } : {}) })),
  ...(c.continuedFrom ? { continuedFrom: c.continuedFrom } : {}), ...(c.continuation ? { continuation: c.continuation } : {}) })

/** What a step keeps of which drive it was asked about, and which one its prompt quoted (plan()). */
export const recheckFields = ({ recheckDrive, reconcileNotice, checksSeen, diagnosticOf }) => ({ ...(diagnosticOf ? { diagnosticOf } : {}), ...(recheckDrive ? { recheckDrive } : {}), ...(reconcileNotice ? { reconcileNotice } : {}), ...(checksSeen ? { checksSeen } : {}) })

export const targetKeyOf = (target) => crypto.createHash('sha256').update(JSON.stringify(target)).digest('hex')

/** Blocks at the delivery stage: the reviews stand, only the hand-off failed. */
export const FINALIZABLE_BLOCKS = ['delivery-unverifiable', 'delivery-failed', 'delivery-unavailable', 'candidate-changed-during-delivery', 'source-delivery-blocked', 'source-delivery-interrupted']

export const uuid = () => crypto.randomUUID()

export class Crash extends Error {
  constructor (at) { super(`injected crash at ${at}`); this.at = at; this.injected = true }
}

// How soon an armed deadline looks again while a drive's wait holds it still.
export const DEADLINE_RECHECK_MIN_MS = 1000

/** Why endIntegrity quarantines a writer's failed turn: its own partial work, nothing unauthorized. */
export const PARTIAL_CHANGES = 'unsuccessful invocation left partial source or Git changes'

export const NL = String.fromCharCode(10)

/** Read-only snapshots of related projects taken at run start (Phase 2). */
export const relatedSnapshots = (ws) => (ws?.related ?? []).filter((r) => r.snapshot).map((r) => r.snapshot)
