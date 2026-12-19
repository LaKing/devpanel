import fs from 'node:fs/promises'
import path from 'node:path'
import { FINAL, readJson, readLines } from './notifier/basics.mjs'
import { recordsPart } from './notifier/records.mjs'
import { deliveryPart } from './notifier/delivery.mjs'
import { devicesPart } from './notifier/devices.mjs'
export { isTerminal, alertPayload, itemLink, validKeys } from './notifier/basics.mjs'

/*
 * Operator alerts (docs/operator-alerts.md): a server-owned notifier that reads the Needs attention inbox's own
 * classification (attention.mjs attentionItems), and when an item newly starts waiting (an owner question, a
 * supervisor question, a run that newly needs recovery, a full verification that fell due) sends one grouped Web Push alert to every opted-in device.
 *
 * Files under <issues>/.notifications/:
 *   subscriptions.json  devices, each with its operator; revocations and per-operator opt-outs
 *   state.json          installedAt, seen (permanent: a key alerts once), the open group, pending alerts and deliveries
 *   alerts.jsonl        every alert, permanent (an alert link keeps resolving)
 *   deliveries.jsonl    one line per finished send attempt, keyed {deliveryId, n}
 *   vapid.json          the panel's VAPID key pair (webpush.mjs), 0600
 *
 * Delivery is at least once (owner decision): a send cut off by a restart is sent again; a duplicate is accepted.
 */

export function createNotifier ({ dir, readItems, transport, readRun = async () => null /* → { run, packed } */, getQuestion = () => null,
  clock = { now: () => Date.now() }, setTimer = setInterval, clearTimer = clearInterval, groupMs = 10000, maxGroupWaitMs = 60000, scanMs = 15000, tickMs = 1000, log = () => {} }) {
  // What this function shares with its parts (./notifier/): parameters first, then its own state and functions,
  // then each part's (installed below, before the set-up code that calls them). A part reads all of it as `nt.name`.
  const nt = { readItems, transport, readRun, getQuestion, clock, groupMs, maxGroupWaitMs, scanMs, log }
  const files = { subs: path.join(dir, 'subscriptions.json'), state: path.join(dir, 'state.json'), alerts: path.join(dir, 'alerts.jsonl'), deliveries: path.join(dir, 'deliveries.jsonl') }
  const iso = () => new Date(clock.now()).toISOString()
  // optedOut has no prototype and is read only through own keys: an operator named like an Object property
  // (constructor, __proto__) is an operator, never an inherited opt-out.
  const operatorMap = (from) => Object.assign(Object.create(null), from ?? {})
  const optedOutAt = (operator) => (operator != null && Object.hasOwn(nt.subs.optedOut, operator) ? nt.subs.optedOut[operator] : null)
  nt.subs = { subscriptions: [], optedOut: operatorMap() }
  nt.state = null
  let timer = null
  nt.ticking = null
  nt.lastScanAt = 0
  nt.lastCompleteScanAt = 0  // when the last scan that read every source began
  nt.nudged = true
  nt.lastRead = null
  nt.damaged = null
  const revoked = new Set()
  const lineKeys = new Set()
  const alertIds = new Set()
  const running = new Set()

  nt.queue = Promise.resolve()

  Object.assign(nt, { files, iso, optedOutAt, revoked, lineKeys, alertIds, running })
  Object.assign(nt, recordsPart(nt), deliveryPart(nt), devicesPart(nt))
  const { saveState, lineKey, appendAttemptLine, appendAlertLine, pruneIfDone, tick, subscribe, list, unsubscribe, alert, alertedKeys } = nt

  async function start () {
    await fs.mkdir(dir, { recursive: true })
    // Only a file that does not exist reads as empty: any other failure stops the notifier here, before anything
    // is written, so a read error can never replace the devices, the seen keys or the pending sends.
    nt.subs = await readJson(files.subs, nt.subs)
    nt.subs.optedOut = operatorMap(nt.subs.optedOut)
    for (const s of nt.subs.subscriptions) if (s.revokedAt) revoked.add(s.id)
    nt.state = await readJson(files.state, null)
    if (!nt.state) { nt.state = { installedAt: iso(), seen: {}, group: null, pending: { alerts: [], deliveries: [] } }; await saveState() }
    const deliveries = await readLines(files.deliveries, { repair: true })
    const alerts = await readLines(files.alerts, { repair: true })
    nt.damaged = deliveries.damaged ?? alerts.damaged ?? null
    if (nt.damaged) log(`notifications: ${nt.damaged}; sends are stopped until it is repaired`)
    for (const l of deliveries.lines) lineKeys.add(lineKey(l.deliveryId, l.n))
    for (const a of alerts.lines) alertIds.add(a.alertId)
    // Evidence that sends were made survives the log itself: a missing deliveries.jsonl is then never an empty history.
    if (lineKeys.size && !nt.state.sendsRecorded) nt.state.sendsRecorded = true
    // Lines were written once and the file is gone: that stays known (historyLostAt) after the repair below
    // recreates the file with other attempts' lines.
    if (deliveries.missing && nt.state.sendsRecorded && !nt.state.historyLostAt) {
      nt.state.historyLostAt = iso()
      log('notifications: deliveries.jsonl is missing although sends were recorded in it; opt-out replies will say so')
    }
    // An alert whose line a crash cut short is written now (it was in state.json first).
    for (const alert of nt.state.pending.alerts) await appendAlertLine(alert)
    nt.state.pending.alerts = []
    for (const d of nt.state.pending.deliveries) {
      for (const a of d.attempts) {
        // Cut off before or during its request: whether the push service got it cannot be known.
        if (a.outcome === 'sending') Object.assign(a, { outcome: 'unanswered', cause: 'restart', endedAt: null })
      }
    }
    await saveState()
    // Every finished attempt in state gets its line, at most once by key; then whatever is over leaves state.
    for (const d of [...nt.state.pending.deliveries]) {
      for (const a of d.attempts) if (FINAL.has(a.outcome)) await appendAttemptLine(d, a)
      await pruneIfDone(d)
    }
    timer = setTimer(() => { tick().catch((error) => log(`notifications: ${error.message}`)) }, tickMs)
  }

  function stop () { if (timer) clearTimer(timer); timer = null }

  function nudge () { nt.nudged = true }

  return {
    start, stop, nudge, tick, subscribe, unsubscribe, list, alert, alertedKeys,
    installedAt: () => nt.state?.installedAt ?? null,
    publicKey: () => transport.publicKey?.() ?? null,
    // For tests: the in-memory revocation set and state, as the dispatch reads them.
    _state: () => nt.state
  }
}
