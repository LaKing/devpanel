// Engine part: a recorded revision and its modules: affected modules, hook subscribers and the module locks they need.
import { SERVICE_SHUTDOWN } from '../run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fingerprint, candidateProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { runChecks } from '../checks.mjs'
import { changedRecurringScenarios } from '../targeted-tier.mjs'
import { affectedModules, baseFiles, changedModules, moduleChecksums, modulesDrive, revisionFiles, widenAffected } from '../modules-tier.mjs'
import { gatingResult } from '../baseline-failures.mjs'
import { clearWait, dropReservation, moduleReleaseVersion, releaseModules, takeModules, waitForModuleRelease, writeWait, yieldsIn } from '../module-locks.mjs'
import { instanceName } from '../instance-drive.mjs'
import { writeJson } from '../persistence.mjs'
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
   * What the framework says of a revision before anything drives it: its hook subscribers, its direct dependents, and
   * the modules it needs locked. The same for every record that names a candidate: a new revision, the merge of an
   * approved one onto the moved source, one re-expressed or found at closure. `tree` is where the candidate lies when
   * it is not the run's worktree on its base: `{ path, baseCommit, baseline }`. `record.readAs` names the reading's
   * directories when the step alone would name an earlier one's.
   */
  async readRevision (record, fp, tree = {}) {
    await this.readRevisionHooks(record, fp, tree)
    await this.widenRevision(record, tree)
    this.markPendingModules(record)
  }

  /**
   * The pool's hook reading of a revision (module-hooks.mjs, execution-contract.md "The
   * modules tier"): the reader on the base (once per base), on this revision's rebuild, and,
   * when a hook changed, on each other member at its HEAD with the candidate's framework.
   * Every subscriber of a changed hook goes into affectedModules.viaHooks with its project
   * and hooks. A reading that fails is `unavailable` (viaHooks unknown, the modules check
   * unavailable); `undeclared` only when no member declares a reader.
   *
   * What the reader also says of dependencies and contents is kept in a file beside its
   * output (`hooks.file`), each content bound to the checksum of the bytes it was read from;
   * the base's too (`run.hooks.base.file`), for a proof that runs there.
   */
  async readRevisionHooks (record, fp, { path: root = this.run.workspace.path, baseCommit = this.run.workspace.baseCommit, baseline = this.baseline ?? new Map() } = {}) {
    const pool = this.run.modulePool
    if (!pool || !record.affectedModules) return
    if (!pool.hookReader) { record.hooks = { state: 'undeclared' }; record.affectedModules.viaHooks = []; return }
    const ws = this.run.workspace
    const as = record.readAs ?? record.byStep
    const runDir = store.runDir(this.issuePath, this.runId)
    const target = { kind: 'local', commands: [{ id: 'hook-reader', run: pool.hookReader.run, ...(pool.hookReader.timeoutSeconds ? { timeoutSeconds: pool.hookReader.timeoutSeconds } : {}) }] }
    // Every collection of the pool: a composed tree holds another member's own modules too.
    const collections = [...new Set([...record.modules.collections, ...pool.members.flatMap((m) => m.collections ?? [])])]
    const read = async (options, dirName) => {
      const result = await runChecks({ target, baseCommit, baseline, workspacePath: root, gitDir: ws.gitDir ?? null, runDir, clock: this.clock, signal: this.controller.signal, platform: this.platform, runId: this.runId, dirName, collections, ...options })
      if (result.result !== 'passed') throw new Error(`${dirName}: ${result.error ?? result.commands?.[0]?.stderr?.trim().slice(-300) ?? result.result}`)
      const reading = parseReading(await fs.readFile(path.join(runDir, result.dir, 'hook-reader.stdout'), 'utf8'))
      const { contents, dependencies, ...hooks } = reading
      const bound = Object.fromEntries((contents.list ?? []).filter((c) => result.moduleChecksums[c.module]).map((c) => [c.module, { checksum: result.moduleChecksums[c.module], identity: c.identity }]))
      hooks.file = path.join(result.dir, 'reading.json')
      await writeJson(path.join(runDir, hooks.file), { dependencies, contents: bound })
      return Object.assign(hooks, { says: { dependencies: dependencies.state, contents: contents.state, ...(dependencies.reason ?? contents.reason ? { reason: [dependencies.reason, contents.reason].filter(Boolean).join('; ') } : {}) } })
    }
    try {
      const own = this.run.issue?.project ?? null
      const known = this.run.hooks?.base
      if (known?.baseCommit !== baseCommit || known?.reader !== pool.hookReader.run || !known?.file) {
        const { file, says, ...reading } = await read({ base: true }, baseCommit === ws.baseCommit ? 'hooks-base' : `hooks-base-${baseCommit.slice(0, 12)}`)
        this.run.hooks = { base: { baseCommit, reader: pool.hookReader.run, reading, file } }
      }
      const reading = await read({ revision: fp.fingerprint, fingerprint: fp }, `hooks-${as}`)
      const changed = changedHooks(this.run.hooks.base.reading, reading)
      const readings = [{ project: own, inTree: true, reading }]
      if (changed.length) {
        // A changed hook's subscribers may live in any member: one that cannot be read leaves the analysis
        // incomplete, which is unavailable, never a reading without its subscribers. With no hook changed,
        // the run's own tree (where every change is) is the whole answer.
        const unreadable = pool.members.filter((m) => m.project !== own && (!m.path || (pool.unreadable ?? []).includes(m.project))).map((m) => m.project)
        if (unreadable.length) throw new Error(`hook ${changed.join(', ')} changed, and the checkout of pool member ${unreadable.join(', ')} could not be read, so its subscribers are unknown`)
        for (const member of pool.members.filter((m) => m.project !== own && m.path)) {
          const into = path.join(runDir, 'compose', `${as}-${member.project}`)
          try {
            const prepared = await composeTree({ project: member.project, memberPath: member.path, frameworkCollections: pool.frameworkCollections, from: root, into, revision: fp.fingerprint, baseline, signal: this.controller.signal })
            readings.push({ project: member.project, inTree: false, reading: await read({ revision: fp.fingerprint, prepared }, `hooks-${as}-${member.project}`) })
          } finally { await fs.rm(into, { recursive: true, force: true }).catch(() => {}) }
        }
      }
      record.hooks = { state: 'read', changed, file: reading.file, says: reading.says }
      record.affectedModules.viaHooks = subscribersOf(changed, readings, pool.owners ?? {})
    } catch (error) {
      record.hooks = { state: 'unavailable', error: error.name === 'AbortError' ? 'cancelled' : error.message }
      record.affectedModules.viaHooks = null
    }
  }

  /**
   * The modules under check beyond the affected ones, once the reader has run: the direct dependents it names, or,
   * without them, the rest of the tree (modules-tier.mjs widenAffected). Only where the framework stores results.
   */
  async widenRevision (record, { path: root = this.run.workspace.path } = {}) {
    const configured = this.run.checkRefresh?.target ?? this.snapshot.checks?.target
    const stored = record.affectedModules ? await this.storedFor(configured, { root, reading: record.hooks?.file }) : null
    if (!stored?.supported) return
    const reason = record.hooks?.state === 'unavailable' ? `the reader failed: ${record.hooks.error}` : 'no reader is declared'
    widenAffected(record.affectedModules, { dependencies: stored.dependencies ?? { reason }, checksums: record.modules.checksums })
    // The check is unavailable on a failed reading whatever else is driven, so nothing more is.
    if (record.hooks?.state === 'unavailable') record.affectedModules.extra = null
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
   *
   * A reconcile (finalize.mjs) asks for a record that is not a revision yet and, holding a write ticket, never waits
   * (`wait: false`): what another run holds is then owed, the answer is false, and the caller waits without the ticket.
   */
  holdRevisionModules () {
    // One wait at a time: the drive loop and a check launched beside it share it.
    this.holdingModules ??= this.takePendingModules().finally(() => { this.holdingModules = null })
    return this.holdingModules
  }

  async takePendingModules ({ record = this.run.revisions?.at(-1), wait = true } = {}) {
    const locks = this.run.moduleLocks
    // Read again at every poll: a yield moves what the run held into the revision's pending set.
    const ofRevision = () => record?.moduleLocks?.pending ?? []
    const wanted = () => [...new Set([...(locks.owed ?? []), ...ofRevision()])].sort()
    if (!locks || !wanted().length) return true
    const common = { pool: locks.pool, runId: this.runId, project: locks.project, issueId: locks.issueId, issuePath: this.issuePath, startedAt: this.run.startedAt, continuation: locks.continuation ?? null, clock: this.clock, platform: this.platform }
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
      const version = moduleReleaseVersion()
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
      if (!wait) { locks.owed = pending; return false }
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
      await waitForModuleRelease(locks.pool, got.conflicts, version, this.moduleLockPollMs ?? 5000, this.controller.signal)
    }
  }

  /**
   * A modules check's hook and subscriber parts (module-hooks.mjs), folded into the drive's
   * result so it gates and counts for closure as one: an unavailable hook reading makes the
   * check unavailable; each other project with subscribers gets a drive of its own modules
   * tier on its HEAD with the candidate's framework, and a drive that does not pass fails
   * (or leaves unavailable) the whole check. `result.subscribers` keeps each drive.
   */
  async subscriberChecks (result, { revision, common, record }) {
    const pool = this.run.modulePool
    if (!record || !pool) return
    const as = record.readAs ?? record.byStep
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
      const into = path.join(common.runDir, 'compose', `drive-${as}-${project}`)
      let drive
      try {
        const prepared = await composeTree({ project, memberPath: member.path, frameworkCollections: pool.frameworkCollections, from: common.workspacePath, into, revision, baseline: common.baseline, signal: this.controller.signal })
        // Another project's tree: an instance of its own, beside the run's (instance-drive.mjs), and its own live records.
        const stored = await this.storedFor(configured, { kind: 'subscriber', root: prepared.tree, projectPath: member.path, reading: `checks/hooks-${as}-${project}/reading.json` })
        const { target } = modulesDrive(configured, { affected: { modules, core: null }, files: [], instanceName: instanceName(this.runId, project), stored: stored.supported ? { ...stored, modules } : null })
        const answered = await this.driveWithAnswer(target, (t) => runChecks({ ...common, target: t, revision, prepared }), { revision })
        drive = answered.result
        this.noteStageInstance(drive)
        const { failures, unreadable } = answered.read
        Object.assign(drive, { tier: 'modules', modules: { selftestFailures: failures, ...(unreadable.length ? { reportUnreadable: unreadable } : {}) } })
      } catch (error) {
        drive = { result: 'unavailable', error: error.message, dir: null }
      } finally { await fs.rm(into, { recursive: true, force: true }).catch(() => {}) }
      const gate = drive.tier ? gatingResult(drive, this.run) : drive.result
      result.subscribers.push({ project, modules, result: drive.result, gating: gate, dir: drive.dir ?? null, durationMs: drive.durationMs ?? null, prepared: drive.prepared ?? null, ...(drive.stored ? { stored: drive.stored } : {}), ...(drive.error ? { error: drive.error } : {}), ...(drive.modules?.selftestFailures?.length ? { selftestFailures: drive.modules.selftestFailures } : {}) })
      if (gate !== 'passed') worse(gate === 'failed' ? 'failed' : 'unavailable', `the subscriber drive of ${project} (${modules.join(', ')}) ${gate === 'failed' ? 'failed' : `did not complete: ${drive.error ?? gate}`}${drive.dir ? ` (${drive.dir})` : ''}`)
    }
  }

  /** Fingerprint the workspace and bind it to the step that produced it. */
  async recordRevision (number) {
    const existing = this.run.steps.find((s) => s.number === number)?.revision
    if (existing) return { fingerprint: existing }   // idempotent across a retry
    const fp = await fingerprint(this.run.workspace.path, {
      projection: candidateProjection(this.run.workspace),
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
    await this.readRevision(record, fp)

    // A new candidate invalidates every approval and check result taken against
    // an older one. They are never carried forward.
    this.run.approvals = this.run.approvals.filter((a) => a.revision === fp.fingerprint)
    this.run.checkResults = this.run.checkResults.filter((c) => c.revision === fp.fingerprint)
    await this.persist({ type: 'revision', number, fingerprint: fp.fingerprint })
    return fp
  }
}
