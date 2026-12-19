import fs from 'node:fs/promises'
import path from 'node:path'

/*
 * The top-level supervisor's monitoring reads every run it owns every few
 * seconds (top-supervisor.mjs `poll`, and the start gate's refresh), and a
 * session owns its settled runs until New session: read whole each time, some
 * thirty settled runs kept the panel's process busy with nothing to learn.
 *
 * A settled run's summary is the same until its record or its issue's is
 * written again, so it is kept and read again only then. The signature is each
 * file's modification time, change time, size and inode, taken BEFORE the read:
 * a write that lands during the read shows as a difference at the next call, and
 * an edit that puts the modification time back still moves the change time,
 * which no user process can set. Which files are signed is `filesOf`: by default
 * the run's `run.json` and its issue's `issue.json`; it may name others (the
 * service names a packed issue's bundle files), or none, and then nothing is kept.
 *
 * What a summary derives from elsewhere (the clock: `metrics.time`) is refreshed
 * every `keepMs` at the latest, for a plain read (get_run). A monitoring read
 * (`{ monitoring: true }`) uses a kept summary whatever its age: everything
 * monitoring compares (status, delivery, phase, checks verdict, blocked reason,
 * substitutions, reconcile, preflight counts, cost) is read off `run.json`
 * alone, which is signed. A reading monitoring adds from anywhere else must be
 * signed too, or monitoring must stop skipping `keepMs`.
 *
 * Never kept: a live or paused run, one under an automatic reconcile, one the
 * run supervisor holds active. A file that cannot be stat'ed drops the entry, so
 * a deleted run, or an issue packed or restored, answers through `read` exactly
 * as it did.
 */

export const SETTLED_KEEP_MS = 5 * 60_000
const UNSETTLED = ['preflighting', 'pending', 'running', 'stopping', 'paused']

// Only the read overlaps. The caller still handles changes, failures and
// ledger settlements in the order of ownership. Bound retained summaries too.
export async function * monitoredRuns (tools, records) {
  const width = 6
  for (let i = 0; i < records.length; i += width) {
    const batch = records.slice(i, i + width)
    yield * await Promise.all(batch.map(async record => {
      try {
        const run = await tools.getRun(record.project, record.issueId, record.runId, { monitoring: true })
        return { record, run }
      } catch (error) {
        return { record, error: error ?? new Error('Unreadable run') }
      }
    }))
  }
}

async function signature (files) {
  const stats = await Promise.all(files.map((file) => fs.stat(file)))
  return stats.map((s) => `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`).join('|')
}

const ownFiles = (issue, project, issueId, runId) => issue.packed ? null : [path.join(issue.path, 'runs', runId, 'run.json'), path.join(issue.path, 'issue.json')]

/**
 * @param locate   (project, issueId) => the issue ({ path, packed })
 * @param read     (issue, project, issueId, runId) => the run's summary
 * @param isActive (project, issueId) => does the run supervisor hold a run of this issue active
 * @param filesOf  (issue, project, issueId, runId) => the files whose signature keeps the summary, or null to keep nothing
 * @returns (project, issueId, runId, { monitoring }) => the summary; a kept one is returned as a copy
 */
export function settledRunCache ({ locate, read, isActive = () => false, filesOf = ownFiles, keepMs = SETTLED_KEEP_MS, maxEntries = 500, now = () => Date.now() }) {
  const kept = new Map()
  return async function detail (project, issueId, runId, { monitoring = false } = {}) {
    const key = JSON.stringify([project, issueId, runId])
    const entry = kept.get(key)
    if (entry && (monitoring || now() - entry.at < keepMs) && !isActive(project, issueId) && await signature(entry.files).catch(() => null) === entry.signature) {
      kept.delete(key); kept.set(key, entry)
      return structuredClone(entry.value)
    }
    kept.delete(key)
    let located
    try {
      located = await locate(project, issueId)
      return await observe(located)
    } catch (error) {
      // Packing publishes the bundle before moving the folder. A 404 in
      // between must not drop a run from monitoring. Follow one confirmed
      // change of location, signing the new files, never a corrupt record.
      if (error?.status !== 404 && error?.code !== 'ENOENT' && !error?.packed) throw error
      const next = await locate(project, issueId)
      if (Boolean(next.packed) === Boolean(located?.packed)) throw error
      return observe(next)
    }

    async function observe (issue) {
      const files = filesOf(issue, project, issueId, runId)
      const before = files ? await signature(files).catch(() => null) : null
      const value = await read(issue, project, issueId, runId)
      if (before && !UNSETTLED.includes(value.status) && !value.reconcilePending && !isActive(project, issueId)) {
        while (kept.size >= maxEntries) kept.delete(kept.keys().next().value)
        kept.set(key, { at: now(), files, signature: before, value: structuredClone(value) })
      }
      return value
    }
  }
}
