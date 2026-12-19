// Full verification part: the cycle record (cycle.json): serialized writes, rotation, the latest record, and what
// an entry notes about its snapshot and the changes it covers.
import fs from 'node:fs/promises'
import { renameSync, rmSync } from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { failureFingerprints } from '../runtime/baseline-failures.mjs'
import { cycleRecords } from '../runtime/full-verification-drive.mjs'
import { motionOf } from '../runtime/full-verification-snapshot.mjs'
import { TIMED_OUT } from './scope.mjs'
import { failingTestsOf } from './report.mjs'
import { boundedPaths, cycleChanges } from './changes.mjs'

export function recordPart (fv) {
  /*
   * A cycle's record writes do not wait for one another (late-cycle-record-write): each serializes the record as it is
   * when called, under a sequence number per cycle, into a temporary file of its own, and publishes it only if no later
   * write of that cycle has landed. The checks and the rename happen in one synchronous block, so a write that stalled
   * (before the bound, say) can neither hold back the interrupted result or the announcement nor land after them, and it
   * goes only to the file that holds its cycle at that moment: cycle.json while that cycle is the latest, else the
   * cycle.<n>.json a later cycle of its date rotated it to, never over another cycle's record. A rotation in progress
   * is waited for and the destination read again.
   */
  const writeSeq = new Map() // cycle id -> { issued, landed }

  const issuedIds = new Set()

  // A cycle's entries as they stood when it settled (its outcome handled, or its interruption recorded): every later
  // write puts them back, in memory and on disk, so a stage that returns after the bound changes nothing of them.
  const sealedEntries = new Map() // cycle id -> projects

  const seal = (record) => { sealedEntries.set(record.id, JSON.stringify(record.projects ?? [])) }

  /** How long the end's announcement may take, the listener and its record write each (a stall cannot leave the cycle running). */
  const ANNOUNCE_MS = 30_000

  const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(TIMED_OUT), ms).unref?.())])

  let rotations = 0

  let rotating = null

  /** A record write after the thaw: awaited a few seconds at most (a write that stalls cannot hold the cycle's end). */
  const settleWrite = (record) => Promise.race([
    write(record).catch((error) => fv.log.warn?.(`[devpanel] the full verification record ${record.id} could not be written: ${error.message}`)),
    new Promise((resolve) => setTimeout(resolve, 5000).unref?.())
  ])

  async function write (record) {
    if (sealedEntries.has(record.id)) record.projects = JSON.parse(sealedEntries.get(record.id))
    const seqs = writeSeq.get(record.id) ?? { issued: 0, landed: 0 }
    writeSeq.set(record.id, seqs)
    const seq = ++seqs.issued
    const data = JSON.stringify(record, null, 2) + '\n'
    const dir = path.join(fv.verificationDir, record.date)
    await fs.mkdir(dir, { recursive: true })
    const tmp = path.join(dir, `.cycle-${crypto.randomUUID()}.tmp`)
    let published = false
    try {
      const handle = await fs.open(tmp, 'wx', 0o600)
      try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
      for (;;) {
        if (seq <= seqs.landed) return false
        while (rotating) await rotating
        const generation = rotations
        const file = fv.current === record ? path.join(dir, 'cycle.json') : await recordFileOf(record)
        // From here to the rename nothing is awaited: no later write of this cycle and no rotation can come between.
        if (rotating || generation !== rotations) continue
        if (seq <= seqs.landed) return false
        if (!file) return false
        renameSync(tmp, file)
        published = true
        seqs.landed = seq
        break
      }
    } finally {
      if (!published) { try { rmSync(tmp, { force: true }) } catch {} }
    }
    fv.changed(record)
    return true
  }

  /** Keep an earlier cycle of the same date as cycle.<n>.json; cycle.json is always the latest. */
  function rotate (date) {
    const run = (async () => {
      const dir = path.join(fv.verificationDir, date)
      await fs.mkdir(dir, { recursive: true })
      const names = await fs.readdir(dir)
      const kept = names.filter((n) => /^cycle\.\d+\.json$/.test(n)).length
      if (names.includes('cycle.json')) {
        await fs.rename(path.join(dir, 'cycle.json'), path.join(dir, `cycle.${kept + 1}.json`))
        return kept + 2
      }
      return kept + 1
    })()
    // A write resolving its destination meanwhile waits for the rotation and reads it again.
    let settled
    const token = new Promise((resolve) => { settled = resolve })
    rotating = token
    rotations++
    return run.finally(() => { rotations++; if (rotating === token) rotating = null; settled() })
  }

  /**
   * The newest cycle record. With `strict` (latest(), what the pages show) a listing or a newest record that exists
   * but cannot be read throws (503) instead of falling back to an older cycle; only a missing one is passed over.
   */
  async function latestRecord ({ strict = false } = {}) {
    const unreadable = (what, error) => Object.assign(new Error(`${what} cannot be read: ${error.message}`), { status: 503 })
    const listed = await fs.readdir(fv.verificationDir).catch((error) => {
      if (strict && error.code !== 'ENOENT') throw unreadable('the verification directory', error)
      return []
    })
    const dates = listed.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse()
    for (const date of dates) {
      const record = await fs.readFile(path.join(fv.verificationDir, date, 'cycle.json'), 'utf8').then(JSON.parse, (error) => {
        if (strict && error.code !== 'ENOENT') throw unreadable(`the cycle record of ${date}`, error)
        return null
      })
      if (record) return record
    }
    return null
  }

  /** The file holding a cycle's record, found by its id among its date's cycle.json and cycle.<n>.json; null when none does. */
  async function recordFileOf (record) {
    for (const name of await fs.readdir(path.join(fv.verificationDir, record.date)).catch(() => [])) {
      if (!/^cycle(\.\d+)?\.json$/.test(name)) continue
      const file = path.join(fv.verificationDir, record.date, name)
      const onDisk = await fs.readFile(file, 'utf8').then(JSON.parse, () => null)
      if (onDisk?.id === record.id) return file
    }
    return null
  }

  /** Write a record back to the file it was read from (cycle.json, or an earlier cycle.<n>.json of its date): one of its cycle's sequenced writes. */
  async function writeRecord (record) {
    await write(record)
  }

  /** An entry's full check as the record keeps it; `parsed` names the failures each failed command's own output names. */
  const checkRecord = (check, parsed) => ({
    dir: check.result?.dir ?? null, result: check.result?.result ?? null, gating: check.gating, baseline: check.baseline ?? null, baseCommit: check.baseCommit ?? null, files: check.files ?? {},
    newFailures: [...(check.selftest?.newFailures ?? []), ...(check.failures?.newFailures ?? [])].map((f) => ({ command: f.command, test: f.test })),
    failingTests: failingTestsOf(check, parsed),
    ...(check.flakyAgain?.length ? { flakyAgain: check.flakyAgain } : {}),
    selftestVerdict: check.selftest?.verdict ?? null,
    selftestReason: check.selftest?.reason ?? null,
    unread: (check.selftest?.unread ?? []).map((u) => ({ command: u.command, reason: u.reason })),
    failedCommands: (check.result?.commands ?? []).filter((c) => !c.passed).map((c) => ({ id: c.id, exitCode: c.exitCode ?? null, timedOut: c.timedOut === true, log: c.log ?? null, stderr: c.stderr ?? null })),
    ...((check.result?.skipped ?? []).length ? { skipped: check.result.skipped.map((s) => ({ id: s.id, reason: s.reason })) } : {})
  })

  /** The failures a failed drive's commands name in their own output, for the commands no comparison judged. */
  const parsedFailures = (runDir, check) => check?.result?.result === 'failed'
    ? failureFingerprints({ runDir, check: check.result, target: { commands: (check.result.commands ?? []).map((c) => ({ id: c.id, required: c.required })) } }).catch(() => [])
    : []

  /**
   * Whether the checkouts were moving around the snapshot (AC: snapshotDuringEdits): the newest change among the
   * changed paths, those changed within the window before it, those that differ between the two readings. A reading
   * that failed leaves it unknown (null). No verdict reads it.
   */
  function noteMotion (entry, before, after, extra = {}) {
    if (!before || before.error || !after || after.error) {
      entry.snapshotMotion = { error: before?.error ?? after?.error ?? 'no reading after the snapshot', ...extra }
      entry.snapshotDuringEdits = null
      return
    }
    entry.snapshotMotion = { ...motionOf({ before, after, windowMs: fv.motionWindowMs }), ...extra }
    entry.snapshotDuringEdits = entry.snapshotMotion.moving
  }

  /**
   * The reading just after the snapshot as the change list needs it (cycleChanges): per checkout its HEAD then and the
   * paths git status listed (uncommitted). Nothing else reads it.
   */
  async function noteSnapshotState (entry, after) {
    if (!after?.checkouts || after.error) { entry.atSnapshot = { error: after?.error ?? 'no reading after the snapshot' }; return }
    const checkouts = []
    for (const c of after.checkouts) {
      if (c.error) { checkouts.push({ checkout: c.checkout, error: c.error }); continue }
      const paths = Object.keys(c.paths ?? {}).sort()
      checkouts.push({ checkout: c.checkout, head: await Promise.resolve().then(() => fv.headOf(c.checkout)).catch(() => null), uncommitted: boundedPaths(paths) })
    }
    entry.atSnapshot = { readAt: typeof after.at === 'number' ? new Date(after.at).toISOString() : fv.clock.iso(), checkouts }
  }

  /**
   * The change list (cycleChanges) on its own bound, `changesMs` on the cycle's clock: whatever happens it never
   * interrupts the cycle. A throw or the bound records `changes.error`; a computation left behind cannot write the record.
   */
  async function recordChanges (record) {
    const reading = new AbortController()
    let disarm = null
    const timedOut = new Promise((resolve) => { disarm = fv.clock.after(fv.changesMs, () => { resolve(TIMED_OUT); reading.abort() }) })
    try {
      const compute = fv.changesOf ?? (async (r) => cycleChanges({ record: r, records: (await cycleRecords(fv.verificationDir)).filter((x) => x.id !== r.id), projectPathOf: fv.projectPathOf, listIssues: (p, o) => fv.issues.listIssues(p, o), listHomes: fv.issues.listRunHomes ? (p) => fv.issues.listRunHomes(p) : null, clock: fv.clock, signal: reading.signal }))
      const result = await Promise.race([Promise.resolve().then(() => compute(record)), timedOut])
      record.changes = result === TIMED_OUT ? { error: `not computed within ${Math.round(fv.changesMs / 1000)} s; the cycle went on without it` } : result
    } catch (error) {
      record.changes = { error: error.message }
    } finally {
      disarm?.()
    }
  }

  return {
    issuedIds, seal, ANNOUNCE_MS, within, settleWrite, write, rotate, latestRecord, recordFileOf, writeRecord, checkRecord, parsedFailures,
    noteMotion, noteSnapshotState, recordChanges
  }
}
