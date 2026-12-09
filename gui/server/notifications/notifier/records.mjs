// Notifier part: what it writes: its state, the subscriptions, and the lines of attempts and alerts.
import fs from 'node:fs/promises'
import { appendDurable, writeJson } from '../../runtime/persistence.mjs'
import { FINAL, isTerminal } from './basics.mjs'

export function recordsPart (nt) {
  const serial = (fn) => { const next = nt.queue.then(fn, fn); nt.queue = next.catch(() => {}); return next }

  const saveState = () => serial(() => writeJson(nt.files.state, nt.state))

  const saveSubs = () => serial(() => writeJson(nt.files.subs, nt.subs))

  const lineKey = (deliveryId, n) => `${deliveryId}:${n}`

  // Inside the write queue: state.json is written directly (saveState would wait on this very queue).
  const markHistoryLost = async () => {
    if (nt.state.historyLostAt) return
    nt.state.historyLostAt = nt.iso()
    nt.log(`notifications: deliveries.jsonl went missing after sends were recorded in it; opt-out replies will say so`)
    await writeJson(nt.files.state, nt.state)
  }

  const appendAttemptLine = (d, a) => serial(async () => {
    const key = lineKey(d.deliveryId, a.n)
    if (nt.lineKeys.has(key)) return
    // Lines were written and the file is gone: recreating it below must not make the lost sends look like none.
    if (nt.lineKeys.size && await fs.access(nt.files.deliveries).then(() => false, (error) => error.code === 'ENOENT')) await markHistoryLost()
    await appendDurable(nt.files.deliveries, JSON.stringify({ deliveryId: d.deliveryId, alertId: d.alertId, subscriptionId: d.subscriptionId, operator: d.operator, keys: d.keys, ...a }) + '\n')
    nt.lineKeys.add(key)
    // Evidence that lines exist, kept in state.json: a log missing at a later start is then a lost history.
    if (!nt.state.sendsRecorded) { nt.state.sendsRecorded = true; await writeJson(nt.files.state, nt.state) }
  })

  const appendAlertLine = (alert) => serial(async () => {
    if (nt.alertIds.has(alert.alertId)) return
    await appendDurable(nt.files.alerts, JSON.stringify(alert) + '\n')
    nt.alertIds.add(alert.alertId)
  })

  /** A delivery leaves state only once it is over and every finished attempt has its line in deliveries.jsonl. */
  async function pruneIfDone (d) {
    if (!isTerminal(d) || !d.attempts.filter((a) => FINAL.has(a.outcome)).every((a) => nt.lineKeys.has(lineKey(d.deliveryId, a.n)))) return
    nt.state.pending.deliveries = nt.state.pending.deliveries.filter((x) => x !== d)
    await saveState()
  }

  return { serial, saveState, saveSubs, lineKey, appendAttemptLine, appendAlertLine, pruneIfDone }
}
