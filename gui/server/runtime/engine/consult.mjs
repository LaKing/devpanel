// Engine part: questions that would go to a person: the consult panel first, and owner holds.
import crypto from 'node:crypto'
import { enterRecovery } from '../run-control.mjs'
import * as store from '../store.mjs'
import { openPlanReviewHold, ownerHoldKey, ownerHoldsOf } from '../owner-holds.mjs'
import { NL, uuid } from './basics.mjs'

export class EngineConsult {
  /**
   * A question for a person goes to the consult panel first (docs/consult.md,
   * execution-contract.md "The consult panel answers first").
   *
   * `answered`: the panel decided (the seats asked agreed, or the majority after the last round); it is recorded as the
   * decision and the run goes on. `ask`: a person must be asked, and `ask` now
   * carries what the panel said (`consult`) and the question written for a
   * person (`brief`). `stopped`: the run was stopped while the panel worked.
   *
   * The outcome is the panel's rule, never a coordinator's reading: nothing a
   * coordinator writes turns an escalation into an answer. A `technical`
   * request never waits for a person, so whatever the panel said is recorded
   * as the decision and the coordinator weighs it.
   */
  async consultFirst (ask, { category = null } = {}) {
    const technical = category === 'technical'
    // A work order for the live checkout is not a question; a closed question
    // (continue/stop) takes one of its options, which no opinion is.
    if (category === 'live-checkout' || ask.options?.length) return 'ask'
    if (!this.consult) return technical ? this.technicalUnasked(ask, 'no consult panel is available to this run') : 'ask'
    const runDir = store.runDir(this.issuePath, this.runId)
    const base = {
      key: ask.key, question: ask.question, reason: ask.request?.reason ?? null, recommendation: ask.request?.recommendation ?? null,
      category: ask.request?.holdCategory ?? category, askedBy: ask.askedBy, project: this.run.issue.project, issueDir: this.issuePath,
      worktree: this.run.workspace?.state === 'removed' || this.run.workspace?.isolation === 'in-place' ? null : this.run.workspace?.path ?? null
    }
    // What this run already asked is read before today's configuration: a replay
    // after a crash must find the recorded answer whether or not the panel has
    // been switched off or its categories changed since. `run.consulting` names
    // a consult that was cut short, with the mode it was started in.
    const cut = this.run.consulting?.key === ask.key ? this.run.consulting : null
    let mode = cut?.mode ?? null
    let result = null
    for (const m of mode ? [mode] : ['decide', 'brief']) {
      result = await this.consult.recorded({ ...base, mode: m }, { callerDir: runDir })
      if (result) { mode = m; break }
    }
    if (!result) {
      const panel = await this.consult.panel().catch(() => null)
      const asked = Object.values(this.run.consults ?? {})
      const refusal = !panel?.enabled ? 'the consult panel is not configured or is switched off'
        : asked.length >= panel.maxPerRun || (technical && asked.filter((c) => c.category === 'technical').length >= panel.maxTechnicalPerRun)
          ? `this run has used its consults (${asked.length} of ${panel.maxPerRun}, technical at most ${panel.maxTechnicalPerRun})` : null
      if (refusal) {
        // Checked before anything is dropped or decided: a consult with a seat
        // still unsettled stays pending, whatever today's panel would allow.
        const open = await this.unsettledSeats(base, mode, runDir)
        if (open.length) return this.blockForConsultRecovery(ask, open, refusal)
        if (cut) { this.run.consulting = null; await this.persist({ type: 'consult-dropped', key: ask.key, reason: refusal }) }
        return technical ? this.technicalUnasked(ask, refusal) : 'ask'
      }
      mode ??= (panel.alwaysHuman ?? []).includes(category) ? 'brief' : 'decide'
      // The time the panel takes is excused from the wall clock like a wait for a
      // person, credited per stretch it actually ran: a stop in the middle is
      // suspended time of its own and must not be counted twice.
      const stretch = this.clock.now()
      const credit = () => { this.run.controlSuspendedMs = (this.run.controlSuspendedMs ?? 0) + Math.max(0, this.clock.now() - stretch) }
      this.run.status = 'running'
      this.run.consulting = { key: ask.key, mode, startedAt: cut?.startedAt ?? ask.at }
      await this.persist({ type: 'consulting', key: ask.key, mode })
      try {
        result = await this.consult.consult({ ...base, mode }, { callerDir: runDir, signal: this.controller.signal })
        credit()
      } catch (error) {
        credit()
        if (error.name !== 'AbortError' && !this.controller.signal.aborted) {
          // A fault with a seat of this consult still unsettled (an interrupted
          // guarded turn): no fallback is decided past it; the run waits on recovery.
          const open = await this.unsettledSeats(base, mode, runDir)
          if (open.length) return this.blockForConsultRecovery(ask, open, error.message)
          // The panel is advice: a fault in it never fails the run, the question goes to a person.
          this.run.consulting = null
          await this.persist({ type: 'consult-failed', key: ask.key, error: String(error.message).slice(0, 400) })
          return technical ? this.technicalUnasked(ask, `the consult failed: ${error.message}`) : 'ask'
        }
        // The marker stays: the consult goes on from its record when the run is resumed.
        await this.settleAbort()
        return 'stopped'
      }
    }
    // A seat of this consult was interrupted inside a guarded turn and could not
    // be checked yet (consult.mjs pendingRecovery): nothing is decided or
    // recorded. The marker stays, and the run waits on the public recovery
    // action, which drives back here and consults again.
    if (result.pendingRecovery) return this.blockForConsultRecovery(ask, result.unsettled ?? [], result.reason)
    // The decision step spans the question from when it was first raised.
    if (this.run.consulting?.key === ask.key) ask.at = this.run.consulting.startedAt
    this.run.consulting = null
    this.run.consults ??= {}
    this.run.consults[result.id] = { key: ask.key, category, mode, outcome: result.outcome, reason: result.reason ?? null, rounds: result.rounds, costUsd: result.costUsd ?? null, costUnknown: Boolean(result.costUnknown), durationMs: result.durationMs, at: result.recordedAt ?? this.clock.iso() }
    const seats = result.opinions.filter((o, i, all) => all.findLast((x) => x.seat === o.seat) === o)
    const actor = `consult panel (${seats.map((o) => `${o.model}${o.effort ? `@${o.effort}` : ''}`).join(' + ')})`
    const consult = { id: result.id, outcome: result.outcome, choice: result.choice ?? null, conditions: result.conditions ?? [], reason: result.reason ?? null, ...(result.dissent?.length ? { dissent: result.dissent } : {}), opinions: seats }
    const invocationId = `decision-consult-${result.id}`
    if (result.outcome === 'resolved') {
      const { decision, created } = await this.recordDecision(ask, { answer: result.answerText, actor, consult, invocationId, waitedMs: 0 })
      await this.persist({ type: 'decision', number: created.number, key: decision.key, answer: decision.answer, actor, consult: result.id })
      return 'answered'
    }
    if (technical) {
      const said = seats.map((o) => (o.error ? `${o.seat}: no opinion (${o.error.message})` : `${o.seat} (${o.confidence}): ${o.answer ?? o.reasoning}${o.conditions?.length ? ` Conditions: ${o.conditions.join('; ')}` : ''}`)).join(NL)
      const answer = `The consult panel did not settle this (${result.reason ?? result.outcome}).${NL}${said}${NL}Decide it yourself from these and record the choice in assumptions, naming what you weighed; if it cannot be decided without the owner, raise an owner-gate request with this question.`
      const { decision, created } = await this.recordDecision(ask, { answer, actor, consult, invocationId, waitedMs: 0 })
      await this.persist({ type: 'decision', number: created.number, key: decision.key, answer: decision.answer, actor, consult: result.id })
      return 'answered'
    }
    ask.consult = { id: result.id, outcome: result.outcome, reason: result.reason ?? null, positions: result.brief?.positions ?? seats.map((o) => ({ seat: o.seat, verdict: o.verdict ?? null, choice: o.choice ?? null, answer: o.answer ?? null, confidence: o.confidence ?? null })) }
    if (result.brief) ask.brief = result.brief
    // The wait for a person starts now; the panel's time is already credited.
    ask.at = this.clock.iso()
    return 'ask'
  }

  /**
   * The consult's seats not yet settled (consult.mjs unsettled), for the mode it
   * ran in, else either. A check that fails counts as pending, never as none.
   */
  async unsettledSeats (base, mode, runDir) {
    if (typeof this.consult?.unsettled !== 'function') return []
    const open = []
    for (const m of mode ? [mode] : ['decide', 'brief']) {
      try { open.push(...(await this.consult.unsettled({ ...base, mode: m }, { callerDir: runDir }) ?? [])) } catch (error) { open.push(`(pending seats could not be read: ${error.message})`) }
    }
    return open
  }

  /** Nothing decided: the consult's marker stays and the run waits on the public recovery action, which consults again. */
  async blockForConsultRecovery (ask, unsettled, why = null) {
    enterRecovery(this.run, { ownerLost: true, consultPending: true,
      reason: `the consult panel has a seat turn that was interrupted and is not settled yet (${unsettled.join(', ') || why || 'pending'}); recover to consult again` }, this.clock.iso())
    await this.persist({ type: 'consult-pending', key: ask.key, unsettled })
    return 'stopped'
  }

  /** A technical question the panel could not be asked: the coordinator is told, and decides as before. */
  async technicalUnasked (ask, why) {
    const { decision, created } = await this.recordDecision(ask, { answer: `The consult panel was not asked: ${why}. Decide it yourself and record the choice in assumptions.`, actor: 'engine',
      invocationId: `decision-unasked-${crypto.createHash('sha256').update(ask.key).digest('hex').slice(0, 16)}`, waitedMs: 0 })
    await this.persist({ type: 'decision', number: created.number, key: decision.key, answer: decision.answer, actor: 'engine' })
    return 'answered'
  }

  /** The holds on the run's record, for whoever reads it; the gate derives them from the steps itself. */
  async recordOwnerHolds () {
    const holds = ownerHoldsOf(this.run.steps, this.outputs)
    if (!holds.length) return
    const record = Object.fromEntries(holds.map(({ identity, ...hold }) => [identity, hold]))
    if (JSON.stringify(record) === JSON.stringify(this.run.ownerHolds)) return
    this.run.ownerHolds = record
    await this.persist({ type: 'owner-holds', open: holds.filter((h) => !h.answeredByStep).map((h) => h.identity) })
  }

  /** One question at a time, verbatim: the answer closes the hold by that wording. Returns consultFirst's outcome. */
  async pauseForOwnerHold (hold, next = null) {
    const ask = {
      id: uuid(), at: this.clock.iso(),
      key: ownerHoldKey(hold),
      question: hold.question,
      options: null,
      // The phase is where the run stands (a plan-review hold: where it was stated), so the
      // answer's step sits there; the rest is who asked.
      askedBy: { phase: next?.phase.id ?? hold.phase, stepId: hold.stepId, step: hold.latestStep, role: hold.role },
      decisionKind: 'owner-hold',
      request: { reason: hold.reason, projectAction: null, category: 'owner-gate', holdCategory: hold.category, recommendation: hold.recommendation }
    }
    // The panel first (consultFirst): its answer closes the hold exactly as the owner's would.
    const outcome = await this.consultFirst(ask, { category: hold.category })
    if (outcome === 'ask') {
      // A Stop came meanwhile: it settles as a cancellation, never as a question.
      if (this.controller.signal.aborted) { await this.recordOwnerHolds(); await this.settleAbort(); return 'stopped' }
      await this.pauseFor(ask)
    }
    return outcome
  }

  /**
   * Every open hold stated in plan review, put to the panel in turn
   * (execution-contract.md "Owner holds"). 'answered' when none is left open, else
   * the outcome for the one that was not: 'ask' (paused with the panel's brief),
   * 'stopped', or a consult recovery block. A Stop wins before each hold and after
   * the last one.
   */
  async settlePlanReviewHolds () {
    const asked = new Set()
    const stop = async () => { await this.recordOwnerHolds(); await this.settleAbort(); return 'stopped' }
    for (let hold; (hold = openPlanReviewHold(this.snapshot, this.run.steps, this.outputs));) {
      if (this.controller.signal.aborted) return stop()
      // Cannot happen: the answer carries the hold's key and question. Loud rather than endless.
      if (asked.has(hold.identity)) throw new Error(`owner hold ${hold.identity} is still open after its answer`)
      asked.add(hold.identity)
      await this.recordOwnerHolds()
      const outcome = await this.pauseForOwnerHold(hold)
      if (outcome !== 'answered') return outcome
    }
    if (this.controller.signal.aborted) return stop()
    await this.recordOwnerHolds()
    return 'answered'
  }
}
