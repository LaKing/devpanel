// Full verification part: one cycle from its start to its end: freeze, wait, the stages, the outcome, the thaw,
// and the announcement.
import fs from 'node:fs/promises'
import path from 'node:path'
import { TARGET_MISSING } from '../config/release-plan.mjs'
import { poolMembers } from '../runtime/module-pool.mjs'
import { movingPaths } from '../runtime/full-verification-snapshot.mjs'
import { TIMED_OUT, localDate, stageOf, cycleScope, targetMissing, scopeUnreadable, protectedHosts, hostRefusal } from './scope.mjs'

export function cyclePart (fv) {
  // --------------------------------------------------------------- the cycle

  /** Start a cycle and return a copy of its record as frozen; the cycle goes on in the background. */
  async function startCycle ({ trigger, by = null, deliveries = null, run = null, signal = null }) {
    // Every cycle is a Full verification playbook run's: no code path starts one without its run.
    if (!run?.runId) throw Object.assign(new Error('a full verification cycle starts only as a Full verification playbook run'), { status: 409, code: 'FULL_VERIFICATION_NEEDS_RUN' })
    if (fv.running) throw Object.assign(new Error(`a full verification cycle is already running (${fv.current.id})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', cycleId: fv.current.id })
    // The scope, decided before anything is frozen or recorded: inputs that cannot be read refuse the cycle.
    let inputs
    try { inputs = await fv.cycleInputs() } catch (error) { throw scopeUnreadable([{ path: null, code: error.code ?? null, message: error.message }]) }
    if (inputs.unreadable?.length) throw scopeUnreadable(inputs.unreadable)
    if (fv.running) throw Object.assign(new Error(`a full verification cycle is already running (${fv.current.id})`), { status: 409, code: 'FULL_VERIFICATION_RUNNING', cycleId: fv.current.id })
    const s = fv.readSettings()
    const timeZone = s?.timeZone ?? 'UTC'
    const date = localDate(fv.clock.now(), timeZone)
    const record = {
      id: null, date, trigger, by, ...(deliveries ? { deliveries } : {}), timeZone,
      // The run that wraps this cycle (a Full verification playbook run, full-verification-run.mjs).
      run: { project: run.project, issueId: run.issueId, runId: run.runId },
      state: 'frozen', verdict: null, frozenAt: fv.clock.iso(), seatsIdleAt: null, startedAt: null, endedAt: null,
      scope: { projects: cycleScope(inputs), decidedAt: fv.clock.iso() },
      asked: [], waitingOn: [], projects: [], resumed: [], heldForOperator: [], leftPaused: [], refused: [], outcome: null, error: null
    }
    fv.running = true
    fv.current = record
    const control = { abort: new AbortController(), interrupted: null, notify: null, tasks: new Map(), pinned: null, snapshotInputs: new Map() }
    control.interrupted = new Promise((resolve, reject) => { control.notify = () => reject(new fv.CycleInterrupted(record.interruption?.reason === 'stopped' ? 'the full verification was stopped' : 'the full verification reached its wait bound')) })
    control.interrupted.catch(() => {})
    fv.controls.set(record, control)
    // A Stop of the wrapping run: the cycle ends as an interrupted cycle ends (settleInterruption, thaw, resume).
    if (signal) {
      // Only while the cycle can still be interrupted: once it handles its outcome or thaws, a Stop changes nothing of it.
      const stop = () => { if (['frozen', 'running'].includes(record.state)) fv.interrupt(record, 'stop', { reason: 'stopped', by: signal.reason?.by ?? by }) }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    }
    try {
      // Never an id this process already gave a cycle: one whose cycle.json never landed would otherwise be reused, and a
      // late write of the older cycle would match the newer one's file (late-cycle-record-write).
      let ordinal = await fv.rotate(date)
      while (fv.issuedIds.has(`${date}.${ordinal}`)) ordinal++
      record.id = `${date}.${ordinal}`
      fv.issuedIds.add(record.id)
      // The gates' inputs, from the same reading: each stage host resolved once and pinned (an unresolvable one is
      // refused as the cycle starts its stages), and what the cycle snapshots (unreadable: every write of the scope waits).
      fv.pinnedHosts = new Map()
      control.pinned = fv.pinnedHosts
      const unresolved = []
      // Only the hosts of stages this cycle drives: not one verified through its instances, nor one refused before it runs
      // (a release to a host with dynamic instances, an instance stage with no full suite, a release with no staging target).
      const eligibleInfras = new Map([...inputs.infras].filter(([, i]) => i && !i.error))
      const eligibleProtected = protectedHosts(eligibleInfras)
      const drives = (id, infra) => {
        if (!infra || infra.error) return false
        const entry = stageOf(id, infra)
        if (entry.verifiedThrough || !entry.stage || hostRefusal(entry, eligibleProtected)) return false
        return entry.mode === 'instance' ? Boolean(infra.testDrive?.modules?.instance?.fullSuite) : !targetMissing(infra)
      }
      for (const id of record.scope.projects) {
        const infra = inputs.infras.get(id)
        const ssh = drives(id, infra) ? infra.staging?.ssh : null
        if (!ssh?.hostRef || fv.pinnedHosts.has(ssh.hostRef) || unresolved.some((u) => u.hostRef === ssh.hostRef)) continue
        try {
          fv.pinnedHosts.set(ssh.hostRef, { hostRef: ssh.hostRef, ...(await fv.resolveHost(ssh)) })
        } catch (error) { unresolved.push({ hostRef: ssh.hostRef, error: error.message }) }
      }
      const snapshotted = await Promise.resolve().then(() => fv.snapshottedOf(record.scope.projects)).catch((error) => ({ repositories: [], worktrees: [], unknown: true, error: error.message }))
      record.scope.hosts = [...fv.pinnedHosts.values()].map((h) => ({ hostRef: h.hostRef, host: h.host }))
      if (unresolved.length) record.scope.unresolvedHosts = unresolved
      record.scope.snapshotted = { repositories: snapshotted.repositories.length, unknown: Boolean(snapshotted.unknown), ...(snapshotted.error ? { error: snapshotted.error } : {}) }
      record.asked = await fv.bounded(record, 'freeze', fv.supervisor.freeze(record.id, { projects: record.scope.projects, hosts: [...fv.pinnedHosts.values()], snapshotted })).catch((error) => {
        if (error instanceof fv.CycleInterrupted) return []
        throw error
      })
      // Bounded too (note 001): a write that never settles cannot keep admission closed.
      await fv.bounded(record, 'record', fv.write(record)).catch((error) => { if (!(error instanceof fv.CycleInterrupted)) throw error })
    } catch (error) {
      fv.running = null
      fv.current = null
      fv.supervisor.thaw(record.id)
      // Not active any more: a page that read it active must hear so.
      if (record.id) fv.changed(record)
      throw error
    }
    // The record as it stood when admission closed; the cycle goes on changing its own copy.
    const frozen = structuredClone(record)
    fv.activeInputs = inputs
    // Clearing `running` changes what latest() reports (active), so it is announced like any write,
    // whatever became of the cycle's own last write or its announcement.
    fv.running = cycle(record, inputs).catch((error) => fv.log.warn?.(`[devpanel] full verification ${record.id} failed: ${error.message}`)).finally(() => { fv.running = null; fv.changed(record) })
    return frozen
  }

  /**
   * A cycle its bound interrupted (note 001): not run, no outcome. Its stage runs were asked to stop; they, pending stage
   * starts and checkpoint actions get `graceMs` to settle. Whatever is still in flight when admission opens is named on
   * the record and in the announcement: the freeze is never lifted silently while a write is in progress.
   */
  async function settleInterruption (record) {
    const until = fv.clock.now() + fv.graceMs
    const c = fv.controlOf(record)
    const live = () => (record.projects ?? []).filter((e) => e.runId && e.issueId && fv.supervisor.isActive?.(e.project, e.issueId))
    // Stage runs, and the cycle's own pending work (a stage start, an instance drive, a checkpoint, the outcome) get the grace.
    while ((live().length || c.tasks.size) && fv.clock.now() < until) await fv.wait(Math.min(fv.pollMs, Math.max(1, until - fv.clock.now())))
    for (const e of record.projects ?? []) {
      if (['running', 'starting'].includes(e.state)) Object.assign(e, { state: 'interrupted', verdict: e.verdict ?? null, coverageEstablished: false })
      else if (!e.state && !e.verdict && e.stage && !e.verifiedThrough) Object.assign(e, { state: 'not-run', verdict: null, coverageEstablished: false })
    }
    record.verdict = null
    // A bound reached inside the checkpoint chain keeps what the chain recorded; otherwise no outcome ran.
    record.outcome ??= { skipped: 'interrupted', committed: false }
    record.outcome.interrupted = true
    record.interruption.inFlight = [
      ...live().map((e) => ({ project: e.project, issueId: e.issueId, runId: e.runId, kind: 'stage-run' })),
      ...[...c.tasks.values()].map((t) => ({ kind: 'cycle-task', label: t.label, since: t.since })),
      ...fv.supervisor.busy(),
      // A reading that does not answer within a second is named as unread, never awaited: admission opens next.
      ...(await Promise.race([Promise.resolve(fv.supervisor.busyActions?.()).catch(() => []), new Promise((resolve) => setTimeout(() => resolve([{ kind: 'project-actions', unread: true }]), 1000))]) ?? [])
    ]
  }

  async function cycle (record, inputs) {
    try {
      // No write into a checkout it snapshots in flight, and no drive in flight on a host it drives on: a seat turn of a
      // contained run is not waited for (cycle-gates.mjs). Bounded from the freeze (note 001).
      const waitedFor = new Set()
      const disarmBusy = fv.clock.after(Math.max(0, fv.maxWait() - Math.max(0, fv.clock.now() - Date.parse(record.frozenAt))), () => fv.interrupt(record, 'busy'))
      try {
        if (record.interruption) throw new fv.CycleInterrupted('interrupted')
        // A contained run holds nothing on staging while the cycle runs; what could not be removed is named.
        const held = await fv.orInterrupted(record, Promise.resolve(fv.supervisor.releaseIdle?.()).catch(() => []))
        if (held?.length) record.heldInstances = held
        for (;;) {
          if (fv.stopped) throw new Error('full verification stopped while waiting for active runs to settle')
          if (record.interruption) throw new fv.CycleInterrupted('interrupted')
          const actions = (await fv.orInterrupted(record, Promise.resolve(fv.supervisor.busyActions?.()).catch(() => []))) ?? []
          // Read after the awaited scan, and nothing is awaited between it and the transition to running below.
          const busy = [...fv.supervisor.busy(), ...actions]
          if (!busy.length) break
          for (const b of busy) waitedFor.add(b.kind ?? b.phase ?? 'run')
          if (JSON.stringify(busy) !== JSON.stringify(record.waitingOn)) { record.waitingOn = busy; await fv.orInterrupted(record, fv.write(record)) }
          await fv.orInterrupted(record, fv.wait(fv.pollMs))
        }
      } finally {
        disarmBusy?.()
      }
      record.waitingOn = []
      record.waited = { from: record.frozenAt, to: fv.clock.iso(), ms: Math.max(0, fv.clock.now() - Date.parse(record.frozenAt)), for: [...waitedFor] }
      record.seatsIdleAt = fv.clock.iso()
      record.state = 'running'
      record.startedAt = fv.clock.iso()
      // The stages come from the inputs the scope was decided from (startCycle), never a later reading.
      const infras = new Map()
      for (const id of inputs.projects) {
        const infra = inputs.infras.get(id)
        if (!infra?.error) infras.set(id, infra)
        record.projects.push(infra?.error ? { project: id, stage: null, verdict: 'red', refusal: { code: 'INFRASTRUCTURE_INVALID', message: infra.error } } : stageOf(id, infra))
      }
      // A host with dynamic instances is protected whole: no project's entry releases there.
      const protectedOnes = protectedHosts(infras)
      if (protectedOnes.size) record.protectedHosts = Object.fromEntries(protectedOnes)
      const drivable = (e) => e.stage && !e.verifiedThrough && !e.verdict
      // A framework one of whose pool instances is driven in this cycle waits for them: its entry may be derived from
      // theirs (deriveEntry). Unreadable projects' configuration: nothing is deferred, everything is driven as before.
      const config = inputs.config
      const pools = new Map()
      if (config) {
        for (const entry of record.projects.filter(drivable)) {
          const instances = poolMembers(entry.project, config).slice(1).filter((id) => record.projects.some((e) => e.project === id && drivable(e)))
          if (!config.get(entry.project)?.framework && instances.length) {
            Object.assign(entry, { state: 'deferred', derivation: { state: 'pending', instances } })
            pools.set(entry.project, instances)
          }
        }
      }
      // The scope gate: a stage the frozen reading left out of the scope is never started in this cycle, whatever the
      // configuration says later; it is refused with the reason that reading gave (TARGET_MISSING), else as outside the freeze.
      const inScope = new Set(record.scope?.projects ?? [])
      const unresolvedHost = (entry) => (record.scope?.unresolvedHosts ?? []).find((u) => u.hostRef === entry.host)
      const refusalOf = (entry) => hostRefusal(entry, protectedOnes) ?? (unresolvedHost(entry)
        ? { code: 'STAGE_HOST_UNRESOLVED', message: `the staging host ${entry.host} could not be resolved when the cycle froze (${unresolvedHost(entry).error}); its drives could not be pinned, so this stage is not started in this cycle` }
        : null) ?? (entry.mode === 'instance' && !infras.get(entry.project)?.testDrive?.modules?.instance?.fullSuite
        ? { code: 'FULL_SUITE_UNDECLARED', message: `${entry.project} runs on dynamic stage instances but declares no testDrive.modules.instance.fullSuite: the whole suite has no instance command, and the base instance is never used instead` }
        : null) ?? (record.scope && !inScope.has(entry.project)
        ? (entry.mode !== 'instance' && targetMissing(infras.get(entry.project))
            ? { code: 'TARGET_MISSING', message: `${TARGET_MISSING} (staging): read when the cycle froze, so this stage stays out of this cycle whatever the configuration says now` }
            : { code: 'OUTSIDE_FREEZE_SCOPE', message: `${entry.project} was not in this cycle's scope when it froze, so its stage is not started in this cycle` })
        : null)
      for (const entry of record.projects.filter((e) => drivable(e) && e.state !== 'deferred')) {
        const refusal = refusalOf(entry)
        if (refusal) Object.assign(entry, { state: 'refused', verdict: 'red', refusal, coverageEstablished: false })
      }
      await fv.bounded(record, 'record', fv.write(record))
      const runOne = (entry) => entry.mode === 'instance' ? fv.runInstanceStage(record, entry, infras.get(entry.project)) : fv.runStage(record, entry, protectedOnes)
      const hosts = new Map()
      for (const entry of record.projects.filter((e) => drivable(e) && e.state !== 'deferred')) hosts.set(entry.host, [...(hosts.get(entry.host) ?? []), entry])
      // One stage at a time per staging host; hosts side by side (drive slots and instance slots still decide each drive).
      await Promise.all([...hosts.values()].map(async (entries) => {
        for (const entry of entries) {
          if (record.interruption) { if (!entry.state) Object.assign(entry, { state: 'not-run', verdict: null, coverageEstablished: false }); continue }
          await fv.bounded(record, `stage ${entry.project}`, runOne(entry)).catch((error) => {
            if (!(error instanceof fv.CycleInterrupted)) throw error
          })
        }
      }))
      if (record.interruption) throw new fv.CycleInterrupted('interrupted')
      // Then each deferred framework: derived from the instance entries whose snapshot materialized its checkout, or,
      // when none did, refused or driven exactly as it would have been.
      for (const [framework, instances] of [...pools].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (record.interruption) throw new fv.CycleInterrupted('interrupted')
        const entry = record.projects.find((e) => e.project === framework)
        // Its lookup, derivation and refusal write are bounded like its drive (note 001).
        const next = await fv.bounded(record, `deferred ${framework}`, (async () => {
          const dir = await Promise.resolve().then(() => fv.projectPathOf(framework)).catch(() => null)
          const checkouts = dir ? [dir, await fs.realpath(dir).catch(() => dir)] : []
          const sources = record.projects.filter((e) => instances.includes(e.project) && (e.snapshot?.links ?? []).some((l) => checkouts.includes(l.owner)))
          if (sources.length) { await fv.deriveEntry(record, entry, sources, checkouts); return 'derived' }
          delete entry.state
          entry.derivation = { state: 'not-derived', instances, reason: `no instance entry of this cycle has a snapshot that materializes ${framework}'s checkout, so it is driven itself` }
          const refusal = refusalOf(entry)
          if (refusal) { Object.assign(entry, { state: 'refused', verdict: 'red', refusal, coverageEstablished: false }); await fv.write(record); return 'refused' }
          return 'drive'
        })())
        if (next !== 'drive') continue
        if (record.interruption) throw new fv.CycleInterrupted('interrupted')
        await fv.bounded(record, `stage ${entry.project}`, runOne(entry))
      }
      // Every entry that is not verified through its instances counts, a project whose
      // configuration could not be read included: one red entry makes the cycle red.
      const judged = record.projects.filter((e) => !e.verifiedThrough)
      record.verdict = judged.some((e) => e.verdict !== 'green') ? 'red' : judged.length ? 'green' : 'no-stages'
    } catch (error) {
      if (!record.interruption) {
        record.error = error.message
        record.verdict = 'red'
      }
    } finally {
      // The outcome is handled while admission is still closed, so no run delivers into a checkout
      // the bump commits. It never throws: admission always reopens after it.
      // Bounded like every other frozen await (the checkpoint chain, its after-commit comparisons, the record writes):
      // at the bound the cycle settles as interrupted and admission opens, whatever the outcome still does.
      // What changed since the last verification: information only, on a bound of its own (never the cycle's).
      if (!record.interruption) await fv.recordChanges(record)
      if (!record.interruption) await fv.bounded(record, 'outcome', fv.outcome(record)).catch((error) => { if (!(error instanceof fv.CycleInterrupted)) record.error ??= `outcome: ${error.message}` })
      if (record.interruption) await settleInterruption(record)
      fv.seal(record)
      record.state = 'resuming'
      fv.supervisor.thaw(record.id)
      // After the thaw no write is awaited unbounded: a write stalled since before the bound holds the record's chain, and
      // the later writes (this one, the end below) still land after it, in order, whenever it settles (late-cycle-record-write).
      await fv.settleWrite(record)
      // Bounded (late-cycle-record-write): a resume that stalls never holds back the end's record or its announcement. One
      // that settles later is written then, into this cycle's own file.
      const resuming = fv.resumeFrozen(record, { scope: record.scope?.projects ?? null }).catch((error) => { record.error ??= `resuming: ${error.message}` })
      let disarmResume = null
      const resumeBound = new Promise((resolve) => { disarmResume = fv.clock.after(fv.resumeMs, () => resolve(TIMED_OUT)) })
      const resumed = await Promise.race([resuming, resumeBound])
      disarmResume?.()
      if (resumed === TIMED_OUT) {
        record.resume = { timedOut: true, boundSeconds: Math.round(fv.resumeMs / 1000), pending: fv.resumingNow.get(record) ?? null }
        resuming.then(() => fv.settleWrite(record))
      }
      fv.activeInputs = null
      fv.pinnedHosts = new Map()
      record.state = record.interruption ? 'interrupted' : record.error ? 'failed' : 'ended'
      record.endedAt = fv.clock.iso()
      // Owed to the top-level supervisor until it was told, so a restart in between still tells it (announcePending).
      record.announce = 'pending'
      await fv.settleWrite(record)
      await announce(record)
    }
  }

  /**
   * Tell the top-level supervisor that a cycle ended (verification-ended), once: the record says it is owed
   * (`announce: 'pending'`) until a delivery succeeded, then `delivered` with `announcedAt`. Nothing it does can fail
   * the cycle; without a listener the notice stays owed.
   */
  async function announce (record) {
    if (!fv.onEnded || record.announce !== 'pending') return false
    // The file that holds this cycle now: cycle.json, or the cycle.<n>.json a later cycle of its date rotated it to.
    // Each step bounded: a listener or a record write that stalls leaves the notice owed, never the cycle running.
    const file = await fv.within(fv.recordFileOf(record).catch(() => null), fv.ANNOUNCE_MS)
    try {
      const told = await fv.within(Promise.resolve(fv.onEnded(endedNotice(record, file === TIMED_OUT ? null : file))), fv.ANNOUNCE_MS)
      if (told === TIMED_OUT) throw new Error(`no answer within ${fv.ANNOUNCE_MS / 1000} s; it stays owed`)
    } catch (error) {
      fv.log.warn?.(`[devpanel] the end of full verification ${record.id} could not be announced: ${error.message}`)
      return false
    }
    Object.assign(record, { announce: 'delivered', announcedAt: fv.clock.iso() })
    const recorded = await fv.within(fv.writeRecord(record).catch((error) => fv.log.warn?.(`[devpanel] the announcement of full verification ${record.id} could not be recorded: ${error.message}`)), fv.ANNOUNCE_MS)
    if (recorded === TIMED_OUT) fv.log.warn?.(`[devpanel] the announcement of full verification ${record.id} is still being recorded after ${fv.ANNOUNCE_MS / 1000} s; the cycle ends meanwhile`)
    return true
  }

  /** What the top-level supervisor is told when a cycle ended: its outcome, the file its record is in and where each entry's evidence is. */
  function endedNotice (record, file = null) {
    const runIds = (list) => (list ?? []).map((c) => c.runId)
    return {
      cycleId: record.id, date: record.date, trigger: record.trigger, by: record.by, state: record.state, verdict: record.verdict, error: record.error ?? null,
      record: file ?? path.join(fv.verificationDir, record.date, 'cycle.json'),
      outcome: {
        bump: record.outcome?.bump ? { chain: record.outcome.bump.chain.map((s) => ({ project: s.project, args: s.args, status: s.status, versionAfter: s.versionAfter ?? null, afterCommit: s.afterCommit?.state ?? null })), failed: record.outcome.bump.failed ?? null } : null,
        // A green cycle commits only what it tested: false when a pool's checkpoints were withheld, a step failed or none ran.
        committed: record.outcome?.committed === true,
        withheld: (record.outcome?.bump?.withheld ?? []).map((w) => ({ framework: w.framework, members: w.members, moved: w.moved })),
        untestedCommitted: record.outcome?.bump?.untestedCommitted ?? [],
        issues: (record.outcome?.issues ?? []).map((i) => ({ project: i.project, issueId: i.issueId, name: i.name })),
        reason: record.outcome?.reason ?? null,
        flaky: (record.outcome?.flaky ?? []).map((i) => ({ project: i.project, issueId: i.issueId, noted: i.noted === true }))
      },
      projects: record.projects.map((e) => ({
        project: e.project, stage: e.stage ?? null, mode: e.mode ?? null, verdict: e.verdict ?? null, refusal: e.refusal?.code ?? null, incomplete: e.incomplete?.reason ?? null,
        instance: e.instance?.name ?? null, evidence: e.evidence?.dir ?? e.runDir ?? null, coverageEstablished: e.coverageEstablished === true,
        flaky: (e.flaky ?? []).map((f) => ({ command: f.command, test: f.test })), rerun: e.rerun ? { state: e.rerun.state, reason: e.rerun.reason ?? e.rerun.outcome ?? null } : null,
        snapshotDuringEdits: e.snapshotDuringEdits ?? null,
        ...(e.snapshotDuringEdits ? { movingPaths: movingPaths(e.snapshotMotion), newestChangeAt: e.snapshotMotion?.newest?.at ?? null } : {}),
        recheck: e.recheck?.state ?? null,
        commitWithheld: Boolean(e.commitWithheld),
        // A framework entry derived from instance entries of this cycle (deriveEntry): which, and which of them were not green.
        derived: e.derived ? { from: e.derived.from.map((f) => f.project), red: e.derived.red.map((r) => ({ project: r.project, reason: r.reason })), unmaterialized: e.derived.unmaterialized?.total ?? 0 } : null,
        covered: e.coverageEstablished ? runIds(e.coverage?.covered) : [],
        stillCounting: [...(e.coverageEstablished ? [] : runIds(e.coverage?.covered)), ...runIds(e.coverage?.indeterminate), ...runIds(e.coverage?.notShipped)]
      })),
      next: 'The cycle resolved no issue. Its evidence (selftest report, project log, browser-check report) stays under each entry\'s evidence directory; an issue whose only open item is a pending live verification of a covered run may be settled from it, by you, with a disposition naming that evidence.'
    }
  }

  return { startCycle, announce }
}
