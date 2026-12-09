// Engine part: operator decisions on a stopped run: refresh checks, accept a check result, continue the playbook,
// retry input, answer a question, and the decision step they record.
import { acceptableCheck, acceptCheckUnavailable, continueUnavailable, refreshChecksUnavailable, retryInputUnavailable, supervisorAcceptRefusal } from '../run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { captureIntegrity, readIntegrity } from '../integrity.mjs'
import { gatingResult } from '../baseline-failures.mjs'
import { acceptCheckKey, continueKey } from './steps.mjs'
import { uuid, NL } from './basics.mjs'

export class EngineOperatorActions {
  /**
   * Record an operator's answer to the pending question as a step of its own —
   * on disk beside the agents' steps, attributed, and replayed like any other —
   * and put the run back to pending. A structured question accepts only one of
   * its options: an answer that is not one is refused, never interpreted.
   */
  async refreshClosureChecks (target) {
    await this.assertJournal()
    // The project's target as configured now, else the one this run was cut with
    // (a project's local checks, a playbook's own target).
    const refreshTarget = target ?? this.snapshot.checks?.target ?? null
    const refusal = refreshChecksUnavailable(this.run, { tactic: Boolean(this.snapshot.tactic), target: Boolean(refreshTarget) })
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 })
    const checkpoint = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
    const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: checkpoint.trackedPaths })
    if (current.hash !== checkpoint.hash) throw Object.assign(new Error('Retained workspace changed; inspect integrity before refreshing checks'), { status: 409 })
    const revision = this.run.revisions.at(-1).fingerprint
    this.run.checkRefreshHistory ??= []
    if (this.run.checkRefresh) this.run.checkRefreshHistory.push(this.run.checkRefresh)
    this.run.checkRefresh = { target: refreshTarget, revision, requestedAt: this.clock.iso(), pending: true }
    this.run.supersededSteps = [...new Set([...(this.run.supersededSteps ?? []), ...this.run.steps.filter(s => this.outputs[s.number]?.contract === 'closureConfirmation').map(s => s.number)])]
    const stoppedAt = Date.parse(this.run.endedAt ?? this.run.closure?.at)
    if (Number.isFinite(stoppedAt)) {
      this.run.checkRefreshSuspendedMs = (this.run.checkRefreshSuspendedMs ?? 0) + Math.max(0, this.clock.now() - stoppedAt)
      // The span: a stop only a total records leans towards counting (wall-clock.mjs).
      this.run.checkRefresh.stop = { from: new Date(stoppedAt).toISOString(), to: this.clock.iso() }
    }
    this.run.status = 'pending'
    this.run.blockedReason = null
    this.run.endedAt = null
    this.withdrawAcceptance('refresh-checks')
    this.run.closure = null
    for (const [role, p] of Object.entries(this.run.participants)) if (this.snapshot.participants[role].coordinationOnly) { p.session = null; p.readSession = null; p.state = 'uninitialised' }
    await this.persist({ type: 'checks-refresh-requested', revision, target: refreshTarget })
    return { kind: 'checks-refresh', revision }
  }

  /**
   * Accept check result and deliver: named failures of the check on an approved
   * revision do not stop its delivery. The decision is recorded as a step. It is
   * committed to `closure.acceptedCheckRisk` only once every other closure condition
   * but delivery is met: here when the closure record already says so; otherwise the
   * run asks its coordinator for the one confirmation this revision lacks (replay
   * reads the named revision's checks as passed, for that turn only, checkEvidence)
   * and closure decides. Absent or declined, nothing is accepted and nothing delivered.
   * Delivery itself is closeOn's, as for any run.
   */
  async acceptCheckResult ({ failures, reason, revision, actor, authority = 'operator' } = {}) {
    await this.assertJournal()
    const bad = (message, status = 400) => Object.assign(new Error(message), { status })
    if (!Array.isArray(failures) || !failures.length || failures.some((f) => typeof f !== 'string' || !f.trim())) throw bad('name the accepted failures')
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 4000 || /\0/.test(reason)) throw bad('a reason is required')
    if (typeof actor !== 'string' || !actor.trim()) throw bad('who accepts must be named')
    if (typeof revision !== 'string' || !revision) throw bad('name the revision being accepted')
    const refusal = acceptCheckUnavailable(this.run, { tactic: Boolean(this.snapshot.tactic) })
    if (refusal) throw bad(refusal, 409)
    const offered = acceptableCheck(this.run)
    if (revision !== offered.revision) throw bad(`This run's revision is ${offered.revision}, not ${revision}.`, 409)
    const keys = offered.failures.map((f) => f.key)
    const missing = keys.filter((k) => !failures.includes(k))
    const extra = failures.filter((k) => !keys.includes(k))
    if (missing.length || extra.length) throw bad(`The named failures must be exactly the check's.${missing.length ? ` Not named: ${missing.join(', ')}.` : ''}${extra.length ? ` Not failures of this check: ${extra.join(', ')}.` : ''}`, 409)
    if (authority !== 'operator') {
      const beyond = supervisorAcceptRefusal(offered, { minimumVerification: this.snapshot.autoClose?.minimumVerification })
      if (beyond) throw bad(beyond, 403)
    }
    const [confirmationStep = null, confirmationOutput] = this.activeConfirmation()
    const confirmation = confirmationOutput?.output ?? null
    const ofThisRevision = confirmation?.revision === revision
    const confirmed = ofThisRevision && this.coordinatorConfirmed(confirmation, { identities: new Set([revision]), hasCandidate: true })
    if (ofThisRevision && !confirmed) throw bad('The coordinator did not confirm this revision; its confirmation stands until Continue or Refresh checks replaces it.', 409)
    const checkpoint = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
    const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: checkpoint.trackedPaths })
    if (current.hash !== checkpoint.hash) throw bad('The retained workspace changed; resolve integrity before accepting.', 409)
    const byStep = this.run.steps.find((s) => s.number === this.run.revisions.at(-1).byStep)
    const phase = this.snapshot.phases.find((p) => p.loop && p.id === byStep?.phase)
    if (!phase) throw bad('No review loop produced this run’s candidate.', 409)

    const at = this.clock.iso()
    const commit = confirmed && this.run.blockedReason === 'closure-conditions-unmet'
    const names = keys.join(', ')
    const answer = commit
      ? `Accepted the check failures ${names} on revision ${revision}. Reason: ${reason.trim()}`
      : `Asked to accept the check failures ${names} on revision ${revision}; not committed unless the coordinator confirms this revision. Reason: ${reason.trim()}`
    const decision = { pauseId: null, key: acceptCheckKey(phase), question: `Accept the check result on revision ${revision} and deliver it.`, options: null, answer, actor: actor.trim(), askedBy: { phase: phase.id, stepId: null, step: byStep.number }, askedAt: this.run.endedAt ?? at, at }
    const invocationId = `decision-${uuid()}`
    const response = `# ${authority === 'operator' ? 'Operator' : 'Supervisor'}: accept check result${NL}${NL}${answer}${NL}${NL}Recorded by ${decision.actor} at ${at}.${NL}`
    const created = await this.stepStore.create({ name: 'accept-check', response, invocationId })
    this.run.steps.push({
      number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: phase.id, round: 0, attempt: 1,
      invocationId, startedAt: decision.askedAt, endedAt: at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
    })
    const { check } = offered
    const entry = { revision, failures: offered.failures, notRun: offered.notRun, reason: reason.trim(), by: decision.actor, authority, requestedAt: at, step: created.number, previousBlock: this.run.blockedReason,
      check: { dir: check.dir ?? null, at: check.at ?? null, result: check.result, gating: gatingResult(check, this.run) } }
    // A refusal the new decision replaces no longer describes the run.
    for (const r of this.run.checkAcceptanceRefusals ?? []) r.closedAt ??= at
    if (commit) {
      this.run.closure.acceptedCheckRisk = { ...entry, acceptedAt: at, confirmationStep }
    } else {
      this.run.checkAcceptanceRequest = entry
      // A confirmation of another revision says nothing about this one: replay must ask again.
      this.run.supersededSteps = [...new Set([...(this.run.supersededSteps ?? []), ...this.run.steps.filter((s) => this.outputs[s.number]?.contract === 'closureConfirmation' && this.outputs[s.number]?.output?.revision !== revision).map((s) => s.number)])]
      for (const [role, p] of Object.entries(this.run.participants)) if (this.snapshot.participants[role].coordinationOnly) { p.session = null; p.readSession = null; p.state = 'uninitialised' }
    }
    const stoppedAt = Date.parse(this.run.endedAt ?? at)
    if (Number.isFinite(stoppedAt)) this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + Math.max(0, this.clock.now() - stoppedAt)
    this.run.status = 'pending'
    this.run.blockedReason = null
    this.run.endedAt = null
    await this.persist({ type: commit ? 'check-result-accepted' : 'check-acceptance-requested', revision, failures: keys, by: decision.actor, authority, step: created.number })
    return commit ? { kind: 'check-accepted', accepted: true, revision } : { kind: 'check-acceptance-requested', accepted: false, awaiting: 'coordinator-confirmation', revision }
  }

  /** An acceptance the run no longer stands on: kept in the history, gone from closure. */
  withdrawAcceptance (because) {
    const at = this.clock.iso()
    for (const r of this.run.checkAcceptanceRefusals ?? []) r.closedAt ??= at
    const accepted = this.run.closure?.acceptedCheckRisk
    if (!accepted) return
    this.run.checkAcceptanceHistory = [...(this.run.checkAcceptanceHistory ?? []), { ...accepted, withdrawnAt: at, withdrawnBecause: because }]
    delete this.run.closure.acceptedCheckRisk
  }

  /** The request is refused: nothing was accepted, and the refusal is on the record. */
  refuseAcceptanceRequest (because, criteria = []) {
    const { previousBlock, ...request } = this.run.checkAcceptanceRequest
    delete this.run.checkAcceptanceRequest
    this.run.checkAcceptanceRefusals = [...(this.run.checkAcceptanceRefusals ?? []), { ...request, refusedAt: this.clock.iso(), because, criteria }]
    return previousBlock
  }

  /**
   * Continue: reopen the review loop that produced the candidate, after the run
   * stopped at closure. The operator's instruction, the closure record and the
   * issue notes added since the run began are recorded as one decision step;
   * `plan` then counts the loop's last round as not passed, so the coordinator
   * briefs the author for the next round in the same worktree and sessions.
   * The closure confirmations are superseded: the run confirms again afterwards.
   */
  async continueRun ({ text = '', actor, budgets = {}, acceptShortWallClock = false } = {}) {
    await this.assertJournal()
    const refusal = continueUnavailable(this.run)
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 })
    if (typeof actor !== 'string' || !actor.trim()) throw Object.assign(new Error('the continuing actor must be named'), { status: 400 })
    if (typeof text !== 'string') throw Object.assign(new Error('the instruction must be text'), { status: 400 })
    const checkpoint = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
    const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: checkpoint.trackedPaths })
    if (current.hash !== checkpoint.hash) throw Object.assign(new Error('The retained workspace changed; resolve integrity before continuing.'), { status: 409 })
    // The latest revision a step produced: one that closure only detected (a tree nobody's turn recorded, as after
    // an unanswered delivery return) names no step, and the loop to reopen is the one behind the candidate before it.
    const produced = this.run.revisions.findLast((r) => r.byStep != null)
    const byStep = this.run.steps.find((s) => s.number === produced?.byStep)
    const phase = this.snapshot.phases.find((p) => p.loop && p.id === byStep?.phase)
    if (!phase) throw Object.assign(new Error('No review loop produced this run’s candidate; there is nothing to continue.'), { status: 409 })
    const { limits, suspendedMs, wallClock } = await this.continuationLimits({ budgets, acceptShortWallClock })

    const previousReason = this.run.blockedReason
    const closure = this.run.closure
    const unmet = Object.entries(closure?.conditions ?? {}).filter(([, ok]) => !ok).map(([name]) => name)
    const risks = (closure?.residualRisks ?? []).filter((r) => !r.accepted).map((r) => `- ${r.description}${r.relatesTo ? ` (${r.relatesTo})` : ''}`)
    const notes = await this.notesSinceStart()
    const answer = [
      text.trim() || 'Continue: give the author another round on the retained candidate and fix what kept the run from closing.',
      `The run had stopped (${previousReason})${unmet.length ? `; closure conditions unmet: ${unmet.join(', ')}` : ''}.`,
      ...(risks.length ? [`Residual risks not accepted:${NL}${risks.join(NL)}`] : []),
      ...notes.map((n) => `## Issue note ${n.name}${NL}${NL}${n.text.trim()}`)
    ].join(NL + NL)
    const at = this.clock.iso()
    const decision = { pauseId: null, key: continueKey(phase), question: `Continue phase "${phase.title ?? phase.id}" after the run stopped at closure.`, options: null, answer, actor: actor.trim(), askedBy: { phase: phase.id, stepId: null, step: byStep.number }, askedAt: this.run.endedAt ?? at, at }
    const invocationId = `decision-${uuid()}`
    const response = `# Operator: continue${NL}${NL}${answer}${NL}${NL}Recorded by ${decision.actor} at ${at}.${NL}`
    const created = await this.stepStore.create({ name: 'continue', response, invocationId })
    this.run.steps.push({
      number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: phase.id, round: 0, attempt: 1,
      invocationId, startedAt: decision.askedAt, endedAt: at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
    })
    this.run.supersededSteps = [...new Set([...(this.run.supersededSteps ?? []), ...this.run.steps.filter((s) => this.outputs[s.number]?.contract === 'closureConfirmation').map((s) => s.number)])]
    const entry = { at, actor: decision.actor, step: created.number, phase: phase.id, previousReason, previousLimits: this.run.budgets.limits, limits, suspendedMs, notes: notes.map((n) => n.name), ...(wallClock ? { wallClock } : {}) }
    this.run.continueHistory ??= []
    this.run.continueHistory.push(entry)
    this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + suspendedMs
    this.run.budgets.limits = limits
    this.run.status = 'pending'
    this.run.blockedReason = null
    this.run.endedAt = null
    this.withdrawAcceptance('continue')
    this.run.closure = null
    await this.persist({ type: 'operator-continued', ...entry })
    return entry
  }

  /** Notes numbered after the run's first step that no earlier Continue carried: what the run has not read. */
  async notesSinceStart () {
    const first = Number(this.run.steps[0]?.number ?? Infinity)
    const carried = new Set((this.run.continueHistory ?? []).flatMap((c) => c.notes ?? []))
    const names = (await fs.readdir(this.issuePath).catch(() => [])).filter((n) => /^\d{3,}-note$/.test(n) && Number(n.split('-')[0]) > first && !carried.has(n)).sort()
    const notes = []
    for (const name of names) {
      const text = await fs.readFile(path.join(this.issuePath, name, 'note.md'), 'utf8').catch(() => null)
      if (text?.trim()) notes.push({ name, text })
    }
    return notes
  }

  async retryInputFailure () {
    await this.assertJournal()
    const refusal = retryInputUnavailable(this.run)
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 })
    const failure = this.run.failures.at(-1)
    const checkpoint = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
    const current = await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: checkpoint.trackedPaths })
    if (current.hash !== checkpoint.hash) throw Object.assign(new Error('Retained workspace changed; inspect integrity before retry'), { status: 409 })
    const participant = this.run.participants[failure.role]
    participant.session = null
    participant.state = 'uninitialised'
    const stoppedAt = Date.parse(this.run.endedAt ?? failure.at)
    const suspendedMs = Math.max(0, this.clock.now() - stoppedAt)
    this.run.inputRetrySuspendedMs = (this.run.inputRetrySuspendedMs ?? 0) + suspendedMs
    // The span, so a check that settled inside this stop is not excused twice.
    failure.retryStop = { from: new Date(stoppedAt).toISOString(), to: this.clock.iso() }
    this.run.status = 'pending'
    this.run.failure = null
    this.run.blockedReason = null
    this.run.endedAt = null
    await this.persist({ type: 'input-limit-retry', role: failure.role, stepId: failure.stepId, previousInvocationId: failure.invocationId, suspendedMs })
    return { kind: 'input-limit-retry', role: failure.role, stepId: failure.stepId }
  }

  async answer ({ text, actor, pauseId }) {
    await this.assertJournal()
    if (this.run.status !== 'paused' || !this.run.pause || ['manual', 'full-verification'].includes(this.run.pause.kind)) throw Object.assign(new Error('the run is not waiting for a decision'), { status: 409 })
    if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('an answer is required'), { status: 400 })
    if (typeof actor !== 'string' || !actor.trim()) throw Object.assign(new Error('the answering actor must be named'), { status: 400 })
    if (!pauseId || pauseId !== this.run.pause.id) throw Object.assign(new Error('the question has changed; reload the run before answering'), { status: 409 })
    const answer = text.trim()
    const ask = this.run.pause
    if (ask.options && !ask.options.includes(answer)) throw Object.assign(new Error(`the answer must be exactly one of: ${ask.options.join(', ')}`), { status: 422 })
    const { decision, created } = await this.recordDecision(ask, { answer, actor: actor.trim() })
    this.run.pause = null
    this.run.status = 'pending'
    await this.persist({ type: 'decision', number: created.number, key: decision.key, answer, actor: decision.actor })
    return decision
  }

  /**
   * The decision step of an answered question: on disk beside the agents' steps,
   * attributed, and replayed like any other. One recorder for a person's answer
   * (`answer`) and the consult panel's (`consultFirst`), so replay, `decisions`
   * and the closing of an owner hold read both the same way. `ask` has the
   * shape of `run.pause`; the waiting time is excused from the wall clock. The
   * panel's decision gets a stable `invocationId`: a crash between the step's
   * creation and the run's next write makes replay record the same step again,
   * not a second one.
   */
  async recordDecision (ask, { answer, actor, consult = null, invocationId = `decision-${uuid()}`, waitedMs = null }) {
    const decision = { pauseId: ask.id, key: ask.key, question: ask.question, options: ask.options ?? null, ...(ask.request ? { request: ask.request } : {}), answer, actor, askedBy: ask.askedBy, askedAt: ask.at, at: this.clock.iso(),
      ...(consult ? { consult } : {}) }
    const opinions = (consult?.opinions ?? []).map((o) => `### ${o.seat} (${o.model}${o.effort ? ` @ ${o.effort}` : ''})${NL}${NL}${o.error ? `No opinion: ${o.error.message}` : `**${o.verdict}** ${o.choice ?? ''}, confidence ${o.confidence}. ${o.answer ?? ''}${NL}${NL}${o.reasoning ?? ''}${NL}${(o.evidence ?? []).map((e) => `- \`${e.location}\`: ${e.observation}`).join(NL)}`}`).join(NL + NL)
    const response = consult
      ? `# Decision by the consult panel${NL}${NL}**Question** ${ask.question}${NL}${NL}**Answer** ${answer}${NL}${NL}${consult.outcome !== 'resolved' ? 'The panel did not settle it; this step records what each seat said' : consult.dissent?.length ? `The panel decided this by majority after its last round; ${consult.dissent.map((d) => `${d.seat} chose ${d.choice}`).join(', ')}` : 'Every seat of the panel that was asked chose this answer'} (consult ${consult.id}, recorded ${decision.at}).${NL}${NL}${opinions}${NL}`
      : `# Operator decision${NL}${NL}**Question** ${ask.question}${NL}${NL}**Answer** ${answer}${NL}${NL}Recorded by ${decision.actor} at ${decision.at}.${NL}`
    const created = await this.stepStore.create({ name: 'decision', response, invocationId })
    if (!this.run.steps.some((s) => s.invocationId === invocationId)) {
      this.run.steps.push({
        number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: ask.askedBy?.phase ?? null, round: 0, attempt: 1,
        invocationId, startedAt: ask.at, endedAt: decision.at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
      })
    }
    // A consult's time was credited as it ran (consultFirst), so it passes 0 here.
    this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + (waitedMs ?? Math.max(0, this.clock.now() - Date.parse(ask.at)))
    return { decision, created }
  }
}
