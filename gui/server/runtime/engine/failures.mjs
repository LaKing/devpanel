// Engine part: a turn that failed in the runtime: classification, retry, quarantine and abort.
import { SERVICE_SHUTDOWN } from '../run-control.mjs'
import { sameModel } from '../model-fallback.mjs'
import { classifyFailure, backoffMs } from '../failure.mjs'
import { cursorKeyOf } from './steps.mjs'
import { PARTIAL_CHANGES } from './basics.mjs'

export class EngineFailures {
  /** Stopped with nothing in flight: the run settles without waiting for a process to die. */
  async settleAbort () {
    if (this.run.status === 'cancelled') return
    this.invocationStoppedAt = this.clock.now()
    if (await this.pauseForShutdown({ between: 'turns' })) return
    this.run.status = 'cancelled'
    this.run.outcome = 'unresolved'
    this.run.endedAt = this.clock.iso()
    if (this.abortReason === SERVICE_SHUTDOWN) this.run.stoppedBy = SERVICE_SHUTDOWN
    await this.persist({ type: 'cancelled', between: 'turns', stoppedBy: this.run.stoppedBy })
  }

  /**
   * A runtime that exited badly. Integrity has already been verified for the
   * failed turn, so the question left is whether the failure is worth another
   * attempt. Rate limits, transient faults and a turn that ran out of output are
   * retried after a bounded wait;
   * a quota exhaustion is recorded for every other run on this host; anything
   * else fails the run with its classification on record.
   */
  /**
   * A failed turn that integrity quarantined never reaches handleRuntimeFailure,
   * yet its cause is still evidence: the attempt belongs on the run's record
   * like every other, and a quota exhaustion must reach the host-wide
   * availability store, or the next start would spend a preflight to fail the
   * same way. Nothing is retried here; the quarantine decides what comes next,
   * so `retryable` is the classification's and `retried` is always false.
   */
  async recordQuarantinedFailure ({ error, role, step, round, attempt, pending }) {
    const spec = this.participantSpec(role)
    const classified = classifyFailure(error, { now: this.clock.now() })
    const record = {
      at: this.clock.iso(), role, stepId: step.id, round, attempt, invocationId: pending.invocationId, cursorKey: cursorKeyOf(step.id, round, attempt, pending.cursor?.diagnosticOf),
      class: classified.class, retryable: classified.retryable, message: classified.message, evidence: classified.evidence,
      ...(classified.credentials ? { credentials: classified.credentials } : {}),
      ...(classified.integrity ? { integrity: classified.integrity } : {}),
      model: spec?.model?.id ?? null, retried: false, retryInMs: null, availability: null, quarantined: true,
      costUsd: typeof error?.payload?.total_cost_usd === 'number' ? error.payload.total_cost_usd : null
    }
    if (classified.class === 'quota' && this.availability && spec?.model?.id) {
      try {
        record.availability = await this.availability.recordExhausted({ modelId: spec.model.id, harness: spec.model.harness ?? null, reason: classified.message, retryAfterMs: classified.retryAfterMs, runId: this.runId, role })
      } catch (storeError) {
        record.availability = { error: storeError.message }
      }
    }
    this.run.failures = this.run.failures ?? []
    this.run.failures.push(record)
    if (this.run.recovery) this.run.recovery.cause = { class: classified.class, message: classified.message }
    // A refusal is the operator's to read and decide on, edits or not: its words go on
    // the run beside the quarantine, which still decides what comes next (the blocked ending).
    if (classified.class === 'refusal') this.run.failure = { class: classified.class, message: classified.message, role, stepId: step.id, invocationId: pending.invocationId, retries: 0, availability: null }
    // A writer out of output with its retries spent (a retry that would run kept
    // its edits, and a held cleanup is not spent): the run has failed, whatever
    // its last attempt left. Those edits stay quarantined, which is what keeps
    // them unaccepted, the workspace retained and Resume refused until a person
    // records a disposition; only the unauthorized changes keep the blocked ending.
    if (classified.class === 'output-limit' && this.run.integrity?.latest?.reason === PARTIAL_CHANGES && !this.cleanupHold()) {
      const p = this.run.participants[role]
      this.recordInterruptedTurn(role, pending, 'failed')
      p.pendingInvocation = null
      p.state = p.session ? 'ready' : 'uninitialised'
      this.run.failure = { class: classified.class, message: classified.message, role, stepId: step.id, invocationId: pending.invocationId, retries: this.run.failures.filter((f) => f.cursorKey === record.cursorKey && f.retried).length, availability: null }
      this.run.status = 'failed'
      this.run.blockedReason = `the model's output token limit ended the turn, its retries ran out, and its last attempt's source edits are quarantined (${classified.message})`
      this.run.endedAt ??= this.clock.iso()
    }
    await this.persist({ type: 'invocation-failed', ...record })
    if (record.integrity && !await this.resolveConfigIntegrity(role, pending.invocationId)) await this.markConfigUnresolved()
  }

  async handleRuntimeFailure ({ error, role, step, round, attempt, pending }) {
    const p = this.run.participants[role]
    const spec = this.participantSpec(role)
    const policy = { maxAttempts: 3, baseDelaySeconds: 30, maxDelaySeconds: 600, ...(this.snapshot.retryPolicy ?? {}) }
    let classified = classifyFailure(error, { now: this.clock.now() })
    const cursorKey = cursorKeyOf(step.id, round, attempt, pending.cursor?.diagnosticOf)
    // What no rule recognised gets a second opinion from the decision provider,
    // which may only call it temporary (decisions/failure-advisor.mjs). The
    // record is written before it is acted on; a skip or an error changes nothing.
    let reclassification = null
    if (classified.class === 'runtime' && this.failureAdvisor && !this.controller.signal.aborted) {
      try {
        const advice = await this.failureAdvisor({
          issuePath: this.issuePath, runId: this.runId, signal: this.controller.signal,
          failure: { invocationId: pending.invocationId, role, stepId: step.id, harness: spec?.model?.harness ?? null, model: spec?.model?.id ?? null, message: classified.message, evidence: classified.evidence }
        })
        const answer = advice.record?.decisions?.class ?? null
        if (advice.record?.key) {
          reclassification = { from: 'runtime', to: advice.class, decision: advice.record.key, status: advice.record.status, answer: answer?.value ?? null, confidence: answer?.confidence ?? null, threshold: answer?.threshold ?? null, failure: advice.record.failure?.class ?? null }
        } else if (advice.record?.skipped) {
          reclassification = { from: 'runtime', to: null, skipped: advice.record.skipped }
        }
        if (advice.class) classified = { ...classified, class: advice.class, retryable: true }
      } catch (adviceError) {
        reclassification = { from: 'runtime', to: null, error: adviceError.message }
      }
    }
    this.run.failures = this.run.failures ?? []
    const priorRetries = this.run.failures.filter((f) => f.cursorKey === cursorKey && f.retried).length
    // A rotated credential is retried once (failure.mjs), whatever the policy allows.
    // A turn whose cleanup is unproved is neither retried nor replaced: either
    // would hand its workspace to a new writer (P3-3).
    const cleanupBlocked = this.cleanupHold()
    const willRetry = !cleanupBlocked && classified.retryable && priorRetries < Math.min(policy.maxAttempts, classified.maxRetries ?? Infinity)
    const record = {
      at: this.clock.iso(), role, stepId: step.id, round, attempt, invocationId: pending.invocationId, cursorKey,
      class: classified.class, retryable: classified.retryable, message: classified.message, evidence: classified.evidence,
      ...(classified.credentials ? { credentials: classified.credentials } : {}),
      ...(classified.integrity ? { integrity: classified.integrity } : {}),
      model: spec?.model?.id ?? null, retried: willRetry, retryInMs: null, availability: null,
      ...(reclassification ? { reclassification } : {}),
      ...(cleanupBlocked ? { cleanupUnproved: true } : {}),
      ...(this.run.integrity?.latest?.invocationId === pending.invocationId && this.run.integrity.latest.partialAccepted ? { partialAccepted: this.run.integrity.latest.partialAccepted } : {})
    }
    if (classified.class === 'quota' && this.availability && spec?.model?.id) {
      try {
        record.availability = await this.availability.recordExhausted({ modelId: spec.model.id, harness: spec.model.harness ?? null, reason: classified.message, retryAfterMs: classified.retryAfterMs, runId: this.runId, role })
      } catch (storeError) {
        record.availability = { error: storeError.message }
      }
    }
    // The verified-failed invocation is over either way: nothing pending remains,
    // unless the adapter still has to acknowledge a configuration violation
    // (config-guard.mjs): then it stays pending on disk until it has.
    this.recordInterruptedTurn(role, pending, 'failed')
    if (record.integrity) {
      p.pendingInvocation = { ...pending, configUnresolved: true }
      p.state = 'recovery-required'
    } else {
      p.pendingInvocation = null
      p.state = p.session ? 'ready' : 'uninitialised'
    }
    if (classified.class === 'quota' && this.quotaFallback && !record.integrity && !cleanupBlocked && !this.controller.signal.aborted) {
      this.run.failures.push(record)
      await this.persist({ type: 'invocation-failed', ...record })
      let replacement = null
      try { replacement = await this.quotaFallback({ engine: this, role, spec, failure: record }) }
      catch (fallbackError) { record.fallbackError = fallbackError.message }
      // Another auditor may have taken this candidate while its probe ran.
      const occupied = replacement && Object.entries(this.run.participants).some(([other, seat]) =>
        other !== role && (seat.model === replacement.model.id || sameModel(this.participantSpec(other)?.model, replacement.model)))
      if (replacement && !occupied && !this.controller.signal.aborted && !this.cleanupHold()) {
        this.run.modelOverrides ??= {}
        this.run.modelOverrides[role] = replacement
        this.run.modelSubstitutions ??= []
        this.run.modelSubstitutions.push({ at: this.clock.iso(), role, from: spec.model.id, to: replacement.model.id, reason: 'provider-quota', invocationId: pending.invocationId })
        p.model = replacement.model.id
        p.harness = replacement.model.harness
        p.profile = replacement.model.profile
        p.effort = replacement.effort
        p.sessionAssignment = null
        p.session = null
        p.state = 'uninitialised'
        this.run.failure = null
        record.retried = true
        record.replacement = replacement.model.id
        await this.persist({ type: 'model-substituted', ...this.run.modelSubstitutions.at(-1) })
        return { retried: true }
      }
      // Other seats can append failures while the probe is in flight.
      const index = this.run.failures.indexOf(record)
      if (index >= 0) this.run.failures.splice(index, 1)
    }
    if (!willRetry) {
      this.run.failure = { class: classified.class, message: classified.message, role, stepId: step.id, invocationId: pending.invocationId, retries: priorRetries, availability: record.availability, ...(record.credentials ? { credentials: record.credentials } : {}), ...(record.integrity ? { integrity: record.integrity } : {}) }
      this.run.failures.push(record)
      await this.persist({ type: 'invocation-failed', ...record })
      // Only after that persist returned: a persist that throws leaves the
      // adapter replaying the violation, and the invocation pending.
      if (record.integrity) {
        if (await this.resolveConfigIntegrity(role, pending.invocationId)) {
          p.pendingInvocation = null
          p.state = p.session ? 'ready' : 'uninitialised'
          await this.saveRun()
        } else await this.markConfigUnresolved()
      }
      if (cleanupBlocked) {
        if (!this.concurrentBatch) await this.blockForCleanup()
        return { blocked: true }
      }
      throw error
    }
    record.retryInMs = backoffMs(priorRetries + 1, { baseMs: policy.baseDelaySeconds * 1000, maxMs: policy.maxDelaySeconds * 1000, retryAfterMs: classified.retryAfterMs })
    this.run.failures.push(record)
    await this.persist({ type: 'invocation-retry', ...record })
    await this.waitFor(record.retryInMs)
    return { retried: true }
  }
}
