// Notifier part: the devices of an operator (subscribe, list, unsubscribe with what may still arrive) and the
// reading of one alert.
import crypto from 'node:crypto'
import { allowedEndpoint, TTL_SECONDS } from '../webpush.mjs'
import { questionWait, runWaits } from '../waits.mjs'
import { LIST_HORIZON_MS, itemLink, readLines, validKeys, completeReading, deviceOperator } from './basics.mjs'

export function devicesPart (nt) {
  // ---- subscriptions -------------------------------------------------------

  const view = (s) => ({ id: s.id, label: s.label, createdAt: s.createdAt, revokedAt: s.revokedAt ?? null })

  async function subscribe ({ operator, subscription, label = null }) {
    const endpoint = subscription?.endpoint
    if (!allowedEndpoint(endpoint)) throw Object.assign(new Error('That push endpoint is not on the allow-list (docs/operator-alerts.md)'), { status: 400 })
    const p256dh = subscription?.keys?.p256dh
    const auth = subscription?.keys?.auth
    if (!validKeys(p256dh, auth)) throw Object.assign(new Error('The subscription keys are malformed'), { status: 400 })
    // A browser with no name and no login is registered on its own, never in a registry shared with other devices.
    operator ??= deviceOperator(endpoint)
    // Only this explicit request opts in; a device revoked before gets a new subscription record.
    const existing = nt.subs.subscriptions.find((s) => s.endpoint === endpoint && !s.revokedAt)
    const record = existing ?? { id: crypto.randomUUID(), operator, endpoint, keys: { p256dh, auth }, label: String(label ?? 'browser').slice(0, 80), createdAt: nt.iso() }
    if (existing) Object.assign(existing, { operator, keys: { p256dh, auth } })
    else nt.subs.subscriptions.push(record)
    delete nt.subs.optedOut[operator]
    await nt.saveSubs()
    return view(record)
  }

  /** The operator's devices, and this browser's own subscription found by its endpoint, whoever it was registered to. */
  function list (operator, { endpoint = null } = {}) {
    const mine = operator ? nt.subs.subscriptions.filter((s) => s.operator === operator && !s.revokedAt) : []
    const device = endpoint ? nt.subs.subscriptions.find((s) => s.endpoint === endpoint && !s.revokedAt) ?? null : null
    return { optedOut: nt.optedOutAt(operator), subscriptions: mine.map(view), thisDevice: device ? view(device) : null, damaged: nt.damaged }
  }

  /**
   * Opt-out: the devices are marked revoked in memory as the first statement (no request starts after this), then
   * on disk, then the reply names what may still arrive (owner decision): sends the push service accepted, with the
   * time their 1-hour TTL ends; sends that got no answer, uncertain, with no time (the panel cannot see when the
   * push service received one); those of the last 2 hours are listed, older ones counted.
   */
  async function unsubscribe ({ operator = null, id = null, endpoint = null }) {
    const pick = (s) => endpoint ? s.endpoint === endpoint : id ? s.id === id && s.operator === operator : Boolean(operator) && s.operator === operator
    const targets = nt.subs.subscriptions.filter((s) => pick(s) && !s.revokedAt)
    for (const s of targets) nt.revoked.add(s.id)
    // A repeated opt-out is answered again in full (its earlier reply may have been lost), never refused.
    const known = nt.subs.subscriptions.filter(pick)
    if (!known.length && (id || endpoint)) throw Object.assign(new Error('No such subscription'), { status: 404 })
    const at = nt.iso()
    for (const s of targets) { s.revokedAt = at; s.revokedReason = 'opt-out' }
    if (!id && !endpoint && operator) nt.subs.optedOut[operator] = at
    // Written on every opt-out, a repeated one included: the first may have failed to write what memory already holds.
    await nt.saveSubs()
    const completedAt = nt.iso()
    const endpoints = new Set(known.map((s) => s.endpoint))
    const history = new Set(nt.subs.subscriptions.filter((s) => endpoints.has(s.endpoint)).map((s) => s.id))
    return { completedAt, revoked: targets.map(view), ...await mayStillArrive(history, completedAt) }
  }

  async function mayStillArrive (ids, completedAt) {
    const label = new Map(nt.subs.subscriptions.map((s) => [s.id, s.label]))
    const seen = new Set()
    const all = []
    for (const d of nt.state.pending.deliveries) {
      if (!ids.has(d.subscriptionId)) continue
      for (const a of d.attempts) { seen.add(nt.lineKey(d.deliveryId, a.n)); all.push({ ...a, subscriptionId: d.subscriptionId, alertId: d.alertId }) }
    }
    // History the panel cannot read in full is said to be so, never taken for empty.
    let historyUnavailable = null
    let logged = []
    try {
      // Read in the write queue, so an append in progress is never taken for damage.
      const read = await nt.serial(() => readLines(nt.files.deliveries))
      logged = read.lines
      if (read.damaged || read.torn) historyUnavailable = read.damaged ?? read.torn
      // Lost once, it stays lost: the lines it held are not in a file recreated since (no age resolves an uncertain send).
      else if (nt.state.historyLostAt) historyUnavailable = `deliveries.jsonl went missing (noticed ${nt.state.historyLostAt}) after sends were recorded in it`
      // Sends were recorded in it (known now, or by state.json across a restart), yet the file is gone: not an empty history.
      else if (read.missing && (nt.lineKeys.size || nt.state.sendsRecorded)) historyUnavailable = 'deliveries.jsonl is missing although sends were recorded in it'
    } catch (error) { historyUnavailable = `deliveries.jsonl could not be read (${error.code ?? error.message})` }
    for (const l of logged) {
      if (ids.has(l.subscriptionId) && !seen.has(nt.lineKey(l.deliveryId, l.n))) all.push(l)
    }
    const now = Date.parse(completedAt)
    const accepted = []
    const uncertain = []
    const older = { count: 0, oldestStartedAt: null }
    for (const a of all) {
      const entry = { device: label.get(a.subscriptionId) ?? 'device', alertId: a.alertId, attempt: a.n }
      if (a.outcome === 'accepted') {
        const latestArrival = new Date(Date.parse(a.endedAt) + TTL_SECONDS * 1000).toISOString()
        if (Date.parse(latestArrival) > now) accepted.push({ ...entry, endedAt: a.endedAt, latestArrival })
      } else if ((a.outcome === 'sending' && a.fetchStartedAt) || a.outcome === 'unanswered') {
        const startedAt = a.fetchStartedAt ?? a.persistedAt
        if (now - Date.parse(startedAt) <= LIST_HORIZON_MS) uncertain.push({ ...entry, startedAt, cause: a.outcome === 'sending' ? 'in-flight' : a.cause })
        else {
          older.count++
          if (!older.oldestStartedAt || startedAt < older.oldestStartedAt) older.oldestStartedAt = startedAt
        }
      }
    }
    return { accepted, uncertain, uncertainOlder: older, historyUnavailable }
  }

  // ---- reading alerts --------------------------------------------------------

  async function findAlert (alertId) {
    const pendingAlert = nt.state.pending.alerts.find((a) => a.alertId === alertId)
    if (pendingAlert) return pendingAlert
    return (await readLines(nt.files.alerts)).lines.find((a) => a.alertId === alertId) ?? null
  }

  /**
   * Each item of an alert, with where it is now. The inbox reading says what waits; an item it does not list is
   * read from its own record: the exact run (journal finding included; a packed issue's run from its bundle) or the
   * supervisor's question. Only a record that says so makes an item handled: a wait the record still holds open is
   * waiting, and one nothing can be read for while the inbox reading was incomplete is unknown, never handled.
   */
  async function alert (alertId) {
    const found = await findAlert(alertId)
    if (!found) return null
    const read = await nt.readItems()
    const complete = completeReading(read)
    const waiting = new Set(read.items.map((i) => i.key).filter(Boolean))
    const items = []
    for (const item of found.items) {
      const out = { key: item.key, kind: item.kind, project: item.project, issueId: item.issueId, runId: item.runId, questionId: item.questionId, enteredAt: item.enteredAt, link: itemLink(item) }
      if (waiting.has(item.key)) { items.push({ ...out, state: 'waiting' }); continue }
      // No record of its own: a cycle started since, or the reminder was turned off.
      if (item.kind === 'verification-due') {
        items.push(read.reminderRead === false ? { ...out, state: 'unknown' } : { ...out, state: 'handled', handled: { at: null, by: null, how: null, basis: 'not-recorded' } })
        continue
      }
      let row = null
      if (item.kind === 'supervisor-question') {
        const q = nt.getQuestion(item.questionId)
        if (!q) { items.push({ ...out, state: complete ? 'retired' : 'unknown' }); continue }
        row = questionWait(q)
      } else {
        const got = await nt.readRun(item.project, item.issueId, item.runId).catch(() => null)
        const run = got?.run ?? null
        if (run) {
          // A record of the wrong shape is this item's problem alone: it reads "unreadable", keeping its link, and
          // the other items of the alert are resolved as usual.
          try {
            row = runWaits(run, { project: item.project, issueId: item.issueId }).find((r) => r.key === item.key) ?? null
          } catch (error) {
            items.push({ ...out, state: 'unreadable', reason: `the run record cannot be read (${error.message})` })
            continue
          }
          out.current = { status: run.status ?? null, blockedReason: run.blockedReason ?? null, recoveryRequired: run.recovery?.required === true || run.blockedReason === 'recovery-required', packed: Boolean(got.packed) }
        }
      }
      if (row?.handledBasis === 'pending') items.push({ ...out, state: 'waiting' })
      else if (row) items.push({ ...out, state: 'handled', handled: { at: row.handledAt, by: row.by, how: row.how, basis: row.handledBasis } })
      // The run was read and holds no such wait any more: handled, though no record says when.
      else if (out.current) items.push({ ...out, state: 'handled', handled: { at: null, by: null, how: null, basis: 'not-recorded' } })
      // Its record could not be read: what became of it is not known, whatever the inbox listed.
      else items.push({ ...out, state: 'unknown' })
    }
    return { alertId: found.alertId, createdAt: found.createdAt, items }
  }

  /** Accepted alerts per waiting key, for time-to-response (read after start's repair, so a cut-off line is counted). */
  async function alertedKeys () {
    const keys = new Map()
    for (const l of (await readLines(nt.files.deliveries)).lines) {
      if (l.outcome !== 'accepted') continue
      for (const k of l.keys ?? []) if (!keys.has(k) || l.endedAt < keys.get(k)) keys.set(k, l.endedAt)
    }
    return keys
  }

  return { subscribe, list, unsubscribe, alert, alertedKeys }
}
