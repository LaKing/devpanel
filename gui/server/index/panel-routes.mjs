// Server routes: live agents, operator alerts, decisions and the pre-gate, model availability, playbooks with
// their seats and previews, and the read-only views of an issue's runs (list, detail, live output).
import path from 'node:path'
import { getIssue, listIssues } from '../issues.js'
import * as issues from '../issues.js'
import { collectWaits, supervisorQuestionHistory } from '../notifications/waits.mjs'
import { projectPath } from '../project-path.mjs'
import { unreadableRunRecords } from '../runtime/launch.mjs'
import { getRun, listPlaybooks, listRuns, preview, readLiveOutput } from '../runs-api.mjs'
import { selectStagedRelease } from '../release-selection.mjs'
import { CONFIG_ROOT } from '../decisions/index.mjs'
import { loadConfig } from '../config/load.mjs'
import { playbookSeats, savePlaybookSeats } from '../playbook-seats.mjs'
import { decisionProviderStatus } from '../decisions/advisor.mjs'
import { triageAgreement } from '../decisions/triage-shadow.mjs'
import { availabilityReport } from '../availability-api.mjs'
import { parseLiveQuery as liveQuery } from '../runtime/store.mjs'

export function panelRoutes (ctx) {
  // ---- operator alerts (docs/operator-alerts.md) -----------------------------
  // The notifier is created at startup, after the top-level supervisor; until then these answer 503.
  ctx.notifier = null

  // Who a device belongs to: the login, else the name given; with neither, nobody (the device is registered on its own).
  const alertOperator = (req) => req.actor ?? ((typeof req.body?.actor === 'string' && req.body.actor.trim()) || (typeof req.query?.actor === 'string' && req.query.actor.trim()) || null)

  const alertEndpoint = (req) => (typeof req.query?.endpoint === 'string' && req.query.endpoint) || (typeof req.body?.endpoint === 'string' && req.body.endpoint) || null

  const requireNotifier = () => { if (!ctx.notifier) throw Object.assign(new Error('alerts are not ready yet'), { status: 503 }); return ctx.notifier }

  ctx.app.get('/api/notifications', ctx.route(async (req, res) => res.json({ publicKey: requireNotifier().publicKey(), operator: alertOperator(req), ...ctx.notifier.list(alertOperator(req), { endpoint: alertEndpoint(req) }) })))

  ctx.app.post('/api/notifications/subscriptions', ctx.route(async (req, res) => res.status(201).json(await requireNotifier().subscribe({ operator: alertOperator(req), subscription: req.body?.subscription, label: req.body?.label }))))

  ctx.app.delete('/api/notifications/subscriptions', ctx.route(async (req, res) => {
    const operator = alertOperator(req)
    if (!operator) return res.status(400).json({ error: 'name whose devices to turn off, or turn off this device' })
    res.json(await requireNotifier().unsubscribe({ operator }))
  }))

  // This browser's own subscription, found by its push endpoint, whatever name it was registered under.
  ctx.app.post('/api/notifications/device/off', ctx.route(async (req, res) => {
    const endpoint = alertEndpoint(req)
    if (!endpoint) return res.status(400).json({ error: 'endpoint is required' })
    res.json(await requireNotifier().unsubscribe({ endpoint }))
  }))

  ctx.app.delete('/api/notifications/subscriptions/:id', ctx.route(async (req, res) => res.json(await requireNotifier().unsubscribe({ operator: alertOperator(req), id: req.params.id }))))

  ctx.app.get('/api/notifications/alerts/:alertId', ctx.route(async (req, res) => {
    const found = /^[0-9a-f-]{36}$/.test(req.params.alertId) ? await requireNotifier().alert(req.params.alertId) : null
    if (!found) return res.status(404).json({ error: 'no such alert' })
    res.json(found)
  }))

  ctx.app.get('/api/notifications/events', ctx.route(async (req, res) => {
    const n = requireNotifier()
    res.json(await collectWaits({ listProjects: issues.listProjects, listIssues: issues.listIssues, readRunRecords: (p, i, options) => issues.readRunRecords(p, i, { ...options, journal: true }),
      questions: await supervisorQuestionHistory(process.env.DEVPANEL_SUPERVISOR_DIR ?? path.join(issues.ISSUES_DIR, '.supervisor')), alerted: await n.alertedKeys(), installedAt: n.installedAt(),
      from: typeof req.query.from === 'string' ? req.query.from : null, to: typeof req.query.to === 'string' ? req.query.to : null }))
  }))

  ctx.app.get('/api/agents', ctx.route(async (_req, res) => {
    res.json(await ctx.supervisor.liveAgents())
  }))

  // The decision provider's row on the availability page: configuration, key usability, hold, last call.
  const decisionProviders = () => decisionProviderStatus({
    loadProvider: ctx.loadProvider, store: ctx.supervisor.availability, advisors: [ctx.advisor, ctx.wakeAdvisor],
    usage: (() => { try { return ctx.topSupervisor?.decisionSpending?.().ledger.usage() ?? null } catch { return null } })()
  })

  // Models this host has seen exhausted, with their recorded reset. A start that
  // names one is refused with 409 until the record expires or an operator clears it.
  ctx.app.get('/api/availability', ctx.route(async (_req, res) => {
    res.json(await availabilityReport({ store: ctx.supervisor.availability, performance: ctx.modelPerformance, configRoot: process.env.DEVPANEL_CONFIG_ROOT, decisionProviders }))
  }))

  // Explicit operator action: one bounded hello-world call per eligible model.
  ctx.app.post('/api/availability/refresh', ctx.route(async (_req, res) => {
    await ctx.modelPerformance.refresh()
    res.status(202).json(await availabilityReport({ store: ctx.supervisor.availability, performance: ctx.modelPerformance, configRoot: process.env.DEVPANEL_CONFIG_ROOT, decisionProviders }))
  }))

  // An operator's own hold: "this model is out until <instant>", for a quota the
  // provider announced but no run has hit yet.
  ctx.app.post('/api/availability/:model', ctx.route(async (req, res) => {
    const { until, reason, actor } = req.body ?? {}
    if (typeof until !== 'string' || !until) throw Object.assign(new Error('until (an ISO instant) is required'), { status: 400 })
    if (typeof actor !== 'string' || !actor.trim()) throw Object.assign(new Error('the actor must be named'), { status: 400 })
    const record = await ctx.supervisor.availability.recordExhausted({ modelId: req.params.model, reason: reason?.trim() || `operator hold by ${actor.trim()}`, until, actor: actor.trim() })
    res.status(201).json(record)
  }))

  ctx.app.delete('/api/availability/:model', ctx.route(async (req, res) => {
    const cleared = await ctx.supervisor.availability.clear(req.params.model)
    res.json({ model: req.params.model, cleared })
  }))

  // One short real request to the decision provider (a fraction of a cent), on the ledger like
  // any other ask. A hold refuses it like any other ask; the page says so.
  ctx.app.post('/api/decisions/probe', ctx.route(async (_req, res) => {
    const record = await ctx.advisor.ask({
      dir: path.join(issues.ISSUES_DIR, '.supervisor', 'decisions'),
      purpose: 'probe',
      subject: { probe: 'availability-page' },
      // The instant makes every probe its own question; a probe is never answered from a record.
      state: { probe: 'availability check', at: new Date().toISOString(), text: 'Water boils at 100 degrees Celsius at sea level.' },
      questions: { ok: { type: 'noul', instructions: 'Does the text say that water boils at 100 degrees Celsius at sea level?' } }
    })
    res.json({ record, providers: await decisionProviders() })
  }))

  // How the Triage pre-gate's answers agree with what Triage and operators did (docs/decisions.md).
  ctx.app.get('/api/decisions/triage-shadow', ctx.route(async (_req, res) => {
    const config = await ctx.loadProvider()
    res.json(await triageAgreement({ issues, threshold: config?.threshold ?? null }))
  }))

  /*
   * Who can assess an issue: the active decision provider, and every verified
   * roster model at any effort it supports. Unverified models are listed but not
   * offered, as for runs; a model on hold says until when.
   */
  async function assessors () {
    const config = await ctx.loadProvider().catch(() => null)
    const { roster } = await loadConfig({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT })
    const models = []
    for (const m of roster.values()) {
      // A lookup that failed is not "no hold": availabilityError says so, and the panel treats the model as unconfirmed.
      let hold = null
      let availabilityError = null
      try { hold = await ctx.supervisor.availability.check(m.id) } catch (error) { availabilityError = String(error?.message ?? error) }
      models.push({ id: m.id, title: m.title ?? m.id, harness: m.harness, efforts: Array.isArray(m.efforts) ? m.efforts : [], defaultEffort: m.defaultEffort ?? null,
        verified: m.verification?.status === 'verified', heldUntil: hold?.exhaustedUntil ?? null, ...(availabilityError ? { availabilityError } : {}) })
    }
    return { provider: config ? { id: config.id, title: config.title ?? config.id, model: config.model } : null, models: models.sort((a, b) => a.title.localeCompare(b.title)) }
  }

  const pregateView = async (project, issueId) => {
    const config = await ctx.loadProvider()
    // What a start would meet now (pregate.current): the panel checks it before Start anyway. Its failure fails nothing else.
    const current = await ctx.pregate.current({ project, issueId }).catch((error) => ({ error: error.message }))
    return { configured: Boolean(config), threshold: config?.threshold ?? null, assessors: await assessors(), ...await ctx.pregate.latest({ project, issueId }), current }
  }

  // The pre-gate on one issue: the newest assessment and what an operator could confirm.
  ctx.app.get('/api/projects/:project/issues/:id/pregate', ctx.route(async (req, res) => {
    res.json(await pregateView(req.params.project, req.params.id))
  }))

  // Ask now. With no model named, the decision provider (fractions of a cent); with
  // { model, effort }, that roster model through its CLI. A question already
  // answered by the same assessor is read from its record, never asked twice.
  ctx.app.post('/api/projects/:project/issues/:id/pregate', ctx.route(async (req, res) => {
    const { project, id: issueId } = req.params
    let using = null
    if (req.body?.model) {
      const { roster } = await loadConfig({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT })
      const model = roster.get(String(req.body.model))
      if (!model) throw Object.assign(new Error(`no roster model "${req.body.model}"`), { status: 400 })
      if (model.verification?.status !== 'verified') throw Object.assign(new Error(`${model.id} is not verified; verify it before asking it anything`), { status: 409 })
      const effort = req.body.effort ?? null
      const efforts = Array.isArray(model.efforts) ? model.efforts : []
      if (effort !== null && !efforts.includes(effort)) throw Object.assign(new Error(`${model.id} does not support effort "${effort}"${efforts.length ? ` (it supports ${efforts.join(', ')})` : ' (it takes none)'}`), { status: 400 })
      using = { model, effort }
    }
    const record = await ctx.pregate.assess({ project, issueId, using })
    if (record?.skipped && using) throw Object.assign(new Error(record.skipped === 'held' ? `${using.model.id} is on hold until ${record.hold.exhaustedUntil}; see Model availability` : 'not available: the spending ledger is not open'), { status: 409, code: 'DECISIONS_UNAVAILABLE' })
    if (record?.skipped) throw Object.assign(new Error(`the decision provider is ${record.skipped === 'not-configured' ? 'not configured (decisions/<id>.yaml, as decisions/active.yaml selects; jev by default)' : record.skipped === 'held' ? `on hold until ${record.hold.exhaustedUntil} (${record.hold.reason}); see Model availability` : 'not available: the spending ledger is not open'}`), { status: 409, code: 'DECISIONS_UNAVAILABLE' })
    res.json(await pregateView(project, issueId))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/pregate/confirm', ctx.route(async (req, res) => {
    const { project, id: issueId } = req.params
    const { key, proposal } = req.body ?? {}
    const result = await ctx.pregate.confirm({ project, issueId, key, proposalId: proposal, actor: req.actor ?? 'operator' })
    ctx.io.emit('issues:changed', { reason: 'pregate-confirmed', project, id: issueId })
    res.json(result)
  }))

  ctx.app.get('/api/playbooks', ctx.route(async (_req, res) => {
    res.json(await listPlaybooks({}))
  }))

  // The Playbooks page (playbook-seats.mjs): each playbook's seats with the roster models they can take, and an
  // operator's edit of a playbook's default seats, written as the installation's own copy of that playbook.
  const seatOptions = { root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT, held: async (model) => (await ctx.supervisor.availability.check(model))?.exhaustedUntil ?? null }

  ctx.app.get('/api/playbook-seats', ctx.route(async (_req, res) => {
    res.json(await playbookSeats(seatOptions))
  }))

  ctx.app.put('/api/playbook-seats/:id', ctx.route(async (req, res) => {
    const result = await savePlaybookSeats(req.params.id, req.body?.seats, { ...seatOptions, actor: ctx.resumingActor(req) })
    if (result.changed) console.log(`playbook seats: ${req.params.id} changed by ${ctx.resumingActor(req)}: ${result.changes.map((c) => `${c.role} ${c.from ? `${c.from.model}/${c.from.effort ?? 'default'}` : 'empty'} -> ${c.to ? `${c.to.model}/${c.to.effort ?? 'default'}` : 'empty'}`).join(', ')}`)
    res.json(result)
  }))

  ctx.app.get('/api/playbooks/:id/preview', ctx.route(async (req, res) => {
    const { project, issue: issueId } = req.query
    let runOptions = {}
    if (req.query.options !== undefined) {
      try { runOptions = JSON.parse(req.query.options) } catch {
        throw Object.assign(new Error('invalid run options JSON'), { status: 400 })
      }
    }
    let issue = null
    let projectRef = null
    if (project && issueId) {
      // Read without settling a pending repeat lookup: the preview writes nothing.
      // A cycle home's start dialog previews too (issues.getRunHolder), as the start reads its holder.
      const found = issues.isRunHomeId(issueId) ? await issues.getRunHolder(project, issueId) : await getIssue(project, issueId, { settle: false })
      issue = { name: found.name, openedOn: found.openedOn, path: found.path, project: found.project }
      projectRef = { id: project, path: projectPath(project) }
    }
    const result = await preview(req.params.id, { issue, project: projectRef, deliveryActions: ctx.supervisor.deliveryActions, runOptions,
      selectRelease: projectRef ? () => selectStagedRelease({ project, projectPath: projectRef.path, listIssues: (p, o) => listIssues(p, o) }) : null,
      pathOverlap: projectRef ? (args) => ctx.supervisor.pathOverlap({ project, projectPath: projectRef.path, issuePath: issue.path, ...args }) : null,
      moduleLocks: projectRef ? () => ctx.supervisor.moduleLockReading({ project, issueId }) : null,
      runRecords: issue?.path ? () => unreadableRunRecords(issue.path) : null,
      modulesCoverage: projectRef ? (target) => ctx.supervisor.modulesCoverage({ project, projectPath: projectRef.path, issueId, issuePath: issue.path, target }) : null,
      // The Full verification playbook: what the cycle would verify, what changed, what its freeze would pause.
      cyclePreview: () => ctx.cycleRuns.preview() })
    res.status(result.ok ? 200 : 422).json(result)
  }))

  ctx.app.get('/api/projects/:project/issues/:id/runs', ctx.route(async (req, res) => {
    const issue = await issues.getRunHolder(req.params.project, req.params.id)
    res.json(issue.packed ? [] : await listRuns(issue.path, { strict: true }))
  }))

  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId', ctx.route(async (req, res) => {
    const issue = await ctx.unpackedIssue(req.params.project, req.params.id)
    res.json(await getRun(issue.path, req.params.runId, {
      issues,
      project: req.params.project,
      issueId: req.params.id,
      isActive: ctx.supervisor.isActive(req.params.project, req.params.id),
      liveCheckSince: ctx.supervisor.liveCheckSince(req.params.project, req.params.id, req.params.runId),
      strict: true,
      classify: ctx.supervisor.wholeOf
    }))
  }))

  // The runtime's own output for one turn, as recorded. `after` continues from a
  // sequence number, so a client that missed socket events catches up without
  // re-reading everything; viewers ask for bounded pages (liveQuery).
  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/live/:invocationId', ctx.route(async (req, res) => {
    const issue = await ctx.unpackedIssue(req.params.project, req.params.id)
    res.json(await readLiveOutput(issue.path, req.params.runId, req.params.invocationId, liveQuery(req.query)))
  }))
}
