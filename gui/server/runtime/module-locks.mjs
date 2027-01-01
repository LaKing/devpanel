import { writeExclusive, writeJson } from './persistence.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { issuesRoot } from '../project-path.mjs'
import { systemClock } from './clock.mjs'
import { acquire, LockHeld, ownerLiveness } from './lock.mjs'
import { hostPlatform } from './platform.mjs'
import { awaitsRestart } from './run-control.mjs'
import { releaseNotices } from './release-notices.mjs'
import { listRecords, readLockRecord, sha, unreadableLock } from './module-locks/unreadable.mjs'

export { conflictText, identifyHolder, lockedMessage, lockRefusal, MODULE_LOCK_UNREADABLE, UNREADABLE_NEEDS } from './module-locks/unreadable.mjs'

/*
 * Module locks (execution-contract.md "Module locks"): one lock file per module of a
 * pool (module-pool.mjs), under <issues>/.module-locks/<pool>/ (DEVPANEL_MODULE_LOCKS_DIR
 * elsewhere: the test runner). A lock carries runtime/lock.mjs owner identity, so a dead
 * owner's lock is taken over and an unknown owner's never; one whose run has ended
 * (its run.json no longer live) is stale and taken over too. A paused run holds none:
 * it gives its set up when the pause is recorded and owes it (`yieldForPause`).
 *
 * A set is taken all or nothing and never waited for while holding part of it. A run
 * that needs more while it holds some waits with a wait record beside the locks; a
 * cycle in the waits-for graph is broken by its youngest run, which gives up what it
 * holds and takes its whole set again (`yieldsIn`).
 *
 * A record that is there and cannot be read never reads as "nobody holds this". A lock's file name
 * is its module's hash, so a broken one stands for that module and no other; <pool>/holders/ says
 * beside each lock whose it is. The panel neither takes such a lock over nor removes it
 * (module-locks/unreadable.mjs).
 */

const LIVE = ['preflighting', 'pending', 'running', 'stopping', 'paused']

export const locksRoot = (dir = null) => dir ?? process.env.DEVPANEL_MODULE_LOCKS_DIR ?? path.join(issuesRoot(), '.module-locks')
export const poolDirectory = (pool, dir = null) => path.join(locksRoot(dir), sha(pool))
const lockFile = (pool, module, dir) => path.join(poolDirectory(pool, dir), `${sha(module)}.lock`)
const noteOf = (lock) => path.join(path.dirname(lock), 'holders', `${path.basename(lock, '.lock')}.json`)
const waitFile = (pool, runId, dir) => path.join(poolDirectory(pool, dir), 'waits', `${runId}.json`)
const reservationFile = (pool, runId, dir) => path.join(poolDirectory(pool, dir), 'reservations', `${runId}.json`)

const normalize = (modules) => [...new Set((modules ?? []).filter((m) => typeof m === 'string' && m.length).map((m) => m.replace(/\/+$/, '')))].sort()

/** Whether the run a lock names has ended: only a run.json read and found not live says so. One that cannot be read is named. */
async function runStanding (held) {
  if (!held?.issuePath || !held?.owner?.runId) return { ended: false }
  const { record: run, unreadable } = await readLockRecord(path.join(held.issuePath, 'runs', held.owner.runId, 'run.json'))
  // Absent: a run still being reserved; unreadable: not known to have ended.
  if (!run) return { ended: false, ...(unreadable ? { unreadable } : {}) }
  return { ended: endedFor(held, run) }
}
const runEnded = async (held) => (await runStanding(held)).ended

function endedFor (held, run) {
  if (LIVE.includes(run.status)) return false
  // A continuation re-taking an ended run's locks (supervisor.answer, before continue, refresh or an
  // integrity restore moves the status back to pending) first writes its marker on the run record, and
  // each lock carries it: a lock matching the record's marker is that continuation's, held while its
  // owner lives. The marker goes when the continuation proceeds or gives its locks back.
  if (held.continuation && run.moduleLocks?.continuation === held.continuation) return false
  return true
}

const isLock = (record) => typeof record.module === 'string'
const isReservation = (record) => Boolean(record.runId && record.issuePath && Array.isArray(record.modules))
const durable = { writeExclusive, writeJson }
// How often one module is asked for again when its lock went away while the refusal was being read.
const RELEASED_MEANWHILE_ATTEMPTS = 2

/**
 * Take every module of `modules` for the run, or none: `{ held: [{module, token}], conflicts }`.
 * A conflict names the holder (`{module, runId, project, issueId, liveness}`); what was taken
 * before it is released. Modules this run already holds are skipped. Each lock is on disk before
 * it counts, and with it the note saying whose it is, which outlives a lock file that breaks.
 */
export async function takeModules ({ pool, modules, runId, project, issueId, issuePath, startedAt = null, already = [], continuation = null, dir = null, clock = systemClock, platform = hostPlatform(), disk = durable }) {
  const mine = new Set(already.map((h) => h.module))
  const wanted = normalize(modules).filter((m) => !mine.has(m))
  const held = []
  for (const module of wanted) {
    for (let attempt = 0; ; attempt++) {
      const file = lockFile(pool, module, dir)
      try {
        const lock = await acquire(file, {
          purpose: 'module-lock', runId, clock, platform, stale: runEnded, takeOverUnreadable: false, publish: disk.writeExclusive,
          detail: { pool, module, project, issueId, issuePath, startedAt, ...(continuation ? { continuation } : {}) }
        })
        held.push({ module, token: lock.token })
        await disk.writeJson(noteOf(file), { module, token: lock.token, runId, project, issueId })
        break
      } catch (error) {
        const { record, unreadable } = error instanceof LockHeld ? await readLockRecord(file, isLock) : {}
        // The holder released between the refusal and this reading: nobody holds the module, so it is
        // asked for again. Naming that holder would make the waiter record a wait for a run that left.
        if (error instanceof LockHeld && !record && !unreadable && attempt < RELEASED_MEANWHILE_ATTEMPTS) continue
        await releaseModules({ pool, held, dir })
        if (!(error instanceof LockHeld)) throw error
        if (unreadable) return { held: [], conflicts: [{ ...await unreadableLock({ file, noteFile: noteOf(file), key: sha(module), module, unreadable }), liveness: error.liveness }] }
        const standing = await runStanding(record)
        return { held: [], conflicts: [{ module, runId: record?.owner?.runId ?? error.owner?.runId ?? null, project: record?.project ?? null, issueId: record?.issueId ?? null, liveness: error.liveness, ...(standing.unreadable ? { unreadable: standing.unreadable } : {}) }] }
      }
    }
  }
  return { held, conflicts: [] }
}

const notices = releaseNotices()
export const moduleReleaseVersion = notices.version
export function waitForModuleRelease (pool, conflicts, since, pollMs, signal, dir = null) {
  return notices.wait(conflicts.map(c => lockFile(pool, c.module, dir)), since, pollMs, signal)
}

/**
 * Remove the run's locks by their tokens: a lock taken over since is someone else's and stays, and so does one that
 * cannot be read, with its note. The note goes first, and only our own: a new holder's is never removed.
 */
export async function releaseModules ({ pool, held, dir = null }) {
  let released = 0
  for (const { module, token } of held ?? []) {
    const file = lockFile(pool, module, dir)
    if ((await readLockRecord(file)).record?.token !== token) continue
    if ((await readLockRecord(noteOf(file))).record?.token === token) await fs.rm(noteOf(file), { force: true }).catch(() => {})
    await fs.rm(file, { force: true })
    notices.released(file)
    released++
  }
  return released
}

/**
 * Every lock of a pool as it reads now, with `state` held | dead | stale | unknown | unreadable. `modules`, the pool's
 * module names, lets a lock that cannot be read name its module (its file name is the hash).
 */
export async function readPoolLocks (pool, { dir = null, platform = hostPlatform(), modules = [] } = {}) {
  const directory = poolDirectory(pool, dir)
  const names = await listRecords(directory)
  const waits = await readWaits(pool, { dir })
  const out = []
  for (const name of names.filter((n) => n.endsWith('.lock'))) {
    const file = path.join(directory, name)
    const { record, unreadable } = await readLockRecord(file, isLock)
    if (unreadable) {
      const key = path.basename(name, '.lock')
      out.push(await unreadableLock({ file, noteFile: noteOf(file), key, module: modules.find((m) => sha(m) === key) ?? null, unreadable }))
    }
    if (!record) continue
    let state = await ownerLiveness(record.owner, { platform })
    // An unknown owner's lock stands as one of a live owner does, and so names a run record that cannot be read.
    const standing = state === 'dead' ? {} : await runStanding(record)
    if (state === 'alive') state = standing.ended ? 'stale' : 'held'
    const runId = record.owner?.runId ?? null
    out.push({ module: record.module, project: record.project ?? null, issueId: record.issueId ?? null, runId, since: record.acquiredAt ?? null, state,
      ...(standing.unreadable ? { unreadable: standing.unreadable } : {}),
      ...(waits.some((w) => w.runId === runId) ? { waiting: true } : {}) })
  }
  const name = (l) => l.module ?? l.key
  return out.sort((a, b) => name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0)
}

const standsFor = (lock, module) => lock.module ? lock.module === module : lock.key === sha(module)
const inTheWay = (lock) => ['held', 'unknown', 'unreadable'].includes(lock.state)

/**
 * Locks that stand in the way of `modules`: held, unknown or unreadable, and not the caller's own issue or run. An
 * unreadable one stands in everybody's way: whose it is is a note's word, and nothing can take it.
 */
export function conflictsWith (locks, modules, { runId = null, project = null, issueId = null } = {}) {
  const wanted = normalize(modules)
  const own = (l) => l.state !== 'unreadable' && ((runId && l.runId === runId) || (project && l.project === project && l.issueId === issueId))
  return locks.flatMap((l) => {
    const module = inTheWay(l) && !own(l) ? wanted.find((m) => standsFor(l, m)) : null
    return module ? [l.module ? l : { ...l, module }] : []
  })
}

export async function writeWait (pool, { runId, project = null, issueId = null, startedAt, wants, holders }, { dir = null, clock = systemClock, disk = durable } = {}) {
  await disk.writeJson(waitFile(pool, runId, dir), { runId, project, issueId, startedAt, wants: normalize(wants), holders, since: clock.iso() })
}

export const clearWait = (pool, runId, { dir = null } = {}) => fs.rm(waitFile(pool, runId, dir), { force: true })

/**
 * The runs of a pool waiting for a module now: `[{runId, project, issueId, wants, holders, since}]`. One that cannot be
 * read is left out: it locks nothing, and a live waiter writes it again at its next poll.
 */
export async function readWaits (pool, { dir = null } = {}) {
  const directory = path.join(poolDirectory(pool, dir), 'waits')
  const names = await fs.readdir(directory).catch(() => [])
  return (await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => readLockRecord(path.join(directory, n))))).map((r) => r.record).filter(Boolean)
}

const older = (a, b) => (a.startedAt ?? '') < (b.startedAt ?? '') || ((a.startedAt ?? '') === (b.startedAt ?? '') && a.runId < b.runId)

/**
 * Whether `runId`, waiting for `wants`, must yield: true when the waits-for graph (a wanted
 * module's holder, that holder's own wait record, its wants…) leads back to `runId` and
 * `runId` is the youngest run on that cycle. Every run on the cycle reads the same records,
 * so all agree on the one that yields; the others keep waiting.
 */
export async function yieldsIn (pool, { runId, startedAt, wants }, { dir = null, platform = hostPlatform() } = {}) {
  // Locks that cannot be listed now show no cycle: the run keeps waiting and looks again at its next poll.
  const locks = await readPoolLocks(pool, { dir, platform }).catch(() => [])
  const waits = new Map((await readWaits(pool, { dir })).map((w) => [w.runId, w]))
  waits.set(runId, { runId, startedAt, wants: normalize(wants) })
  const holderOf = new Map(locks.filter((l) => l.state === 'held').map((l) => [l.module, l.runId]))
  const path_ = []
  const seen = new Set()
  const walk = (current) => {
    if (current === runId && path_.length) return true
    if (seen.has(current)) return false
    seen.add(current)
    const wait = waits.get(current)
    if (!wait) return false
    for (const module of wait.wants ?? []) {
      const holder = holderOf.get(module)
      if (!holder || holder === current) continue
      path_.push(holder)
      if (walk(holder)) return true
      path_.pop()
    }
    return false
  }
  if (!walk(runId)) return false
  const members = path_.map((id) => waits.get(id)).filter(Boolean)
  return members.every((m) => m.runId === runId || older(m, { runId, startedAt }))
}

const stepsOf = (phase) => (phase.loop ? phase.loop.steps : [phase.step])

/** Whether runs of this resolved playbook lock modules: those that record revisions (coding playbooks). */
export const locksModules = (resolved) => (resolved?.phases ?? []).some((phase) => stepsOf(phase).some((step) => step?.recordsRevision === true))

/** Give up every lock of an ended run and its wait record; true when anything was held. */
export async function releaseRunLocks (run, { dir = null, clock = systemClock } = {}) {
  const locks = run?.moduleLocks
  if (!locks?.pool) return false
  const modules = (locks.held ?? []).map((h) => h.module)
  await releaseModules({ pool: locks.pool, held: locks.held, dir })
  await clearWait(locks.pool, run.runId, { dir }).catch(() => {})
  if (!modules.length && !locks.waiting) return false
  // A run stopped while it waited holds nothing: what it gave up before (released, owed) stays on the record.
  if (modules.length) locks.released = { modules, at: clock.iso() }
  locks.held = []
  locks.waiting = null
  delete locks.continuation
  return true
}

/**
 * An ended run that goes on without an answer (a finalize that returned a delivery conflict to its
 * author, supervisor.finalize) owes the set its end gave back: nothing is taken here, the engine
 * takes it before any turn and waits for a holder (engine.takePendingModules). True when something
 * became owed; the caller writes the record.
 */
export function oweReleased (run) {
  const locks = run?.moduleLocks
  const modules = locks?.released?.modules ?? []
  if (!locks?.pool || !modules.length) return false
  locks.owed = normalize([...modules, ...(locks.owed ?? [])])
  delete locks.released
  return true
}

/**
 * A paused run gives up every lock it holds: it waits for a person and does nothing meanwhile, so
 * its modules must not stand in other runs' way. What it gave up is owed (`run.moduleLocks.owed`,
 * and `released` with `reason: paused`): the engine takes the set again before anything goes on
 * after the pause, waiting while another run holds part of it (engine.takePendingModules), so
 * whoever answers the run is never refused for a lock. True when the record changed; a run that
 * already holds nothing is left as it is, so a second call rewrites no date.
 */
export async function yieldForPause (run, { dir = null, clock = systemClock } = {}) {
  const locks = run?.moduleLocks
  if (!locks?.pool) return false
  const given = (locks.held ?? []).map((h) => h.module)
  if (!given.length && !locks.waiting) return false
  await releaseModules({ pool: locks.pool, held: locks.held, dir })
  await clearWait(locks.pool, run.runId, { dir }).catch(() => {})
  locks.held = []
  locks.waiting = null
  delete locks.continuation
  const owed = normalize([...given, ...(locks.owed ?? [])])
  if (owed.length) {
    locks.owed = owed
    locks.released = { modules: owed, at: clock.iso(), reason: 'paused' }
  }
  return true
}

/**
 * A continuation of an ended run (resume, continue, refresh checks, accept a check result, retry input,
 * finalize) owes the set its end gave back, as a paused run's answer does: nothing is taken here, the
 * engine takes it before anything goes on and waits for a holder (engine.takePendingModules). Locks an
 * older record still names as held are given back by token first. True when something became owed;
 * the caller writes the record.
 */
export async function oweEnded (run, { dir = null } = {}) {
  const locks = run?.moduleLocks
  if (!locks?.pool) return false
  const held = (locks.held ?? []).map((h) => h.module)
  if (held.length) await releaseModules({ pool: locks.pool, held: locks.held, dir })
  const owed = normalize([...held, ...(locks.released?.modules ?? []), ...(locks.owed ?? [])])
  locks.held = []
  delete locks.continuation
  if (!owed.length) return false
  locks.owed = owed
  delete locks.released
  return true
}

/*
 * Reservations (execution-contract.md "Module locks", Reservations): a recorded decision of a run that
 * owes its set reserves it against later starts, so no start overtakes the waiter. One file per run,
 * <pool>/reservations/<runId>.json, beside the locks and apart from the wait records (the waits-for graph
 * never reads it: a reservation makes no live run wait). It is written before the decision is recorded,
 * by the process holding the run's issue lock, and only that owner removes it: when the set is taken,
 * when the wait is stopped (a service shutdown excepted), when the run settles without awaiting the next
 * start, at a rejected decision, a delete or an abandon. Whether it stands is read, never written, by
 * everyone else (readReservations).
 */

/** Write the run's reservation of what it owes and its latest revision still needs; a file already there keeps its date and decision. */
export async function reserveModules (run, { issuePath, decision, dir = null, clock = systemClock, disk = durable } = {}) {
  const locks = run?.moduleLocks
  if (!locks?.pool) return false
  const modules = normalize([...(locks.owed ?? []), ...(run.revisions?.at(-1)?.moduleLocks?.pending ?? [])])
  if (!modules.length) return false
  const file = reservationFile(locks.pool, run.runId, dir)
  const { record: before } = await readLockRecord(file)
  await disk.writeJson(file, { runId: run.runId, project: locks.project ?? null, issueId: locks.issueId ?? null, issuePath, modules,
    since: before?.runId === run.runId && before.since ? before.since : clock.iso(), decision: before?.runId === run.runId && before.decision ? before.decision : decision })
  return true
}

export const dropReservation = (pool, runId, { dir = null } = {}) => pool ? fs.rm(reservationFile(pool, runId, dir), { force: true }) : Promise.resolve()

/**
 * The reservations of a pool that stand now: `[{runId, project, issueId, modules, since, decision, state}]`.
 * One stands while the issue's run lock names its run and that owner is alive (`waiting`) or unknown
 * (`unknown`: never dropped, as a lock of an unknown owner is never taken over), or while its run awaits
 * the next start's automatic continuation after a service shutdown (`interrupted`, only when that
 * continuation is on). A dead owner, a lock naming another run, a deleted run or a refused continuation:
 * it does not stand and is ignored. A run record or run lock of the issue that cannot be read is named in
 * `unreadable`; where nothing else tells whether the reservation stands, it does (state `unreadable`). A reservation that cannot be read itself names its run (its file
 * name) and no modules: the caller finds those (supervisor/readiness.mjs standingReservations).
 */
export async function readReservations (pool, { dir = null, platform = hostPlatform(), resumeAfterShutdown = true } = {}) {
  const directory = path.join(poolDirectory(pool, dir), 'reservations')
  const names = (await listRecords(directory)).filter((n) => n.endsWith('.json'))
  const out = []
  for (const name of names) {
    const { record: r, unreadable } = await readLockRecord(path.join(directory, name), isReservation)
    if (unreadable) out.push({ runId: path.basename(name, '.json'), project: null, issueId: null, modules: [], since: null, decision: null, state: 'unreadable', unreadable })
    if (!r) continue
    const { record: run, unreadable: runBroken } = await readLockRecord(path.join(r.issuePath, 'runs', r.runId, 'run.json'))
    if (!run && !runBroken) continue
    const { record: lock, unreadable: lockBroken } = await readLockRecord(path.join(r.issuePath, '.run.lock'))
    let state = null
    if (lock?.owner?.runId === r.runId) {
      const liveness = await ownerLiveness(lock.owner, { platform })
      if (liveness === 'alive') state = 'waiting'
      else if (liveness === 'unknown') state = 'unknown'
    }
    if (!state && run && resumeAfterShutdown && awaitsRestart(run)) state = 'interrupted'
    // Named whatever else shows that it stands: a start it refuses has to say which file an operator must clear.
    const broken = lockBroken ?? runBroken
    if (broken) state ??= 'unreadable'
    if (!state) continue
    out.push({ runId: r.runId, project: r.project ?? null, issueId: r.issueId ?? null, modules: normalize(r.modules), since: r.since ?? null, decision: r.decision ?? null, state, ...(broken ? { unreadable: broken } : {}) })
  }
  return out.sort((a, b) => (a.since ?? '') < (b.since ?? '') ? -1 : 1)
}

/** Reservations that stand in the way of `modules`, one entry per module, with the runs holding it now (`behind`); a module its reserver holds is a lock, not a reservation. */
export function reservedAgainst (reservations, locks, modules) {
  const wanted = new Set(normalize(modules))
  const out = []
  for (const r of reservations ?? []) {
    for (const module of r.modules) {
      if (!wanted.has(module)) continue
      const holders = (locks ?? []).filter((l) => inTheWay(l) && standsFor(l, module))
      if (holders.some((l) => l.runId === r.runId)) continue
      out.push({ module, runId: r.runId, project: r.project, issueId: r.issueId, reserved: true, since: r.since, decision: r.decision, state: r.state, behind: [...new Set(holders.map((l) => l.runId).filter(Boolean))], ...(r.unreadable ? { unreadable: r.unreadable } : {}) })
    }
  }
  return out
}

/** The continuation went on: its locks now stand for a live run, and the marker is no longer needed. */
export const endContinuation = (run) => { if (run?.moduleLocks) delete run.moduleLocks.continuation }

/**
 * A resumed run takes its recorded locks again under this process's identity (a restart
 * made the earlier owner dead): its own are given back and the set taken as one. A conflict
 * means another run took a module meanwhile; the resume is refused naming it.
 */
export async function reclaimRunLocks (run, { issueId, project, issuePath, persist, dir = null, clock = systemClock, platform = hostPlatform() }) {
  const locks = run?.moduleLocks
  if (!locks?.pool) return { conflicts: [] }
  const modules = [...new Set([...(locks.held ?? []).map((h) => h.module), ...(locks.released?.modules ?? [])])]
  if (!modules.length) return { conflicts: [] }
  // The marker is on the record before any lock is taken, so no reader can see one of this
  // continuation's locks beside a record that does not name it (runEnded).
  locks.continuation = crypto.randomUUID()
  await persist(run)
  await releaseModules({ pool: locks.pool, held: locks.held, dir })
  locks.held = []
  const got = await takeModules({ pool: locks.pool, modules, runId: run.runId, project, issueId, issuePath, startedAt: run.startedAt, continuation: locks.continuation, dir, clock, platform })
  if (got.conflicts.length) {
    // Refused: the set stays required on the record, so the next resume must take it again.
    locks.released = { modules: modules.sort(), at: clock.iso(), reason: 'reclaim-refused', holders: got.conflicts }
    delete locks.continuation
    await persist(run)
    return { conflicts: got.conflicts }
  }
  locks.held = got.held
  delete locks.released
  return { conflicts: [] }
}
