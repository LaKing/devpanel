// Run metrics: where a run's elapsed time went: agent time, operator waits, suspension, checks.

export const ms = (iso) => { const t = Date.parse(iso ?? ''); return Number.isFinite(t) ? t : null }

const interval = (from, to) => (from != null && to != null && to > from ? { from, to } : null)

/** Total length of a union of intervals: overlapping records count once. */
export function unionMs (intervals) {
  const sorted = intervals.filter(Boolean).sort((a, b) => a.from - b.from)
  let total = 0, cur = null
  for (const i of sorted) {
    if (cur && i.from <= cur.to) cur.to = Math.max(cur.to, i.to)
    else { if (cur) total += cur.to - cur.from; cur = { ...i } }
  }
  if (cur) total += cur.to - cur.from
  return total
}

/** Length of `a` that lies inside the union of `b`. */
export function overlapMs (a, b) {
  return unionMs(a) + unionMs(b) - unionMs([...a, ...b])
}

/*
 * A pause is waiting on a person when it asks a question (a coordinator's
 * operator request, a phase's await-input, exhausted rounds); a manual pause
 * is a person stopping the run, which is suspension.
 */
// Neither an operator's pause nor the full verification's freeze asks anything.
const asksAQuestion = (pause) => Boolean(pause) && !['manual', 'full-verification'].includes(pause.kind)

/*
 * Every check run the record still holds, as its own interval (a check's `at`
 * is when it began): the current revision's results and their failed
 * attempts, results an amendment set aside, the base commit's checks, and the
 * runs the history keeps for earlier revisions. One check can appear in
 * several of these; the union counts it once. The time between check runs —
 * the engine comparing results, persisting, waiting — is not check time. A base
 * drive reused from the cache keeps the times of the run that drove it, which
 * are not this run's.
 */
export function checkIntervals (run) {
  const span = (c) => { const a = ms(c?.at); return a != null && typeof c.durationMs === 'number' ? interval(a, a + c.durationMs) : null }
  const results = [...(run.checkResults ?? []), ...(run.priorCheckResults ?? [])]
  return [
    ...results.flatMap((c) => [span(c), ...(c.attempts ?? []).map(span)]),
    ...(run.baselineChecks ?? []).filter((b) => !b.reused).map(span),
    ...(run.diagnosticDrives ?? []).map(span),
    // A wait for a slot is check waiting, whether or not the drive left a result.
    ...(run.driveSlotWaits ?? []).map((w) => interval(ms(w.from), ms(w.to))),
    // A run waiting for a module another run holds (module-locks.mjs): no seat turn runs, like a slot wait.
    ...(run.moduleLockWaits ?? []).map((w) => interval(ms(w.from), ms(w.to))),
    // A write waiting for a full verification's thaw (cycle-gates.mjs): no seat turn need run, like a slot wait.
    // A drive's wait for one is already among driveSlotWaits (reason full-verification).
    ...(run.cycleWaits ?? []).filter((w) => w.kind === 'write').map((w) => interval(ms(w.from), ms(w.to))),
    ...(run.checkHistory ?? []).flatMap((h) => (h.runs ?? []).map(span))
  ].filter(Boolean)
}

/**
 * How long this run's drives waited for a slot on their staging host, as a union:
 * concurrent base and candidate waits count once. `open` is what is still waiting
 * ({ from: ms }), which only the running engine knows; it counts until `now`.
 */
export function driveSlotWaitMs (run, { open = [], now = null } = {}) {
  const closed = (run.driveSlotWaits ?? []).map((w) => interval(ms(w.from), ms(w.to)))
  return unionMs([...closed, ...open.map((w) => interval(w.from, now))])
}

export function emptyCheckBreakdown () {
  return { verificationWriteMs: 0, verificationDriveMs: 0, moduleLockMs: 0, otherSlotMs: 0, remainingMs: 0 }
}

// Partition the time the run spent on checks alone. A drive waiting for a
// cycle has two records (cycleWaits and driveSlotWaits) and may overlap a
// second drive. Count each instant once, in the order below. This measures
// observed contention, not the saving achievable by removing one lock.
function checkBreakdown (run, total, excluded, until) {
  const slots = run.driveSlotWaits ?? []
  const charged = [...excluded]
  const times = emptyCheckBreakdown()
  times.remainingMs = total
  function charge (key, rows) {
    const spans = rows.map(w => interval(ms(w.from), ms(w.to))).filter(Boolean).map(until).filter(Boolean)
    if (!spans.length) return
    times[key] = unionMs(spans) - overlapMs(spans, charged)
    times.remainingMs -= times[key]
    charged.push(...spans)
  }
  charge('verificationWriteMs', (run.cycleWaits ?? []).filter(w => w.kind === 'write'))
  charge('verificationDriveMs', slots.filter(w => w.reason === 'full-verification'))
  charge('moduleLockMs', run.moduleLockWaits ?? [])
  charge('otherSlotMs', slots.filter(w => w.reason !== 'full-verification'))
  return times
}

/**
 * Time, five ways that add up to the elapsed time:
 *  - agentMs        turns of every non-operator seat, asked → answered, as a union: concurrent
 *                   reviewers of one round count once (`seatMs` is their sum, the seats' own time)
 *  - operatorWaitMs the run stood paused on a question for a person (decision steps, an open question)
 *  - suspendedMs    the run stood stopped (budget block, manual pause, failure) until resumed or retried
 *  - waitingForChecksMs  checks ran and no seat turn did: the run waited on its checks
 *  - otherMs        the remainder: engine work, delivery, retry waits
 *
 * `checksMs` is all check time, beside the split rather than in it: checks run
 * beside reviews, so most of it may lie inside agent time already.
 * `driveSlotWaitMs` is the part of it spent waiting for a slot on a staging host,
 * not driving: a drive's interval runs from before that wait.
 *
 * Waits and suspensions are built as INTERVALS and unioned, because the record
 * writes the same wait in two places: a decision step spans ask → answer, and
 * the engine also adds that span to `controlSuspendedMs` so the wall-clock
 * budget excuses it. Summing the two fields would count it twice. What was
 * recorded twice is reported, not hidden.
 *
 * `checksAloneMs` is what the wall-clock budget excuses (wall-clock.mjs). Two
 * options exist for it alone: a check still running (`liveCheckSince`, known
 * only to the engine driving it) and a stop at `checksUntil`, past which a
 * check that was settling is the stop's time.
 */
export function timeSplit (run, now, { liveCheckSince = null, checksUntil = null, breakdown = false } = {}) {
  const started = ms(run.startedAt)
  const ended = ms(run.endedAt) ?? now
  const elapsedMs = started != null && ended >= started ? ended - started : null
  let seatMs = 0, unknownSteps = 0, unplacedMs = 0
  const waits = []
  const turns = []
  for (const s of run.steps ?? []) {
    if (s.role === 'operator') {
      const w = interval(ms(s.startedAt), ms(s.endedAt))
      if (w) waits.push(w); else unknownSteps++
      continue
    }
    const turn = interval(ms(s.startedAt), ms(s.endedAt))
    turns.push(turn)
    if (typeof s.durationMs === 'number') { seatMs += s.durationMs; if (!turn) unplacedMs += s.durationMs }
    else if (turn) seatMs += turn.to - turn.from
    else unknownSteps++
  }
  // A turn with a duration but no interval cannot be overlapped with anything; it counts whole.
  const agentMs = unionMs(turns.filter(Boolean)) + unplacedMs
  const suspensions = []
  // Completed waits are on decision steps; an open question is not answered
  // yet, so the engine has not folded it into any total.
  const completedWaits = [...waits]
  if (run.status === 'paused' && run.pause?.at) {
    const open = interval(ms(run.pause.at), ended)
    if (open) (asksAQuestion(run.pause) ? waits : suspensions).push(open)
  }
  // Each resume records when it happened and how long the run had stood.
  let basis = 'recorded'
  const resumes = (run.resumeHistory ?? []).filter((r) => typeof r.suspendedMs === 'number' && ms(r.at) != null)
  for (const r of resumes) suspensions.push(interval(ms(r.at) - r.suspendedMs, ms(r.at)))
  const recordedSuspensionMs = unionMs(suspensions)
  const overlappingSuspensionMs = overlapMs(suspensions, waits)
  let suspendedMs = recordedSuspensionMs - overlappingSuspensionMs
  // The engine folds every ANSWERED wait into controlSuspendedMs so the wall
  // clock excuses it; that part of the total is a wait already counted above.
  const control = typeof run.controlSuspendedMs === 'number' ? run.controlSuspendedMs : 0
  const waitsInControlTotalMs = Math.min(unionMs(completedWaits), Math.max(0, control - recordedSuspensionMs))
  if (!resumes.length && control > 0) {
    // An older record: one total, which may include answered questions but
    // never the question still open.
    basis = 'inferred'
    suspendedMs += Math.max(0, control - unionMs(completedWaits))
  }
  // Failure retries and check refreshes are recorded as totals only; a run is
  // never paused on a question while failed, so these cannot overlap a wait.
  suspendedMs += (run.inputRetrySuspendedMs ?? 0) + (run.checkRefreshSuspendedMs ?? 0)
  const operatorWaitMs = unionMs(waits)
  // Check time outside every seat turn is the run waiting on its checks. The
  // part of that which also lay inside a wait or a suspension is already
  // counted there, so only the rest leaves otherMs.
  const until = (c) => (checksUntil == null ? c : interval(c.from, Math.min(c.to, checksUntil)))
  const checks = [...checkIntervals(run), interval(liveCheckSince, now)].filter(Boolean).map(until).filter(Boolean)
  const checksMs = unionMs(checks)
  // A turn still in flight is a seat turn too, running until now; one that
  // already stopped and waits on a decision ran until it stopped.
  for (const p of Object.values(run.participants ?? {})) {
    const pending = p?.pendingInvocation
    if (pending) turns.push(interval(ms(pending.startedAt), ms(pending.stoppedAt) ?? ms(pending.answeredAt) ?? ended))
  }
  // Seat time a check may not be excused beside, beyond the answered turns: turns
  // that never answered, and a step the record cannot place (adopted after a
  // restart). These lean towards counting and go into no other figure.
  for (const t of run.interruptedTurns ?? []) turns.push(interval(ms(t.startedAt), ms(t.endedAt)))
  for (const s of run.steps ?? []) {
    if (s.role !== 'operator' && (ms(s.startedAt) == null || ms(s.endedAt) == null)) turns.push(interval(ms(s.startedAt) ?? started, ms(s.endedAt) ?? ms(s.adoptedAt) ?? ended))
  }
  const seatTurns = turns.filter(Boolean)
  const waitingForChecksMs = checksMs - overlapMs(checks, seatTurns)
  // Input-limit retries and check refreshes are recorded as totals, each with its span beside it.
  const retryStops = (run.failures ?? []).map((f) => interval(ms(f.retryStop?.from), ms(f.retryStop?.to)))
  const refreshStops = [run.checkRefresh, ...(run.checkRefreshHistory ?? [])].map((r) => interval(ms(r?.stop?.from), ms(r?.stop?.to)))
  const excluded = [...seatTurns, ...waits, ...suspensions, ...retryStops, ...refreshStops].filter(Boolean)
  const checksAloneMs = checksMs - overlapMs(checks, excluded)
  // What the totals excuse that no interval places (an older record): a check
  // may lie inside it, and only the wall clock's reading has to care.
  const placedStops = [...completedWaits, ...resumes.map((r) => interval(ms(r.at) - r.suspendedMs, ms(r.at))), ...retryStops, ...refreshStops].filter(Boolean)
  const unplacedStopsMs = Math.max(0, control + (run.inputRetrySuspendedMs ?? 0) + (run.checkRefreshSuspendedMs ?? 0) - unionMs(placedStops))
  const remainder = elapsedMs == null ? null : elapsedMs - agentMs - operatorWaitMs - suspendedMs - checksAloneMs
  return {
    elapsedMs, agentMs, seatMs, operatorWaitMs, suspendedMs, checksMs, waitingForChecksMs, checksAloneMs, unplacedStopsMs, driveSlotWaitMs: driveSlotWaitMs(run),
    ...(breakdown ? { checkBreakdown: checkBreakdown(run, checksAloneMs, excluded, until) } : {}),
    otherMs: remainder == null ? null : Math.max(0, remainder),
    // A negative remainder means the parts exceed the whole: the record is
    // inconsistent and the split must not be trusted for this run.
    inconsistentMs: remainder != null && remainder < 0 ? -remainder : 0,
    overlappingSuspensionMs,
    waitsInControlTotalMs,
    unknownSteps,
    basis,
    means: 'agent turns, waits on a question and suspensions are disjoint intervals unioned from the record (seatMs is the seats\' own time summed: concurrent reviewers each count); checksMs is the union of every recorded check run (overlap with seat turns counted once), waitingForChecksMs the part of it during which no seat turn ran (a turn cut, failed or lost counts as a seat turn until it stopped, a step adopted after a restart until it was adopted), checksAloneMs that part outside waits and stops, which the wall-clock budget excuses less unplacedStopsMs (suspension totals no interval places), and otherMs excludes it; driveSlotWaitMs is the check time spent waiting for a slot on a staging host, inside checksMs and, where no seat turn ran, inside waitingForChecksMs; a turn still in flight counts as a seat turn until now, and the engine\'s work between check runs stays in otherMs; overlappingSuspensionMs is recorded suspension that lay inside a wait and was counted as the wait; waitsInControlTotalMs is answered waiting the engine also folded into controlSuspendedMs, counted here once as waiting; suspendedMs "inferred" means an older record carried only a total; inconsistentMs > 0 means the parts exceed the elapsed time'
  }
}
