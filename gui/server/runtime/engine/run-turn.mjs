// Engine part: one seat turn from prompt to committed step (runTurn), as a sequence of named steps
// sharing one `turn` object. The prompt is built in turn-prompt.mjs and turn-briefs.mjs, the call
// and its failure are in turn-launch.mjs.
import fs from 'node:fs/promises'
import path from 'node:path'
import { ProcessError } from '../process.mjs'
import { unprovedScan, cleanupEntry } from '../cleanup-barrier.mjs'
import * as store from '../store.mjs'
import { harnessUnavailable } from './basics.mjs'

export class EngineRunTurn {
  async runTurn (next) {
    await this.assertJournal()
    if (this.refusalReason()) return { blocked: true }
    const { phase, step, round, attempt, repair, recheck = null, recheckDrive = null, diagnosticOf = null } = next
    const role = step.role
    const p = this.run.participants[role]
    const adapter = this.harnesses[p.harness]
    // Refused before any capture or pending record: no turn started, so there is nothing to recover.
    if (!adapter) throw new ProcessError(harnessUnavailable(this.harnesses, p.harness) ?? `no adapter for harness "${p.harness}"`, { kind: 'environment-error', started: false })
    const turn = { phase, step, round, attempt, repair, recheck, recheckDrive, diagnosticOf, role, p, adapter }
    // Who the turn is and what it may reach: coordination-only, read or checks access, scratch.
    Object.assign(turn, await this.turnScope(turn))
    // The recorded context the prompt renders from: ctx and the latest check.
    Object.assign(turn, await this.turnContext(turn))
    // The prompt: its body, then each appended section in order.
    this.openPrompt(turn)
    Object.assign(turn, await this.appendGuidance(turn))
    Object.assign(turn, await this.appendCoordination(turn))
    Object.assign(turn, await this.appendWorkerContext(turn))
    this.appendTurnNotices(turn)
    // What the agent is asked, and the pending invocation.
    Object.assign(turn, this.turnRecords(turn))
    const { coordinationOnly, pending } = turn

    // A coordination-only turn is tool-free and runs in its scratch directory:
    // it cannot touch the workspace, so neither whole-tree capture is taken for
    // it (on a large checkout each costs tens of seconds). Nothing between turns
    // escapes: the next working turn compares against the last checkpoint.
    if (coordinationOnly) {
      await this.markUncaptured(turn)
    } else if (!await this.beginIntegrity(role, pending)) return { blocked: true }
    await this.markInvoking(turn)

    // A hung invocation must not outlive the wall-clock budget. Checking only
    // between turns lets one turn run forever.
    const cancelDeadline = this.armDeadline()

    // Activity and live output, persisted before they are emitted.
    Object.assign(turn, this.turnObservers(turn))

    let result
    try {
      const launched = await this.launchTurn(turn)
      if (launched.withheld) return launched.outcome
      result = launched.result
    } catch (error) {
      return await this.turnFailed(turn, error)
    } finally {
      cancelDeadline()
    }
    return await this.finishTurn(turn, result)
  }

  async turnScope (turn) {
    const { step, role } = turn
    const delegatedTriage = this.snapshot.tactic === 'triage' && this.snapshot.completion.requires.includes('reportDispositionRecorded')
    const coordinationOnly = this.snapshot.participants[role].coordinationOnly === true || (delegatedTriage && role === 'coordinator' && step.output === 'triageBrief')
    const scratchDir = this.snapshot.tactic || coordinationOnly ? path.join(this.run.workspace.scratchPath, role) : this.run.workspace.scratchPath
    if (scratchDir) await fs.mkdir(scratchDir,{recursive:true})
    // Phase 1: a coordination-only step marked `access: read` may read the run's
    // source snapshot inside the seat fence. The adapter keeps it tool-free when
    // the fence cannot be proved, so this only ever adds reading, never exposure.
    // Only inside the fence: elsewhere (fence off, macOS) such a turn takes
    // fenceSpec's coordination-only path, refused or tool-free namespace 0.
    const fenceable = coordinationOnly && this.snapshot.fence?.namespace === 1 &&
      this.hostFence().mode === 'fence' && Boolean(this.run.workspace?.path) && this.run.workspace.isolation !== 'in-place'
    const readAccess = fenceable && step.access === 'read'
    // `access: checks` (the closure confirmation): the coordinator's own turn,
    // session and working directory, plus read-only tools over the run's check
    // logs and evidence — never the source. Same conditions, same adapter
    // fallback. A reading turn may write only to scratch outside its working
    // directory (the adapters refuse it otherwise), and the session is bound to
    // that directory, so the turn's scratch is a sibling of the coordinator's.
    const checksAccess = fenceable && step.access === 'checks'
    const checksRoots = [path.join(store.runDir(this.issuePath, this.runId), 'checks'), path.join(store.runDir(this.issuePath, this.runId), 'evidence')]
    const turnScratch = checksAccess ? path.join(this.run.workspace.scratchPath, `${role}-checks`) : scratchDir
    return { delegatedTriage, coordinationOnly, scratchDir, readAccess, checksAccess, checksRoots, turnScratch }
  }

  async markUncaptured (turn) {
    const { role, step, invocationId, pending } = turn
    pending.integrity = 'not-applicable'
    // The run's first checkpoint is still taken before its first turn, as
    // beginIntegrity would, so later captures have a baseline to compare with.
    if (!this.run.integrity && !this.run.steps.length && !Object.values(this.run.participants).some((x) => x.pendingInvocation)) await this.initialiseIntegrity()
    // Remembered, so a change found at the next capture names the turns that
    // ran since the last one rather than blaming the turn about to start.
    if (this.run.integrity) this.run.integrity.uncaptured = [...(this.run.integrity.uncaptured ?? []), { role, invocationId, stepId: step.id }].slice(-20)
  }

  async markInvoking (turn) {
    const { step, round, attempt, role, p, adapter, readAccess, invocationId, promptRecord, pending } = turn
    // The turn starts when the agent is launched. The capture above is devpanel's
    // time, and charging it to the agent made every turn look slower than it was.
    pending.startedAt = this.clock.iso()

    if (readAccess) pending.sessionScope = 'read'
    // Persisted BEFORE launching, so a crash mid-invocation is always detectable.
    p.pendingInvocation = pending
    p.state = 'invoking'
    p.sessionAssignment = adapter.capabilities.sessionAssignment
    await store.writePrompt(this.issuePath, this.runId, invocationId, promptRecord)
    await this.persist({ type: 'invoking', role, stepId: step.id, round, attempt, invocationId })

    await this.hook('beforeInvoke')
  }

  async finishTurn (turn, result) {
    const { phase, step, round, role, invocationId, pending, forward } = turn
    // Stamped here, not after persistence. Writing the step folder, extracting
    // structured output and fingerprinting the workspace are devpanel's time;
    // charging them to the agent would make every turn look slower than it was.
    pending.answeredAt = this.clock.iso()
    pending.usage = result.usage ?? null
    pending.reap = result.diagnostics?.reap ?? null
    pending.fence = result.diagnostics?.fence ?? (this.fenceSkipped && (this.snapshot.fence?.namespace === 1 || this.hostFence().mode === 'unfenced') ? { namespace: 0, reason: this.fenceSkipped } : null)
    forward('exit', `invocation completed (${result.outcome ?? 'completed'})`)
    await turn.activityWrite
    await turn.liveWrite
    // An unproved reap scan is recorded and written before anything else is
    // decided about the turn (an integrity block included), ahead of the commit
    // that clears the pending invocation carrying its tag: a crash after that
    // commit must not leave the cleanup unrecorded. The project barrier is
    // written first, inside recordCleanup.
    if (unprovedScan(pending.reap)) {
      await this.recordCleanup(cleanupEntry({ role, stepId: step.id, invocationId, scan: pending.reap, at: this.clock.iso() }))
      await this.saveRun()
    }
    if (!await this.endIntegrity(role, pending, result.outcome ?? 'completed')) return { blocked: true }

    // Persisted with the invocation before any step exists, so a crash between
    // the answer and its commit does not lose what the answer cost.
    pending.usage = result.usage ?? null
    await this.saveRun()
    await this.hook('afterInvokeBeforePersist')

    const created = await this.commitTurn({ role, pending, response: result.response, session: result.session, usage: result.usage ?? null })

    await this.hook('afterPersistBeforeAdvance')

    // "Advancing" is only bookkeeping for display; the true position is derived.
    this.run.phase = { id: phase.id, round, stepId: step.id }
    await this.persist()
    // The answer is kept; the workspace goes to no one until its cleanup is
    // proved. Inside a concurrent batch the run blocks once every sibling has
    // settled (runConcurrently): blocked with a sibling still in flight, a lost
    // owner would leave that sibling's tag to no recovery.
    if (unprovedScan(pending.reap)) {
      if (this.concurrentBatch) return { created }
      await this.blockForCleanup()
      return { created, blocked: true }
    }
    return { created }
  }
}
