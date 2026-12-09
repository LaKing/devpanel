// Engine part: returns the engine decides itself: an unmet confirmation to review, a failed check to the single
// seat, a delivery conflict to the author.
import { writeJson } from '../persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { captureIntegrity, readIntegrity, writeIntegrity } from '../integrity.mjs'
import * as store from '../store.mjs'
import { gateReason, inconclusiveBase } from '../baseline-failures.mjs'
import { rebaseOntoSource, recordedConflicts, returnAnswer } from '../delivery-return.mjs'
import { classifiesUnmet, RETURNABLE, MAX_CLOSURE_RETURNS, MAX_WORKER_RETURNS } from './findings.mjs'
import { buildContext } from './context.mjs'
import { NL, uuid } from './basics.mjs'
import { returnKey } from './steps.mjs'

export class EngineReturns {
  /**
   * Whether an unmet closure confirmation goes back to the author: null where
   * the return does not apply at all (another tactic, a snapshot whose
   * contract has no `unmet`, a run in place), `{ refusal }` saying why it does
   * not here, else what to return — the review loop that produced the
   * candidate and the criteria the confirmation left unmet.
   */
  closureReturn ({ conditions, authorised, confirmation, identities }) {
    if (!classifiesUnmet(this.snapshot) || this.run.workspace?.isolation === 'in-place') return null
    const refuse = (refusal) => ({ refusal })
    const others = this.snapshot.completion.requires.filter((c) => !['coordinatorConfirmation', 'deliveryCompleted'].includes(c))
    if (!authorised || !others.every((c) => conditions[c])) return refuse(`other closure conditions are unmet: ${others.filter((c) => !conditions[c]).join(', ') || 'authority'}`)
    if (!confirmation || !identities.has(confirmation.revision)) return refuse('the confirmation does not name the current revision')
    const criteria = buildContext(this.snapshot, this.run, this.activeSteps(), this.outputs).acceptanceCriteria
    const unmet = criteria.filter((c) => !confirmation.criteria?.some((r) => r.id === c.id && r.met === true))
      .map((c) => confirmation.criteria?.find((r) => r.id === c.id && r.met === false) ?? { id: c.id })
    if (!unmet.length) return refuse('the confirmation names no unmet criterion')
    const blocked = unmet.find((r) => !RETURNABLE.includes(r.unmet))
    if (blocked) return refuse(`${blocked.id}: ${blocked.unmet ?? 'unclassified'}`)
    if ((this.run.closureReturns?.length ?? 0) >= MAX_CLOSURE_RETURNS) return refuse('bound-reached')
    const byStep = this.run.steps.find((s) => s.number === this.run.revisions.at(-1)?.byStep)
    const phase = this.snapshot.phases.find((p) => p.loop && p.id === byStep?.phase)
    if (!phase) return refuse('no review loop produced the candidate')
    return { phase, byStep, unmet }
  }

  /**
   * The automatic return: like an operator's Continue (continueRun), one
   * decision step reopens the review loop that produced the candidate, in the
   * same worktree and sessions, and supersedes the confirmations. It is the
   * engine's, `automatic`, and carries each unmet criterion as a blocking
   * `closure-<id>` finding that the author must address and every auditor of
   * the next round must give a disposition (closureFindings).
   */
  async returnToReview ({ phase, byStep, unmet, confirmationStep }) {
    const at = this.clock.iso()
    const count = (this.run.closureReturns?.length ?? 0) + 1
    const findings = unmet.map((r) => ({ id: `closure-${r.id}`, severity: 'major', blocking: true, criterion: r.id,
      location: `closure confirmation, step ${confirmationStep}`, description: `${r.unmet}: ${r.evidence?.trim() || 'the coordinator gave no evidence'}` }))
    const answer = [
      `The closure confirmation (step ${confirmationStep}) left ${unmet.length === 1 ? 'a criterion' : `${unmet.length} criteria`} unmet on an approved revision whose checks are satisfied. The engine returns the candidate to the author for one more round (automatic return ${count} of ${MAX_CLOSURE_RETURNS}).`,
      unmet.map((r) => `- ${r.id} (${r.unmet}): ${r.evidence?.trim() || 'no evidence given'}`).join(NL),
      `Each is a blocking finding (${findings.map((f) => f.id).join(', ')}): the author addresses it, and every auditor gives it a priorFindings disposition.`
    ].join(NL + NL)
    const decision = { pauseId: null, key: returnKey(phase), question: `Return phase "${phase.title ?? phase.id}" to the author: the closure confirmation found work the author can still do.`, options: null, answer,
      actor: 'engine', automatic: true, findings, askedBy: { phase: phase.id, stepId: null, step: byStep.number }, askedAt: at, at }
    const invocationId = `decision-${uuid()}`
    const response = `# Engine: return to review${NL}${NL}${answer}${NL}${NL}Recorded by the engine at ${at}.${NL}`
    const created = await this.stepStore.create({ name: 'return', response, invocationId })
    this.run.steps.push({
      number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: phase.id, round: 0, attempt: 1,
      invocationId, startedAt: at, endedAt: at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
    })
    this.run.supersededSteps = [...new Set([...(this.run.supersededSteps ?? []), ...this.run.steps.filter((s) => this.outputs[s.number]?.contract === 'closureConfirmation').map((s) => s.number)])]
    const entry = { at, step: created.number, phase: phase.id, confirmationStep, criteria: unmet.map(({ id, unmet: kind, evidence }) => ({ id, unmet: kind, evidence: evidence ?? null })) }
    this.run.closureReturns ??= []
    this.run.closureReturns.push(entry)
    // The brief and the author see the closure findings as outstanding.
    this.applyReviewOutcomes()
    this.run.blockedReason = null
    this.run.closure = null
    await this.persist({ type: 'closure-returned', ...entry })
  }

  /**
   * Whether a single seat's work goes back to that seat (strategies requiring
   * `workerCompletion`, whose candidate a single-step phase produced): null where
   * it does not apply, `{ refusal }` saying why not here, else what to return.
   * Two things another turn can answer: a check of this revision that failed at
   * the gate, and a seat that called the task unfinished for want of something
   * the check has since run. A blocker that needs a person, a check that did not
   * complete or could not be judged (inconclusiveBase), a candidate the seat
   * left unchanged after the last return, and the bound all end the run instead.
   */
  workerReturn ({ conditions, check, gating, gateRun, workerTurn, workerResult, current }) {
    if (!this.snapshot.completion.requires.includes('workerCompletion') || !workerTurn || this.run.workspace?.isolation === 'in-place') return null
    const phase = this.snapshot.phases.find((p) => p.step && p.id === workerTurn.step.phase && p.step.id === workerTurn.step.stepId)
    if (!phase) return null
    const refuse = (refusal) => ({ refusal })
    const others = this.snapshot.completion.requires.filter((c) => !['workerCompletion', 'checksSatisfied', 'deliveryCompleted'].includes(c) && !conditions[c])
    if (others.length) return refuse(`other closure conditions are unmet: ${others.join(', ')}`)
    const reasons = []
    if (!conditions.checksSatisfied) {
      if (gating !== 'failed') return refuse(`the check did not complete (${gating ?? 'no result'})`)
      if (inconclusiveBase(check, gateRun)) return refuse('the check could not be judged: nothing in the candidate answers that')
      reasons.push({ kind: 'check-failed', detail: gateReason(check, gateRun) })
    }
    if (conditions.workerCompletion === false) {
      if (workerResult?.completed !== false) return refuse('the completion does not describe the current candidate')
      const owner = (workerResult.blockers ?? []).find((b) => ['operator-decision', 'missing-information', 'out-of-scope'].includes(b.needs))
      if (owner) return refuse(`a blocker needs a person (${owner.needs})`)
      if (!check.revision || !['passed', 'failed'].includes(gating)) return refuse('no check result of this revision exists to answer the blockers with')
      reasons.push({ kind: 'task-incomplete', detail: (workerResult.blockers ?? []).map((b) => b.description).join(' | ') })
    }
    if (!reasons.length) return null
    const returns = this.run.workerReturns ?? []
    if (returns.length >= MAX_WORKER_RETURNS) return refuse('bound-reached')
    if (returns.at(-1)?.revision === current) return refuse('unchanged: the seat answered the last return with the same candidate')
    return { phase, byStep: workerTurn.step, reasons, check, gating, revision: current }
  }

  /**
   * The automatic return of a single seat's work: one engine decision step
   * (`<phase>:return`, replayed by plan() as one more round of that step) quoting
   * what failed, in the same worktree and session. The step's `decisions` context
   * carries the text to the seat; a changed candidate is checked as any revision.
   */
  async returnToWorker ({ phase, byStep, reasons, check, gating, revision }) {
    const at = this.clock.iso()
    const count = (this.run.workerReturns?.length ?? 0) + 1
    const dir = check.dir ? path.join(store.runDir(this.issuePath, this.runId), check.dir) : null
    const failed = (check.commands ?? []).filter((c) => c.required !== false && !c.passed)
    const tail = (text) => { const t = String(text ?? '').trim(); return t.length > 1500 ? `…${t.slice(-1500)}` : t }
    const lines = [`The engine returns this task to you for one more turn (automatic return ${count} of ${MAX_WORKER_RETURNS}). Nobody else acts on it: fix what is named here in the workspace and return singleSeatResult again.`]
    for (const r of reasons) {
      if (r.kind === 'check-failed') {
        lines.push(`The engine's check of revision ${revision} failed: ${r.detail}.${dir ? ` Its logs, one .log per command, are in ${dir}.` : ''}`)
        for (const c of failed) lines.push(`Command ${c.id} (exit ${c.exitCode ?? 'none'}${c.timedOut ? ', timed out' : ''}), end of its output:${NL}${tail(c.stdout) || tail(c.stderr) || '(no output recorded)'}`)
        for (const f of check.modules?.selftestFailures ?? []) lines.push(`Failed test: ${f.command}: ${f.test}`)
        lines.push('Change the candidate so the check passes. An unchanged candidate ends the run.')
      } else {
        lines.push(`You reported the task unfinished: ${r.detail}.`)
        lines.push(gating === 'passed'
          ? `Since then the engine ran the project's check on revision ${revision} and it passed${dir ? ` (logs in ${dir})` : ''}. What only that drive could verify is no longer a blocker: read the result, finish anything still open, and set completed true when the work asked for is in the workspace. Keep completed false only for work that is really not done, and name it.`
          : 'Finish what is open; keep completed false only for work that is really not done, and name it.')
      }
    }
    const answer = lines.join(NL + NL)
    const decision = { pauseId: null, key: returnKey(phase), question: `Return "${phase.title ?? phase.id}" to its seat: ${reasons.map((r) => r.kind).join(', ')}.`, options: null, answer,
      actor: 'engine', automatic: true, askedBy: { phase: phase.id, stepId: phase.step.id, step: byStep.number }, askedAt: at, at }
    const invocationId = `decision-${uuid()}`
    const response = `# Engine: return to the seat${NL}${NL}${answer}${NL}${NL}Recorded by the engine at ${at}.${NL}`
    const created = await this.stepStore.create({ name: 'return', response, invocationId })
    this.run.steps.push({
      number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: phase.id, round: 0, attempt: 1,
      invocationId, startedAt: at, endedAt: at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
    })
    const entry = { at, step: created.number, phase: phase.id, revision, reasons: reasons.map((r) => r.kind), check: check.dir ?? null }
    this.run.workerReturns ??= []
    this.run.workerReturns.push(entry)
    this.run.blockedReason = null
    this.run.closure = null
    await this.persist({ type: 'worker-returned', ...entry })
  }

  /** The author step that produced the current candidate and its phase: where a delivery return goes. */
  deliveryReturnTarget () {
    const byStep = this.run.steps.find((s) => s.number === this.run.revisions.at(-1)?.byStep)
    const writes = (step) => step?.id === byStep?.stepId && step.recordsRevision === true
    const phase = byStep ? this.snapshot.phases.find((p) => p.id === byStep.phase && (p.loop ? p.loop.steps.some(writes) : writes(p.step))) : null
    return phase ? { phase, byStep } : null
  }

  /**
   * The automatic return of a delivery the source refused for a text conflict
   * (delivery-return.mjs): the run's base moves to the source as it is, the
   * worktree becomes the approved change on it with the conflicts as markers,
   * and one engine decision step (`<phase>:return`, replayed like any return)
   * gives the author its round. The move is journaled first
   * (`run.pendingDeliveryReturn`) and built only from what was kept — the
   * approved patch, the old base and its baseline — so a process that dies in
   * it does it again (resumeDeliveryReturn). `{ returned }`, `{ refusal }` with
   * nothing changed, or `{ interrupted }` with the run blocked.
   */
  async returnFromDelivery ({ phase, byStep, policy, approved = null, resume = null }) {
    const runDir = store.runDir(this.issuePath, this.runId)
    const ws = this.run.workspace
    const n = (this.run.deliveryReturns?.length ?? 0) + 1
    const from = resume?.from ?? { revision: approved.revision, artifactRef: approved.artifactRef, patchHash: approved.patchHash ?? null, baseCommit: ws.baseCommit, ...(ws.repository ? { sourceBase: ws.sourceBase ?? ws.baseCommit } : {}) }
    const kept = path.join(runDir, 'delivery-return', String(n))
    const keptMap = async (name) => new Map(Object.entries(JSON.parse(await fs.readFile(path.join(kept, name), 'utf8'))))
    let baseline = this.baseline ?? new Map()
    if (resume) {
      baseline = await keptMap('previous-baseline.json')
      baseline.modes = await keptMap('previous-baseline-modes.json')
    } else {
      await fs.mkdir(kept, { recursive: true })
      await writeJson(path.join(kept, 'previous-baseline.json'), Object.fromEntries(baseline))
      await writeJson(path.join(kept, 'previous-baseline-modes.json'), Object.fromEntries(baseline.modes ?? []))
    }
    await this.hook('beforeDeliveryRebase')
    // The rebase writes refs/devpanel/delivery-return/* into the source (or the Git store): a full verification that
    // snapshots it is waited for first, and the ticket is held until the return is written (cycle-gates.mjs).
    const returnTicket = await this.cycleWrite(this.sourceRepositories(), { action: 'delivery-return' })
    try {
      return await this.returnRebased({ phase, byStep, policy, resume, runDir, ws, n, from, baseline })
    } finally {
      returnTicket.release()
    }
  }

  async returnRebased ({ phase, byStep, policy, resume, runDir, ws, n, from, baseline }) {
    const rebase = await rebaseOntoSource({ workspace: { ...ws, baseCommit: from.baseCommit, ...(ws.repository ? { sourceBase: from.sourceBase } : {}) }, baseline, revision: from.revision,
      patchFile: path.join(runDir, from.artifactRef), policy: policy ?? {}, runDir, runId: this.runId, n, clock: this.clock, extraPaths: resume?.paths ?? [] })
    if (rebase.state !== 'rebased') return { refusal: rebase.reason }
    try {
      const at = this.clock.iso()
      this.run.pendingDeliveryReturn = { n, state: 'writing', at, phase: phase.id, byStep: byStep.number, from, sourceBase: rebase.sourceBase, paths: rebase.paths }
      await this.persist({ type: 'delivery-return-started', n, from: from.revision, sourceBase: rebase.sourceBase })
      await rebase.write()
      await this.hook('afterDeliveryRebase')
      await store.writeBaseline(this.issuePath, this.runId, rebase.baseline)
      this.baseline = rebase.baseline
      this.run.workspace = { ...ws, baseCommit: rebase.sourceBase, ...(ws.repository ? { sourceBase: rebase.publicationBase ?? rebase.sourceBase } : {}) }
      // The engine wrote the worktree and moved its HEAD: that state is the next turn's integrity baseline.
      if (this.run.integrity) {
        const before = await readIntegrity(this.integrityDir(), this.run.integrity.checkpoint)
        const checkpoint = `delivery-return-${n}`
        await writeIntegrity(this.integrityDir(), checkpoint, await captureIntegrity(this.run.workspace, { clock: this.clock, trackedPaths: before.trackedPaths }))
        this.run.integrity = { ...this.run.integrity, checkpoint }
      }
      // The modules tier compares against the base's checksums: the base is another now.
      if (this.run.modules?.base) delete this.run.modules.base
      const entry = { n, at, phase: phase.id, from, sourceBase: rebase.sourceBase, mergeCommit: rebase.mergeCommit, conflicts: recordedConflicts(rebase.conflicts), appended: rebase.appended,
        refused: this.run.delivery?.error ?? null, ...(resume ? { resumed: true } : {}) }
      const answer = returnAnswer(entry)
      const decision = { pauseId: null, key: returnKey(phase), question: `Return "${phase.title ?? phase.id}" to the author: delivery conflicted with the source in ${entry.conflicts.map((c) => c.path).join(', ')}.`, options: null, answer,
        actor: 'engine', automatic: true, deliveryReturn: n, askedBy: { phase: phase.id, stepId: phase.step?.id ?? null, step: byStep.number }, askedAt: at, at }
      const invocationId = `decision-${uuid()}`
      const response = `# Engine: return a delivery conflict to the author${NL}${NL}${answer}${NL}${NL}Recorded by the engine at ${at}.${NL}`
      const created = await this.stepStore.create({ name: 'return', response, invocationId })
      this.run.steps.push({
        number: created.number, slug: created.slug, basedOnRevision: null, stepId: 'decision', role: 'operator', phase: phase.id, round: 0, attempt: 1,
        invocationId, startedAt: at, endedAt: at, durationMs: null, durationUnknown: null, revision: null, outputRef: null, usage: null, response, decision
      })
      // The confirmation named the approved revision; the reconciled one is confirmed again.
      this.run.supersededSteps = [...new Set([...(this.run.supersededSteps ?? []), ...this.run.steps.filter((s) => this.outputs[s.number]?.contract === 'closureConfirmation').map((s) => s.number)])]
      this.run.deliveryReturns = [...(this.run.deliveryReturns ?? []), { ...entry, step: created.number }]
      // Nothing taken on the approved revision is carried: not even where the reconciled content were to hash the same.
      this.run.approvals = []
      this.run.checkResults = []
      delete this.run.pendingDeliveryReturn
      this.run.delivery = null
      this.run.blockedReason = null
      this.run.closure = null
      await this.persist({ type: 'delivery-returned', n, step: created.number, phase: phase.id, from: from.revision, sourceBase: rebase.sourceBase, conflicts: entry.conflicts.map((c) => c.path) })
      return { returned: true }
    } catch (error) {
      if (error.simulatedCrash) throw error
      await this.blockDeliveryReturn(error.message)
      return { interrupted: true }
    } finally {
      await rebase.release()
    }
  }

  /** A delivery return that cannot be finished: the worktree is neither the approved revision nor its merge, and a person decides. */
  async blockDeliveryReturn (error) {
    this.run.pendingDeliveryReturn = { ...this.run.pendingDeliveryReturn, state: 'interrupted', error }
    this.run.status = 'blocked'
    this.run.blockedReason = 'delivery-return-interrupted'
    this.run.outcome = 'unresolved'
    await this.persist({ type: 'delivery-return-interrupted', n: this.run.pendingDeliveryReturn.n, error })
  }

  /** Closure reached with a journaled delivery return: finish it from what it kept, or leave the run blocked saying why. */
  async resumeDeliveryReturn ({ mayReturn }) {
    const pending = this.run.pendingDeliveryReturn
    const phase = this.snapshot.phases.find((p) => p.id === pending.phase)
    const byStep = this.run.steps.find((s) => s.number === pending.byStep)
    if (pending.state !== 'writing' || !mayReturn || !phase || !byStep) return this.blockDeliveryReturn(pending.error ?? 'the move of the worktree onto the current source was interrupted')
    const policy = await Promise.resolve(this.reconcilePolicy?.()).catch(() => null)
    const back = await this.returnFromDelivery({ phase, byStep, policy, resume: pending })
    if (back.returned) return 'returned'
    if (back.refusal) await this.blockDeliveryReturn(`interrupted, and it cannot be done again: ${back.refusal}`)
  }
}
