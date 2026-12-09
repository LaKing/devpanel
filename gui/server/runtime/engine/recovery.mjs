// Engine part: recovery of a run whose owner died or whose configuration state is in doubt.
import path from 'node:path'
import { alive } from '../process.mjs'
import { noteLostTags } from '../cleanup-barrier.mjs'
import { enterRecovery, leaveRecovery, ownerLost, restoreConfigRecovery } from '../run-control.mjs'
import { readChat, turnIdentity, legacyTurnRecord } from '../coordinator-chat.mjs'
import { harnessUnavailable } from './basics.mjs'

export class EngineRecovery {
  /**
   * Reconcile an invocation that was in flight when the process died. The
   * engine's own state cannot tell "never ran" from "ran and we died before
   * recording"; only the runtime's independent ledger can.
   */
  async recover ({ retryUncertain = false } = {}) {
    await this.assertJournal()
    await this.replayConfigPointers()
    if (this.run.integrity?.status === 'quarantined' || this.run.integrity?.status === 'abandoned') return this.run
    for (const [role, p] of Object.entries(this.run.participants)) {
      if (!p.pendingInvocation) continue
      // A turn in flight from before per-seat delivery has no turn record: its
      // re-invocation replays exactly the ids it was sent (coordinator-chat.mjs).
      // (Every launch since writes one with its pending invocation; a record of
      // another turn is left as it is, for the next launch to settle.) Never for
      // a turn whose step is already recorded: nothing of it is left to replay.
      const recorded = this.run.steps.find((s) => s.invocationId === p.pendingInvocation.invocationId)
      if (!recorded && !p.pendingInvocation.derivedFrom && !p.turnInstructions) {
        p.turnInstructions = legacyTurnRecord(p.pendingInvocation, await readChat(this.issuePath, this.runId), this.run.steps, role)
      }
      // Already partly recorded? The agent certainly ran; finish the components
      // that did not make it to disk instead of re-invoking or giving up.
      if (recorded) {
        if (p.turnInstructions?.key === turnIdentity(p.pendingInvocation.cursor)) delete p.turnInstructions
        if (!await this.endIntegrity(role, p.pendingInvocation, 'completed')) continue
        await this.commitTurn({
          role,
          pending: p.pendingInvocation,
          response: recorded.response,
          session: p.pendingInvocation.sessionScope === 'read' ? (p.readSession ?? null) : p.session,
          usage: recorded.usage ?? p.pendingInvocation.usage ?? null,
          adopted: true
        })
        await this.persist({ type: 'recovery', role, resolution: 'completed-partial-persistence' })
        continue
      }

      // A brief derived from the triage output never had a process: it is
      // simply derived again on the next drive.
      if (p.pendingInvocation.derivedFrom) {
        p.pendingInvocation = null
        p.state = p.session ? 'ready' : 'uninitialised'
        await this.persist({ type: 'recovery', role, resolution: 'derived-handoff-rederived' })
        continue
      }

      const adapter = this.harnesses[p.harness]

      // A failed turn whose configuration violation the adapter has not yet
      // acknowledged (handleRuntimeFailure): its failure is already on record,
      // only the acknowledgement is missing. Handled before the generic
      // missing-adapter and reconciliation-error blocks, which would replace
      // the recoverable state: an adapter that cannot answer keeps the pointer.
      if (p.pendingInvocation.configUnresolved) {
        const pending = p.pendingInvocation
        const evidence = typeof adapter?.reconcile === 'function' ? await adapter.reconcile(pending.invocationId, { ledgerDir: this.ledgerDir() }).catch(() => null) : null
        if (evidence?.integrity?.violations?.length) await this.recordConfigIntegrity({ role, stepId: pending.stepId ?? null, round: pending.round ?? null, invocationId: pending.invocationId, outcome: 'interrupted', integrity: evidence.integrity })
        if (!evidence || !await this.resolveConfigIntegrity(role, pending.invocationId)) continue
        p.pendingInvocation = null
        p.state = p.session ? 'ready' : 'uninitialised'
        // Remembered on the run: another pointer may keep it recoverable first.
        this.run.configFailureAcknowledged = true
        await this.persist({ type: 'recovery', role, invocationId: pending.invocationId, resolution: 'config-violation-acknowledged' })
        continue
      }

      // An adapter that cannot answer is not evidence of absence. Without an
      // authoritative "not started" the invocation may already have changed the
      // workspace, so the only safe answer is to stop and ask a human.
      if (typeof adapter?.reconcile !== 'function') {
        if (!await this.endIntegrity(role, p.pendingInvocation, 'uncertain')) continue
        await this.blockForRecovery(role, `${role}: ${harnessUnavailable(this.harnesses, p.harness) ?? `harness "${p.harness}" cannot reconcile`}; invocation ${p.pendingInvocation.invocationId} is unreconciled`)
        continue
      }

      let evidence
      try {
        evidence = await adapter.reconcile(p.pendingInvocation.invocationId, { ledgerDir: this.ledgerDir() })
      } catch (error) {
        if (await this.endIntegrity(role, p.pendingInvocation, 'uncertain', error.message)) await this.blockForRecovery(role, `${role}: reconciliation failed: ${error.message}`)
        continue
      }
      // The seat touched the operator's CLI configuration: neither adopted nor
      // retried, whatever the ledger says about its ending.
      if (evidence?.integrity?.violations?.length) {
        const pending = p.pendingInvocation
        await this.recordConfigIntegrity({ role, stepId: pending.stepId ?? null, round: pending.round ?? null, invocationId: pending.invocationId, outcome: 'interrupted', integrity: evidence.integrity })
        if (!await this.endIntegrity(role, pending, 'uncertain')) continue
        await this.blockForRecovery(role, `${role}: invocation ${pending.invocationId} touched the operator's CLI configuration (${evidence.integrity.violations.map((v) => `${v.change} ${v.path}${v.quarantinedTo ? ` -> ${v.quarantinedTo}` : v.status ? ` (${v.status})` : ''}`).join('; ')})`)
        await this.resolveConfigIntegrity(role, pending.invocationId)
        continue
      }
      if (!await this.endIntegrity(role, p.pendingInvocation, evidence?.phase === 'completed' ? 'completed' : 'uncertain')) continue

      if (evidence?.phase === 'not-started') {
        // Positively established that nothing ran. Only now is retry safe.
        this.unreachedAttempt(p, p.pendingInvocation.invocationId, p.pendingInvocation)
        p.pendingInvocation = null
        p.state = p.session ? 'ready' : 'uninitialised'
        await this.persist({ type: 'recovery', role, resolution: 'no-work-done' })
        continue
      }

      if (evidence?.phase === 'completed') {
        // The agent finished. Adopt its work rather than repeating it — a repeat
        // could modify the workspace a second time.
        await this.commitTurn({
          role,
          pending: p.pendingInvocation,
          response: evidence.response,
          // The full descriptor when the adapter recorded one: its running
          // totals are what the next resumed turn's usage is measured from.
          session: evidence.session?.id === evidence.sessionId ? evidence.session : { ...(p.session?.id === evidence.sessionId ? p.session : {}), id: evidence.sessionId },
          // The runtime's ledger is the only record of what the turn cost.
          usage: evidence.usage ?? null,
          adopted: true
        })
        continue
      }

      // Started but not known to have finished. When its process is confirmed
      // gone (the caller checked) and the integrity comparison above found the
      // workspace exactly as the turn received it, the turn left no durable
      // effect here: it is retried as a fresh session, never adopted. Otherwise
      // refuse to guess.
      if (retryUncertain && this.run.integrity?.status === 'clear' && !(this.run.configIntegrity ?? []).some((e) => e.invocationId === p.pendingInvocation.invocationId)) {
        const invocationId = p.pendingInvocation.invocationId
        this.recordInterruptedTurn(role, p.pendingInvocation, 'lost')
        // A reading turn ran on its own session: that one is the one it may have touched.
        if (p.pendingInvocation.sessionScope === 'read') p.readSession = null
        p.pendingInvocation = null
        p.session = null
        p.state = 'uninitialised'
        await this.persist({ type: 'recovery', role, invocationId, resolution: 'uncertain-no-workspace-change-retried' })
        continue
      }
      await this.blockForRecovery(role, `${role}: invocation ${p.pendingInvocation.invocationId} is uncertain`)
    }
    await this.settleConfigState()
    return this.run
  }

  /**
   * After a recovery pass, for the run as a whole: while any configuration
   * pointer is open the run stays on the public recovery path, whatever one
   * participant's acknowledgement did; once none is and an acknowledged
   * failure leaves nothing else to recover, the run is failed as it was.
   */
  async settleConfigState () {
    if (this.run.configUnresolved?.length) return this.markConfigUnresolved()
    if (!this.run.configFailureAcknowledged || Object.values(this.run.participants).some((p) => p.pendingInvocation || p.state === 'recovery-required')) return
    this.run.status = 'failed'
    this.run.blockedReason = this.run.failure?.message ?? 'a seat touched the operator\'s CLI configuration'
    this.run.outcome = 'unresolved'
    this.run.endedAt ??= this.clock.iso()
    leaveRecovery(this.run, { how: 'config-failure-acknowledged', at: this.clock.iso() })
    delete this.run.configFailureAcknowledged
    await this.saveRun()
  }

  /**
   * Continue a run whose owning process disappeared (a server restart).
   *
   * Nothing is assumed: every invocation that was in flight is reconciled from
   * its runtime's ledger and the workspace integrity comparison, exactly as
   * `recover()` does, and only a run left with no uncertain invocation and a
   * clear workspace resumes — from the replayed record, with the time nobody
   * owned it counted as suspended rather than as budget.
   */
  async recoverOwnerLoss ({ budgets = {}, actor, origin } = {}) {
    await this.assertJournal()
    if (!ownerLost(this.run)) throw Object.assign(new Error('Only a run whose owning process disappeared can be recovered this way.'), { status: 409 })
    if (this.run.integrity?.status !== 'clear') throw Object.assign(new Error('Resolve the run’s source-integrity quarantine first.'), { status: 409 })
    for (const [role, p] of Object.entries(this.run.participants)) {
      const pid = p.pendingInvocation?.activity?.pid
      if (pid && alive(-pid)) throw Object.assign(new Error(`${role}: process group ${pid} from the lost owner is still running; stop it before recovering`), { status: 409 })
    }
    // The lost owner's turns left their reap tags on disk: scan them before
    // anything is reconciled away (scan only; resume proves or refuses).
    await noteLostTags(this.run, { platform: this.platform, projectDir: path.dirname(this.issuePath), at: this.clock.iso() })
    const lostAt = this.run.recovery.lastActivityAt ?? null
    const detectedAt = this.run.recovery.detectedAt ?? null
    // A wait for another run's modules is put on the record only when it ends, and the lost
    // owner never ended this one: without it the whole wait would count as wall clock.
    const waited = this.run.moduleLocks?.waiting
    const waitedTo = lostAt ?? detectedAt
    if (waited?.since && waitedTo && Date.parse(waitedTo) > Date.parse(waited.since) && !(this.run.moduleLockWaits ?? []).some((w) => w.from === waited.since)) {
      ;(this.run.moduleLockWaits ??= []).push({ from: waited.since, to: waitedTo, modules: waited.modules ?? [], ownerLost: true })
    }
    await this.recover({ retryUncertain: true })
    const unresolved = Object.entries(this.run.participants).filter(([, p]) => p.pendingInvocation || p.state === 'recovery-required').map(([role]) => role)
    // Every configuration pointer, whichever participant it came from.
    if (this.run.configUnresolved?.length) unresolved.push(...this.run.configUnresolved.map((e) => `${e.role} (configuration ${e.invocationId})`))
    if (unresolved.length && this.run.configUnresolved?.length) return { resumed: false, reason: this.run.recovery?.reason ?? `still uncertain: ${unresolved.join(', ')}` }
    // A failure whose configuration violation recovery has just acknowledged stays failed.
    if (this.run.status === 'failed') return { resumed: false, reason: this.run.blockedReason }
    if (this.run.integrity?.status !== 'clear' || unresolved.length) {
      return { resumed: false, reason: this.run.recovery?.reason ?? `still uncertain: ${unresolved.join(', ')}` }
    }
    this.run.ownerRecoveries ??= []
    this.run.ownerRecoveries.push({ lostAt, detectedAt, recoveredAt: this.clock.iso() })
    leaveRecovery(this.run, { how: 'recovered', by: actor, at: this.run.ownerRecoveries.at(-1).recoveredAt })
    this.run.status = 'blocked'
    this.run.blockedReason = 'owner-lost'
    // No short-time refusal here: this path has no way to raise the limit, and a
    // turn cut at the deadline blocks into the guarded Resume.
    const entry = await this.resumeExecution({ budgets, stoppedAt: lostAt ?? detectedAt, actor, origin, guardShortWallClock: false })
    return { resumed: true, entry }
  }

  /**
   * A seat's violation of the operator's CLI configuration (config-guard.mjs),
   * kept apart from the worktree's run.integrity. One entry per invocation; a
   * later verdict (a replay that found or moved more) replaces its content.
   */
  async recordConfigIntegrity ({ role, stepId, round, invocationId, outcome, integrity }) {
    this.run.configIntegrity = this.run.configIntegrity ?? []
    const existing = this.run.configIntegrity.find((e) => e.invocationId === invocationId)
    if (existing) Object.assign(existing, integrity, { updatedAt: this.clock.iso(), outcome: existing.outcome === outcome ? outcome : `${existing.outcome}, then ${outcome}` })
    else this.run.configIntegrity.push({ at: this.clock.iso(), role, stepId, round, invocationId, outcome, ...integrity })
    // The pointer recovery follows until the adapter has acknowledged it. Kept
    // apart from pendingInvocation, which a source-integrity disposition clears.
    if (!(this.run.configUnresolved ??= []).some((e) => e.invocationId === invocationId)) this.run.configUnresolved.push({ role, harness: this.run.participants[role]?.harness ?? null, invocationId })
    await this.saveRun()
  }

  /**
   * Called only once the failure disposition that names the violation has been
   * persisted: the adapter stops replaying it. A failure here is harmless (the
   * next replay is deduplicated by invocation).
   */
  async resolveConfigIntegrity (role, invocationId, harness = this.run.participants[role]?.harness) {
    const adapter = this.harnesses[harness]
    // A missing or unloadable originating adapter never acknowledges; one
    // without the guard (claude) never recorded a violation to acknowledge.
    let acknowledged = Boolean(adapter) && typeof adapter.resolveConfig !== 'function'
    if (!acknowledged && adapter) { try { acknowledged = await adapter.resolveConfig(invocationId, { ledgerDir: this.ledgerDir() }) !== false } catch { acknowledged = false } }
    if (acknowledged && this.run.configUnresolved?.some((e) => e.invocationId === invocationId)) {
      this.run.configUnresolved = this.run.configUnresolved.filter((e) => e.invocationId !== invocationId)
      await this.saveRun()
    }
    return acknowledged
  }

  /**
   * The adapter could not acknowledge a violation (a move still unsynced). The
   * run stays reachable by the public recovery action (run-control.mjs
   * ownerLossRecoverable), which replays it; a quarantined workspace keeps its
   * own state, and its disposition restores this one (resolveIntegrity).
   */
  async replayConfigPointers () {
    const pendingIds = new Set(Object.values(this.run.participants).map((p) => p.pendingInvocation?.invocationId).filter(Boolean))
    for (const entry of [...(this.run.configUnresolved ?? [])]) {
      if (pendingIds.has(entry.invocationId)) continue   // reconciled with its pending invocation below
      const adapter = this.harnesses[entry.harness]
      const replay = typeof adapter?.recoverPending === 'function' ? await adapter.recoverPending({ ledgerDir: this.ledgerDir(), invocationId: entry.invocationId }).catch(() => null) : null
      if (replay?.integrity?.violations?.length) await this.recordConfigIntegrity({ role: entry.role, stepId: null, round: null, invocationId: entry.invocationId, outcome: 'interrupted', integrity: replay.integrity })
      if (!await this.resolveConfigIntegrity(entry.role, entry.invocationId, entry.harness)) await this.markConfigUnresolved()
    }
    if (!this.run.configUnresolved?.length && this.run.recovery?.configUnresolved && this.run.recovery.ownerLost) {
      this.run.recovery = { ...this.run.recovery, configUnresolved: false }
      await this.saveRun()
    }
  }

  async markConfigUnresolved (options) {
    if (restoreConfigRecovery(this.run, this.clock.iso(), options)) await this.saveRun()
  }

  async blockForRecovery (role, reason) {
    this.run.participants[role].state = 'recovery-required'
    enterRecovery(this.run, { reason }, this.clock.iso())
    await this.persist({ type: 'recovery', role, resolution: 'recovery-required' })
  }
}
