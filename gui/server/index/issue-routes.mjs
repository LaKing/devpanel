// Server routes: projects and their actions, infrastructure and inquiries; issues with their priority, disposition,
// dependencies and grants; a run's patch, integration and follow-ups; the top-level supervisor's finish and reset.
import { createIssue, getIssue, IssueError, listIssues, listProjects, MAX_FILE_BYTES } from '../issues.js'
import * as issues from '../issues.js'
import { setIssueDependencies } from '../issue-dependencies.mjs'
import { projectPath } from '../project-path.mjs'
import { projectInfrastructure, inspectEnvironment } from '../infrastructure.mjs'
import { stagingPendingReport } from '../staging-coverage.mjs'
import { checkoutPaths } from '../runtime/path-overlap.mjs'
import { readGrants, writeGrant, revokeGrant } from '../broker/broker.mjs'
import { listProjectActions, readOperation, startProjectAction, stopProjectAction } from '../project-actions.mjs'
import { clientHost } from '../opened-by.mjs'
import { issueStats } from '../issue-stats.mjs'
import { LockHeld } from '../runtime/lock.mjs'
import { integrateRun, integrationTarget, reconcileIntegration, runLocked } from '../runtime/integrate.mjs'
import { applyRunArtifact, approvedCheckPatch, retainedPatch, retainedPatchDownload } from '../runtime/apply-artifact.mjs'
import { checkPatch } from '../runtime/patch-check.mjs'
import { undeliveredApproval } from '../runtime/carry-forward.mjs'
import { readRunReadOnly } from '../runtime/store.mjs'

export function issueRoutes (ctx) {
  async function knownInfrastructureProject (project) {
    if (!(await listProjects()).some(p => p.id === project)) throw Object.assign(new Error('Unknown project'), { status: 404 })
  }

  ctx.app.get('/api/projects/:project/infrastructure', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    res.json(await projectInfrastructure(req.params.project, { root: process.env.DEVPANEL_CONFIG_ROOT }))
  }))

  ctx.app.get('/api/projects/:project/infrastructure/:environment/:resource', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    res.json(await inspectEnvironment(req.params, { root: process.env.DEVPANEL_CONFIG_ROOT }))
  }))

  // The project page's warning: uncommitted changes in the checkout that a live run is also touching (path-overlap.mjs). It blocks nothing.
  ctx.app.get('/api/projects/:project/checkout-overlap', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    const dir = projectPath(req.params.project)
    const paths = await checkoutPaths(dir).catch(() => null)
    if (!paths) return res.json({ state: 'unavailable', overlaps: [], detail: 'The checkout\'s uncommitted changes could not be read.' })
    res.json(await ctx.supervisor.pathOverlap({ project: req.params.project, projectPath: dir, paths }))
  }))

  // The project's module pool and every lock in it (module-locks.mjs). Reads; null when the project has no pool.
  ctx.app.get('/api/projects/:project/module-locks', ctx.route(async (req, res) => {
    await issues.requireProject(req.params.project)
    res.json(await ctx.supervisor.moduleLockReading({ project: req.params.project }))
  }))

  // Delivered runs no successful staging release has covered (staging-coverage.mjs). Reads; starts nothing.
  // The Full verification runs whose cycle verifies this project (full-verification-run.mjs forProject).
  ctx.app.get('/api/projects/:project/verification-runs', ctx.route(async (req, res) => {
    await issues.requireProject?.(req.params.project)
    res.json(await ctx.cycleRuns.forProject(req.params.project))
  }))

  ctx.app.get('/api/projects/:project/staging-pending', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    res.json(await stagingPendingReport({ project: req.params.project, projectPath: projectPath(req.params.project), root: process.env.DEVPANEL_CONFIG_ROOT, listIssues: (p, o) => issues.listIssues(p, o) }))
  }))

  /*
   * Project actions: checkpoint.sh and other operator scripts on the live checkout.
   * Starting one answers at once with the operation record; its output arrives
   * over the socket as `project:action` events and is re-readable by operation id.
   */
  ctx.app.get('/api/projects/:project/actions', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    res.json(await listProjectActions(req.params.project, { root: process.env.DEVPANEL_CONFIG_ROOT }))
  }))

  ctx.app.post('/api/projects/:project/actions/:action', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    const { operation, done } = await startProjectAction({ project: req.params.project, actionId: req.params.action, root: process.env.DEVPANEL_CONFIG_ROOT, actor: req.actor ?? 'operator', emit: ctx.emitProjectAction, frozenFor: (project) => ctx.supervisor.frozenFor(project) })
    done.catch((error) => console.error(`[devpanel] project action ${req.params.project}/${req.params.action} failed: ${error?.message ?? error}`))
    res.status(202).json({ operation })
  }))

  ctx.app.get('/api/projects/:project/actions/operations/:operationId', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    const after = Number.parseInt(req.query.after ?? '0', 10)
    res.json(await readOperation(req.params.project, req.params.operationId, { after: Number.isFinite(after) && after > 0 ? after : 0 }))
  }))

  ctx.app.post('/api/projects/:project/actions/operations/:operationId/stop', ctx.route(async (req, res) => {
    await knownInfrastructureProject(req.params.project)
    res.json({ operation: await stopProjectAction(req.params.project, req.params.operationId) })
  }))

  ctx.app.get('/api/projects/:project/issues', ctx.route(async (req, res) => {
    // Inquiries (Phase 4) are the supervisor's questions, not issues: listed only when asked for.
    const listed = await listIssues(req.params.project, { archived: req.query.archived === 'true' })
    res.json(req.query.inquiries === 'true' ? listed : listed.filter((issue) => issue.kind !== 'inquiry'))
  }))

  ctx.app.post('/api/projects/:project/issues', ctx.route(async (req, res) => {
    // Who opened it: the name the operator gave, at the machine they connected from.
    const issue = await createIssue(req.params.project, { name: req.body?.name, input: req.body?.input, openedBy: { user: req.body?.actor || 'operator', host: await clientHost(req) } })
    // Any other open panel should see it appear.
    ctx.io.emit('issues:changed', { reason: 'issue-created', project: issue.project, id: issue.id })
    res.status(201).json(issue)
  }))

  ctx.app.get('/api/projects/:project/issues/:id', ctx.route(async (req, res) => {
    // admissionFrozen: the full verification's freeze in effect ({cycleId, at}) or null, read with the issue so the
    // page refuses before sending what supervisor.mjs refuses while frozen (start :368, answer :770, finalize :1589).
    // Only for a project the cycle verifies; `confined` says whether a new run here could be contained (its turns fenced).
    const frozen = ctx.supervisor.frozenFor?.(req.params.project) ? ctx.supervisor.frozen() : null
    // A run home or cycle home (issues.getRunHolder) is read as an issue page reads one, so a link to its run opens.
    const holder = issues.isRunHomeId?.(req.params.id) ? await issues.getRunHolder(req.params.project, req.params.id) : await getIssue(req.params.project, req.params.id)
    res.json({ ...holder, admissionFrozen: frozen ? { cycleId: frozen.cycleId ?? null, at: frozen.at ?? null, confined: ctx.supervisor.startsConfined() } : null })
  }))

  // Where the issue came from, what came out of it, and what it waits for or holds up (issue-family.mjs).
  ctx.app.get('/api/projects/:project/issues/:id/family', ctx.route(async (req, res) => {
    res.json(await issues.issueFamily(req.params.project, req.params.id))
  }))

  for (const action of ['archive', 'restore']) {
    ctx.app.post(`/api/projects/:project/issues/:id/${action}`, ctx.route(async (req, res) => {
      const { project, id } = req.params
      let issue
      try { issue = await issues.setIssueArchived(project, id, action === 'archive', { overrideReason: req.body?.overrideReason ?? null }) } catch (error) {
        // ISSUE_BUSY (issue-locks.mjs) goes out as it is, with its code and retryable flag.
        if (error instanceof LockHeld && !error.code) {
          throw new IssueError('This issue is busy. Stop its run and resolve any pending recovery before archiving or restoring.', 409)
        }
        throw error
      }
      ctx.io.emit('issues:changed', { reason: action === 'archive' ? 'issue-archived' : 'issue-restored', project, id })
      ctx.topSupervisor?.recheckQuestions()
      res.json(issue)
    }))
  }

  // An explicit decision about the issue, with evidence. Separate from archive
  // (which hides) and from any run's outcome (which is the run's).
  ctx.app.post('/api/projects/:project/issues/:id/disposition', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const { value, evidence, runId = null, override = null, related = null, acceptRisks = null } = req.body ?? {}
    const issue = await issues.setIssueDisposition(project, id, { value, evidence, runId, by: 'operator', override, related, acceptRisks })
    ctx.io.emit('issues:changed', { reason: 'issue-disposition', project, id })
    ctx.topSupervisor?.recheckQuestions()
    res.json(issue)
  }))

  // Where an issue sits in the execution order. Distinct from severity, which is
  // a technical fact, and from disposition, which is about the outcome.
  ctx.app.post('/api/projects/:project/issues/:id/priority', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const { value, reason } = req.body ?? {}
    const issue = await issues.setIssuePriority(project, id, { value, reason, by: 'operator' })
    ctx.io.emit('issues:changed', { reason: 'issue-priority', project, id })
    res.json(issue)
  }))

  // Prerequisites (issue-dependencies.mjs): the supervisor will not start an
  // issue while one of these is open; an empty list clears them.
  ctx.app.post('/api/projects/:project/issues/:id/dependencies', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const { dependsOn, reason } = req.body ?? {}
    const issue = await setIssueDependencies(project, id, { dependsOn, reason, by: 'operator' })
    ctx.io.emit('issues:changed', { reason: 'issue-dependencies', project, id })
    res.json(issue)
  }))

  // Production data grants (Phase 3): operator only, per issue, for a declared
  // deployment environment; checked by the broker on every call. The supervisor
  // has no route here. Seats limit who may execute queries; results belong to
  // the whole run.
  ctx.app.get('/api/projects/:project/issues/:id/grants', ctx.route(async (req, res) => {
    res.json(await readGrants((await issues.getIssue(req.params.project, req.params.id)).path))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/grants', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const issue = await issues.getIssue(project, id)
    if (issue.packed) throw Object.assign(new Error('this issue is archived'), { status: 409 })
    const { environment, reason, expiresAt, seats = [], providers = 'any' } = req.body ?? {}
    const infra = await projectInfrastructure(project, { root: process.env.DEVPANEL_CONFIG_ROOT })
    if (!(infra?.deployments ?? []).some((d) => d.id === environment)) throw Object.assign(new Error(`${environment} is not a deployment environment of ${project}; staging is granted to the project by its configuration`), { status: 400 })
    if (!Array.isArray(seats) || seats.some((x) => typeof x !== 'string' || !/^[a-z0-9-]+$/.test(x))) throw Object.assign(new Error('seats must be a list of seat names'), { status: 400 })
    try {
      const grant = await writeGrant(issue.path, { environment, reason, expiresAt, seats, providers, by: 'operator' })
      ctx.io.emit('issues:changed', { reason: 'grant', project, id })
      res.json(grant)
    } catch (error) { throw Object.assign(error, { status: 400 }) }
  }))

  ctx.app.post('/api/projects/:project/issues/:id/grants/:grantId/revoke', ctx.route(async (req, res) => {
    const { project, id, grantId } = req.params
    const grant = await revokeGrant((await issues.getIssue(project, id)).path, grantId).catch((error) => { throw Object.assign(error, { status: 404 }) })
    ctx.io.emit('issues:changed', { reason: 'grant-revoked', project, id })
    res.json(grant)
  }))

  // Inquiries (Phase 4): the supervisor's questions. An operator may read, close,
  // acknowledge and reopen them like the supervisor; the same rules apply.
  ctx.app.get('/api/projects/:project/inquiries/:id', ctx.route(async (req, res) => {
    res.json(await ctx.supervisor.inquiryStatus({ project: req.params.project, inquiryId: req.params.id }))
  }))

  for (const action of ['close', 'acknowledge']) {
    ctx.app.post(`/api/projects/:project/inquiries/:id/${action}`, ctx.route(async (req, res) => {
      const { project, id } = req.params
      const { runId, reason = null } = req.body ?? {}
      const result = await ctx.supervisor.closeInquiry({ project, inquiryId: id, runId, reason, action, by: 'operator' })
      ctx.io.emit('issues:changed', { reason: `inquiry-${action}`, project, id })
      res.json(result)
    }))
  }

  ctx.app.post('/api/projects/:project/inquiries/:id/reopen', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const result = await ctx.supervisor.reopenInquiry({ project, inquiryId: id, reason: req.body?.reason, by: 'operator' })
    ctx.io.emit('issues:changed', { reason: 'inquiry-reopen', project, id })
    res.json(result)
  }))

  // Where the issue's time went, across its runs: per seat and model, the
  // coordinator, and how long it stood (server/issue-stats.mjs). Read-only.
  ctx.app.get('/api/projects/:project/issues/:id/stats', ctx.route(async (req, res) => {
    const issue = await getIssue(req.params.project, req.params.id)
    const runs = await issues.readRunRecords(req.params.project, req.params.id)
    res.json(issueStats(runs, { issue: { openedAt: issue.openedAt, archivedAt: issue.archived ? (issue.archivedAt ?? issue.archive?.packedAt ?? null) : undefined } }))
  }))

  // Follow-up issues for the residual risks a run's closure left unaccepted.
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/followups', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const result = await issues.createFollowUps(project, id, runId, { by: { user: req.body?.actor || 'operator', host: await clientHost(req) } })
    ctx.io.emit('issues:changed', { reason: 'follow-ups-created', project, id })
    res.status(201).json(result)
  }))

  // Operator approval to integrate a committed candidate into the project's
  // integration branch. Bound to the revision the operator saw.
  // What an approval must name: the declared repository, branch and its head now.
  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/integration-target', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const issue = await ctx.unpackedIssue(project, id)
    res.json(await integrationTarget({ project, projectPath: projectPath(project), configRoot: process.env.DEVPANEL_CONFIG_ROOT, runId, issuePath: issue.path }))
  }))

  /*
   * An operator's write into a run's destination (integrate, integration recovery, apply-artifact) during a full
   * verification that snapshots it: the request answers 202 `{ status: 'waiting', cycleId }` as soon as the write waits,
   * and the operation goes on by itself at the thaw, its result emitted as usual (cycle-gates.mjs).
   */
  async function untilWaitingOrDone (req, res, { action, run: operation, emitted, sendDone }) {
    const { project, id, runId } = req.params
    let signalWaiting
    const waiting = new Promise((resolve) => { signalWaiting = resolve })
    const cycleGate = ctx.supervisor.writeGateFor({ project, issueId: id, runId, action }, (token) => signalWaiting(token))
    const pending = operation(cycleGate)
    const first = await Promise.race([pending.then((result) => ({ result })), waiting.then((token) => ({ token }))])
    if (first.token) {
      pending.then(emitted).catch((error) => console.warn(`[devpanel] ${action} of ${project}/${id} run ${runId} after the full verification: ${error.message}`))
      return res.status(202).json({ status: 'waiting', cycleId: first.token.cycleId, waitingFor: action })
    }
    emitted(first.result)
    return sendDone(first.result)
  }

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/integrate', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const { expectedRevision, targetBranch = null, expectedTargetHead = null } = req.body ?? {}
    if (!expectedRevision) throw Object.assign(new Error('expectedRevision is required: approve the revision you reviewed'), { status: 400 })
    if (ctx.supervisor.isActive(project, id)) throw runLocked('a run is active on this issue; wait for it to settle', { liveness: 'alive' })
    const issue = await ctx.unpackedIssue(project, id)
    await untilWaitingOrDone(req, res, {
      action: 'integrate',
      run: (cycleGate) => integrateRun({
        issuePath: issue.path, runId, project, projectPath: projectPath(project),
        configRoot: process.env.DEVPANEL_CONFIG_ROOT, expectedRevision, targetBranch, expectedTargetHead, approvedBy: 'operator', hooks: { cycleGate }
      }),
      emitted: (result) => ctx.io.emit('run:event', { type: 'integrated', project, issueId: id, runId, ok: !result.error }),
      sendDone: (result) => res.status(result.error ? 409 : 200).json(result)
    })
  }))

  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/patch', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const issue = await ctx.unpackedIssue(project, id)
    const approved = await approvedCheckPatch({ issuePath: issue.path, runId, projectPath: projectPath(project) })
    if (approved) {
      return res.download(approved.file, approved.filename, { headers: { 'X-Devpanel-Patch-Kind': approved.kind, 'X-Devpanel-Patch-Revision': approved.revision } })
    }
    const { file } = await retainedPatch(issue.path, runId)
    res.download(file)
  }))

  // The start preview's patch link (runtime/retained-work.mjs): an earlier run's original patch for one
  // revision, served only when the bytes read once hash to the digest the runtime recorded for them,
  // and those same bytes are sent. 409 with `code` (stale, unprovable, changed, missing, unreadable,
  // tooLarge) otherwise; /patch above is unchanged.
  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/retained-patch', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const issue = await ctx.unpackedIssue(project, id)
    const found = await retainedPatchDownload({ issuePath: issue.path, runId, artifact: String(req.query.artifact ?? ''), revision: String(req.query.revision ?? ''),
      cap: MAX_FILE_BYTES, selectSeed: () => undeliveredApproval(issue.path, null, { readRun: readRunReadOnly }) })
    res.attachment(found.filename)
    res.set({ 'Content-Type': 'application/octet-stream', 'X-Devpanel-Patch-Revision': found.revision, 'X-Devpanel-Patch-Sha256': found.sha256 })
    res.send(found.bytes)
  }))

  // Read-only, asked each time the issue page shows the run: would the patch apply to the checkout now?
  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/patch-check', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const issue = await ctx.unpackedIssue(project, id)
    const { file } = await retainedPatch(issue.path, runId)
    res.json(await checkPatch({ patchFile: file, projectPath: projectPath(project) }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/apply-artifact', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    if (ctx.supervisor.isActive(project, id)) throw Object.assign(new Error('Wait for the active run to settle'), { status: 409 })
    const issue = await ctx.unpackedIssue(project, id)
    await untilWaitingOrDone(req, res, {
      action: 'apply-artifact',
      run: (cycleGate) => applyRunArtifact({ issuePath: issue.path, runId, projectPath: projectPath(project), expectedRevision: req.body?.expectedRevision, hooks: { cycleGate } }),
      emitted: (result) => ctx.io.emit('run:event', { type: 'artifact-applied', project, issueId: id, runId, application: result.application }),
      sendDone: (result) => res.status(result.error ? 409 : 200).json(result)
    })
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/integration/reconcile', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const issue = await ctx.unpackedIssue(project, id)
    await untilWaitingOrDone(req, res, {
      action: 'integration-reconcile',
      run: (cycleGate) => reconcileIntegration({ issuePath: issue.path, runId, hooks: { cycleGate } }),
      emitted: (result) => ctx.io.emit('run:event', { type: 'integration-reconciled', project, issueId: id, runId, phase: result.phase }),
      sendDone: (result) => res.json(result)
    })
  }))

  ctx.app.post('/api/supervisor/finish', ctx.route(async (_req, res) => res.status(202).json(await ctx.topSupervisor.finish())))

  ctx.app.post('/api/supervisor/reset', ctx.route(async (_req, res) => res.json(await ctx.topSupervisor.reset())))

  // Permanent, and only for an issue that was archived first. Archive is the
  // reversible step; this one is not, so it is deliberately not reachable from an
  // active issue.
  ctx.app.delete('/api/projects/:project/issues/:id', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const result = await issues.deleteIssue(project, id)
    ctx.io.emit('issues:changed', { reason: 'issue-deleted', project, id })
    res.json(result)
  }))
}
