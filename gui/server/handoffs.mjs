import { canonicalOptions, runOptionErrors } from './config/run-options.mjs'
import { handoffFile, issueStands, readHandoff, trackHandoff } from './handoff-files.mjs'
import { writeJson } from './runtime/persistence.mjs'
import { settled } from './issue-family.mjs'
import { eligible } from './ready-queue.mjs'
import { handoffState, observeSegment } from './handoffs/causes.mjs'

export { handoffFile, readHandoff } from './handoff-files.mjs'
export { BUCKETS, handoffState, observeSegment, partitionHandoff } from './handoffs/causes.mjs'
export { collectHandoffs } from './handoffs/report.mjs'

/*
 * What each issue waited for between its triage and its first coding run (docs/top-level-supervisor.md "From triage
 * to coding"), written down while it waits: no run record can say later why nothing was running.
 *
 * One file per issue, issues/.handoffs/<project>/<issue>.json, outside the issue's folder: archiving packs that
 * folder, and these readings stay beside it. Deleting the issue removes it, and an issue without a folder gets none.
 * It holds
 *
 *   segments  {from, to, primary, cause, secondary[], triageRunId}: one per change of state, from the ready queue's
 *             own readings (the poll's, each prompt's, and the recorder's tick when neither came)
 *   requests  {at, by, playbook, runOptions?}: each time somebody asked for a coding start, admitted or not; of a
 *             person's, the options that decide its admission, so that what holds it can be read later
 *
 * Only an observation: nothing here is read to decide a start.
 */

// Readings come every 30 s at the latest; one missed tick is bridged, anything longer is unknown.
const MAX_GAP_MS = 90_000
// An unchanged state is written at most this often, which is what a crash can lose.
const HEARTBEAT_MS = 60_000
const MAX_REQUESTS = 50
// The run options start() can refuse on: whose models are on hold, and what the run would hold or snapshot.
const ADMISSION_OPTIONS = ['participants', 'isolation', 'base', 'symlinks', 'delivery', 'environment']

/** {runOptions} of a person's request, or nothing when they are no valid options: such a start waits for nothing. */
const admissionOptions = (runOptions) => runOptionErrors(runOptions).length ? {} : { runOptions: canonicalOptions(Object.fromEntries(ADMISSION_OPTIONS.filter((name) => runOptions[name] !== undefined).map((name) => [name, runOptions[name]]))) }

const lastOfAPerson = (requests) => requests.findLast((r) => r.by === 'operator' && r.runOptions)

export function createHandoffRecorder ({ issuesDir, now = () => Date.now(), log = (line) => console.warn(`[devpanel] ${line}`) }) {
  const open = new Map()
  let chain = Promise.resolve(), observedAt = -Infinity
  // One writer per file: the supervisor's readings and the start entrances share this process.
  const serial = (fn) => { const result = chain.then(fn); chain = result.catch(() => {}); return result }
  const faults = new Set()
  const fault = (key, error) => { if (!faults.has(key)) { faults.add(key); log(`the waiting of ${key} could not be recorded: ${error.message}`) } }

  async function entryOf (key, project, issueId) {
    const cached = open.get(key)
    if (cached?.track.current()) return cached
    const track = trackHandoff(handoffFile(issuesDir, project, issueId))
    try {
      const saved = track.current() ? await readHandoff(issuesDir, project, issueId) : null
      const record = saved && track.current() ? saved : { version: 1, project, issueId, segments: [], requests: [] }
      const entry = { track, record, writtenAt: -Infinity, observed: false }
      open.set(key, entry)
      return entry
    } catch (error) { track.close(); throw error }
  }

  async function write (entry) {
    const { record, track } = entry
    if (!await issueStands(issuesDir, record.project, record.issueId) || !track.current()) return
    const iso = (ms) => new Date(ms).toISOString()
    track.writing = writeJson(handoffFile(issuesDir, record.project, record.issueId), { ...record, segments: record.segments.map((s) => ({ ...s, from: iso(s.from), to: iso(s.to) })) })
    try { await track.writing } finally { track.writing = null }
    entry.writtenAt = now()
  }

  /**
   * An issue that left the waiting ones: its last state held until its run began or it was settled. Why any other
   * left is not known, so nothing is claimed for that stretch. One no longer listed (archived, deleted) is let go.
   */
  async function close (key, entry, issue, at) {
    open.delete(key)
    const last = entry.record.segments.at(-1)
    if (!issue || !last || !entry.observed) return
    const startedAt = Date.parse(issue.latestRun?.startedAt ?? ''), end = startedAt >= last.to ? Math.min(startedAt, at) : settled(issue) ? at : last.to
    if (end - last.to <= MAX_GAP_MS) last.to = Math.max(last.to, end)
    await write(entry)
  }

  return {
    /**
     * One reading of the ready queue: every waiting issue's state from now on. `offered` is the queue the scheduler
     * worked from when it is not this one (the replay's baseline); what is eligible is never read from it.
     */
    observe: ({ queue, offered = queue, recommended = {}, issuesByProject = {}, active, working }) => serial(async () => {
      const at = now()
      observedAt = at
      const onOffer = new Set(offered.canStartNow ? offered.rows.filter(eligible).map((r) => `${r.project}/${r.id}`) : [])
      const seen = new Set()
      for (const [rows, outside] of [[queue.rows, false], [queue.outsideRows ?? [], true]]) {
        for (const row of rows) {
          const key = `${row.project}/${row.id}`, fact = recommended[key]
          if (!fact?.waiting) continue
          seen.add(key)
          try {
            const entry = await entryOf(key, row.project, row.id)
            // A request counts against the triage it followed; a newer triage's own setting applies afresh.
            const requested = entry.record.requests.some((r) => !fact.triagedAt || r.at >= fact.triagedAt)
            const state = handoffState({ row, starts: queue.attribution[key], because: queue.because, fact, active, working, outside, requested, offered: onOffer.has(key) })
            // A record from before this process (or before it left the waiting ones) says nothing about the time until now.
            const changed = observeSegment(entry.record.segments, at, { ...state, triageRunId: fact.triageRunId }, { maxGapMs: entry.observed ? MAX_GAP_MS : -1 })
            entry.observed = true
            if (changed || at - entry.writtenAt >= HEARTBEAT_MS) await write(entry)
            faults.delete(key)
          } catch (error) { fault(key, error) }
        }
      }
      for (const [key, entry] of [...open]) {
        if (seen.has(key)) continue
        const { project, issueId } = entry.record
        try { await close(key, entry, issuesByProject[project]?.find((i) => i.id === issueId), at) }
        catch (error) { fault(key, error) } finally { entry.track.close() }
      }
    }),
    /** Somebody asks for a coding start, whatever becomes of it. Never stops that start: a failed write is logged. */
    request: ({ project, issueId, by, playbook, runOptions = {} }) => serial(async () => {
      if (!await issueStands(issuesDir, project, issueId)) return
      const entry = await entryOf(`${project}/${issueId}`, project, issueId)
      const requests = [...entry.record.requests, { at: new Date(now()).toISOString(), by, playbook, ...(by === 'operator' ? admissionOptions(runOptions) : {}) }]
      // The one that is measured stays, however many followed it.
      const measured = lastOfAPerson(requests), kept = requests.slice(-MAX_REQUESTS)
      entry.record.requests = !measured || kept.includes(measured) ? kept : [measured, ...kept]
      await write(entry)
    }).catch((error) => fault(`${project}/${issueId}`, error)),
    /** The last coding start a person asked for, as {at, playbook, runOptions}, or null: to measure what holds it, never to start it. */
    operatorRequest: ({ project, issueId }) => serial(async () => {
      const { record } = await entryOf(`${project}/${issueId}`, project, issueId)
      return lastOfAPerson(record.requests) ?? null
    }).catch((error) => { fault(`${project}/${issueId}`, error); return null }),
    /** How long ago the last reading arrived: the tick reads only when no other reading did. */
    idleMs: () => now() - observedAt,
    settled: () => chain
  }
}
