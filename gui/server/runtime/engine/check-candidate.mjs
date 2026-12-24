// Engine part: one check of a candidate revision: the drive, its retry and a diagnostic drive.
import { earlierDrives, retryNewSelftestFailures, sameFailureEarlier } from '../selftest-retry.mjs'
import { openStability } from '../selftest-history.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fingerprint, candidateProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { runChecks, compareWithBaseline } from '../checks.mjs'
import { DiagnosticRefusal, freezePatch } from '../diagnostic-drive.mjs'
import { baselineCacheFor, tierTarget } from '../baseline-cache.mjs'
import { hasNamedChecks, namedCheckEvidence, usableScenario, usableTestName } from '../targeted-tier.mjs'
import { failedInTests, isModulesTarget, modulesSelftestFailures } from '../modules-tier.mjs'
import { compareFailures, compareSelftestReports, failureFingerprints, failureIdentities, unfinishedSuites } from '../baseline-failures.mjs'
import { SYNC_ID } from '../instance-drive.mjs'
import { syncFailedForGood } from '../dependency-sync.mjs'
import { targetKeyOf, attemptRecord } from './basics.mjs'

export class EngineCheckCandidate {
  /**
   * The check runner on one candidate (base commit + baseline + a worktree
   * holding it), with the failed-check retry and the base comparison. Shared
   * by the revision checks and a reconciled candidate's revalidation (which
   * passes no `history`: another base, so no earlier revision speaks for it, and
   * its own `record`, which is no revision of the run before it is accepted).
   */
  async checkCandidate ({ target, revision: current, fingerprint: fp, baseCommit, baseline, workspacePath, history = [], keep = null, continueFrom = null, record = this.run.revisions.findLast((r) => r.fingerprint === current) }) {
    const common = {
      target,
      baseCommit,
      baseline,
      workspacePath,
      gitDir: this.run.workspace.gitDir ?? null,
      runDir: store.runDir(this.issuePath, this.runId),
      clock: this.clock,
      signal: this.controller.signal,
      platform: this.platform,
      runId: this.runId,
      onDriveWait: (wait) => this.noteDriveWait(wait),
      // The full verification (cycle-gates.mjs): a drive on a host the cycle drives waits for it, holding nothing.
      driveGate: this.gateForDrives(),
      beforeCycleWait: (token) => this.releaseHeld('full-verification-wait', { hosts: this.cycleWaitHosts(token) }),
      onRemovalPending: (entry) => this.keepPendingRemoval(entry),
      writeGate: this.writeGate('check-reconstruction')
    }
    // The modules tier uses a narrow proof instead of the full baseline drive.
    if (isModulesTarget(target)) {
      // Which subscribers the revision affects is unknown, so no drive could make this check pass: none is started, and no
      // instance created. The first reading says so before any review of the revision; Refresh checks reads again.
      if (record?.hooks?.state === 'unavailable') {
        return { revision: current, result: 'unavailable', unproven: true, target: target.kind ?? null, tier: target.tier, at: this.clock.iso(), durationMs: 0, materialization: null, commands: [], dir: null, modules: { selftestFailures: [] },
          error: `the pool's hook reader could not read this revision, so the subscribers a hook change affects are unknown and nothing was driven: ${record.hooks.error}` }
      }
      const drive = async (driven) => {
        const first = await runChecks({ ...common, target: driven, revision: current, fingerprint: fp })
        // Tests that ran and failed are the answer for these bytes: no second drive (failedInTests).
        const inTests = failedInTests(driven, first) && !this.controller.signal.aborted
        const retrySkipped = inTests ? { reason: 'tests-failed', commands: first.commands.filter((c) => c.required !== false && !c.passed).map((c) => ({ command: c.id })) }
          // Nor after a dependency install the stage itself reported failed: a retry would restart its base instance again (dependency-sync.mjs).
          : syncFailedForGood(first) && !this.controller.signal.aborted ? { reason: 'dependency-sync-failed', commands: [{ command: SYNC_ID }] } : first.retrySkipped ?? null
        if (retrySkipped) await this.persist({ type: 'checks-retry-skipped', revision: current, ...retrySkipped })
        return retrySkipped ? { ...first, retrySkipped } : this.retryFailedCheck(first, { common: { ...common, target: driven }, revision: current, fingerprint: fp, target: driven, earlier: [], base: null })
      }
      // Failures and their retry first; only then whether the stored-results answer can stand (stored-drive.mjs).
      const { result, read } = await this.driveWithAnswer(target, drive, { revision: current })
      const browserOnly = target.tier === 'targeted' && !target.commands.some((c) => c.id === `${target.modules.test.id}-1`)
      const { failures, unreadable } = browserOnly ? { failures: [], unreadable: [] } : read
      // Tagged before any caller gates it (maybeRunChecks, reconcile): gatingResult reads the tier.
      Object.assign(result, { tier: target.tier, modules: { selftestFailures: failures, ...(unreadable.length ? { reportUnreadable: unreadable } : {}) } })
      for (const d of this.noteStageInstance(result)) await this.persist({ type: 'stage-instance-disturbed', revision: current, ...d })
      if (target.tier === 'modules') {
        await this.compareModuleFailures(result, { target, revision: current, common, record, fingerprint: fp })
        await this.subscriberChecks(result, { revision: current, common, record })
        await this.extraChecks(result, { target, revision: current, common, record, fingerprint: fp })
        if (!this.controller.signal.aborted && result.result !== 'unavailable' && !result.modules.reportUnreadable) {
          const saved = await this.writeStoredResults(current, result).catch(error => ({ error: error.message }))
          if (saved) result.modules.saved = saved
        }
      }
      return result
    }
    // The baseline: the same target (of a tier: the same tier) on the base
    // commit (the source revision), once per run and target, reused by later
    // revisions. compareBaseline runs it beside the first candidate check;
    // otherwise it is captured when a candidate check fails, since only then
    // can a failure be inherited.
    const targetKey = targetKeyOf(target)
    const stability = openStability({ issuePath: this.issuePath, runId: this.runId, target, targetKey, clock: this.clock, runDir: common.runDir })
    const withStability = (selftest) => ({ ...selftest, ...(stability.unavailable ? { stabilityUnavailable: stability.unavailable } : {}), ...(stability.historyError ? { historyError: stability.historyError } : {}) })
    const earlier = earlierDrives(history, { revision: current, targetKey })
    const sourceRevision = baseCommit
    this.run.baselineChecks ??= []
    const held = this.run.baselineChecks.filter((b) => b.targetKey === targetKey && b.baseCommit === sourceRevision && b.result !== 'unavailable' && !b.unfinished)
    // A reconciled candidate's base (B′) keeps its own directory beside the run's.
    // So does the base a delivery return moved the run onto: the first base's drive stays where its record says.
    const firstBase = this.run.deliveryReturns?.[0]?.from.baseCommit ?? this.run.workspace.baseCommit
    const dirName = `base-${targetKey.slice(0, 12)}${baseCommit === firstBase ? '' : `-${baseCommit.slice(0, 12)}`}`
    // Across runs: the same drive of the same base commit, staging snapshot
    // and environment, from issues/<project>/.baselines (baseline-cache.mjs).
    // The identity is read for every check, because a baseline this run
    // already holds is reused only under the same identity too: staging or
    // the environment may change between two revisions of one run.
    const cache = baselineCacheFor({ target, targetKey, baseCommit, issuePath: this.issuePath, runDir: common.runDir, runId: this.runId, clock: this.clock, signal: this.controller.signal })
    const resolveKnown = async () => {
      if (!cache) return held.at(-1) ?? null
      const identity = await cache.identity()
      return identity.key ? held.filter((b) => b.identityKey === identity.key).at(-1) ?? null : null
    }
    // Each identity's base drive keeps its own directory, so a later one never
    // overwrites the logs an earlier comparison read.
    // A name no earlier baseline record holds and nothing on disk occupies: a
    // drive after an unstable or unreadable identity, or a hit's adopted copy,
    // must not replace the evidence an earlier record names.
    const freshDir = async (name) => {
      const taken = new Set((this.run.baselineChecks ?? []).map((b) => b.dir))
      const free = async (n) => !taken.has(`checks/${n}`) && !(await fs.access(path.join(common.runDir, 'checks', n)).then(() => true, () => false))
      for (let n = 1; ; n++) if (await free(n === 1 ? name : `${name}-${n}`)) return n === 1 ? name : `${name}-${n}`
    }
    const runBase = async () => {
      const identity = cache ? await cache.identity() : null
      const name = await freshDir(identity?.key ? `${dirName}-${identity.key.slice(0, 12)}` : dirName)
      return (await cache?.lookup(name)) ?? runChecks({ ...common, revision: null, base: true, dirName: name })
    }
    const [first, early] = await Promise.all([
      // Only the first attempt keeps or continues an instance: every retry proves the commands again.
      runChecks({ ...common, revision: current, fingerprint: fp, keep, continueFrom }),
      (async () => {
        const found = await resolveKnown()
        if (found) return { known: found }
        return target.compareBaseline === true ? { base: await runBase() } : null
      })()
    ])
    const result = await this.retryFailedCheck(first, { common, revision: current, fingerprint: fp, target, earlier, base: early?.known ?? early?.base ?? null })
    const known = early?.known ?? null
    let base = known ?? early?.base ?? null
    // A selftest report listing failures needs the base too, even on a pass:
    // only the base says which of them are new.
    const needsBase = result.result === 'failed' ||
      (await compareSelftestReports({ runDir: common.runDir, target, base: null, candidate: result, sourceRevision }))?.verdict === 'not-made'
    if (!base && needsBase && !this.controller.signal.aborted) base = await runBase()
    // A base whose selftest run did not finish cannot tell new failures from
    // inherited ones, and kept or cached it would mislead every later check of
    // this commit. When it is what leaves this candidate's comparison
    // inconclusive, one fresh drive, past the cache, replaces it; a candidate
    // with nothing to judge does not pay ~15 minutes for it. Still unfinished,
    // it is compared (not-made, baseUnfinished: the loop stops as
    // checks-inconclusive, no author round) but never kept or cached.
    const unfinished = async (b) => b && b.result !== 'unavailable' ? (await unfinishedSuites({ runDir: common.runDir, target, check: b })).length > 0 : false
    const inconclusiveThrough = async (b) => b && b.result !== 'unavailable' && (await compareSelftestReports({ runDir: common.runDir, target, base: { ...b, sourceRevision }, candidate: result, sourceRevision }))?.baseUnfinished === true
    if (await inconclusiveThrough(base) && !this.controller.signal.aborted) {
      // A cached one was stored before unfinished bases were refused: drop it, or every later run hits it again.
      if (base.reused) await cache?.discard()
      // Recorded as evidence of the redrive, never offered for reuse (`held` skips it).
      if (base !== known) {
        this.run.baselineChecks.push({ ...base, targetKey, sourceRevision, capturedAt: base.at, unfinished: true })
        // What its finished suites reported stays on the record of outcomes.
        await stability.record({ check: { ...base, unfinished: true }, kind: 'base', baseCommit: sourceRevision })
      }
      base = await runChecks({ ...common, revision: null, base: true, dirName: await freshDir(dirName) })
    }
    const incomplete = await unfinished(base)
    // A base that could not be checked is not kept: the next check tries again.
    if (base && base !== known && base.result !== 'unavailable') {
      if (!base.reused) {
        Object.assign(base, { targetKey, sourceRevision, capturedAt: base.at, failures: await failureFingerprints({ runDir: common.runDir, check: base, target }) })
        if (incomplete) base.unfinished = true
        else if (cache && !this.controller.signal.aborted) await cache.store({ ...base })
      }
      // The identity it stands for, only when that is established: a hit, or a
      // drive whose identity read the same before and after. An unstable or
      // unreadable identity leaves it without one, so no later check reuses it.
      if (cache?.verified) base.identityKey = cache.verified
      if (cache?.status) base.cache = cache.status
      this.run.baselineChecks.push(base)
      await stability.record({ check: base, kind: 'base', baseCommit: sourceRevision })
    }
    if (base?.result === 'unavailable') result.baselineComparison = { baselineDir: base.dir, baselineResult: 'unavailable', error: base.error, commands: [], instruction: 'The base commit could not be checked, so there is no comparison: do not infer which failures are pre-existing from this check.' }
    else if (base) result.baselineComparison = await compareWithBaseline({ runDir: common.runDir, baseline: base, candidate: result })
    if (result.result === 'failed') {
      result.baselineComparison = { ...(result.baselineComparison ?? {}),
        failures: await compareFailures({ runDir: common.runDir, target, base, candidate: result, sourceRevision }) }
    }
    // What history says of this drive's failures, and the drive added to it (selftest-history.mjs).
    const judged = await stability.prepare({ check: result, revision: current, fp, workspacePath, baseCommit })
    const selftest = await compareSelftestReports({ runDir: common.runDir, target, base, candidate: result, sourceRevision, unstable: judged })
    for (const attempt of result.attempts ?? []) await stability.record({ check: attempt, kind: 'candidate', revision: current, baseCommit, fp, treeIdentity: result.treeIdentity })
    await stability.record({ check: result, kind: 'candidate', revision: current, baseCommit, fp, selftest })
    if (selftest) result.baselineComparison = { ...(result.baselineComparison ?? {}), selftest: withStability(selftest) }
    // A base from another run of the same key says so to every reader.
    if (base?.reused && result.baselineComparison) result.baselineComparison.reused = base.reused
    return retryNewSelftestFailures({ result, limit: Number.isInteger(target.retryFailed) ? target.retryFailed : 1, aborted: () => this.controller.signal.aborted,
      rerun: async () => {
        // The first drive's instance has no use now: this one starts from scratch and keeps nothing.
        if (result.kept) {
          const kept = { ...result.kept, revision: current }
          delete result.kept
          await this.discardInstanceRecord(kept, 'selftest-retry')
        }
        return runChecks({ ...common, revision: current, fingerprint: fp })
      }, record: attemptRecord, persist: (event) => this.persist(event), earlier,
      compare: async (retry) => {
        const comparison = base && base.result !== 'unavailable' ? await compareWithBaseline({ runDir: common.runDir, baseline: base, candidate: retry }) : { ...(result.baselineComparison ?? {}) }
        const again = await compareSelftestReports({ runDir: common.runDir, target, base, candidate: retry, sourceRevision, unstable: await stability.prepare({ check: retry, revision: current, fp, workspacePath, baseCommit }) })
        await stability.record({ check: retry, kind: 'candidate', revision: current, baseCommit, fp, selftest: again })
        return { ...comparison, ...(again ? { selftest: withStability(again) } : {}), ...(base?.reused ? { reused: base.reused } : {}) }
      } })
  }

  /**
   * A failed check runs again on the same revision before it counts
   * (`target.retryFailed`, default 1). The test drives' browser scenarios fail
   * on unchanged code often enough that one failure sent the author another
   * round, and a seat cannot rerun a check itself: the rerun had to be the
   * engine's. Only a valid pass replaces a failure (marked `flaky`, so
   * reviewers see the instability); a retry that could not run (`unavailable`)
   * proves nothing and leaves the failure standing. Every attempt keeps its
   * command records, so its logs stay readable (check-log.mjs). No rerun when an
   * earlier revision already failed the same way (sameFailureEarlier): `base` is
   * what is known of the base now, and no base is driven just to decide this.
   *
   * A first drive another run's dependency sync disturbed (`environmental`, checks.mjs) is
   * no failure; it is driven once more whatever `retryFailed` says, and that drive's
   * answer stands (a pass is `recoveredFrom: 'environmental'`, never `flaky`).
   */
  async retryFailedCheck (first, { common, revision, fingerprint: fp, target, earlier, base }) {
    const attempts = []
    if (first.environmental && !this.controller.signal.aborted) {
      await this.persist({ type: 'checks-retry', revision, attempt: 2, failedDir: first.dir, environmental: true })
      const retry = await runChecks({ ...common, revision, fingerprint: fp })
      return { ...retry, attempts: [attemptRecord(first)], ...(retry.result === 'passed' ? { recoveredFrom: 'environmental' } : {}) }
    }
    const limit = Number.isInteger(target.retryFailed) ? target.retryFailed : 1
    if (first.result === 'failed' && limit > 0 && earlier.length && !this.controller.signal.aborted) {
      const commands = sameFailureEarlier({ failures: await failureIdentities({ runDir: common.runDir, check: first }), earlier, base })
      if (commands) {
        const retrySkipped = { reason: 'failed-same-way', commands, baselineDir: base.dir ?? null }
        await this.persist({ type: 'checks-retry-skipped', revision, ...retrySkipped })
        return { ...first, retrySkipped }
      }
    }
    const record = attemptRecord
    let latest = first
    while (latest.result === 'failed' && attempts.length < limit && !this.controller.signal.aborted) {
      await this.persist({ type: 'checks-retry', revision, attempt: attempts.length + 2, failedDir: latest.dir })
      const retry = await runChecks({ ...common, revision, fingerprint: fp })
      if (retry.result === 'passed') return { ...retry, attempts: [...attempts, record(latest)], flaky: true }
      if (retry.result !== 'failed') { attempts.push(record(retry)); break }
      attempts.push(record(latest))
      latest = retry
    }
    return attempts.length ? { ...latest, attempts } : latest
  }

  /**
   * One diagnostic drive (diagnostic-drive.mjs): the target on the current
   * revision plus the author's patch, once, recorded apart from every check.
   * It calls the runner directly, past `checkCandidate`: no retry, no base drive,
   * no baseline cache, no selftest comparison or history. A refusal is a record
   * too, so the author's next turn is told and the request is not asked again.
   */
  async runDiagnosticDrive ({ phase, round, step, requestStep, request }) {
    const drives = (this.run.diagnosticDrives ??= [])
    const n = drives.length + 1
    const dirName = `diagnostic-${String(n).padStart(3, '0')}`
    const runDir = store.runDir(this.issuePath, this.runId)
    const ws = this.run.workspace
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    const configured = this.run.checkRefresh?.target ?? this.snapshot.checks?.target ?? null
    const modules = isModulesTarget(configured)
    const selection = configured?.modules?.targeted ? { tests: request.tests ?? [], scenarios: request.scenarios ?? [] } : null
    const tier = selection ? 'targeted' : modules ? 'modules' : request.tier ?? 'full'
    const record = { n, diagnostic: true, requestStep, requestedBy: step.role, phase: phase.id, round, stepId: step.id, ofRevision: current, reason: request.reason, patch: request.patch,
      ...(configured?.tiers || request.tier || modules ? { tier } : {}), status: 'running', result: null, at: this.clock.iso(), durationMs: null, dir: `checks/${dirName}` }
    const refuse = async (code, detail) => {
      Object.assign(record, { status: 'refused', refused: { code, detail }, error: detail, durationMs: 0 })
      drives.push(record)
      await this.persist({ type: 'diagnostic-drive', n, status: 'refused', code })
    }
    // Rebuilding needs a base and a patch, as for a check (maybeRunChecks).
    if (ws?.isolation === 'in-place') return refuse('in-place', 'an in-place run has no base and patch to rebuild a variant from; run the issue isolated to use a diagnostic drive')
    if (['quarantined', 'abandoned'].includes(this.run.integrity?.status)) return refuse('integrity', `the run's source integrity is ${this.run.integrity.status}`)
    if (!configured) return refuse('no-target', 'this project has no check target to drive')
    if (selection) {
      if (request.tier || !hasNamedChecks(selection)) return refuse('diagnostic-selection-required', 'Name the exact selftests in tests or browser scenarios in scenarios. A diagnostic on this target runs the named checks only.')
      if (selection.tests.length + selection.scenarios.length > 20 || selection.tests.some((name) => !usableTestName(name)) || selection.scenarios.some((name) => !usableScenario(name))) return refuse('invalid-diagnostic-selection', 'Name at most 20 usable selftests and module/scenario names in total.')
      if (selection.scenarios.length && !configured.modules.targeted.browser) return refuse('no-targeted-browser', 'This target has no named browser command.')
      record.targeted = selection
    } else if (request.tests || request.scenarios) return refuse('no-targeted-diagnostic', 'This target has no named diagnostic commands.')
    if (request.tier === 'smoke' && !configured.tiers) return refuse('no-smoke-tier', 'this check target has no smoke tier')
    if (tier === 'modules' && !configured.modules) return refuse('no-target', 'this project declares no testDrive.modules, so the modules tier has nothing to drive')
    const baseline = this.baseline ?? new Map()
    const fp = await fingerprint(ws.path, { baseCommit: ws.baseCommit, baseline, clock: this.clock, projection: candidateProjection(ws) })
    if (!current || fp.fingerprint !== current) return refuse('workspace-moved', 'the worktree is no longer the revision this request was made on')
    const patchFile = path.join(runDir, record.dir, 'variant.patch')
    const scratchDir = this.snapshot.tactic ? path.join(ws.scratchPath, step.role) : ws.scratchPath
    let frozen
    try { frozen = await freezePatch({ scratchDir, patch: request.patch, dest: patchFile }) } catch (error) {
      if (!(error instanceof DiagnosticRefusal)) throw error
      return refuse(error.code, error.message)
    }
    record.variant = frozen
    drives.push(record)
    await this.persist({ type: 'diagnostic-drive-started', n, ofRevision: current, ...(record.tier ? { tier } : {}) })
    await this.hook('beforeDiagnosticDrive')
    const stored = modules ? await this.storedFor(configured) : null
    const target = modules ? this.modulesDriveFor(configured, fp, selection, dirName, stored?.supported ? (selection ? this.namedDrive(stored, 'diagnostic', selection.tests) : { ...stored, kind: 'diagnostic', mode: 'plain' }) : null).target : tierTarget(configured, configured.tiers ? tier : null)
    let result
    try {
      result = await this.whileChecking(() => runChecks({ target, revision: current, fingerprint: fp, baseCommit: ws.baseCommit, baseline, workspacePath: ws.path, gitDir: ws.gitDir ?? null, runDir, clock: this.clock, signal: this.controller.signal, platform: this.platform, runId: this.runId, onDriveWait: (wait) => this.noteDriveWait(wait), driveGate: this.gateForDrives(), beforeCycleWait: (token) => this.releaseHeld('full-verification-wait', { hosts: this.cycleWaitHosts(token) }), onRemovalPending: (entry) => this.keepPendingRemoval(entry), writeGate: this.writeGate('check-reconstruction'), dirName, variant: { patchFile } }))
    } catch (error) {
      result = { result: 'unavailable', error: error.message, target: target.kind, commands: [] }
    }
    this.noteStageInstance(result)
    if (selection) {
      record.targeted = await namedCheckEvidence({ runDir, target, check: result, selection })
      const missing = [...record.targeted.missing, ...(record.targeted.missingScenarios ?? [])]
      if (missing.length && result.result === 'passed') {
        result.result = 'unavailable'
        result.error = `The diagnostic reports do not show these named checks as run: ${missing.join(', ')}`
      } else if (selection.tests.length && result.result === 'passed') {
        const { failures } = await modulesSelftestFailures({ runDir, target, check: result })
        if (failures.length) {
          result.result = 'failed'
          result.error = `The diagnostic selftest report names failing tests: ${failures.map((f) => f.test).join(', ')}`
        }
      }
    }
    const { revision: _none, variant, ...rest } = result
    Object.assign(record, rest, { status: result.refused ? 'refused' : 'finished', result: result.refused ? null : result.result, variant: { ...frozen, ...variant } })
    await this.persist({ type: 'diagnostic-drive', n, status: record.status, result: record.result, commands: record.commands?.length ?? 0 })
    await this.hook('afterDiagnosticDrive')
  }
}
