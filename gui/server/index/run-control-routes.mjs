// Server routes: run control (start, pause, stop, answer, resume, recover, finalize, the cleanup and delivery
// operations, the coordinator chat), and an issue's steps and files.
import express from 'express'
import { addStepFile, createStep, MAX_FILE_BYTES, readStepFile } from '../issues.js'
import * as issues from '../issues.js'
import { readStepResponse } from '../runs-api.mjs'
import { sourceState } from '../staleness.mjs'
import { createOwnerInput } from '../owner-input.mjs'
import { clientHost } from '../opened-by.mjs'

export function runControlRoutes (ctx) {
  // ---- run control ---------------------------------------------------------

  // The operator's conversation with a run's coordinator (runtime/coordinator-chat.mjs).
  // `question` is answered in a fork of the coordinator's session and changes
  // nothing; `instruction` is delivered in the coordinator's next turn. Answers
  // and deliveries arrive as run:event {type:'chat'}.
  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/chat', ctx.route(async (req, res) => {
    res.json(await ctx.supervisor.chatHistory({ project: req.params.project, issueId: req.params.id, runId: req.params.runId }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/chat', ctx.route(async (req, res) => {
    const { kind, text, actor } = req.body ?? {}
    const args = { project: req.params.project, issueId: req.params.id, runId: req.params.runId, text, actor }
    if (kind === 'instruction') return res.status(201).json(await ctx.supervisor.instructCoordinator(args))
    if (kind === 'question') return res.status(202).json(await ctx.supervisor.askCoordinator(args))
    res.status(400).json({ error: 'kind must be question or instruction' })
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs', ctx.route(async (req, res) => {
    const { playbook, configHash, configInputs, modulesScope = null, runOptions = {}, pregate: pregateBody = null } = req.body ?? {}
    if (!playbook) throw Object.assign(new Error('a playbook id is required'), { status: 400 })
    if (runOptions?.fullVerification !== undefined) throw Object.assign(new Error('runOptions.fullVerification is set by the full verification only'), { status: 400 })

    // Asked for, whatever becomes of the start (handoffs.mjs): a person's request ends an automatic start's opt-out.
    if (ctx.codingPlaybook && await ctx.codingPlaybook(playbook)) await ctx.handoffs?.request({ project: req.params.project, issueId: req.params.id, by: 'operator', playbook, runOptions })
    // Returns as soon as the run has an id and durable state; execution continues
    // in the background, so closing the browser does not stop it.
    const started = await ctx.supervisor.start({
      project: req.params.project,
      issueId: req.params.id,
      playbookId: playbook,
      // Optional, and checked when given: it ties this start to the exact
      // configuration the operator was shown.
      expectConfigHash: configHash ?? null,
      // The preview's own account of what that hash covers, so a refusal can name what changed.
      expectConfigInputs: configInputs ?? null,
      // The modules under check the preview listed, recorded as what the operator was shown.
      shownModules: modulesScope,
      runOptions,
      configRoot: process.env.DEVPANEL_CONFIG_ROOT,
      // The panel is the operator: this is the one place a pre-gate hold is overridden.
      // expectKey names the hold the operator was shown; the start refuses when another one (or none) applies.
      pregateOverride: pregateBody?.override ? { by: 'operator', reason: pregateBody.reason, expectKey: typeof pregateBody.expectKey === 'string' ? pregateBody.expectKey : null } : null
    })
    res.status(201).json(started)
  }))

  // Answer the question a paused run asked. The engine records the answer as an
  // operator step and the supervisor drives the run on.
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/pause', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.status(202).json(await ctx.supervisor.pause({ project, issueId, runId }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/resume', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.status(202).json(await ctx.supervisor.resume({ project, issueId, runId, strategy: req.body?.strategy, budgets: req.body?.budgets ?? {}, actor: ctx.resumingActor(req), origin: 'panel', acceptShortWallClock: req.body?.acceptShortWallClock === true }))
  }))

  ctx.app.get('/api/projects/:project/issues/:id/runs/:runId/integrity', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.json(await ctx.supervisor.inspectIntegrity({ project, issueId, runId }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/integrity', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    const { disposition, expectedStateHash, reason } = req.body ?? {}
    if (!['accept-partial', 'restored', 'abandon'].includes(disposition)) throw Object.assign(new Error('disposition must be accept-partial, restored or abandon'), { status: 400 })
    if (typeof expectedStateHash !== 'string' || !expectedStateHash) throw Object.assign(new Error('expectedStateHash is required: inspect the workspace first'), { status: 400 })
    if (typeof reason !== 'string' || !reason.trim()) throw Object.assign(new Error('a reason is required'), { status: 400 })
    const result = await ctx.supervisor.resolveIntegrity({ project, issueId, runId, disposition, expectedStateHash, reason: reason.trim(), actor: req.actor ?? 'operator' })
    ctx.io.emit('issues:changed', { reason: 'run-integrity-resolved', project, id: issueId })
    res.status(202).json(result)
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/recover', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.status(202).json(await ctx.supervisor.recover({ project, issueId, runId, budgets: req.body?.budgets ?? {}, actor: ctx.resumingActor(req), origin: 'panel' }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/answer', ctx.route(async (req, res) => {
    const { answer, actor, pauseId } = req.body ?? {}
    res.json(await ctx.supervisor.answer({
      project: req.params.project,
      issueId: req.params.id,
      runId: req.params.runId,
      text: answer,
      pauseId,
      actor
    }))
  }))

  // Answer what a triage asked before starting work (run.ownerInput): the answers
  // become a note on the issue and the same configuration starts again; an
  // accepted split becomes new issues instead. See server/owner-input.mjs.
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/owner-input', ctx.route(async (req, res) => {
    const { actor, answers = null, split = null, note = null } = req.body ?? {}
    const { project, id: issueId, runId } = req.params
    const result = await createOwnerInput({ issues, supervisor: ctx.supervisor, configRoot: process.env.DEVPANEL_CONFIG_ROOT }).answer({ project, issueId, runId, actor, answers, split, note, host: await clientHost(req) })
    ctx.io.emit('issues:changed', { reason: 'owner-input', project, id: issueId })
    res.json(result)
  }))

  // Continue a run stopped at closure: the author gets another round on the
  // retained candidate, with the operator's instruction and the new issue notes.
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/continue', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    const { instruction = '', actor, budgets = {}, acceptShortWallClock } = req.body ?? {}
    res.status(202).json(await ctx.supervisor.continueRun({ project, issueId, runId, text: instruction, actor: req.actor ?? actor, budgets, acceptShortWallClock: acceptShortWallClock === true }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/refresh-checks', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.status(202).json(await ctx.supervisor.refreshChecks({ project, issueId, runId }))
  }))

  // Accept named failures of an approved revision's check and deliver it through the normal closure
  // (engine.acceptCheckResult). The authority is the route's, never the request's.
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/accept-check-result', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    const { failures, reason, revision, actor } = req.body ?? {}
    res.status(202).json(await ctx.supervisor.acceptCheckResult({ project, issueId, runId, failures, reason, revision, actor: req.actor ?? actor ?? 'operator', authority: 'operator' }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/retry-input', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    res.status(202).json(await ctx.supervisor.retryInput({ project, issueId, runId }))
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/finalize', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const result = await ctx.supervisor.finalize({ project, issueId: id, runId, budgets: req.body?.budgets ?? {} })
    ctx.io.emit('issues:changed', { reason: 'run-finalized', project, id })
    // Accepted and waiting for a full verification (cycle-gates.mjs): 202, as for integrate and apply-artifact.
    res.status(result?.status === 'waiting' ? 202 : 200).json(result)
  }))

  // Merge the approved patch onto source that drifted on its own paths, revalidate, deliver (source-reconcile.mjs).
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/reconcile-delivery', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const result = await ctx.supervisor.reconcileDelivery({ project, issueId: id, runId, actor: req.actor ?? req.body?.actor ?? 'operator' })
    ctx.io.emit('issues:changed', { reason: 'run-reconciled', project, id })
    res.status(result?.status === 'waiting' ? 202 : 200).json(result)
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/abandon', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const run = await ctx.supervisor.abandon({ project, issueId: id, runId })
    ctx.io.emit('issues:changed', { reason: 'run-abandoned', project, id })
    res.json({ runId, status: run.status })
  }))

  // Delete a settled run: workspace, record and step folders (supervisor.deleteRun).
  ctx.app.delete('/api/projects/:project/issues/:id/runs/:runId', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const result = await ctx.supervisor.deleteRun({ project, issueId: id, runId })
    ctx.io.emit('issues:changed', { reason: 'run-deleted', project, id })
    res.json(result)
  }))

  // A run's escaped descendants were not proved gone (runtime/cleanup-barrier.mjs):
  // prove it again, or record a person's acknowledgement with the reason (OP-1).
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/cleanup-proof', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    const result = await ctx.supervisor.proveCleanup({ project, issueId, runId, actor: req.actor ?? req.body?.actor ?? 'operator' })
    ctx.io.emit('issues:changed', { reason: 'run-cleanup-proved', project, id: issueId })
    res.json(result)
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/cleanup-acknowledgement', ctx.route(async (req, res) => {
    const { project, id: issueId, runId } = req.params
    const result = await ctx.supervisor.acknowledgeCleanup({ project, issueId, runId, reason: req.body?.reason, actor: req.actor ?? req.body?.actor ?? 'operator' })
    ctx.io.emit('issues:changed', { reason: 'run-cleanup-acknowledged', project, id: issueId })
    res.json(result)
  }))

  // An operator's record that the run's work was landed by hand (supervisor.markLanded).
  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/landed', ctx.route(async (req, res) => {
    const { project, id, runId } = req.params
    const { applied, commit, checkout, handChanges, landedAt } = req.body ?? {}
    const result = await ctx.supervisor.markLanded({ project, issueId: id, runId, by: req.actor ?? req.body?.actor ?? 'operator', applied, commit, checkout, handChanges, landedAt })
    ctx.io.emit('issues:changed', { reason: 'run-landed', project, id })
    res.json(result)
  }))

  ctx.app.post('/api/projects/:project/issues/:id/runs/:runId/stop', ctx.route(async (req, res) => {
    const result = await ctx.supervisor.stop({
      project: req.params.project,
      issueId: req.params.id,
      runId: req.params.runId,
      wait: req.body?.wait === true,
      actor: ctx.resumingActor(req),
      origin: 'panel'
    })
    res.json(result)
  }))

  ctx.app.get('/api/projects/:project/issues/:id/steps/:number/response', ctx.route(async (req, res) => {
    const text = await readStepResponse(issues, req.params.project, req.params.id, req.params.number)
    // Served as text, never as HTML: the browser must not be asked to interpret
    // agent output as markup.
    res.type('text/plain; charset=utf-8').send(text)
  }))

  ctx.app.post('/api/projects/:project/issues/:id/steps', ctx.route(async (req, res) => {
    const { project, id } = req.params
    const { name = null, text = null, format = 'md', links = null } = req.body ?? {}
    const step = await createStep(project, id, { name, text, format, links })
    ctx.io.emit('issues:changed', { reason: 'step-created', project, id, step: step.id })
    res.status(201).json(step)
  }))

  /*
   * Attach a file to a step.
   *
   * The body is the file itself, with the name in the path — no multipart, so
   * there is no parser to get wrong, and the size ceiling is enforced by the body
   * reader before anything reaches disk.
   */
  ctx.app.post('/api/projects/:project/issues/:id/steps/:number/files/:filename',
    express.raw({ type: '*/*', limit: MAX_FILE_BYTES }),
    ctx.route(async (req, res) => {
      const { project, id, number, filename } = req.params
      const step = await addStepFile(project, id, number, filename, req.body)
      ctx.io.emit('issues:changed', { reason: 'step-file-added', project, id, step: step.id })
      res.status(201).json(step)
    }))

  ctx.app.get('/api/projects/:project/issues/:id/steps/:number/files/:filename', ctx.route(async (req, res) => {
    const { project, id, number, filename } = req.params
    const file = await readStepFile(project, id, number, filename)

    /*
     * Always a download, never a rendered page.
     *
     * The operator's token lives in sessionStorage on this origin. An uploaded
     * .html or .svg served inline would run as same-origin script with access to
     * it, so nothing here is given a type a browser will execute.
     */
    res.type('application/octet-stream')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Disposition', `attachment; filename="${file.name.replace(/["\\]/g, '')}"`)
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.send(file.bytes)
  }))

  /*
   * An /api path that matched nothing.
   *
   * Express's default is an HTML page reading "Cannot DELETE /api/…", which tells
   * the operator nothing and reaches the client as an unparseable body. The usual
   * cause is this process being older than the page that called it, so the answer
   * says so.
   */
  ctx.app.use('/api', ctx.route(async (req, res) => {
    const source = await sourceState()
    res.status(404).json({
      error: source.stale
        ? `no such endpoint: ${req.method} /api${req.path} — this server is running code from before the last change, so restart it`
        : `no such endpoint: ${req.method} /api${req.path}`,
      stale: source.stale
    })
  }))
}
