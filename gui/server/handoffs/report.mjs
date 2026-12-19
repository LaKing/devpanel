// Handoff part: the report over every issue, open and archived (tools/handoffs.mjs). Read-only.
import { openedAt } from '../ready-queue.mjs'
import { isCodingRun } from '../recommended-starts.mjs'
import { BUCKETS, partitionHandoff } from './causes.mjs'

const ms = (at) => { const t = Date.parse(at ?? ''); return Number.isFinite(t) ? t : null }
const iso = (at) => at == null ? null : new Date(at).toISOString()

/** The p-th percentile (0-100) with linear interpolation, or null of nothing. */
export function percentile (values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), at = (sorted.length - 1) * p / 100, low = Math.floor(at)
  return Math.round(sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low))
}
const spread = (values) => ({ n: values.length, p50Ms: percentile(values, 50), p90Ms: percentile(values, 90) })

/**
 * One issue's handoff, from its run records and what was recorded while it waited, or null when no completed triage
 * precedes its first coding run. The interval runs from the FIRST completed triage, so a triage repeated after an
 * owner's answer hides none of the wait, to the first coding run, whatever became of that run; later ones are retries.
 */
export function issueHandoff ({ runs, coding, record = null, now }) {
  const started = runs.filter((r) => ms(r.startedAt) != null).sort((a, b) => ms(a.startedAt) - ms(b.startedAt))
  const attempts = started.filter((r) => isCodingRun(r, coding)), first = attempts[0] ?? null
  const triage = started.find((r) => r.status === 'completed' && ms(r.endedAt) != null && r.reportDisposition?.sizing?.recommendedPlaybook)
  if (!triage || (first && ms(first.startedAt) < ms(triage.endedAt))) return null
  const from = ms(triage.endedAt), to = first ? ms(first.startedAt) : now
  const part = partitionHandoff({ from, to, segments: record?.segments ?? [] })
  const delivered = attempts.find((r) => r.delivery?.completedAt && r.revisions?.length)
  const retryWaits = attempts.slice(1).map((r, i) => ms(r.startedAt) - (ms(attempts[i].endedAt) ?? ms(r.startedAt)))
  return {
    triageRunId: triage.runId, triagedAt: iso(from), codingRunId: first?.runId ?? null, codingStartedAt: first?.startedAt ?? null,
    waitMs: part.totalMs, buckets: part.ms, causes: part.causes, secondary: part.secondary,
    phases: { triageMs: from - ms(triage.startedAt), handoffMs: part.totalMs, codingMs: first && ms(first.endedAt) != null ? ms(first.endedAt) - to : null },
    endToEndMs: delivered ? ms(delivered.delivery.completedAt) - ms(triage.startedAt) : null,
    retries: { count: retryWaits.length, waitMs: retryWaits.reduce((a, b) => a + Math.max(0, b), 0) }
  }
}

/** Since when an unstarted issue has been eligible without a break, as last observed, or null when it was not. */
export function eligibleSince (segments = []) {
  let since = null
  for (const s of [...segments].reverse()) {
    if (s.primary !== 'eligible-idle' || (since != null && s.to !== since)) break
    since = s.from
  }
  return since
}

/** Totals of several handoffs: waiting, eligible idle, each bucket's share, the phases. */
export function summariseHandoffs (rows) {
  const total = rows.reduce((sum, r) => sum + r.waitMs, 0)
  const phase = (name) => spread(rows.map((r) => r.phases[name]).filter((v) => v != null))
  return {
    handoff: spread(rows.map((r) => r.waitMs)),
    eligibleIdle: spread(rows.map((r) => r.buckets['eligible-idle'])),
    waitedMs: total,
    blockers: Object.fromEntries(BUCKETS.map((b) => {
      const held = rows.reduce((sum, r) => sum + r.buckets[b], 0)
      return [b, { ms: held, share: total ? Math.round(held / total * 10000) / 10000 : null }]
    })),
    phases: { triage: phase('triageMs'), handoff: phase('handoffMs'), coding: phase('codingMs') },
    endToEnd: spread(rows.map((r) => r.endToEndMs).filter((v) => v != null)),
    retries: { issues: rows.filter((r) => r.retries.count).length, count: rows.reduce((n, r) => n + r.retries.count, 0), waitMs: rows.reduce((n, r) => n + r.retries.waitMs, 0) }
  }
}

// The recorder writes an unchanged state every minute and looks every 30 s: a record older than this says nothing about now.
const CURRENT_MS = 120_000

/**
 * Every issue whose first coding run started in [from, to] (ms, null for open), archived ones included, and those
 * still waiting now. What cannot be read is named in `unreadable`, never counted as no wait.
 *
 * The oldest eligible issue is the one opened first (the ready queue's order) of those eligible at a current reading;
 * when the panel last looked longer ago (`current: false`), what it saw then is `lastSeenEligible`, not a state of now.
 */
export async function collectHandoffs ({ listProjects, listIssues, readRunRecords, readHandoff, readRefusal = async () => null, readWritesCode = async () => null, coding, playbooks = coding, project = null, from = null, to = null, now = Date.now() }) {
  const started = [], waiting = [], unreadable = [], unrecognisedRefusals = [], projects = []
  for (const { id } of await listProjects()) {
    if (project && id !== project) continue
    const failed = (issueId) => (error) => { unreadable.push({ project: id, issueId, reason: error.code ?? error.message }); return [] }
    const issues = [...await listIssues(id).catch(failed(null)), ...await listIssues(id, { archived: true }).catch(failed(null))]
    const mine = [], open = [], seen = new Set()
    for (const issue of issues) {
      if (seen.has(issue.id) || issue.kind === 'inquiry') continue
      seen.add(issue.id)
      const broken = []
      const runs = await readRunRecords(id, issue.id, { unreadable: broken }).catch(failed(issue.id))
      for (const b of broken) unreadable.push({ project: id, issueId: issue.id, ...b })
      for (const run of runs) if (run?.playbook && run.playbook.writesCode == null) run.playbook = { ...run.playbook, writesCode: await readWritesCode(issue, run) ?? undefined }
      const record = await readHandoff(id, issue.id).catch((error) => { failed(issue.id)(error); return null })
      const handoff = issueHandoff({ runs: runs.filter(Boolean), coding, record, now })
      if (!handoff) continue
      for (const run of runs) if (run && run.playbook?.writesCode == null && !playbooks.has(run.playbook?.id) && !isCodingRun(run, coding)) unreadable.push({ project: id, issueId: issue.id, runId: run.runId, reason: `whether its playbook ${run.playbook?.id ?? ''} wrote code is not on record; counted as not` })
      const opened = openedAt(issue)
      const row = { project: id, issueId: issue.id, openedAt: Number.isFinite(opened) ? iso(opened) : null, ...handoff }
      const startedAt = ms(row.codingStartedAt)
      if (startedAt != null) {
        if ((from == null || startedAt >= from) && (to == null || startedAt <= to)) mine.push(row)
      } else if (!issue.archived && !issue.packed && !issue.disposition) {
        const observedAt = record?.segments.at(-1)?.to ?? null
        open.push({ ...row, eligibleSince: iso(eligibleSince(record?.segments)), observedAt: iso(observedAt), current: observedAt != null && now - observedAt <= CURRENT_MS })
        const refusal = await readRefusal(issue, issue.sizing?.runId ?? row.triageRunId)
        if (refusal?.state === 'unrecognised') unrecognisedRefusals.push({ project: id, issueId: issue.id, at: refusal.at, message: refusal.message })
      }
    }
    const oldest = (current) => {
      const [row] = open.filter((r) => r.eligibleSince && r.current === current).sort((a, b) => (ms(a.openedAt) ?? Infinity) - (ms(b.openedAt) ?? Infinity) || a.issueId.localeCompare(b.issueId))
      return row ? { issueId: row.issueId, openedAt: row.openedAt, triagedAt: row.triagedAt, waitMs: row.waitMs, eligibleSince: row.eligibleSince, observedAt: row.observedAt } : null
    }
    if (mine.length || open.length) {
      projects.push({ project: id, started: mine.length, timeToStart: spread(mine.map((r) => r.waitMs)), waiting: open.length,
        oldestEligible: oldest(true), lastSeenEligible: oldest(false) })
    }
    started.push(...mine); waiting.push(...open)
  }
  return { from: iso(from), to: iso(to), project, summary: summariseHandoffs(started), projects, started, waiting, unrecognisedRefusals, unreadable }
}
