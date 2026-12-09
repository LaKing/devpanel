// Top-level supervisor part: the review-rounds wake: admitting a run's non-approving round as an event, and
// its delivery record on the owned run.
import { reviewRoundsEvent } from '../supervisor-summary.mjs'
import { alwaysWakes } from '../decisions/wake-filter.mjs'

export function reviewWakesPart (ts) {
  /*
   * The review-rounds wake (docs/top-level-supervisor.md "When a review loop does not converge"): a review loop of an
   * owned run reached a configured count of non-approving rounds (engine.mjs recordReviewRounds). One event per run,
   * loop and count, admitted once; its record on the owned run says queued, sent (claimed by a call) or delivered (the
   * call's reply is in the chat). Delivery is at-least-once: a claim no accepted reply answers is owed again.
   */
  function ownedEntry (e) { return ts.state.ownedRuns.find((r) => r.runId === e.runId && r.project === e.project && r.issueId === e.issueId) }

  function reviewWakeEvents (event, carried = []) { return [event, ...carried.map((d) => d.event)].filter((e) => e?.type === 'review-rounds') }

  /** A dequeued event whose call was never made: back at the front of the queue, its carried entries still held. */
  function giveBack (event, carried) {
    markReviewWakes(reviewWakeEvents(event, carried), { state: 'queued', invocationId: null })
    delete event.deferred
    ts.state.queue.unshift(event)
    ts.currentInvocation = null
  }

  /*
   * reviewWakes is keyed by phase id. The strategy schema allows lowercase letters, digits and hyphens, so `constructor`
   * is a legal id that names an inherited member (the tests also try `toString` and `__proto__`, which the schema refuses):
   * read only own properties and write by definition, so no key reaches Object.prototype or an inherited member.
   */
  function ownKey (o, k) { return o != null && Object.hasOwn(o, k) ? o[k] : undefined }

  function setOwnKey (o, k, v) { Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); return v }

  function reviewWake (r, phase, threshold) { return ownKey(ownKey(r?.reviewWakes, phase), threshold) }

  function markReviewWakes (events, patch) {
    for (const e of events) {
      const rec = reviewWake(ownedEntry(e), e.phase, e.threshold)
      if (rec) Object.assign(rec, patch)
    }
  }

  function dropReviewWake (e) {
    const byPhase = ownKey(ownedEntry(e)?.reviewWakes, e.phase)
    if (byPhase && Object.hasOwn(byPhase, e.threshold)) delete byPhase[e.threshold]
  }

  async function goneReviewWake (e) {
    if (!ownedEntry(e)) return true
    try { await ts.tools.getRun(e.project, e.issueId, e.runId, { monitoring: true }); return false } catch (error) { return error?.status === 404 }
  }

  function acceptedReply (invocationId) { return ts.chat.entries.some((m) => m.role === 'assistant' && m.invocationId === invocationId && !m.discarded) }

  function reviewWakeWaiting (eventId) { return ts.state.queue.some((e) => e?.eventId === eventId) || (ts.state.deferred ?? []).some((d) => d.event?.eventId === eventId) }

  /** A record claimed by a call that is not in flight: delivered if that call's reply is in the chat, else owed again. */
  function resolveReviewWakes () {
    for (const r of ts.state.ownedRuns ?? []) {
      for (const byPhase of Object.values(r.reviewWakes ?? {})) {
        for (const rec of Object.values(byPhase)) {
          if (rec.state !== 'sent' || (ts.currentInvocation !== null && rec.invocationId === ts.currentInvocation)) continue
          if (acceptedReply(rec.invocationId)) Object.assign(rec, { state: 'delivered' })
          else Object.assign(rec, { state: 'queued', invocationId: null })
        }
      }
    }
  }

  /** The run's crossings: each recorded non-approving round whose count is a configured threshold. */
  function reviewCrossings (current) {
    const thresholds = ts.reviewRoundWakes() ?? []
    return (current.reviewRounds ?? []).filter((row) => !row.approved && thresholds.includes(row.nonApproving))
  }

  /** The event and its record, inserted together with no await, and the save that first holds them (admission awaits it). */
  function insertReviewWake (r, current, row) {
    const event = reviewRoundsEvent(current, row.phase, row, row.nonApproving)
    if (!alwaysWakes(event)) return null
    event.admittedAt = new Date().toISOString()
    ts.state.queue.push(event)
    const byPhase = ownKey(r.reviewWakes ??= {}, row.phase) ?? setOwnKey(r.reviewWakes, row.phase, {})
    setOwnKey(byPhase, row.nonApproving, { state: 'queued', eventId: event.eventId, admittedAt: event.admittedAt })
    const written = ts.save()
    ts.recordWrites.set(event.eventId, written)
    written.then(() => { if (ts.recordWrites.get(event.eventId) === written) ts.recordWrites.delete(event.eventId) }, () => {})
    return event
  }

  /** Admit every crossing of this run that has no record yet; one with a record was admitted before. */
  function noticeReviewRounds (r, current) {
    const crossings = reviewCrossings(current)
    for (const row of crossings) if (!reviewWake(r, row.phase, row.nonApproving)) insertReviewWake(r, current, row)
    return crossings
  }

  /** An owed event (queued, but in neither the queue nor the deferred list) goes back as the same event; never admitted twice. */
  function restoreReviewWakes (r, current) {
    for (const [phase, byPhase] of Object.entries(r.reviewWakes ?? {})) {
      for (const [threshold, rec] of Object.entries(byPhase)) {
        if (rec.state !== 'queued' || reviewWakeWaiting(rec.eventId)) continue
        const row = (current.reviewRounds ?? []).find((x) => x.phase === phase && !x.approved && x.nonApproving === Number(threshold))
        if (!row) { delete byPhase[threshold]; console.warn('review-rounds event dropped: its round is no longer recorded', { runId: r.runId, phase, threshold }); continue }
        const event = reviewRoundsEvent(current, phase, row, Number(threshold))
        event.admittedAt = rec.admittedAt
        ts.state.queue.push(event)
        rec.redeliveries = (rec.redeliveries ?? 0) + 1
      }
    }
  }

  /**
   * The engine recorded a run's non-approving round (supervisor.mjs onReviewRounds): its threshold events are admitted
   * past the wake filter and the state write holding them is awaited, outside the poll and its advisory calls, before
   * the engine goes on. Not owned or not active: nothing is admitted here (a later poll after Start catches up).
   */
  // Admissions in flight: shutdown waits for them before the owner lock is released (one writer of state.json).
  const admissions = new Set()

  function admitReviewRounds (args) {
    const admission = admitOnce(args)
    admissions.add(admission)
    admission.finally(() => admissions.delete(admission)).catch(() => {})
    return admission
  }

  async function admitOnce ({ project, issueId, runId, rows = null }) {
    if (ts.closing) return { state: 'inactive' }
    if (!ownedEntry({ project, issueId, runId })) return { state: 'not-owned' }
    if (!['active', 'working'].includes(ts.state.status)) return { state: 'inactive' }
    const current = await ts.tools.getRun(project, issueId, runId, { monitoring: true })
    // A shutdown or stop that began during the read: nothing is changed or saved any more.
    if (ts.closing || !['active', 'working'].includes(ts.state.status)) return { state: 'inactive' }
    const r = ownedEntry({ project, issueId, runId })
    if (!r) return { state: 'not-owned' }
    const keys = rows ? new Set(rows.map((x) => x.key)) : null
    const due = noticeReviewRounds(r, current).filter((row) => !keys || keys.has(row.key))
    if (!due.length) return { state: 'nothing-due' }
    await Promise.all(due.map((row) => ts.recordWrites.get(`review-rounds:${runId}:${row.phase}:${row.nonApproving}`)))
    ts.kick()
    return { state: 'admitted', thresholds: due.map((row) => row.nonApproving) }
  }

  return {
    reviewWakeEvents, giveBack, markReviewWakes, dropReviewWake, goneReviewWake, resolveReviewWakes, noticeReviewRounds, restoreReviewWakes,
    admissions, admitReviewRounds
  }
}
