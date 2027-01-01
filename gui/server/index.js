import http from 'node:http'
import net from 'node:net'
import https from 'node:https'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import express from 'express'
import { Server } from 'socket.io'

import { hostInfo, metricsSnapshot } from './metrics.js'
import * as issues from './issues.js'
import { createNotifier } from './notifications/notifier.mjs'
import { webPushTransport } from './notifications/webpush.mjs'
import { createIssue, IssueError, listProjects } from './issues.js'
import { createDeliveryHealth } from './delivery-health.mjs'
import { certDir, logDir } from './project-path.mjs'
import { loadToken, requireToken, socketAuth, tokenFile } from './auth.mjs'
import { localLogin, localLoginMiddleware } from './local-login.mjs'
import { sourceState } from './staleness.mjs'
import { topSupervisorService } from './top-supervisor-service.mjs'
import { stopAllProjectActions } from './project-actions.mjs'
import { createSupervisor } from './supervisor.mjs'
import { createHandoffRecorder } from './handoffs.mjs'
import { codingPlaybooks } from './recommended-starts.mjs'
import { createFullVerification } from './full-verification.mjs'
import { createCycleRuns } from './full-verification-run.mjs'
import { createOwnerInput } from './owner-input.mjs'
import { identify, proxyActor } from './proxy-user.mjs'
import { reportRouter } from './report.mjs'
import { CONFIG_ROOT, loadDecisionProvider } from './decisions/index.mjs'
import { loadConfig } from './config/load.mjs'
import { hostSettings } from './config/host-settings.mjs'
import { sweepAtStart } from './runtime/stage-instances.mjs'
import { sweepSyncs } from './runtime/sync-records.mjs'
import { sweepTesting } from './runtime/stored-results.mjs'
import { createAdvisor } from './decisions/advisor.mjs'
import { createFailureAdvisor } from './decisions/failure-advisor.mjs'
import { createConsult } from './consult/consult.mjs'
import { projectFiles, relatedProjects } from './consult/related.mjs'
import { createOwnerQuestionConsult } from './consult/owner-questions.mjs'
import { createPregate } from './decisions/pregate.mjs'
import { installLogging } from './logging.mjs'
import { createModelPerformanceService } from './model-performance.mjs'
import { devOrigins } from './dev-origins.mjs'
import { attachLiveRooms, deliverRunLive, deliverSupervisorLive } from './live-rooms.mjs'
import { issueRoutes } from './index/issue-routes.mjs'
import { supervisorRoutes } from './index/supervisor-routes.mjs'
import { panelRoutes } from './index/panel-routes.mjs'
import { runControlRoutes } from './index/run-control-routes.mjs'

// What this module shares with its route files (./index/): its own names and each file's, as the files are installed
// below. A route file reads all of it as `ctx.name`. The files register their routes when they are installed, so the
// order of the install lines is the order in which Express matches.
const ctx = {}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
// DEVPANEL_DIST_DIR: a build outside the checkout (a seat builds into its
// scratch directory for the browser suite, so dist/ never enters a candidate).
const DIST = process.env.DEVPANEL_DIST_DIR ?? path.join(ROOT, 'dist')
const logger = installLogging({
  dir: logDir(),
  maxBytes: Number(process.env.DEVPANEL_LOG_MAX_BYTES ?? 10 * 1024 * 1024),
  backups: Number(process.env.DEVPANEL_LOG_BACKUPS ?? 5)
})
console.info('Service starting; file log:', logger.file)
// This installation's own defaults (docs/host-config.md "Host settings"). An invalid
// file stops the start rather than run on the neutral defaults; while a host move
// is pending, the carried copy is in force, and the log says so.
try {
  const settings = hostSettings()
  if (settings.pending) console.warn(`host move pending: host settings are read from ${settings.file}; run node tools/migrate-host-config.mjs`)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}

const PORT = Number(process.env.PORT ?? 443)
// HOST is one bind address, or a comma-separated list of them (e.g. a LAN and a
// VPN address). A list gets one listener per address, each handing its
// connections to the one server, so no other address is ever opened and the
// socket.io server stays single.
const HOSTS = (process.env.HOST ?? '0.0.0.0').split(',').map((h) => h.trim()).filter(Boolean)
const HOST = HOSTS[0] ?? '0.0.0.0'
const TICK_MS = Number(process.env.DEVPANEL_TICK_MS ?? 2000)

// TLS from <project>/cert/localhost.{crt,key} (make-cert.sh writes them).
// Set DEVPANEL_TLS=0 to serve plain HTTP instead.
const CERT_DIR = certDir()
const TLS_CERT = process.env.DEVPANEL_TLS_CERT ?? path.join(CERT_DIR, 'localhost.crt')
const TLS_KEY = process.env.DEVPANEL_TLS_KEY ?? path.join(CERT_DIR, 'localhost.key')
const TLS_ENABLED = process.env.DEVPANEL_TLS !== '0'

function readTlsMaterial () {
  if (!TLS_ENABLED) return null

  if (!fs.existsSync(TLS_CERT) || !fs.existsSync(TLS_KEY)) {
    console.error(`no certificate at ${TLS_CERT} — run ./make-cert.sh, or set DEVPANEL_TLS=0 to serve plain HTTP`)
    process.exit(1)
  }

  try {
    return { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }
  } catch (err) {
    console.error(`cannot read the certificate (${err.code}): ${err.message}`)
    process.exit(1)
  }
}

// The Vite origins socket.io accepts in dev; none in production (dev-origins.mjs).
const DEV_ORIGINS = devOrigins()

const app = express()
app.disable('x-powered-by')
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'self'")
  next()
})

// tokenFile is public so the sign-in page can say where the token is on THIS
// install (/srv on the Linux hosts, ~/devpanel on a Mac); the home directory is
// shown as ~ so an unauthenticated caller does not learn the account name.
const home = os.homedir()
const shownTokenFile = tokenFile().startsWith(home + path.sep) ? '~' + tokenFile().slice(home.length) : tokenFile()
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, at: Date.now(), uptime: Math.round(process.uptime()), tokenFile: shownTokenFile })
})

// Everything below the health check needs the token. Agent responses, prompts
// and delivery artifacts can all contain the project's own source, so this gate
// comes BEFORE any endpoint that could return them — not only before controls.
const TOKEN = await loadToken()
logger.addSecret(TOKEN)
// Before the gate on purpose: a private-network peer may open an issue and nothing else (report.mjs).
app.use(reportRouter({ createIssue, emit: (payload) => ctx.io.emit('issues:changed', payload) }))
app.use('/api', identify())
const LOCAL = localLogin({ host: HOSTS.length > 1 ? HOSTS.join(',') : HOST, port: PORT })
app.use('/api', localLoginMiddleware(LOCAL))
app.use('/api', requireToken(TOKEN))

// The issues directory is configured on its own (DEVPANEL_ISSUES_DIR), never derived from the projects root.
const info = () => hostInfo({ issuesDir: issues.ISSUES_DIR })
app.get('/api/info', (_req, res) => {
  res.json(info())
})

const jsonBody = express.json({ limit: '2mb' })
app.use((req, res, next) => {
  // Raw step-file uploads use express.raw() below; do not let express.json() consume JSON attachments.
  if (req.method === 'POST' && /^\/api\/projects\/[^/]+\/issues\/[^/]+\/steps\/[^/]+\/files\/[^/]+\/?$/.test(req.path)) return next()
  return jsonBody(req, res, next)
})
// The reverse proxy's basic-auth login, when there is one, is the actor of every request (proxy-user.mjs).
app.use('/api', proxyActor())
app.get('/api/whoami', (req, res) => res.json({ user: req.actor, verified: req.login?.verified === true }))

// Small wrapper so a rejected promise becomes a 500 instead of an unhandled
// rejection that takes the process down.
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next)
// Who a resume is recorded under: the login, else the name given, else no name is known.
const resumingActor = (req) => req.actor ?? ((typeof req.body?.actor === 'string' && req.body.actor.trim()) || 'operator')

app.get('/api/projects', route(async (_req, res) => {
  res.json(await listProjects())
}))

const deliveryHealth = createDeliveryHealth({ issuesDir: issues.ISSUES_DIR, listProjectIds: issues.listProjectIds })
app.get('/api/delivery-health', route(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await deliveryHealth())
}))

Object.assign(ctx, { app, route, resumingActor })
Object.assign(ctx, issueRoutes(ctx))

// ---- read-only run views -------------------------------------------------

// Run events reach only authenticated sockets — the handshake is gated, so a
// subscription cannot be opened without the token.
ctx.supervisor = null
ctx.topSupervisor = null
ctx.fullVerification = null
// The Full verification playbook's runner (full-verification-run.mjs), created with the cycle.
ctx.cycleRuns = null
ctx.modelPerformance = null
const emitProjectAction = (event) => { ctx.io?.emit('project:action', event) }

const emitRunEvent = (event) => {
  const { type, project, issueId, runId, role, stepId } = event
  // Output chunks and activity ticks are high-volume and already on disk.
  if (type !== 'live' && type !== 'activity') console.info('Issue run event:', { type, project, issueId, runId, role, stepId })
  // Output goes only to the sockets watching that invocation (live-rooms.mjs); everything else to all.
  if (type === 'live') deliverRunLive(ctx.io, event)
  else { ctx.io?.emit('run:event', event); if (type !== 'activity') ctx.notifier?.nudge() }
  // The issue lists and the drawer's counts follow issues:changed only.
  if (type === 'issues-created') ctx.io?.emit('issues:changed', { reason: 'issues-created', project })
}

Object.assign(ctx, { emitProjectAction })
Object.assign(ctx, supervisorRoutes(ctx))

Object.assign(ctx, panelRoutes(ctx))

Object.assign(ctx, runControlRoutes(ctx))
const { readAttention } = ctx

const hasBuild = fs.existsSync(path.join(DIST, 'index.html'))

if (hasBuild) {
  app.use(express.static(DIST, { index: false, maxAge: '1h' }))
  // SPA fallback. Registered as middleware rather than a wildcard route because
  // Express 5 no longer accepts a bare '*' path.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (req.path.startsWith('/api/')) return next()
    // The shell must always be revalidated. Its assets carry content hashes
    // and may be cached for an hour, but a browser that keeps an old
    // index.html after a rebuild asks for asset names that no longer exist,
    // gets 404s for its script, and shows a page on which nothing opens.
    res.sendFile(path.join(DIST, 'index.html'), { cacheControl: false, headers: { 'Cache-Control': 'no-cache' } })
  })
} else {
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next()
    res.status(503).type('html').send(`<!doctype html>
<meta charset="utf-8">
<title>devpanel — no build</title>
<style>
  body { font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #f9f9f7; color: #0b0b0b; margin: 0;
         display: grid; place-items: center; min-height: 100vh; }
  main { max-width: 34rem; padding: 2rem; }
  code { background: #eceae4; padding: .15em .4em; border-radius: 4px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0d0d0d; color: #fff; } code { background: #2c2c2a; }
  }
</style>
<main>
  <h1>The GUI has not been built yet</h1>
  <p>The API and socket.io endpoints on this port are live, but there is no
     <code>dist/</code> to serve.</p>
  <p>Run <code>./install.sh</code> once, then <code>./start.sh</code>. For live
     reloading during development, use <code>./start.sh dev</code> instead.</p>
</main>`)
  })
}

// Express 5 identifies an error handler by its four parameters.
app.use((err, _req, res, _next) => {
  console.warn(`${_req.method} ${_req.path}: ${err.message}`)
  // A delete that failed after moving the folder aside names where it was left (issues.js deleteIssue).
  if (err instanceof IssueError) return res.status(err.status).json({ error: err.message, ...(err.strandedPath ? { strandedPath: err.strandedPath } : {}) })
  // A start refused before a run was reserved carries its classification on the
  // error itself, because there is no run record to read it from.
  if (typeof err.status === 'number') {
    return res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.class ? { class: err.class } : {}),
      ...(err.started === false ? { started: false } : {}),
      ...(typeof err.retryable === 'boolean' ? { retryable: err.retryable } : {}),
      ...(err.remedy ? { remedy: err.remedy } : {}),
      ...(err.resolvableBy ? { resolvableBy: err.resolvableBy } : {}),
      ...(err.detail ? { detail: err.detail } : {}),
      ...(err.pregate ? { pregate: err.pregate } : {}),
      ...(err.strandedPath ? { strandedPath: err.strandedPath } : {})
    })
  }
  console.error('request failed:', err.stack ?? err.message)
  res.status(500).json({ error: 'internal error' })
})

// eslint-disable-next-line no-var -- hoisted so the routes above can close over it
ctx.io = undefined
const tls = readTlsMaterial()
const server = tls ? https.createServer(tls, app) : http.createServer(app)
const scheme = tls ? 'https' : 'http'
ctx.io = new Server(server, {
  ...(DEV_ORIGINS.length ? { cors: { origin: DEV_ORIGINS, methods: ['GET', 'POST'] } } : {})
})

// The socket carries run events, so it needs the same credential as the API.
ctx.io.use(socketAuth(TOKEN, { local: LOCAL }))

// Advisory decisions (docs/decisions.md): the active provider under the configuration
// root (decisions/active.yaml selects decisions/<id>.yaml; Jev when nothing selects). The top-level supervisor below
// owns the spending ledger and lends it per ask, so nothing is asked before it exists.
const loadProvider = () => loadDecisionProvider({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT })
Object.assign(ctx, { loadProvider })
// The host's availability store (the Model availability page) holds the provider too, as `decision:<id>`.
const availabilityStore = () => ctx.supervisor?.availability ?? null
const advisor = createAdvisor({ spending: () => ctx.topSupervisor?.decisionSpending?.() ?? null, availability: availabilityStore, loadProvider })
Object.assign(ctx, { advisor })
ctx.wakeAdvisor = null
const pregate = createPregate({ issues, advisor })
Object.assign(ctx, { pregate })
// The consult panel (docs/consult.md): runs and the top-level supervisor put a question to it before a
// person is asked. It borrows the supervisor's spending ledger per seat turn, like the advisor.
const consultRoot = process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT
const consult = createConsult({
  root: consultRoot,
  spending: () => ctx.topSupervisor?.decisionSpending?.() ?? null,
  availability: { check: async (id) => (await ctx.supervisor?.availability?.check(id)) ?? null, recordExhausted: async (record) => ctx.supervisor?.availability?.recordExhausted(record) },
  relatedOf: async (project) => relatedProjects((await loadConfig({ root: consultRoot })).projects, project),
  filesOf: async (project) => projectFiles((await loadConfig({ root: consultRoot })).projects, project)
})
ctx.supervisor = createSupervisor({ issues, emit: emitRunEvent, pregate, failureAdvisor: createFailureAdvisor({ advisor }), consult,
  // A run's review loop recorded a non-approving round: the top-level supervisor admits its threshold event before the run goes on.
  onReviewRounds: (args) => ctx.topSupervisor ? ctx.topSupervisor.admitReviewRounds(args) : { state: 'inactive' } })
// A triage's questions for the owner go to the panel first; its agreed answers take the owner's own path.
const ownerQuestionConsult = createOwnerQuestionConsult({
  consult, getIssue: (project, issueId) => issues.getIssue(project, issueId), emit: emitRunEvent,
  answer: (args) => createOwnerInput({ issues, supervisor: ctx.supervisor, configRoot: process.env.DEVPANEL_CONFIG_ROOT }).answer(args)
})
// After a run's end: the owner-question consult, and the full verification counts the stages' deliveries again.
ctx.supervisor.setAfterEnd(async (ended) => {
  try { await ownerQuestionConsult(ended) } finally { ctx.fullVerification?.noteRunEnded() }
})
// Consults of owner questions that the last shutdown cut short go on from their records.
ownerQuestionConsult.resume({ issuesDir: issues.ISSUES_DIR }).catch((error) => console.warn(`[devpanel] owner-question consults were not resumed: ${error.message}`))
ctx.modelPerformance = await createModelPerformanceService({ file: path.join(issues.ISSUES_DIR, '.model-performance.json'), availability: ctx.supervisor.availability })

/*
 * Rebuild ownership before serving anything.
 *
 * A run persisted as live belongs either to a process that is still there or to
 * one that is gone. Without settling that first, this server would advertise Stop
 * on runs it cannot stop and report "already stopped" for runs it merely never
 * knew about.
 */
const recovered = await ctx.supervisor.reconcile()
// Stage instances of runs whose owning process is gone are destroyed, and each staging host's
// own collector runs once (runtime/stage-instances.mjs). In the background: it is SSH work,
// and a run that needs an instance meanwhile waits on the same slot locks.
loadConfig({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT })
  .then((config) => sweepAtStart({ infrastructures: [...config.projects.values()].map((p) => p.infrastructure), sweepSyncs }))
  .then(({ cleared, reverted, collected }) => {
    for (const r of reverted) console[r.passed === false ? 'warn' : 'log'](`[devpanel] dependencies of ${r.owner} on ${r.host} (run ${r.runId}) ${r.kept ? 'left installed: the run delivered' : r.passed ? 'reverted' : `could not be reverted: ${r.error}`}`)
    for (const c of cleared) console[c.passed ? 'log' : 'warn'](`[devpanel] stage instance ${c.name} on ${c.host} (run ${c.runId}, owner gone) ${c.passed ? 'destroyed' : `could not be destroyed: ${c.error}`}`)
    for (const c of collected) console[c.passed ? 'log' : 'warn'](`[devpanel] stage instance collector on ${c.host}: ${c.passed ? '' : 'FAILED '}${c.output}`)
  })
  .catch((error) => console.warn(`[devpanel] stage instance sweep: ${error.message}`))
// Module content the last process was testing when it ended counts as interrupted: no stored result of it stands
// (runtime/stored-results/content.mjs). Awaited, so no run resumed below reads one first.
for (const v of await sweepTesting().catch((error) => { console.warn(`[devpanel] stored results sweep: ${error.message}`); return [] })) {
  console.log(`[devpanel] the test of ${v.module} was cut short by the last shutdown: its stored result ${v.file === 'removed' ? 'was removed' : v.file === 'none' ? 'did not exist' : `at ${v.path ?? 'the live source'} stays (${v.file}) and is not used`}`)
}
// A cycle the last process left unfinished is marked interrupted, and the runs its
// freeze paused are resumed, before anything else can start.
// A cycle's end is the top-level supervisor's news (verification-ended), created further down.
ctx.fullVerification = createFullVerification({ supervisor: ctx.supervisor, issues, projectsDir: issues.PROJECTS_DIR, emit: (event) => { ctx.io?.emit('verification:changed', event); ctx.cycleRuns?.noteChanged(event) }, emitAction: emitProjectAction,
  issuesChanged: (project) => ctx.io?.emit('issues:changed', { reason: 'full-verification', project }),
  // Not ready yet: the notice stays owed (cycle.json `announce: pending`) and announcePending delivers it below.
  onEnded: (notice) => { if (!ctx.topSupervisor) throw new Error('the top-level supervisor is not ready yet'); return ctx.topSupervisor.noteVerification(notice) } })
await ctx.fullVerification.recover().catch((error) => console.warn(`[devpanel] full verification recovery: ${error.message}`))
// The Full verification playbook runs the cycle as a run (full-verification-run.mjs). A run left live by the last process
// was settled by reconcile above; it now carries how recover() left its cycle.
ctx.cycleRuns = createCycleRuns({ fullVerification: ctx.fullVerification, supervisor: ctx.supervisor, issues })
ctx.supervisor.setEngineRunner('full-verification', ctx.cycleRuns)
// The delivery check starts its cycle as this playbook's run, and waits while one is being started or driven.
ctx.fullVerification.setEntrance({ start: (o) => ctx.cycleRuns.startEntrance(o), busy: () => ctx.cycleRuns.busy() })
await ctx.cycleRuns.recover().catch((error) => console.warn(`[devpanel] full verification run recovery: ${error.message}`))
// What the last shutdown cancelled comes back, before the top-level supervisor or
// anyone else could take its project's slot. Recovery above is untouched: a run
// that missed the shutdown's grace is recovery-required, and carries no mark.
if (hostSettings().resumeAfterShutdown) {
  const { resumed, refused } = await ctx.supervisor.resumeInterrupted()
  if (resumed.length || refused.length) console.log(`              ${resumed.length} run(s) stopped by the last shutdown resumed, ${refused.length} refused and left stopped`)
}
let previousSupervisorState = null
// What issues waited for between triage and coding (handoffs.mjs): the supervisor's readings, and starts people ask for.
ctx.handoffs = createHandoffRecorder({ issuesDir: issues.ISSUES_DIR })
ctx.codingPlaybook = async (id) => codingPlaybooks(await loadConfig({ root: process.env.DEVPANEL_CONFIG_ROOT ?? CONFIG_ROOT }).catch(() => null)).has(id)
ctx.topSupervisor = await topSupervisorService({ issues, supervisor: ctx.supervisor, modelPerformance: ctx.modelPerformance, consult, handoffs: ctx.handoffs, codingPlaybook: ctx.codingPlaybook,
  decisions: ({ spending }) => (ctx.wakeAdvisor = createAdvisor({ spending, availability: availabilityStore, loadProvider })),
  emit: (event) => {
    // A working call's streamed output: its own channel, so it does not make
    // every open supervisor page re-read the whole state per chunk.
    if (event?.type === 'live') { deliverSupervisorLive(ctx.io, event); return }
    if (event?.type === 'question') { ctx.io?.emit('supervisor:changed'); ctx.io?.emit('issues:changed', { reason: 'supervisor-question' }); ctx.notifier?.nudge(); return }
    const key = JSON.stringify(event)
    if (key !== previousSupervisorState) { console.info('Supervisor state:', event); previousSupervisorState = key }
    ctx.io?.emit('supervisor:changed')
  },
  changed: () => ctx.io?.emit('issues:changed', { reason: 'supervisor-action' })
})
// Operator alerts: owned by the server, not by a socket or the supervisor's activation, so they go out with every
// dashboard closed. Started after the top-level supervisor, whose questions it reads through a getter.
try {
  const dir = path.join(issues.ISSUES_DIR, '.notifications')
  const transport = webPushTransport({ dir })
  await transport.init()
  const created = createNotifier({ dir, transport, readItems: readAttention, readRun: issues.readRunForWaits,
    getQuestion: (id) => ctx.topSupervisor?.questionRecord(id) ?? null, log: (line) => console.warn(`[devpanel] ${line}`) })
  await created.start()
  ctx.notifier = created
} catch (error) {
  // The panel runs without alerts rather than not at all; the alert routes answer 503 and say why in the log.
  console.warn(`[devpanel] operator alerts did not start: ${error.message}`)
}
// A full verification cycle recovery marked interrupted above, or whose end could not be told, is told now, once.
await ctx.fullVerification.announcePending().catch((error) => console.warn(`[devpanel] full verification announcements: ${error.message}`))
if (recovered.length) {
  console.log(`              ${recovered.length} run(s) from a previous process need recovery`)
}
{
  // Which gate is in force, said once at startup. A policy that failed to load
  // is otherwise invisible until a start is refused for a reason nobody expects.
  const { spending } = ctx.topSupervisor.get()
  console.log(spending.active
    ? `              spending policy active: ${spending.decides} decide admission (${spending.ledger.entries} ledger entries)${spending.ignored ? `; ${spending.ignored.join('; ')}` : ''}`
    : `              spending policy NOT active (${spending.reason}); ${spending.decides} decide admission`)
}

// The metrics ticker only runs while somebody is watching.
let ticker = null

function stopTicker () {
  if (!ticker) return
  clearInterval(ticker)
  ticker = null
}

async function tick () {
  // Checked here rather than in the 'disconnect' handler: clientsCount has not
  // necessarily settled by the time that fires, so the ticker retires itself.
  if (ctx.io.engine.clientsCount === 0) return stopTicker()
  try {
    ctx.io.emit('metrics', metricsSnapshot({
      clients: ctx.io.engine.clientsCount,
      source: await sourceState()
    }))
  } catch (error) {
    console.warn(`[devpanel] metrics tick failed: ${error?.message ?? error}`)
  }
}

function startTicker () {
  if (ticker) return
  ticker = setInterval(() => { tick().catch(() => {}) }, TICK_MS)
  ticker.unref()
}

// The checkout's version file (bumped by checkpoint.sh), read on every connection so the footer follows a
// checkpoint without a rebuild; the server itself may still be older (the staleness banner says so).
const panelVersion = () => fs.promises.readFile(path.join(ROOT, '..', 'version'), 'utf8').then((v) => v.trim()).catch(() => null)

ctx.io.on('connection', (socket) => {
  Promise.all([sourceState(), panelVersion()]).then(([source, version]) => socket.emit('hello', {
    host: info(),
    version,
    tickMs: TICK_MS,
    metrics: metricsSnapshot({ clients: ctx.io.engine.clientsCount, source })
  })).catch((error) => console.warn(`[devpanel] socket hello failed: ${error?.message ?? error}`))

  // Round-trip latency probe: the client sends a timestamp, we hand it straight back.
  attachLiveRooms(socket)

  socket.on('ping:check', (sentAt, ack) => {
    if (typeof ack === 'function') ack(sentAt)
  })

  startTicker()
})

const announce = () => {
  const mode = hasBuild ? 'serving dist/' : 'API only — no dist/ build found'
  // 0.0.0.0 is not something you can type into a browser.
  const port = (scheme === 'https' && PORT === 443) || (scheme === 'http' && PORT === 80) ? '' : `:${PORT}`
  for (const host of HOSTS.length > 1 ? HOSTS : [HOST]) {
    const shown = host === '0.0.0.0' || host === '::' ? os.hostname() : host
    console.log(`devpanel gui  ${scheme}://${shown}${port}  (${mode})`)
  }
  console.log(`              API and socket require a bearer token — ${tokenFile()}`)
  if (!tls) console.log('              TLS is off — serving plain HTTP')
}
server.on('error', (error) => {
  console.error(`[devpanel] server error: ${error?.message ?? error}`)
})
const listeners = HOSTS.length > 1 ? HOSTS.map(() => net.createServer((socket) => server.emit('connection', socket))) : []
if (listeners.length) {
  let pending = listeners.length
  listeners.forEach((listener, i) => {
    listener.on('error', (error) => console.error(`[devpanel] listener ${HOSTS[i]}:${PORT} error: ${error?.message ?? error}`))
    listener.listen(PORT, HOSTS[i], () => { if (--pending === 0) announce() })
  })
} else server.listen(PORT, HOST, announce)
// Armed once serving: no block in the host settings, no scheduled cycle.
ctx.fullVerification.start()

let closing = false

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    // A second signal is an instruction to stop waiting, not to start again.
    if (closing) { console.log(`\n${signal} again — exiting now`); process.exit(1) }
    closing = true
    console.log(`\n${signal} — stopping supervised runs`)

    // Stop accepting new connections immediately, without delaying run shutdown on keep-alive sockets.
    stopTicker()
    ctx.notifier?.stop()
    ctx.fullVerification?.stop()
    const closeQuietly = (target) => new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000)
      timer.unref()
      try { target.close(() => { clearTimeout(timer); resolve() }) } catch { clearTimeout(timer); resolve() }
    })
    const closingServers = Promise.all([closeQuietly(ctx.io), closeQuietly(server), ...listeners.map(closeQuietly)])
    server.closeIdleConnections?.()

    // Exiting without this leaves agent processes running with no owner, and
    // runs persisted as live whose owner is about to disappear.
    await stopAllProjectActions().catch((error) => console.error(error.message))
    await ctx.modelPerformance.shutdown().catch(error => console.error(error.message))
    await ctx.topSupervisor.shutdown().catch(error => console.error(error.message))
    const result = await ctx.supervisor.shutdown().catch(() => ({ stopped: 0, settled: false }))
    await closingServers
    console.log(result.settled
      ? `stopped ${result.stopped} run(s)`
      : `${result.stopped} run(s) did not settle in time — they will be reconciled on the next start`)
    process.exit(0)
  })
}
