// Engine part: a turn's observers, its runtime call and the handling of a call that failed (runTurn's steps).
import { SERVICE_SHUTDOWN } from '../run-control.mjs'
import { describeCommand } from '../command-line.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ProcessError } from '../process.mjs'
import { unprovedScan, cleanupEntry } from '../cleanup-barrier.mjs'
import * as store from '../store.mjs'
import { underChatLock } from '../coordinator-chat.mjs'
import { classifyFailure } from '../failure.mjs'
import { COORDINATOR_INSTRUCTIONS, TRIAGE_READ_INSTRUCTIONS } from '../coordination.mjs'
import { brokerConfigured, openBrokerTurn } from '../../broker/index.mjs'
import { childOutputScan } from '../tooling-commands.mjs'
import { relatedSnapshots } from './basics.mjs'
import { cursorKeyOf } from './steps.mjs'

export class EngineTurnLaunch {
  turnObservers (turn) {
    const { step, role, p, invocationId, pending } = turn
    // Activity is persisted at most every few seconds and emitted only after it
    // is on disk, like every other event. Between writes the in-memory record is
    // current; a reconnecting client reads the last durable one.
    let lastActivityWrite = 0
    turn.activityWrite = Promise.resolve()
    const onActivity = (event) => {
      const a = pending.activity
      if (event.pid) a.pid = event.pid
      a.events += 1
      a.lastAt = event.at ?? this.clock.iso()
      a.lastKind = event.kind ?? null
      a.lastDetail = event.detail ?? null
      const now = this.clock.now()
      if (now - lastActivityWrite < 3000 || p.pendingInvocation !== pending) return
      lastActivityWrite = now
      // Chained, so writes never interleave with each other or with the turn's
      // own persistence, which waits for the chain before it starts.
      turn.activityWrite = turn.activityWrite
        .then(() => this.saveRun())
        .then(() => this.emit?.({ type: 'activity', role, invocationId, ...a }))
        .catch(() => {})
    }

    // Every byte the runtime writes is kept and forwarded, in order. Written
    // before it is emitted, so a late browser reads exactly what a live one saw.
    let seq = 0
    turn.liveWrite = Promise.resolve()
    const liveSizes = new Map()
    const forward = (kind, text, extra = null) => {
      if (p.pendingInvocation !== pending) return
      const entry = { seq: ++seq, at: this.clock.iso(), kind, text, ...extra }
      turn.liveWrite = turn.liveWrite
        .then(() => store.appendLive(this.issuePath, this.runId, invocationId, entry, liveSizes))
        // Forward whatever was persisted: the entry, or the cap marker that
        // took its place. Dropped output is forwarded as nothing.
        .then((written) => { if (written.entry) this.emit?.({ type: 'live', role, stepId: step.id, invocationId, entry: written.entry, prev: written.prev }) })
        .catch(() => {})
    }
    // A wrapper line saying a Node child's output could not be read: what the turn
    // saw, on the step, never a failure of the turn (tooling-commands.mjs).
    const scanChildOutput = childOutputScan()
    const onOutput = (stream, chunk) => {
      const seen = scanChildOutput(String(chunk))
      if (seen) pending.childOutput = seen
      forward(stream, String(chunk))
    }
    // The command line opens the terminal view; see runtime/command-line.mjs.
    const onSpawn = ({ pid: id, command, args, cwd }) => forward('spawn', `process ${id} started`, command ? { pid: id, ...describeCommand({ command, args, cwd }) } : { pid: id })
    return { forward, onActivity, onOutput, onSpawn }
  }

  async launchTurn (turn) {
    const { step, round, attempt, role, p, adapter, coordinationOnly, readAccess, checksAccess, checksRoots, scratchDir, turnScratch,
      invocationId, promptRecord, pending, instructionSlot, appended, onActivity, onOutput, onSpawn } = turn
    let result
    // Authority and instructions come from the frozen snapshot. A recorded,
    // preflighted quota replacement changes only model connection and effort;
    // native session state stays in run.participants.
    const spec = this.participantSpec(role)
    // Every root the policy names exists before the runtime is asked to fence
    // it: the adapters canonicalise (and refuse) a root that is not there, and
    // a run without captured evidence never created its evidence folder.
    const snapshots = relatedSnapshots(this.run.workspace)
    const turnTooling = readAccess || checksAccess
      ? { ...this.toolingPolicy(), writesCode: false, allowedRoots: [turnScratch, ...(readAccess ? snapshots : []), ...(checksAccess ? checksRoots : [])], networkAccess: false }
      : coordinationOnly ? null : this.toolingPolicy(role, step)
    for (const root of turnTooling?.allowedRoots ?? []) {
      // A missing snapshot must fail resolution, never become an empty project.
      if (!snapshots.includes(root) && root.startsWith(store.runDir(this.issuePath, this.runId) + path.sep)) await fs.mkdir(root, { recursive: true })
    }
    // Before any fence, mount point or CLI: a host without the fence and
    // without the opt-in refuses every turn (macOS), and declared mounts
    // nothing will bind refuse a seat with tools, in place as well.
    const policy = this.hostFence()
    if (policy.mode === 'refused') throw new ProcessError(policy.reason, { kind: 'environment-error', started: false })
    this.assertMountsBound({ coordinationOnly })
    const turnFence = readAccess ? await this.readFenceSpec(scratchDir) : await this.fenceSpec({ coordinationOnly, tooling: turnTooling, scratchDir })
    // Only the turn's own scratch is writable; the coordinator's working
    // directory, the check logs and the evidence are read-only.
    if (checksAccess && turnFence) Object.assign(turnFence, { writable: [turnScratch], readOnly: [...turnFence.readOnly, scratchDir, ...checksRoots] })
    // The broker (Phase 3): a seat with tools, on a project that declares an
    // environment database, reaches it through its per-turn MCP shim instead
    // of SSH. The token and socket live exactly as long as the invocation.
    let brokerTurn = null
    if (!coordinationOnly && !readAccess && brokerConfigured(this.snapshot.infrastructure)) {
      brokerTurn = await openBrokerTurn({ configRoot: this.configRoot, binding: { project: this.run.issue.project, issueId: this.run.issue.id, issuePath: this.issuePath,
        runId: this.runId, runDir: store.runDir(this.issuePath, this.runId), invocationId, seat: role, provider: spec.model?.harness ?? null, profile: spec.model?.profile ?? null } })
      if (turnFence) { turnFence.writable = [...turnFence.writable, ...brokerTurn.fence.writable]; turnFence.readOnly = [...turnFence.readOnly, ...brokerTurn.fence.readOnly] }
    }
    // Operator instructions are attached and the runtime started with the run's
    // chat appends held (coordinator-chat.mjs underChatLock): an instruction
    // recorded before the call is in this prompt, one recorded after it waits
    // for the seat's next turn. Inside the broker's cleanup, so a failed
    // attachment closes it as the call would.
    let launch = null
    try {
      launch = await underChatLock(this.issuePath, this.runId, async () => {
        await this.attachInstructions({ role, p, pending, promptRecord, readAccess, coordinationOnly, slot: instructionSlot,
          prompt: turn.prompt, appended, setPrompt: (text) => { turn.prompt = text } })
        await this.hook('launching')
        // The full verification's freeze (execution-contract.md "Full verification
        // freeze"): the last statement before the runtime starts, with nothing awaited
        // between it and the call, so a freeze is either seen here or the turn is in flight.
        if (this.run.freezeRequested && this.freezeActive()) return { withheld: true }
        const running = adapter.invoke({
      // A reading triage turn has its own session: later coordinator turns
      // resume the coordinator's, which never held the source text.
      session: readAccess ? (p.readSession ?? null) : p.session,
      model: spec.model.wire,
      effort: spec.effort,
      cwd: coordinationOnly && !readAccess ? scratchDir : this.run.workspace.path,
      // Reuse the adapters' existing tool-free mode, including their MCP,
      // shell and inherited-config restrictions, for coordination-only turns.
      supervisorOnly: coordinationOnly,
      readOnlyTools: readAccess || checksAccess,
      scratchDir: turnScratch ?? null,
      // What the runtime may reach. Enforced by the adapter where it can be,
      // recorded on the run either way.
      tooling: turnTooling,
      // The run's frozen seat-access policy; absent on runs resolved before it.
      hygiene: this.snapshot.fence?.hygiene === 1,
      fence: turnFence,
      broker: brokerTurn ? { socket: brokerTurn.socketPath, tokenFile: brokerTurn.tokenFile, shim: brokerTurn.shim, node: brokerTurn.node } : null,
      // Per-run CLI home for this seat (Phase 0a); adapters use it only
      // inside a proved fence and record the choice on the session.
      cliHome: path.join(store.runDir(this.issuePath, this.runId), 'cli-homes', readAccess ? `${role}-read` : role),
      instructions: coordinationOnly ? [spec.instructionsBody, readAccess ? TRIAGE_READ_INSTRUCTIONS : COORDINATOR_INSTRUCTIONS].filter(Boolean).join('\n\n') : spec.instructionsBody ?? null,
      profile: spec.model.profile,
      endpointRef: spec.model.endpointRef,
      credentialRef: spec.model.credentialRef,
      account: spec.model.account ?? null,
      ledgerDir: this.ledgerDir(),
      prompt: turn.prompt,
      marker: pending.marker,
      outputSchema: step.output ?? null,
      signal: this.controller.signal,
      observe: { onActivity, onOutput, onSpawn },
      meta: { invocationId, role, stepId: step.id, round, attempt, reapTag: pending.reapTag, runId: this.runId }
        })
        // Awaited just below, once the lock is released; never left unobserved meanwhile.
        running.catch(() => {})
        return { running }
      })
      if (!launch.withheld) result = await launch.running
    } finally { await brokerTurn?.close().catch(() => {}) }
    if (launch?.withheld) return { withheld: true, outcome: await this.withholdTurn({ role, step, invocationId, pending, p }) }
    return { result }
  }

  async turnFailed (turn, error) {
    const { step, round, attempt, diagnosticOf, role, p, invocationId, pending, forward } = turn
    // When the seat stopped working, before any scan or advice that follows.
    pending.stoppedAt = this.clock.iso()
    // Refused before the runtime was called: this attempt reached no session.
    if (error?.started === false) this.unreachedAttempt(p, invocationId, pending)
    // The seat touched the operator's CLI configuration (config-guard.mjs):
    // on the run first, so a crash before the failure is recorded still blocks
    // a retry of this invocation (recover).
    if (error?.integrity) await this.recordConfigIntegrity({ role, stepId: step.id, round, invocationId, outcome: 'failed', integrity: error.integrity })
    // A runtime whose escaped descendants were not proved gone leaves the
    // workspace unproved, whatever else went wrong (P3-3).
    const lost = unprovedScan(error?.reap) ? error.reap : null
    if (lost) await this.recordCleanup(cleanupEntry({ role, stepId: step.id, invocationId, scan: lost, at: this.clock.iso() }))
    // Account for the stopped turn before integrity can quarantine it. These
    // milliseconds belong to the agent, not to the subsequent filesystem scan.
    let abandonedMs = 0
    if (error.name === 'AbortError') {
      this.invocationStoppedAt = this.clock.now()
      abandonedMs = Math.max(0, this.clock.now() - Date.parse(pending.startedAt))
      this.run.timing = this.run.timing ?? { agentMs: 0, abandonedMs: 0, unknownSteps: 0 }
      this.run.timing.abandonedMs += abandonedMs
      pending.abandonedMs = abandonedMs
    }
    forward('exit', error.name === 'AbortError'
      ? `invocation aborted; the process group was terminated${lost ? `, but escaped descendants could not be proved gone (${lost.status})` : ''}`
      : `invocation failed: ${error.message}`)
    await turn.activityWrite
    await turn.liveWrite
    // A writing turn that failed only because another process rotated the
    // shared credential under it is retried once (failure.mjs); its partial
    // edits are its own interrupted work, so they are kept for that retry
    // instead of quarantined. Once per step and round: a second failure
    // quarantines as any other. A writing turn that ran out of output is the
    // same, for every retry the policy allows: its edits are what the retried
    // turn is told to build on.
    // Only when that retry will really run (the same conditions as
    // handleRuntimeFailure's willRetry): accepted edits that are never
    // retried would leave unreviewed work vouched for.
    const cursorKey = cursorKeyOf(step.id, round, attempt, diagnosticOf)
    const retryPolicy = { maxAttempts: 3, ...(this.snapshot.retryPolicy ?? {}) }
    const priorRetries = (this.run.failures ?? []).filter((f) => f.cursorKey === cursorKey && f.retried).length
    const failure = error.name !== 'AbortError' ? classifyFailure(error, { now: this.clock.now() }) : null
    const willRetry = Boolean(failure?.retryable) && !lost && !this.cleanupHold() && priorRetries < Math.min(retryPolicy.maxAttempts, failure.maxRetries ?? Infinity)
    const outOfOutput = willRetry && failure.class === 'output-limit'
    const rotated = willRetry && !outOfOutput && error?.credentials?.changed === true &&
      !(this.run.failures ?? []).some((f) => f.partialAccepted && f.stepId === step.id && f.round === round)
    // So is a writing turn a service shutdown interrupted: nobody chose to stop
    // it, and a quarantine would cost the person the resume this run is owed.
    const byShutdown = error.name === 'AbortError' && this.abortReason === SERVICE_SHUTDOWN
    if (!await this.endIntegrity(role, pending, error.name === 'AbortError' ? 'cancelled' : 'failed', error.message, { acceptPartial: outOfOutput ? 'output-limit' : rotated ? 'credential-rotated' : byShutdown ? SERVICE_SHUTDOWN : null })) {
      this.invocationStoppedAt = this.clock.now()
      if (error.name !== 'AbortError') await this.recordQuarantinedFailure({ error, role, step, round, attempt, pending })
      return { blocked: true }
    }
    if (error.name === 'AbortError') {
      const byDeadline = this.abortReason === 'deadline'
      this.recordInterruptedTurn(role, pending, 'aborted')
      p.state = 'ready'
      p.pendingInvocation = null
      if (await this.pauseForShutdown({ role, stepId: step.id, invocationId, abandonedMs, ...(lost ? { cleanup: lost.status } : {}) })) return { cancelled: true, byDeadline }
      if (byDeadline && this.concurrentBatch) {
        // A sibling of this batch may have stated a hold in plan review: the drive's
        // ending (settleEnding) decides once every seat has settled, and the run stays
        // live on disk until then, so a crash here is an ordinary lost owner.
        (this.deadlineCuts ??= []).push({ role, stepId: step.id, invocationId, abandonedMs, ...(lost ? { cleanup: lost.status } : {}) })
        await this.persist({ type: 'turn-cut-at-deadline', role, stepId: step.id, invocationId, abandonedMs })
        return { cancelled: true, byDeadline }
      }
      this.run.status = byDeadline ? 'blocked' : 'cancelled'
      this.run.blockedReason = byDeadline ? 'budget-exhausted' : null
      this.run.outcome = 'unresolved'
      this.run.endedAt = this.clock.iso()
      if (byShutdown) this.run.stoppedBy = SERVICE_SHUTDOWN
      await this.persist({
        type: byDeadline ? 'budget-exhausted' : 'cancelled',
        role, stepId: step.id, invocationId, abandonedMs,
        ...(lost ? { cleanup: lost.status } : {}),
        budget: byDeadline ? 'wallClockMinutes' : undefined,
        stoppedBy: this.run.stoppedBy
      })
      return { cancelled: true, byDeadline }
    }
    return await this.handleRuntimeFailure({ error, role, step, round, attempt, pending })
  }
}
