// Engine part: a recorded revision and its modules: affected modules, hook subscribers and the module locks they need.
import { SERVICE_SHUTDOWN } from '../run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fingerprint, workspaceProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { runChecks } from '../checks.mjs'
import { changedRecurringScenarios } from '../targeted-tier.mjs'
import { affectedModules, baseFiles, changedModules, moduleChecksums, modulesDrive, modulesSelftestFailures, revisionFiles } from '../modules-tier.mjs'
import { gatingResult } from '../baseline-failures.mjs'
import { clearWait, dropReservation, releaseModules, takeModules, writeWait, yieldsIn } from '../module-locks.mjs'
import { instanceName } from '../instance-drive.mjs'
import { changedHooks, combinedSets, composeTree, parseReading, subscribersOf } from '../module-hooks.mjs'
import { uuid } from './basics.mjs'

export class EngineRevisionModules {
  /**
   * The modules tier's record of a revision (execution-contract.md "The modules
   * tier"): each module's checksum, the modules whose checksum differs from the
   * base's (recorded once on `run.modules.base`), and what the revision affects.
   * Read off the fingerprint's entries and the run's baseline, so under the
   * fingerprint's rule. Nothing when the project declares no modules tier.
   */
  revisionModules (fp, { entries = fp.entries, declared = (this.run.checkRefresh?.target ?? this.snapshot.checks?.target)?.modules } = {}) {
    if (!declared) return {}
    this.run.modules ??= {}
    // The base's checksums under the collections in force: a refreshed declaration may name others.
    const sameCollections = JSON.stringify(this.run.modules.base?.collections ?? null) === JSON.stringify(declared.collections)
    if (!this.run.modules.base || (this.run.modules.base.collections && !sameCollections)) {
      this.run.modules.base = { rule: fp.rule, collections: declared.collections, checksums: moduleChecksums(baseFiles(this.baseline), declared.collections), at: this.clock.iso(), ...(this.baselineMissing ? { baselineMissing: true } : {}) }
    }
    const checksums = moduleChecksums(revisionFiles(fp.entries), declared.collections)
    const recurring = declared.targeted?.browser ? changedRecurringScenarios(entries, declared.collections, this.run.currentWindow?.accumulated?.recurringBrowserFailures) : []
    return {
      // `collections`: the mapping these were read under, so a drive under another declaration reads them again.
      modules: { changed: changedModules(this.run.modules.base.checksums, checksums), checksums, collections: declared.collections, ...(recurring.length ? { changedRecurringScenarios: recurring } : {}) },
      affectedModules: affectedModules({ triage: this.run.currentWindow?.sizing?.affectedModules ?? [], entries, collections: declared.collections, checksums })
    }
  }

  /**
   * The pool's hook reading of a revision (module-hooks.mjs, execution-contract.md "The
   * modules tier"): the reader on the base (once per run), on this revision's rebuild, and,
   * when a hook changed, on each other member at its HEAD with the candidate's framework.
   * Every subscriber of a changed hook goes into affectedModules.viaHooks with its project
   * and hooks. A reading that fails is `unavailable` (viaHooks unknown, the modules check
   * unavailable); `undeclared` only when no member declares a reader.
   */
  async readRevisionHooks (record, fp) {
    const pool = this.run.modulePool
    if (!pool || !record.affectedModules) return
    if (!pool.hookReader) { record.hooks = { state: 'undeclared' }; record.affectedModules.viaHooks = []; return }
    const ws = this.run.workspace
    const runDir = store.runDir(this.issuePath, this.runId)
    const target = { kind: 'local', commands: [{ id: 'hook-reader', run: pool.hookReader.run, ...(pool.hookReader.timeoutSeconds ? { timeoutSeconds: pool.hookReader.timeoutSeconds } : {}) }] }
    const read = async (options, dirName) => {
      const result = await runChecks({ target, baseCommit: ws.baseCommit, baseline: this.baseline ?? new Map(), workspacePath: ws.path, gitDir: ws.gitDir ?? null, runDir, clock: this.clock, signal: this.controller.signal, platform: this.platform, runId: this.runId, dirName, ...options })
      if (result.result !== 'passed') throw new Error(`${dirName}: ${result.error ?? result.commands?.[0]?.stderr?.trim().slice(-300) ?? result.result}`)
      return parseReading(await fs.readFile(path.join(runDir, result.dir, 'hook-reader.stdout'), 'utf8'))
    }
    try {
      const own = this.run.issue?.project ?? null
      if (this.run.hooks?.base?.baseCommit !== ws.baseCommit || this.run.hooks?.base?.reader !== pool.hookReader.run) {
        this.run.hooks = { base: { baseCommit: ws.baseCommit, reader: pool.hookReader.run, reading: await read({ base: true }, 'hooks-base') } }
      }
      const reading = await read({ revision: fp.fingerprint, fingerprint: fp }, `hooks-${record.byStep}`)
      const changed = changedHooks(this.run.hooks.base.reading, reading)
      const readings = [{ project: own, inTree: true, reading }]
      if (changed.length) {
        // A changed hook's subscribers may live in any member: one that cannot be read leaves the analysis
        // incomplete, which is unavailable, never a reading without its subscribers. With no hook changed,
        // the run's own tree (where every change is) is the whole answer.
        const unreadable = pool.members.filter((m) => m.project !== own && (!m.path || (pool.unreadable ?? []).includes(m.project))).map((m) => m.project)
        if (unreadable.length) throw new Error(`hook ${changed.join(', ')} changed, and the checkout of pool member ${unreadable.join(', ')} could not be read, so its subscribers are unknown`)
        for (const member of pool.members.filter((m) => m.project !== own && m.path)) {
          const into = path.join(runDir, 'compose', `${record.byStep}-${member.project}`)
          try {
            const prepared = await composeTree({ project: member.project, memberPath: member.path, frameworkCollections: pool.frameworkCollections, from: ws.path, into, revision: fp.fingerprint, signal: this.controller.signal })
            readings.push({ project: member.project, inTree: false, reading: await read({ revision: fp.fingerprint, prepared }, `hooks-${record.byStep}-${member.project}`) })
          } finally { await fs.rm(into, { recursive: true, force: true }).catch(() => {}) }
        }
      }
      record.hooks = { state: 'read', changed }
      record.affectedModules.viaHooks = subscribersOf(changed, readings, pool.owners ?? {})
    } catch (error) {
      record.hooks = { state: 'unavailable', error: error.name === 'AbortError' ? 'cancelled' : error.message }
      record.affectedModules.viaHooks = null
    }
  }

  /** What this revision needs locked that the run does not hold yet, as pending (module-locks.mjs). */
  markPendingModules (record) {
    const locks = this.run.moduleLocks
    if (!locks || !record.affectedModules) return
    const held = new Set(locks.held.map((h) => h.module))
    const missing = combinedSets(record.affectedModules).lock.filter((m) => !held.has(m))
    if (missing.length) record.moduleLocks = { pending: missing }
  }

  /**
   * Take the latest revision's pending modules, and what the run gave up at a pause
   * (`run.moduleLocks.owed`, module-locks.mjs yieldForPause), before anything else happens (execution-contract.md
   * "Module locks"). Waits while another live run holds one, recorded on `run.moduleLocks.waiting`,
   * a wait record beside the locks and the events, excused from the wall clock like a drive-slot
   * wait. When the waits-for graph closes a cycle the youngest run on it gives up everything it
   * holds and takes its whole set again, so no cycle stands. False when stopped while waiting.
   */
  holdRevisionModules () {
    // One wait at a time: the drive loop and a check launched beside it share it.
    this.holdingModules ??= this.takePendingModules().finally(() => { this.holdingModules = null })
    return this.holdingModules
  }

  async takePendingModules () {
    const record = this.run.revisions?.at(-1)
    const locks = this.run.moduleLocks
    // Read again at every poll: a yield moves what the run held into the revision's pending set.
    const ofRevision = () => record?.moduleLocks?.pending ?? []
    const wanted = () => [...new Set([...(locks.owed ?? []), ...ofRevision()])].sort()
    if (!locks || !wanted().length) return true
    const common = { pool: locks.pool, runId: this.runId, project: locks.project, issueId: locks.issueId, issuePath: this.issuePath, startedAt: this.run.startedAt, clock: this.clock, platform: this.platform }
    const waitId = uuid()
    let from = null
    let yielded = []
    let recorded = null   // what the last module-lock-wait event named
    const endWait = () => {
      if (!from) return
      this.openDriveWaits.delete(waitId)
      ;(this.run.moduleLockWaits ??= []).push({ from, to: this.clock.iso(), modules: wanted() })
    }
    for (;;) {
      if (this.controller.signal.aborted) {
        endWait()
        locks.waiting = null
        await clearWait(locks.pool, this.runId).catch(() => {})
        // A stopped waiter frees what it reserved; one a service shutdown stopped keeps it for the next start's continuation.
        if (this.abortReason !== SERVICE_SHUTDOWN) await dropReservation(locks.pool, this.runId).catch(() => {})
        await this.persist({ type: 'module-lock-wait-stopped' })
        return false
      }
      const pending = wanted()
      const got = await takeModules({ ...common, modules: pending, already: locks.held })
      if (!got.conflicts.length) {
        locks.held.push(...got.held)
        endWait()
        locks.waiting = null
        await clearWait(locks.pool, this.runId)
        if (locks.owed?.length) {
          // The set of before the pause is this run's again: nothing is owed and nothing reads released.
          ;(locks.retaken ??= []).push({ modules: locks.owed, at: this.clock.iso(), ...(from ? { waitedFrom: from } : {}) })
          delete locks.owed
          if (locks.released?.reason === 'paused') delete locks.released
        }
        if (ofRevision().length) record.moduleLocks = { added: ofRevision(), ...(from ? { waitedFrom: from } : {}), ...(yielded.length ? { yielded } : {}) }
        await this.persist({ type: 'module-locks-taken', modules: pending, revision: record?.fingerprint ?? null })
        // Held now: the reservation a recorded decision made (supervisor.answer, finalize) is no longer needed.
        await dropReservation(locks.pool, this.runId).catch(() => {})
        return true
      }
      const first = !from
      if (!from) {
        from = this.clock.iso()
        this.openDriveWaits.set(waitId, { from: Date.parse(from) })
      }
      locks.waiting = { modules: pending, holders: got.conflicts, since: from }
      // A finalize answers its caller as soon as it waits (supervisor.finalize: 202, waitingFor modules).
      if (first) this.onModuleWait?.({ modules: pending, holders: got.conflicts, since: from })
      // The wait file is rewritten at every poll (other runs read it for the waits-for graph);
      // the event, and with it the run.json write and the log line, only when what the run
      // waits for changed: at the wait's beginning, and on a change of modules or holders.
      await writeWait(locks.pool, { runId: this.runId, project: locks.project, issueId: locks.issueId, startedAt: this.run.startedAt, wants: pending, holders: got.conflicts }, { clock: this.clock })
      const waitingFor = JSON.stringify([pending, got.conflicts])
      if (waitingFor !== recorded) {
        await this.persist({ type: 'module-lock-wait', modules: pending, holders: got.conflicts })
        recorded = waitingFor
      }
      if (locks.held.length && await yieldsIn(locks.pool, { runId: this.runId, startedAt: this.run.startedAt, wants: pending }, { platform: this.platform })) {
        const given = locks.held.map((h) => h.module)
        await releaseModules({ pool: locks.pool, held: locks.held })
        locks.held = []
        yielded = [...new Set([...yielded, ...given])].sort()
        ;(locks.yielded ??= []).push({ modules: given, to: [...new Set(got.conflicts.map((c) => c.runId))], at: this.clock.iso(), revision: record?.fingerprint ?? null })
        // With no revision's pending set to carry them (a wait for owed modules only), what was given up is owed.
        if (record?.moduleLocks?.pending) record.moduleLocks.pending = [...new Set([...ofRevision(), ...given])].sort()
        else locks.owed = [...new Set([...(locks.owed ?? []), ...given])].sort()
        await this.persist({ type: 'module-lock-yield', modules: given })
        continue
      }
      await new Promise((resolve) => {
        const onAbort = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => { this.controller.signal.removeEventListener('abort', onAbort); resolve() }, this.moduleLockPollMs ?? 5000)
        this.controller.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  /**
   * A modules check's hook and subscriber parts (module-hooks.mjs), folded into the drive's
   * result so it gates and counts for closure as one: an unavailable hook reading makes the
   * check unavailable; each other project with subscribers gets a drive of its own modules
   * tier on its HEAD with the candidate's framework, and a drive that does not pass fails
   * (or leaves unavailable) the whole check. `result.subscribers` keeps each drive.
   */
  async subscriberChecks (result, { revision, common }) {
    const record = this.run.revisions.findLast((r) => r.fingerprint === revision)
    const pool = this.run.modulePool
    if (!record || !pool) return
    const worse = (to, error) => {
      result.error = [result.error, error].filter(Boolean).join('; ')
      if (result.result === 'passed' || (to === 'failed' && result.result !== 'failed')) result.result = to
    }
    if (record.hooks?.state === 'unavailable') worse('unavailable', `the pool's hook reader could not read this revision, so the subscribers a hook change affects are unknown: ${record.hooks.error}`)
    const drives = combinedSets(record.affectedModules).subscriberDrives
    if (!Object.keys(drives).length) return
    result.subscribers = []
    for (const [project, modules] of Object.entries(drives)) {
      const member = pool.members.find((m) => m.project === project)
      const configured = pool.targets?.[project] ?? null
      if (!member?.path || !configured?.modules) {
        result.subscribers.push({ project, modules, result: 'unavailable', gating: 'unavailable', error: `${project} declares no modules tier, so its hook subscribers cannot be tested` })
        worse('unavailable', `subscribers of ${project} (${modules.join(', ')}) could not be tested: it declares no modules tier`)
        continue
      }
      const into = path.join(common.runDir, 'compose', `drive-${record.byStep}-${project}`)
      let drive
      try {
        const prepared = await composeTree({ project, memberPath: member.path, frameworkCollections: pool.frameworkCollections, from: this.run.workspace.path, into, revision, signal: this.controller.signal })
        // Another project's tree: an instance of its own, beside the run's (instance-drive.mjs).
        const { target } = modulesDrive(configured, { affected: { modules, core: null }, files: [], instanceName: instanceName(this.runId, project) })
        drive = await runChecks({ ...common, target, revision, prepared })
        this.noteStageInstance(drive)
        const { failures, unreadable } = await modulesSelftestFailures({ runDir: common.runDir, target, check: drive })
        Object.assign(drive, { tier: 'modules', modules: { selftestFailures: failures, ...(unreadable.length ? { reportUnreadable: unreadable } : {}) } })
      } catch (error) {
        drive = { result: 'unavailable', error: error.message, dir: null }
      } finally { await fs.rm(into, { recursive: true, force: true }).catch(() => {}) }
      const gate = drive.tier ? gatingResult(drive, this.run) : drive.result
      result.subscribers.push({ project, modules, result: drive.result, gating: gate, dir: drive.dir ?? null, prepared: drive.prepared ?? null, ...(drive.error ? { error: drive.error } : {}), ...(drive.modules?.selftestFailures?.length ? { selftestFailures: drive.modules.selftestFailures } : {}) })
      if (gate !== 'passed') worse(gate === 'failed' ? 'failed' : 'unavailable', `the subscriber drive of ${project} (${modules.join(', ')}) ${gate === 'failed' ? 'failed' : `did not complete: ${drive.error ?? gate}`}${drive.dir ? ` (${drive.dir})` : ''}`)
    }
  }

  /** Fingerprint the workspace and bind it to the step that produced it. */
  async recordRevision (number) {
    const existing = this.run.steps.find((s) => s.number === number)?.revision
    if (existing) return { fingerprint: existing }   // idempotent across a retry
    const fp = await fingerprint(this.run.workspace.path, {
      projection: workspaceProjection(this.run.workspace),
      baseCommit: this.run.workspace.baseCommit,
      baseline: this.baseline ?? new Map(),
      clock: this.clock
    })
    const step = this.run.steps.find((s) => s.number === number)
    if (step) step.revision = fp.fingerprint
    // After a delivery return the run's base is no longer the one it started on: the revision says which it is over.
    this.run.revisions.push({ fingerprint: fp.fingerprint, byStep: number, at: this.clock.iso(), rule: fp.rule, ...(this.run.deliveryReturns?.length ? { baseCommit: this.run.workspace.baseCommit } : {}), ...this.revisionModules(fp) })
    const record = this.run.revisions.at(-1)
    // The pool's hook reading widens the affected set (module-hooks.mjs); then what this
    // revision needs and the run does not hold yet is pending, and the drive loop takes it
    // before any review, check or turn (holdRevisionModules).
    await this.readRevisionHooks(record, fp)
    this.markPendingModules(record)

    // A new candidate invalidates every approval and check result taken against
    // an older one. They are never carried forward.
    this.run.approvals = this.run.approvals.filter((a) => a.revision === fp.fingerprint)
    this.run.checkResults = this.run.checkResults.filter((c) => c.revision === fp.fingerprint)
    await this.persist({ type: 'revision', number, fingerprint: fp.fingerprint })
    return fp
  }
}
