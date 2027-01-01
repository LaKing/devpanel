// Module locks part: a lock, reservation or holder's record that is there and cannot be read (execution-contract.md
// "Module locks", Unreadable records): how it is reported, whose it was, and the refusals that name it.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'

import { readRecord } from '../persistence.mjs'

export const MODULE_LOCK_UNREADABLE = 'MODULE_LOCK_UNREADABLE'

export const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)

/** A record of the pool, `{ record, unreadable }`: one that parses but is not `valid` is unreadable too, never absent. */
export async function readLockRecord (file, valid = () => true) {
  const { record, unreadable } = await readRecord(file)
  if (unreadable) return { record, unreadable: { ...unreadable, code: MODULE_LOCK_UNREADABLE } }
  if (record && !valid(record)) return { record: null, unreadable: { file, error: 'it lacks fields every such record has', code: MODULE_LOCK_UNREADABLE } }
  return { record, unreadable }
}

/**
 * A lock whose file cannot be read, as the pool lists it. The file's name says which module it locks (`key`), so it
 * stands for that module alone; the run comes from the holder note written beside it when it was taken. `named` says
 * how far that goes: `note`, `old-note` (older than the lock, so perhaps an earlier holder's) or null.
 */
export async function unreadableLock ({ file, noteFile, key, module = null, unreadable }) {
  const mtime = (f) => fs.stat(f).then((s) => s.mtimeMs, () => null)
  const [{ record: note }, lockAt, noteAt] = [await readRecord(noteFile), await mtime(file), await mtime(noteFile)]
  const named = !note?.runId ? null : lockAt !== null && noteAt !== null && noteAt < lockAt ? 'old-note' : 'note'
  return {
    module: module ?? (note?.module && sha(note.module) === key ? note.module : null), key,
    project: note?.project ?? null, issueId: note?.issueId ?? null, runId: note?.runId ?? null,
    since: null, state: 'unreadable', named, lockedAt: lockAt, unreadable
  }
}

/** What a run record says of a module: `held` (it had the lock), `possible` (it wanted or owed it) or `earlier`. */
function evidenceOf (run, isIt, lockedAt) {
  const locks = run.moduleLocks ?? {}
  const has = (modules) => (modules ?? []).some(isIt)
  const { released } = locks
  if (has((locks.held ?? []).map((h) => h.module))) return ['held', 'held']
  // An end releases what the run held, after the lock was written. A pause's or a refused recovery's `released` also
  // lists what it did not hold.
  if (has(released?.modules) && !released.reason && lockedAt !== null && Date.parse(released.at) >= Math.floor(lockedAt)) return ['held', 'released since']
  if (has(released?.modules) && released.reason) return ['possible', released.reason]
  if (has(locks.owed)) return ['possible', 'owed']
  if ((run.revisions ?? []).some((r) => has(r.moduleLocks?.pending))) return ['possible', 'pending']
  if (has(released?.modules) || has(locks.takenAtStart) || (run.revisions ?? []).some((r) => has(r.moduleLocks?.added))) return ['earlier', 'earlier holder']
  return null
}

/**
 * The runs an unreadable lock without a current holder note may be of, read off the run records (`[{project, issueId,
 * run}]`): `candidates`, sure ones first. No record is left out for its dates: a start takes its locks before its run
 * record exists. One sure run, or a single possible one, is named as the holder, `basis` saying which; the module stays locked either way.
 */
export function identifyHolder (lock, records) {
  const isIt = (m) => typeof m === 'string' && (lock.module ? m === lock.module : sha(m) === lock.key)
  const found = records.flatMap(({ project, issueId, run }) => {
    const evidence = evidenceOf(run, isIt, lock.lockedAt)
    return evidence ? [{ runId: run.runId, project, issueId, basis: evidence[0], evidence: evidence[1], startedAt: run.startedAt ?? null }] : []
  }).sort((a, b) => (a.startedAt ?? '') < (b.startedAt ?? '') ? 1 : -1)
  // The run an old note names is a possible holder even when its record says it is past; a record that proves more wins.
  const noted = lock.runId ? [{ runId: lock.runId, project: lock.project, issueId: lock.issueId, basis: 'possible', evidence: 'old holder note' }] : []
  const of = (basis) => found.filter((c) => c.basis === basis && (basis === 'held' || c.runId !== lock.runId))
  const held = of('held')
  const possible = [...noted.filter((n) => !held.some((c) => c.runId === n.runId)), ...of('possible')]
  const holder = held.length === 1 ? held[0] : !held.length && possible.length === 1 ? possible[0] : null
  return { ...lock, runId: holder?.runId ?? null, project: holder?.project ?? null, issueId: holder?.issueId ?? null, basis: holder?.basis ?? null, candidates: [...held, ...possible, ...of('earlier')] }
}

// A message names this many runs of a kind and counts the rest; `candidates` has them all.
const NAMED_RUNS = 3
const runText = (r) => `run ${r.runId}${r.project ? ` of ${r.project}/${r.issueId}` : ''}`
const runsText = (runs) => runs.slice(0, NAMED_RUNS).map(runText).join(', ') + (runs.length > NAMED_RUNS ? ` and ${runs.length - NAMED_RUNS} more` : '')

function holderText (c) {
  if (!c.candidates?.length) return c.runId ? `${c.named === 'old-note' ? 'possibly ' : ''}${runText(c)}` : 'a run not identified'
  const of = (basis) => c.candidates.filter((x) => x.basis === basis)
  const [held, possible, earlier] = [of('held'), of('possible'), of('earlier')]
  if (!held.length && !possible.length) return `a run not identified (earlier holders: ${runsText(earlier)})`
  return [held.length ? runsText(held) : null, possible.length ? `possibly ${runsText(possible)}` : null].filter(Boolean).join(', or ')
}

/** One conflict in words, for the readings (readiness, preview): who has the module, or which record cannot be read. */
export function conflictText (c) {
  if (c.unreadable) {
    const what = `${c.unreadable.file} cannot be read (${c.unreadable.error})`
    if (c.reserved) return `${c.module} is reserved by ${runText(c)}, whose record ${what}`
    if (c.state === 'unreadable') return `${c.module ?? 'a module'} counts as locked by ${holderText(c)}: its lock file ${what}`
    return `${c.module} is locked by ${runText(c)}, which is not known to have ended: its record ${what}`
  }
  if (c.reserved) return `${c.module} is reserved by run ${c.runId} of ${c.project}/${c.issueId}, ${c.state === 'interrupted' ? 'interrupted by a service shutdown' : `waiting since ${c.since}`}${c.behind?.length ? ` behind run ${c.behind.join(', ')}` : ''}`
  return `${c.module} is locked by run ${c.runId} of ${c.project}/${c.issueId}`
}

/** What clears an unreadable record. The panel never does: the file may be all that says a module is in use. */
export const UNREADABLE_NEEDS = 'an operator restores the unreadable file, or removes it once sure that no run works on the module'

/** In words, who holds (or, recorded decision waiting for it, reserves) what a start wanted. */
export const lockedMessage = (conflicts) => conflicts.map((c) => c.unreadable ? `module ${conflictText(c)}` : c.reserved
  ? `module ${c.module} is reserved by run ${c.runId}${c.project ? ` of ${c.project}/${c.issueId}` : ''}, ${c.state === 'interrupted' ? 'whose recorded decision was interrupted by a service shutdown and is carried on at the next start' : `which has waited for it since ${c.since}${c.behind?.length ? ` (behind run ${c.behind.join(', ')})` : ''}`}${c.state === 'unknown' ? ' (its owner is unknown, so the reservation is not dropped)' : ''}`
  : `module ${c.module} is locked by run ${c.runId ?? '(unknown)'}${c.project ? ` of ${c.project}/${c.issueId}` : ''}${c.liveness === 'unknown' || c.state === 'unknown' ? ' (its owner is unknown, so it is not taken over)' : ''}`).join('; ') +
  (conflicts.some((c) => c.unreadable) ? `. This does not end by itself: ${UNREADABLE_NEEDS}` : ': this start shares a module with that run, so it waits until the run ends')

// Refused before anything started; the identical start can pass once the holder ends or the file is repaired.
const refusal = (message, detail) => Object.assign(new Error(message), { status: 409, started: false, retryable: true, ...detail })
const byOperator = { code: MODULE_LOCK_UNREADABLE, resolvableBy: 'operator' }

/** The refusal for these conflicts: MODULE_LOCKED ends with the holder, MODULE_LOCK_UNREADABLE needs an operator. */
export const lockRefusal = (conflicts) => refusal(lockedMessage(conflicts), { ...(conflicts.some((c) => c.unreadable) ? byOperator : { code: 'MODULE_LOCKED' }), holders: conflicts })

/** The names in a directory of the pool. Only a missing one is empty: one that cannot be listed says nothing about its locks. */
export const listRecords = (directory) => fs.readdir(directory).catch((error) => {
  if (error.code === 'ENOENT') return []
  throw refusal(`the module locks in ${directory} cannot be listed (${error.code ?? error.message}), so no module of the pool is known to be free; an operator has to make the directory readable`, { ...byOperator, unreadable: { file: directory, error: error.code ?? error.message, code: MODULE_LOCK_UNREADABLE } })
})
