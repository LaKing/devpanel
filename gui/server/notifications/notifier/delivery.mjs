// Notifier part: from a waiting item to a sent alert: the scan of the inbox, the grouping of arrivals, one attempt
// per device, and the timer's tick.
import crypto from 'node:crypto'
import { TIMEOUT_MS } from '../webpush.mjs'
import { ALERT_KINDS, isTerminal, alertPayload, completeReading } from './basics.mjs'

export function deliveryPart (nt) {
  async function scan () {
    const startedAt = nt.clock.now()
    nt.lastScanAt = startedAt
    nt.nudged = false
    const read = await nt.readItems()
    nt.lastRead = { at: nt.iso(), complete: completeReading(read), keys: new Set(read.items.map((i) => i.key).filter(Boolean)) }
    if (nt.lastRead.complete) nt.lastCompleteScanAt = startedAt
    const fresh = []
    const seenBefore = Object.keys(nt.state.seen).length
    for (const item of read.items) {
      if (!item.key || !ALERT_KINDS.has(item.kind) || nt.state.seen[item.key]) continue
      nt.state.seen[item.key] = nt.iso()
      // Only a wait that began, by its own record, after alerts were installed is new; the rest is the baseline.
      if (item.enteredBasis === 'recorded' && item.enteredAt >= nt.state.installedAt) {
        fresh.push({ key: item.key, kind: item.kind, project: item.project ?? null, issueId: item.issueId ?? null, runId: item.runId ?? null, questionId: item.questionId ?? null, enteredAt: item.enteredAt })
      }
    }
    if (fresh.length) {
      nt.state.group ??= { openedAt: nt.iso(), deadline: nt.clock.now() + nt.groupMs, items: [] }
      nt.state.group.items.push(...fresh)
    }
    if (Object.keys(nt.state.seen).length !== seenBefore) await nt.saveState()
  }

  async function flushGroup () {
    // Closed on a reading that began once the window had ended and read every source: an item that started waiting
    // inside the window is then in it, whatever a nudge, a slow scan or an unreadable project or run did. But never
    // later than maxGroupWaitMs past the window: then the items read so far go out, and an item found later goes in
    // an alert of its own (a split the at-least-once decision accepts), so one unreadable source stalls nobody.
    if (!nt.state.group || nt.state.group.deadline > nt.clock.now()) return
    const overdue = nt.clock.now() >= nt.state.group.deadline + nt.maxGroupWaitMs
    if (!overdue && nt.lastCompleteScanAt < nt.state.group.deadline) return
    if (overdue && nt.lastCompleteScanAt < nt.state.group.deadline) nt.log(`notifications: an alert of ${nt.state.group.items.length} item(s) goes out after waiting ${nt.maxGroupWaitMs / 1000} s for a complete reading`)
    const alert = { alertId: crypto.randomUUID(), createdAt: nt.iso(), items: nt.state.group.items }
    const payload = alertPayload(alert)
    nt.state.pending.alerts.push(alert)
    for (const s of nt.subs.subscriptions) {
      if (s.revokedAt || nt.optedOutAt(s.operator)) continue
      nt.state.pending.deliveries.push({ deliveryId: crypto.randomUUID(), alertId: alert.alertId, subscriptionId: s.id, operator: s.operator, keys: alert.items.map((i) => i.key), payload, attempts: [], connectRetries: 0, nextAt: 0 })
    }
    nt.state.group = null
    await nt.saveState()
    await nt.appendAlertLine(alert)
    nt.state.pending.alerts = nt.state.pending.alerts.filter((a) => a.alertId !== alert.alertId)
    await nt.saveState()
  }

  async function attempt (d) {
    nt.running.add(d.deliveryId)
    try {
      const sub = nt.subs.subscriptions.find((s) => s.id === d.subscriptionId)
      const a = { n: d.attempts.length + 1, persistedAt: nt.iso(), outcome: 'sending' }
      d.attempts.push(a)
      await nt.saveState()
      // The revocation check and the request start run in this one tick: an opt-out either came first and nothing
      // is sent, or the request had already started and the opt-out reply names it.
      let pending = null
      if (!sub || nt.revoked.has(d.subscriptionId)) {
        Object.assign(a, { outcome: 'skipped-revoked', endedAt: nt.iso() })
        d.ending = 'skipped-revoked'
      } else {
        a.fetchStartedAt = nt.iso()
        try { pending = nt.transport.send(sub, d.payload, { timeoutMs: TIMEOUT_MS }) } catch (error) {
          // Thrown before any request was made (the payload could not be encrypted for this subscription).
          pending = Promise.resolve({ outcome: 'failed', status: null, error: error.message, endedAt: nt.iso() })
        }
      }
      if (pending) {
        const result = await pending
        Object.assign(a, { outcome: result.outcome, endedAt: result.endedAt ?? nt.iso(), ...(result.status != null ? { status: result.status } : {}), ...(result.cause ? { cause: result.cause } : {}), ...(result.error ? { error: result.error } : {}) })
        if (result.outcome === 'connect-error') {
          d.connectRetries = (d.connectRetries ?? 0) + 1
          d.nextAt = nt.clock.now() + 5000 * 2 ** (d.connectRetries - 1)
        }
        if (result.outcome === 'gone' && sub && !sub.revokedAt) {
          // The push service says this subscription no longer exists.
          sub.revokedAt = nt.iso(); sub.revokedReason = 'gone'; nt.revoked.add(sub.id)
          await nt.saveSubs()
        }
      }
      await nt.saveState()
      await nt.appendAttemptLine(d, a)
      await nt.pruneIfDone(d)
    } finally { nt.running.delete(d.deliveryId) }
  }

  function dispatch () {
    if (nt.damaged) return []
    const started = []
    for (const d of nt.state.pending.deliveries) {
      if (nt.running.has(d.deliveryId) || isTerminal(d) || (d.nextAt ?? 0) > nt.clock.now()) continue
      // A resend (after a restart) only while someone can still use it: not for an alert whose items were all handled.
      if (d.attempts.length && nt.lastRead?.complete && d.keys.every((k) => !nt.lastRead.keys.has(k))) {
        d.ending = 'superseded'
        started.push(nt.saveState().then(() => nt.pruneIfDone(d)).catch((error) => nt.log(`notifications: delivery ${d.deliveryId}: ${error.message}`)))
        continue
      }
      // A failed worker (a state write, a malformed subscription) is logged, never left to escape the server's timer.
      started.push(attempt(d).catch((error) => nt.log(`notifications: delivery ${d.deliveryId}: ${error.message}`)))
    }
    return started
  }

  // Ticks never overlap: a call while one runs gets that one (its sends too, when it was asked to wait for them).
  function tick ({ wait = false } = {}) {
    if (nt.ticking) return nt.ticking
    nt.ticking = (async () => {
      // A group never closes on a reading older than its window: items that began inside it are read first.
      const closing = nt.state.group && nt.state.group.deadline <= nt.clock.now() && nt.lastCompleteScanAt < nt.state.group.deadline
      if (nt.nudged || closing || nt.clock.now() - nt.lastScanAt >= nt.scanMs) await scan()
      await flushGroup()
      const sends = dispatch()
      if (wait) await Promise.all(sends)
    })().finally(() => { nt.ticking = null })
    return nt.ticking
  }

  return { tick }
}
