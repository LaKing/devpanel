// Full verification run: the cycle as its run shows it (run.cycleRun): status and the timeline of the five phases.
import { changeList } from '../full-verification.mjs'

export const PROGRAM = 'full-verification'

export const SETTLED = ['ended', 'interrupted', 'failed']

export const LIVE = ['pending', 'preflighting', 'running', 'stopping']

const THAW = 4

/** How far a cycle got, as the index of the playbook phase it is in (freeze, wait, stages, outcome, thaw; 5: ended). */
function reachedOf (record) {
  if (!record) return 0
  if (SETTLED.includes(record.state)) return 5
  if (record.state === 'resuming') return THAW
  if (record.state === 'running') return record.changes || record.outcome ? 3 : 2
  return 1
}

/** The phase an interrupted or failed cycle stopped in, read off its record. */
function stoppedIn (record) {
  if (!record.seatsIdleAt) return 1
  if (record.outcome && !record.outcome.skipped && !record.outcome.interrupted) return 3
  return record.startedAt ? 2 : 1
}

/** Where an entry's output can be read: the verification output feed for every entry with a drive or run directory. */
function outputOf (e) {
  if (typeof e.runDir === 'string') return { where: 'feed', ...(e.runId ? { run: { issueId: e.issueId ?? null, runId: e.runId } } : {}) }
  const why = e.verifiedThrough ? `verified through its instances (${e.reason ?? 'no stage of its own'})`
    : e.mode === 'derived' || e.derived ? 'derived from its instances\' entries: their output is theirs'
      : e.state === 'deferred' ? 'waits for its instances'
        : e.refusal ? `refused (${e.refusal.code ?? 'refused'}): nothing was driven`
          : e.state === 'not-run' || e.state === 'interrupted' ? `${e.state}: nothing was driven`
            : 'no drive yet'
  return { where: 'none', reason: why }
}

/**
 * What the run shows of a cycle (pure): its status and phase, and the playbook's phases with state, times and what
 * each holds. `observed` keeps when this process first saw a phase begin (the record has no time for some of them).
 */
export function cycleRunView ({ record, phases, preview = null, stopping = false, observed = null, now = new Date().toISOString(), startedAt = null }) {
  const reached = reachedOf(record)
  const settled = record && SETTLED.includes(record.state)
  const halted = settled && record.state !== 'ended' ? stoppedIn(record) : null
  // Live, each phase's start is when it was first seen; read back later (recovery), only the record's own times.
  const seen = observed ?? {}
  if (observed) for (let i = 0; i <= Math.min(reached, THAW); i++) observed[i] ??= now
  const timeOf = (i) => [
    startedAt ?? record?.frozenAt,
    seen[1] ?? record?.frozenAt,
    record?.startedAt ?? record?.seatsIdleAt ?? seen[2],
    seen[3],
    seen[4]
  ][i] ?? null
  const detail = [
    () => ({ preview, scope: record?.scope?.projects ?? null, asked: record?.asked ?? null, hosts: record?.scope?.hosts ?? null, ...(record?.scope?.unresolvedHosts ? { unresolvedHosts: record.scope.unresolvedHosts } : {}) }),
    () => record ? { waitingOn: record.waitingOn ?? [], waited: record.waited ?? null } : null,
    () => record?.startedAt ? {
      entries: (record.projects ?? []).map((e) => ({
        project: e.project, stage: e.stage ?? null, mode: e.mode ?? (e.verifiedThrough ? 'instances' : null), state: e.state ?? null, verdict: e.verdict ?? null,
        refusal: e.refusal?.code ?? null, runId: e.runId ?? null, issueId: e.issueId ?? null, driveId: e.driveId ?? null, instance: e.instance?.name ?? null,
        flaky: (e.flaky ?? []).map((f) => ({ command: f.command, test: f.test })), output: outputOf(e)
      }))
    } : null,
    () => reached >= 3 ? {
      verdict: record.verdict ?? null, changes: changeList(record),
      committed: record.outcome?.committed === true, withheld: (record.outcome?.bump?.withheld ?? []).map((w) => w.framework),
      issues: (record.outcome?.issues ?? []).map((i) => ({ project: i.project, issueId: i.issueId, name: i.name ?? null })),
      reason: record.outcome?.reason ?? record.outcome?.skipped ?? null
    } : null,
    () => reached >= THAW ? {
      resumed: record.resumed ?? [], heldForOperator: record.heldForOperator ?? [], leftPaused: record.leftPaused ?? [], refused: record.refused ?? [],
      interruption: record.interruption ?? null, error: record.error ?? null
    } : null
  ]
  const shown = phases.map((p, i) => {
    let state
    if (halted != null && i !== THAW) state = i < halted ? 'done' : i === halted ? (record.state === 'failed' ? 'failed' : 'interrupted') : 'skipped'
    else state = i < reached ? 'done' : i === reached ? 'running' : 'pending'
    const begun = state !== 'pending' && state !== 'skipped'
    return {
      id: p.id, title: p.title ?? null, engine: p.engine, state,
      startedAt: begun ? timeOf(i) : null,
      endedAt: ['done', 'interrupted', 'failed'].includes(state) ? (i === THAW ? record?.endedAt ?? null : timeOf(i + 1) ?? record?.endedAt ?? null) : null,
      detail: begun ? detail[i]?.() ?? null : null
    }
  })
  const status = !settled ? (stopping ? 'stopping' : 'running') : record.state === 'ended' ? 'completed' : record.state === 'interrupted' ? 'cancelled' : 'failed'
  const current = shown.find((p) => p.state === 'running') ?? null
  return {
    status, terminal: Boolean(settled), phase: current?.id ?? null,
    cycleId: record?.id ?? null, state: record?.state ?? null, trigger: record?.trigger ?? null, verdict: record?.verdict ?? null,
    scope: record?.scope?.projects ?? null, interruption: record?.interruption ?? null, error: record?.error ?? null,
    stages: record?.startedAt ? { total: (record.projects ?? []).filter((e) => e.stage && !e.verifiedThrough).length, settled: (record.projects ?? []).filter((e) => e.stage && !e.verifiedThrough && e.verdict).length } : null,
    red: (record?.projects ?? []).filter((e) => !e.verifiedThrough && e.verdict === 'red').map((e) => e.project),
    phases: shown
  }
}

/** Apply a cycle's view to a run record (mutates `run`). */
export function applyView (run, view, at) {
  const { status, terminal, phase, ...rest } = view
  run.cycleRun = { ...(run.cycleRun ?? {}), program: PROGRAM, ...rest, mirroredAt: at }
  run.phase = { id: phase, round: 0, stepId: null }
  run.status = status
  if (terminal) {
    run.endedAt ??= at
    if (status === 'failed') run.failure ??= { class: 'runtime', message: view.error ?? 'the full verification cycle failed' }
  }
}
