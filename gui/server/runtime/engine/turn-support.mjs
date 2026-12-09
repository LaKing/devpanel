// Engine part: what surrounds one turn: the operator's instructions attached to it, its cost, its deadline, and
// the commit of its result as a step.
import { writeJson } from '../persistence.mjs'
import path from 'node:path'
import { ProcessError } from '../process.mjs'
import * as store from '../store.mjs'
import { readChat, instructionsBlock, selectInstructions, turnIdentity } from '../coordinator-chat.mjs'
import { extractOutput } from '../structured-output.mjs'
import { estimateCallCost, leavesCleanBaseline } from '../call-cost.mjs'
import { NL, DEADLINE_RECHECK_MIN_MS, recheckFields } from './basics.mjs'
import { attemptsOf, agentSteps } from './steps.mjs'

export class EngineTurnSupport {
  /**
   * A turn that ran and will never answer: it stays seat time beside any check.
   * It ended when it stopped, or was answered and then held; a turn the service
   * lost has no such time, and its end is now, because only a live engine records
   * a check and recovery comes before any new one: every check this interval can
   * overlap ran while the turn did.
   */
  /**
   * Operator instructions for one launch (coordinator-chat.mjs selectInstructions),
   * called with the chat's appends held, right before the runtime: reads the chat,
   * resets any session that may hold an earlier attempt's prompt, fills the slot
   * the prompt kept for them, and records on the pending invocation and the seat's
   * `turnInstructions` what this attempt carries, durably, before the call.
   * Anything that fails here failed before the runtime started.
   */
  async attachInstructions ({ role, p, pending, promptRecord, readAccess, coordinationOnly, slot, prompt, appended, setPrompt }) {
    try {
      const scope = readAccess ? 'read' : 'main'
      const key = turnIdentity(pending.cursor)
      const entries = await readChat(this.issuePath, this.runId)
      const sel = selectInstructions({ entries, steps: this.run.steps, role, scope, freshSession: !(readAccess ? p.readSession?.id : p.session?.id), record: p.turnInstructions ?? null, key })
      for (const s of sel.reset) { if (s === 'read') p.readSession = null; else p.session = null }
      // What this attempt resumes and the clean baseline it may price a running
      // total against (commitTurn), taken off the seat until the turn commits: an
      // attempt that fails after starting leaves the session's totals stale, so no
      // baseline survives it. One that provably never started gives it back
      // (unreachedAttempt).
      pending.priorSessionId = (readAccess ? p.readSession : p.session)?.id ?? null
      pending.usageBaseline = p.usageBaseline?.[scope] ?? null
      if (p.usageBaseline?.[scope]) { p.usageBaseline = { ...p.usageBaseline }; delete p.usageBaseline[scope] }
      p.turnInstructions = sel.replay
        ? { ...p.turnInstructions, reached: [...p.turnInstructions.reached, { invocationId: pending.invocationId, scope }] }
        : { key, snapshot: sel.snapshot, reached: [{ invocationId: pending.invocationId, scope }] }
      if (sel.list.length) {
        const text = instructionsBlock(sel.list, { earlier: sel.earlier, seat: coordinationOnly ? 'coordinator' : 'seat' })
        // Exactly what append() would have produced at this point of the prompt.
        const rendered = `${prompt.slice(0, slot.offset)}${NL}${NL}${text}${prompt.slice(slot.offset)}`
        appended.splice(slot.index, 0, { reason: 'operator-instructions', text })
        setPrompt(rendered)
        promptRecord.rendered = rendered
        pending.instructions = sel.list.map((e) => e.id)
        pending.instructionScope = scope
        await store.writePrompt(this.issuePath, this.runId, pending.invocationId, promptRecord)
      }
      const told = sel.list.length || sel.replay || sel.reset.length
      await this.persist(told ? { type: 'instructions-attached', role, invocationId: pending.invocationId, ids: pending.instructions ?? [], replay: sel.replay, reset: sel.reset } : null)
    } catch (error) {
      throw new ProcessError(`operator instructions could not be attached: ${error.message}`, { kind: 'environment-error', started: false })
    }
  }

  /**
   * What one committed turn cost: reported by the runtime, estimated from the
   * snapshot's roster price (call-cost.mjs), or unknown with the reason. A running
   * total is priced only on a fresh session or against a clean baseline the
   * previous turn on the same session recorded; a pending from before this
   * (no `priorSessionId`) counts as resumed without one.
   */
  stepCost (role, pending, session, usage) {
    if (typeof usage.costUsd === 'number') return { basis: 'reported', usd: usage.costUsd }
    const model = this.participantSpec(role)?.model ?? {}
    if (!model.pricing) return { basis: 'unknown', reason: 'no-pricing' }
    const prior = pending.priorSessionId
    const ownUsage = prior != null && pending.usageBaseline?.session === prior && session?.id === prior
    const est = estimateCallCost(usage, model.pricing, { resumed: prior !== null, ownUsage })
    if (est) return { basis: 'estimated', usd: est.usd, model: model.id, source: est.source, asOf: est.asOf, rates: est.rates, tokens: est.tokens, tokensBasis: est.tokensBasis }
    const counted = (v) => Number.isInteger(v) && v >= 0
    const any = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens].some((v) => counted(v) && v > 0)
    return { basis: 'unknown', reason: !counted(usage.inputTokens) || !counted(usage.outputTokens) || !any ? 'no-token-counts' : 'unproved-baseline' }
  }

  /** An attempt the runtime positively never started reached no session: it no longer fixes its turn's snapshot. */
  unreachedAttempt (p, invocationId, pending = null) {
    // Its session's totals are as the last committed turn left them.
    const scope = pending?.sessionScope === 'read' ? 'read' : 'main'
    if (pending?.usageBaseline && !p.usageBaseline?.[scope]) p.usageBaseline = { ...p.usageBaseline, [scope]: pending.usageBaseline }
    const record = p.turnInstructions
    if (!record?.reached?.some((r) => r.invocationId === invocationId)) return
    p.turnInstructions = { ...record, reached: record.reached.filter((r) => r.invocationId !== invocationId) }
  }

  recordInterruptedTurn (role, pending, reason) {
    if (!pending?.startedAt || pending.derivedFrom) return
    this.run.interruptedTurns ??= []
    this.run.interruptedTurns.push({ invocationId: pending.invocationId, role, stepId: pending.cursor?.stepId ?? null, startedAt: pending.startedAt, endedAt: pending.stoppedAt ?? pending.answeredAt ?? this.clock.iso(), reason, ...(pending.abandonedMs != null ? { abandonedMs: pending.abandonedMs } : {}) })
  }

  /**
   * Abort the in-flight invocation when the wall-clock budget expires. Returns a
   * cancel handle so a turn that finishes in time disarms it.
   */
  armDeadline () {
    const minutes = this.run.budgets.limits?.wallClockMinutes
    if (!minutes) return () => {}
    // Time already spent waiting on a check still running is free here too, not
    // only once its result is recorded.
    const left = () => minutes * 60_000 - this.wallClockElapsed()
    let disarm = () => {}, disarmed = false
    // Asked again when it fires: with no seat turn running a check or a wait for its
    // slot moves the deadline out, and one still open holds it still. A seat turn in
    // flight counts whatever runs beside it, so it is cut when this first fires.
    const arm = (after) => {
      disarm = this.clock.after(after, () => {
        if (disarmed || this.controller.signal.aborted) return
        const remaining = left()
        if (remaining > 0) arm(Math.max(remaining, DEADLINE_RECHECK_MIN_MS))
        else this.cancel('deadline')
      })
    }
    arm(left())
    return () => { disarmed = true; disarm() }
  }

  /**
   * Persist a completed turn. Idempotent by invocation id across every part —
   * folder creation, output storage, run state and revision recording — because
   * a crash can land between any two of them.
   */
  async commitTurn ({ role, pending, response, session, usage = null, adopted = false }) {
    await this.assertJournal()
    if (['quarantined', 'abandoned'].includes(this.run.integrity?.status)) throw new Error('source integrity requires a recovery disposition before accepting a turn')
    const cursor = pending.cursor
    const p = this.run.participants[role]

    // Every component is written idempotently, and the invocation stays PENDING
    // until all of them are durable. Clearing it earlier loses the ability to
    // tell a finished turn from one that stopped halfway through persistence.

    // 1. Folder and response. The allocator dedupes on the invocation id.
    const created = await this.stepStore.create({
      name: cursor.stepId,
      response,
      invocationId: pending.invocationId,
      onReserve: async (entry) => {
        p.pendingInvocation = { ...pending, stepNumber: entry.number, stepFolder: entry.folder }
        await this.saveRun()
      }
    })

    // 2. Structured output.
    if (!this.outputs[created.number]) {
      // Judged by the snapshot's definitions — the same frozen text the turn
      // was shown — never by whatever the schema file says now. The turn after which
      // plan() would block also brings its earlier attempts, decided once here and
      // recorded, so replay and runs already blocked are not judged anew.
      const lastRepairOf = cursor.attempt > this.snapshot.reviewPolicy.protocolRepair.maxAttempts
        ? attemptsOf(this.run.steps, cursor.phase, cursor.stepId, cursor.round, cursor.recheck ?? null, cursor.recheckDrive ?? null, cursor.diagnosticOf ?? null).filter((s) => s.attempt < cursor.attempt).map((s) => this.outputs[s.number])
        : null
      const extracted = await extractOutput(response, cursor.contract, { root: this.configRoot, contracts: this.snapshot.contracts, lastRepairOf })
      await store.writeOutput(this.issuePath, this.runId, created.number, {
        ...extracted,
        role,
        phase: cursor.phase,
        stepId: cursor.stepId,
        round: cursor.round,
        attempt: cursor.attempt,
        ...(cursor.recheck ? { recheck: cursor.recheck } : {}),
        ...recheckFields(cursor),
        invocationId: pending.invocationId,
        adopted
      })
      this.outputs[created.number] = extracted
    }

    const reportFile = this.snapshot.tactic ? path.join(store.runDir(this.issuePath,this.runId),'evidence','reports',`${created.number}.json`) : null
    if(reportFile)await writeJson(reportFile,{response,output:this.outputs[created.number]})

    // 3. Run state.
    if (!this.run.steps.some((s) => s.invocationId === pending.invocationId)) {
      if (session) { if (pending.sessionScope === 'read') p.readSession = session; else p.session = session }
      // The turn is recorded with what it carried: nothing of it is left to replay.
      if (p.turnInstructions?.key === turnIdentity(cursor)) delete p.turnInstructions
      p.turns += 1

      // `answeredAt` is absent only for work adopted after a restart: the agent
      // finished at a time nobody recorded. That is unknown, not zero, and
      // inventing a number here would put a fabricated duration on screen.
      const endedAt = pending.answeredAt ?? null
      const durationMs = endedAt && pending.startedAt
        ? Math.max(0, Date.parse(endedAt) - Date.parse(pending.startedAt))
        : null

      const basedOn = this.outputs[created.number]?.output?.basedOnRevision
      const cost = usage ? this.stepCost(role, pending, session, usage) : null
      this.run.steps.push({
        number: created.number,
        slug: created.slug,
        basedOnRevision: basedOn === undefined ? null : basedOn,
        stepId: cursor.stepId,
        role,
        phase: cursor.phase,
        round: cursor.round,
        attempt: cursor.attempt,
        // A re-review of this revision once its check had a result (plan()).
        ...(cursor.recheck ? { recheck: cursor.recheck } : {}),
        ...recheckFields(cursor),
        invocationId: pending.invocationId,
        startedAt: pending.startedAt ?? null,
        ...(cursor.contract === 'reviewResult' && session?.id ? { reviewSession: session.id } : {}),
        endedAt,
        durationMs,
        durationUnknown: durationMs === null
          ? 'adopted after a restart — the runtime finished at a time nothing recorded'
          : null,
        // Not a duration: how far check time beside this turn stays counted.
        ...(endedAt ? {} : { adoptedAt: this.clock.iso() }),
        revision: null,
        outputRef: `outputs/${created.number}.json`,
        ...(reportFile ? {reportFile} : {}),
        // What the turn cost, on the step itself. Committed here, inside the
        // idempotent push, so a retry cannot count it twice and an adopted turn
        // is not counted as free.
        usage: usage ?? null,
        // Reported, estimated from the snapshot's roster price, or unknown and why.
        ...(cost ? { cost } : {}),
        // Whether the seat fence held this turn, and if not, why (decision 8:
        // a turn that could not be fenced runs, visibly, as namespace 0).
        ...(pending.fence ? { fence: pending.fence } : {}),
        // The offline wrapper's lines seen in this turn's output, if any: a Node
        // child's output could not be read. Reported; nothing gates on it.
        ...(pending.childOutput ? { childOutput: pending.childOutput } : {}),
        // How the turn's declared commands were given when not inside the fence.
        ...(pending.tooling ? { tooling: pending.tooling } : {}),
        // The runtime's descendant scan (process.mjs): proved, or why not.
        ...(pending.reap ? { reap: pending.reap } : {}),
        // Operator instructions this turn's prompt carried (coordinator-chat.mjs).
        ...(pending.instructions ? { instructions: pending.instructions, instructionScope: pending.instructionScope } : {}),
        response
      })

      this.run.timing = this.run.timing ?? { agentMs: 0, abandonedMs: 0, unknownSteps: 0 }
      if (durationMs === null) this.run.timing.unknownSteps += 1
      else this.run.timing.agentMs += durationMs

      this.run.budgets.used.steps = agentSteps(this.run.steps).length
      this.run.budgets.used.tokens = (this.run.budgets.used.tokens ?? 0) + (usage?.tokens ?? 0)
      // Reported and estimated money are kept apart; only a step that is neither is unknown.
      const used = this.run.budgets.used
      if (cost?.basis === 'reported') used.costUsd = (used.costUsd ?? 0) + cost.usd
      else if (cost?.basis === 'estimated') {
        used.estimatedCostUsd = (used.estimatedCostUsd ?? 0) + cost.usd
        used.costEstimatedSteps = (used.costEstimatedSteps ?? 0) + 1
      } else if (cost) used.costUnknownSteps = (used.costUnknownSteps ?? 0) + 1
      // This turn left its session's running totals current: the next turn on it
      // may price its delta. A legacy pending (no priorSessionId) never does.
      const scope = pending.sessionScope === 'read' ? 'read' : 'main'
      if (pending.priorSessionId !== undefined && session?.id && leavesCleanBaseline(usage, { priorSessionId: pending.priorSessionId, sessionId: session.id })) {
        p.usageBaseline = { ...p.usageBaseline, [scope]: { session: session.id } }
      }
      await this.saveRun()
    }

    // 4. Revision, when this step produces a candidate. Adopted work included:
    //    skipping it would leave the candidate unfingerprinted and unapprovable.
    if (cursor.recordsRevision) await this.recordRevision(created.number)

    // 5. Only now is the turn complete.
    p.pendingInvocation = null
    p.state = 'ready'
    await this.persist({ type: 'step', number: created.number, role, stepId: cursor.stepId, adopted })

    return created
  }
}
