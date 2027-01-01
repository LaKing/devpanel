// Engine part: what a coordinator's handoff does: the triage handoff, window and plan effects, operator requests.
import { captureWindow } from '../current-window.mjs'
import { publishFindings } from '../tactical-issues.mjs'
import { foldSizing, recordIssueSizing, seatDispositions } from '../triage-sizing.mjs'
import { firstBriefAfterTriage, decisionsOf } from './steps.mjs'
import { NL, uuid } from './basics.mjs'

export class EngineCoordinatorEffects {
  /**
   * The first brief, written in the triage turn.
   *
   * Triage and the round-0 brief were two coordinator turns over the same
   * context, one after the other. When the triage output carries a
   * `firstHandoff`, it is recorded as that brief — through commitTurn, so it is
   * validated against the handoff contract and its effects apply exactly as a
   * separately written one would — without invoking anyone. Anything else (no
   * firstHandoff, an invalid one, a repair, a later round) runs the brief turn.
   */
  async adoptTriageHandoff (next) {
    if (next?.kind !== 'turn' || next.round !== 0 || next.attempt !== 1 || next.repair) return false
    const brief = firstBriefAfterTriage(this.snapshot)
    if (!brief || brief.phase.id !== next.phase.id || brief.step.id !== next.step.id) return false
    const triage = this.activeSteps().at(-1)
    const out = triage && this.outputs[triage.number]
    const handoff = out?.valid === true && out.contract === 'triageResult' ? out.output.firstHandoff : null
    if (!handoff) return false
    const derived = { ...handoff, windowDecision: handoff.windowDecision ?? 'keep' }
    const now = this.clock.iso()
    const pending = {
      // Deterministic: a replay after a crash dedupes on it instead of adding a step.
      invocationId: `triage-handoff-${triage.invocationId}`,
      startedAt: now,
      answeredAt: now,
      derivedFrom: triage.number,
      stepNumber: null,
      cursor: { phase: next.phase.id, stepId: next.step.id, round: 0, attempt: 1, contract: next.step.output, recordsRevision: false, startedFromRevision: null }
    }
    const response = '```json' + NL + JSON.stringify(derived, null, 2) + NL + '```' + NL + NL + `Written in the triage turn (step ${triage.number}); no separate coordinator invocation.`
    const created = await this.commitTurn({ role: next.step.role, pending, response, session: null, usage: null })
    const step = this.run.steps.find((x) => x.number === created.number)
    if (step) step.derivedFrom = triage.number
    await this.persist({ type: 'handoff-from-triage', number: created.number, from: triage.number })
    return true
  }

  async applyCoordinatorEffects () {
    for (const s of this.activeSteps()) {
      const out = this.outputs[s.number]
      const investigatorDisposition = this.snapshot.tactic === 'triage' &&
        this.snapshot.completion.requires.includes('reportDispositionRecorded') &&
        s.role === 'investigator' && out?.contract === 'triageDisposition'
      if (!out?.valid || (s.role !== 'coordinator' && !investigatorDisposition)) continue
      this.run.coordinatorEffects ??= {}
      if (this.run.coordinatorEffects[s.number]) continue
      // Two-seat sizing: the disposition is recorded once every occupied
      // investigator seat's LATEST attempt is valid and consistent, and only on
      // the primary seat's latest such step. A seat still owing a repair holds
      // the effect (nothing recorded, nothing published), and a superseded
      // attempt never gets one, so a repair always replaces what it repaired.
      let sizing = null
      if (investigatorDisposition) {
        const seats = seatDispositions(this.snapshot, this.activeSteps(), this.outputs)
        if (seats.some((seat) => !seat.output)) continue
        if (seats.find((seat) => seat.role === s.role)?.step !== s.number) continue
        sizing = foldSizing(this.snapshot, this.activeSteps(), this.outputs)
      }
      const decision = out.output.windowDecision
      if (decision === 'restart-required') {
        this.run.status='blocked'; this.run.blockedReason='coordinator-requested-source-refresh'; this.run.outcome='unresolved'
        await this.persist({type:'source-refresh-required',step:s.number}); return false
      }
      // `restartPlan` reopens the whole plan cycle from an IMPLEMENTATION brief,
      // when the writer has found the approved plan materially wrong. From a
      // plan-review brief the same flag is only "the plan needs another round",
      // which the loop already provides — honouring it there restarted the run
      // from triage, cleared the round's findings and reset the round counter,
      // so the loop's maxRounds never engaged (thirteen round-0 drafts on the
      // wildcard-certificates run). Only an implement-review brief may restart;
      // anywhere else the flag is ignored, on record.
      const restartAsked = out.contract === 'handoff' && out.output.restartPlan === true && this.snapshot.tactic === 'plan-and-implement'
      const restartPlan = restartAsked && s.phase === 'implement-review'
      const ignored = restartAsked && !restartPlan ? ['restartPlan'] : []
      const lastRefresh = Math.max(-1, ...Object.entries(this.run.coordinatorEffects)
        .filter(([number, effect]) => Number(number) < s.number && effect.reset === 'evidence')
        .map(([number]) => Number(number)))
      const workerSinceRefresh = this.run.steps.some(prior => Number(prior.number) > Number(lastRefresh) && Number(prior.number) < Number(s.number) &&
        prior.role !== 'coordinator' && prior.role !== 'operator' && this.outputs[prior.number]?.valid &&
        !(this.run.supersededSteps ?? []).includes(prior.number))
      const refresh = decision === 'refresh-evidence' && (lastRefresh < 0 || workerSinceRefresh)
      if (decision === 'refresh-evidence' && !refresh) ignored.push('refresh-evidence: awaiting worker progress')
      if (refresh) {
        this.run.currentWindow=await captureWindow({issuePath:this.issuePath,runId:this.runId,workspace:this.run.workspace,evidence:this.snapshot.evidence,limits:this.snapshot.windowLimits,previous:this.run.currentWindow,reason:out.output.rationale??out.output.reasoning??'coordinator requested fresh evidence'})
      }
      if (refresh || restartPlan) {
        this.run.windowResetAfter=s.number
        this.run.approvals=[];this.run.outstandingFindings=[]
        if (this.run.reportDisposition) {
          this.run.priorDispositions ??= []
          this.run.priorDispositions.push(this.run.reportDisposition)
          delete this.run.reportDisposition
        }
      } else if (out.contract === 'reportDisposition' || investigatorDisposition) {
        // An inquiry (Phase 4, R3-5) publishes nothing: its findings are kept as
        // proposals the supervisor may later turn into issues. The flag is in the
        // snapshot, so a replay after a crash stays side-effect-free too.
        if (this.snapshot.runOptions?.inquiry === true) {
          this.run.reportDisposition = { ...out.output, issues: [], proposals: out.output.issues ?? [], byStep:s.number, windowId:this.run.currentWindow?.id }
        } else {
          const issues = await publishFindings({ issuePath:this.issuePath, runId:this.runId, project:this.run.issue.project, output:out.output, participants:this.run.participants,
            onCreated:() => this.emit?.({ type:'issues-created' }) })
          this.run.reportDisposition = { ...out.output, issues, byStep:s.number, windowId:this.run.currentWindow?.id }
        }
        if (sizing) {
          this.run.reportDisposition.sizing = { ...sizing, runId: this.runId }
          if (this.snapshot.runOptions?.inquiry !== true) await recordIssueSizing(this.issuePath, sizing, { runId: this.runId, byStep: s.number, at: this.clock.iso() })
        }
      }
      // What the effect did is on the record, so a later reading can tell a cycle
      // restart from a repaired first step without inferring it.
      const reset = refresh ? 'evidence' : restartPlan ? 'plan' : null
      this.run.coordinatorEffects[s.number]={at:this.clock.iso(),window:this.run.currentWindow?.id??null,...(reset?{reset}:{}),...(ignored.length?{ignored}:{})}
      await this.persist({type:'coordinator-effect',step:s.number,...(reset?{reset}:{}),...(ignored.length?{ignored}:{})})
    }
    return true
  }

  /**
   * Work the run cannot do for itself, because it belongs to the live checkout
   * and not to this worktree: a participant that reached the checkout would
   * change what the fingerprint measures, so the run stops and asks instead.
   *
   * Independent of tactic — any strategy whose coordinator authors a handoff may
   * ask — and marked before the pause is persisted, so a crash between the two
   * cannot ask the same thing twice. The handoff this turn authored is delivered
   * after the answer, which is recorded as a step like any other.
   */
  async applyOperatorRequests () {
    for (const s of this.activeSteps()) {
      const out = this.outputs[s.number]
      if (!out?.valid || s.role !== 'coordinator' || out.contract !== 'handoff') continue
      const request = out.output.operatorRequest
      if (!request) continue
      this.run.operatorRequests ??= {}
      if (decisionsOf(this.run.steps).some(d => d.key === `operator-request:${s.number}` && d.step > s.number)) continue
      this.run.operatorRequests[s.number] = { at: this.clock.iso(), ...request }
      const ask = {
        id: uuid(), at: this.clock.iso(),
        key: `operator-request:${s.number}`,
        question: request.question,
        options: null,
        askedBy: { phase: s.phase ?? null, stepId: s.stepId ?? null, step: s.number, role: 'coordinator' },
        decisionKind: 'operator-request',
        request: { reason: request.reason, projectAction: request.projectAction ?? null, category: request.category ?? null, recommendation: request.recommendation ?? null }
      }
      // The panel first: an answer it gives is this request's decision, and the next request is looked at.
      const outcome = await this.consultFirst(ask, { category: request.category ?? null })
      if (outcome === 'answered') continue
      if (outcome === 'ask') await this.pauseFor(ask)
      return false
    }
    return true
  }
}
