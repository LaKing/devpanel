// Engine part: when a revision's checks start and settle beside its reviews, and which drive a revision gets.
import { reproducedSelftests } from '../selftest-retry.mjs'
import { fingerprint, candidateProjection } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { tierTarget } from '../baseline-cache.mjs'
import { selectTargeted, targetedConfig, hasNamedChecks, browserVerdicts, namedCheckEvidence, namedFailuresOf, awaitsModulesDrive, unprovenOwed, unregisteredTests } from '../targeted-tier.mjs'
import { driveFilters, failedFilters, isModulesTarget, lintFiles, moduleChecksums, modulesDrive, moduleScope, revisionFiles, scopeDifference, widenAffected } from '../modules-tier.mjs'
import { failureIdentities, gatingResult, inconclusiveBase } from '../baseline-failures.mjs'
import { instanceName } from '../instance-drive.mjs'
import { levelOf, modulesApproved, checksConcurrent, deferredIn, tiered } from './check-schedule.mjs'
import { targetKeyOf } from './basics.mjs'
import { failurePattern } from '../repeated-checks.mjs'
import { attemptTiming } from '../check-timings.mjs'

export class EngineCheckTiming {
  /**
   * Run the configured checks against the newest revision, once. The result is
   * bound to that revision; a later revision needs its own. Absence of a
   * target is recorded by closure as `unavailable`, never as a pass.
   */
  async maybeRunChecks ({ force = false, target: overrideTarget = null, tier = null } = {}) {
    if (this.cleanupHold()) return
    if (['quarantined', 'abandoned'].includes(this.run.integrity?.status)) return
    // Checks rebuild the candidate from base plus patch; in place there is neither.
    if (this.run.workspace?.isolation === 'in-place') return
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    if (!current) return
    // Whoever asks for a check, it never runs on modules the run does not hold yet (module-locks.mjs).
    if (!await this.holdRevisionModules()) return
    const configured = overrideTarget ?? this.run.checkRefresh?.target ?? this.snapshot.checks?.target ?? null
    if (!configured) return
    // This revision's targeted decision, when the target declares the tier; a target
    // refreshed since then may not, and a tier with no names to fill has nothing to run.
    const selection = targetedConfig(configured) ? this.run.targetedSelections?.[current] ?? null : null
    if (tier === 'targeted' && isModulesTarget(configured) && !hasNamedChecks(selection)) return
    // A tiered target runs one tier per call: the full drive unless the smoke or the targeted tier is asked for.
    const level = levelOf(configured, tier, { selection, fromRun: true })
    if (!force && this.run.checkResults.some((c) => c.revision === current && (c.tier ?? null) === level)) return
    const step = [...this.run.steps].reverse().find((s) => s.revision === current)
    if (level === 'modules' && !configured.modules) return await this.recordUndeclaredModules({ configured, current, step })
    const fp = await fingerprint(this.run.workspace.path, { baseCommit: this.run.workspace.baseCommit, baseline: this.baseline ?? new Map(), clock: this.clock, projection: candidateProjection(this.run.workspace) })
    if (fp.fingerprint !== current) return   // the workspace moved on; nothing to check yet
    // The modules tier is expanded for this revision: lint files and affected modules come from its own entries.
    const recorded = this.run.revisions.findLast((r) => r.fingerprint === fp.fingerprint)
    // Refresh checks reads the hooks again: what the reader missed (a tool, a checkout) may be there now. The failed
    // reading keeps its directory.
    if (force && level === 'modules' && recorded?.hooks?.state === 'unavailable') {
      recorded.rereads = (recorded.rereads ?? 0) + 1
      recorded.readAs = `${recorded.byStep}-again-${recorded.rereads}`
      await this.readRevision(recorded, fp)
      if (!await this.holdRevisionModules()) return
    }
    const stored = isModulesTarget(configured) ? await this.storedFor(configured, { reading: recorded?.hooks?.file }) : null
    const drive = stored ? this.modulesDriveFor(configured, fp, level === 'targeted' ? selection : null, null, level === 'targeted' && stored.supported ? this.namedDrive(stored, 'targeted', selection.tests) : stored) : null
    const target = drive ? drive.target : tierTarget(configured, level, selection?.tests)
    // Whether the revision was already approved when its check began: run
    // metrics count the failures that came after agreement.
    const afterApproval = this.run.approvals.some((a) => a.revision === current)
    const tierOf = level ? { tier: level } : {}
    const namedTests = level === 'targeted' ? { tests: selection.tests, ...(selection.scenarios?.length ? { scenarios: selection.scenarios } : {}) } : {}
    // An instance kept for another revision has nothing left to continue.
    const stale = this.run.keptInstance && this.run.keptInstance.revision !== current
    if (stale) await this.discardKeptInstance('revision-changed')
    const instance = level ? await this.instanceDecision({ configured, level, target, force, overrideTarget, current, stale }) : {}
    await this.persist({ type: 'checks-started', revision: current, target: target.kind, ...tierOf, ...namedTests, step: step?.number ?? null })
    const result = await this.whileChecking(() => this.checkCandidate({ target, revision: current, fingerprint: fp, baseCommit: this.run.workspace.baseCommit, baseline: this.baseline ?? new Map(), workspacePath: this.run.workspace.path, history: this.run.checkHistory, keep: instance.keep ?? null, continueFrom: instance.continueFrom ?? null }))
    if (level === 'targeted') {
      // A filter that matched nothing passes: only a report naming every test proves the drive ran them.
      const evidence = await namedCheckEvidence({ runDir: store.runDir(this.issuePath, this.runId), target, check: result, selection })
      const { command, always } = targetedConfig(configured)
      const { dropped, undecided, alone } = await unregisteredTests({ runDir: store.runDir(this.issuePath, this.runId), target, check: result, tests: evidence.tests, command, history: this.run.checkHistory })
      result.targeted = { ...(command ? { command, always } : {}), ...evidence, sources: selection.sources,
        ...(selection.leftOut ? { leftOut: selection.leftOut } : {}), ...(dropped.length ? { dropped } : {}), ...(undecided.length ? { undecided } : {}) }
      if (dropped.length && result.modules) result.modules.selftestFailures = result.modules.selftestFailures.filter((f) => !dropped.some((d) => d.test === f.test))
      // A name that is no test says nothing of the candidate, neither a failure nor a pass: the wider drive decides.
      // Nor may the gate pass it, or an undecided one, as a failure the base shares: it did not run.
      const passes = gatingResult(result, this.run) === 'passed'
      if (dropped.length && (passes || (alone && ['passed', 'failed'].includes(result.result))) && !result.modules?.selftestFailures?.length) {
        result.result = 'unavailable'
        result.error = `the targeted drive does not prove its selection: ${dropped.map((d) => `${d.test} (${d.reason})`).join(', ')}. Later revisions leave ${dropped.length === 1 ? 'this name' : 'these names'} out; the wider drive is still required.`
      }
      const unproven = passes ? undecided.map((u) => `${u.test} (${u.reason})`) : []
      const missing = [...evidence.missing, ...(evidence.missingScenarios ?? []), ...unproven]
      if (missing.length && (result.result === 'passed' || (unproven.length && result.result === 'failed'))) {
        result.result = 'unavailable'
        result.error = `the targeted drive passed, but its reports do not show these named checks as run: ${missing.join(', ')}`
      }
      if (selection.sources[0]?.from === 'accumulated-browser-failures' && result.result === 'failed' && evidence.missingScenarios?.length) {
        const browser = configured.modules.browser.id
        const failed = result.commands.filter((c) => c.required !== false && !c.passed)
        if (failed.length && failed.every((c) => c.id === browser + '-1') && !browserVerdicts(result, browser).some(([v]) => v === 'FAIL')) {
          result.result = 'unavailable'
          result.error = `The browser runner did not report a verdict for the historical scenario(s): ${evidence.missingScenarios.join(', ')}. The full modules drive is still required.`
        }
      }
    } else if ((level === 'smoke' || level === 'modules') && selection?.declined) result.targetedDeclined = selection.declined
    if (level === 'modules' && gatingResult(result, this.run) === 'passed') {
      const unproven = await unprovenOwed({ runDir: store.runDir(this.issuePath, this.runId), target, check: result, history: this.run.checkHistory, revision: current })
      if (unproven.length) {
        result.result = 'unavailable'
        result.unproven = true
        result.error = `the targeted drive of this revision failed on tests left to this drive, and its report does not show them as run: ${unproven.join(', ')}`
      }
    }
    if (drive) this.describeModules(result, { configured, drive, record: recorded, stored, scoped: level === 'modules' })
    // Why this full drive ran from scratch; the attempts say so when a retry replaced the drive that knew.
    if (level === 'full' && !result.continuedFrom) {
      const replaced = result.attempts?.find((a) => a.continuedFrom)
      result.continuation ??= instance.refused ?? result.attempts?.find((a) => a.continuation)?.continuation ?? (replaced ? { continued: false, reason: 'retry', detail: `the drive that continued the smoke (${replaced.dir}) did not stand, and a retry always runs from scratch` } : undefined)
      if (!result.continuation) delete result.continuation
    }
    // A smoke's instance waits for the full drive only if the gate passed it.
    if (result.kept) {
      const kept = { ...result.kept, revision: current, smokeDir: result.dir, targetKey: targetKeyOf(target) }
      if (gatingResult(result, this.run) === 'passed') this.run.keptInstance = kept
      else await this.discardInstanceRecord(kept, 'smoke-gate')
    }
    // What later revisions' retry decisions read (selftest-retry.mjs). A failure a retry
    // cleared is instability, not a reproduction: only a standing one counts.
    const retryEvidence = { targetKey: targetKeyOf(target), reproduced: reproducedSelftests(result),
      failures: result.result === 'failed' ? (await failureIdentities({ runDir: store.runDir(this.issuePath, this.runId), check: result })).filter((f) => f.way) : [] }
    const pattern = gatingResult(result, this.run) === 'failed' ? await failurePattern({
      runDir: store.runDir(this.issuePath, this.runId), check: result, target, baseCommit: this.run.workspace.baseCommit
    }) : null
    if (pattern) result.failurePattern = pattern
    if (awaitsModulesDrive({ check: result, pattern, history: this.run.checkHistory })) result.awaitsModules = true
    this.run.checkResults.push({ ...result, ...tierOf, step: step?.number ?? null })
    const namedFailures = targetedConfig(configured) ? namedFailuresOf(result) : []
    const failedScenarios = configured.modules?.targeted?.browser
      ? [...new Set(browserVerdicts(result, configured.modules.browser.id).filter(([verdict]) => verdict === 'FAIL').map(([, name]) => name))]
      : []
    // checkResults holds only the current revision's evidence; the history is
    // what replay needs to know that an earlier round's revision failed.
    this.run.checkHistory ??= []
    const proof = result.modules?.proof
    const comparisons = ['candidate', 'base'].flatMap(key => [proof?.retry?.step === key ? proof.retry : null, proof?.[key]]).filter(Boolean)
    this.run.checkHistory.push({ revision: current, ...tierOf, result: result.result, gating: gatingResult(result, this.run), ...(inconclusiveBase(result, this.run) ? { inconclusive: true } : {}), at: this.clock.iso(), step: step?.number ?? null, afterApproval, dir: result.dir,
      // The check artifact's digest survives a delivery return, which clears checkResults (retained-work.mjs).
      ...(pattern ? { failurePattern: pattern } : {}), ...(result.awaitsModules ? { awaitsModules: true } : {}),
      ...(result.modules?.proof ? { moduleProof: result.modules.proof, inheritedFailures: result.modules.inheritedFailures ?? [] } : {}),
      ...(result.artifact ? { artifact: result.artifact } : {}),
      // Each check run's own interval (the retried attempts too), so check time
      // stays measurable after a later revision drops this from checkResults.
      runs: [...(result.attempts ?? []), result, ...comparisons].map(attemptTiming), retryEvidence,
      // Survives a new revision, so the next audit still reads what the gate passed over.
      ...(result.baselineComparison?.selftest?.unstable?.length ? { unstableIgnored: result.baselineComparison.selftest.unstable.map(({ command, test }) => ({ command, test })) } : {}),
      ...(result.continuedFrom ? { continuedFrom: result.continuedFrom.dir } : {}), ...(result.continuation ? { continuation: result.continuation.reason } : {}),
      ...(result.targeted ? { targeted: result.targeted } : {}), ...(result.targetedDeclined ? { targetedDeclined: result.targetedDeclined } : {}),
      ...(result.modules ? { modules: { tests: result.modules.tests.length, unlisted: result.modules.affected?.unlisted ?? [], failedFilters: failedFilters(result) } } : {}),
      // Survives a new revision, so the next one's targeted decision can read what failed.
      ...(namedFailures.length ? { namedFailures } : {}), ...(failedScenarios.length ? { failedScenarios } : {}) })
    await this.persist({ type: 'checks', revision: current, ...tierOf, ...namedTests, result: result.result, commands: result.commands?.length ?? 0, ...(result.targeted?.dropped ? { dropped: result.targeted.dropped } : {}),
      ...(result.continuedFrom ? { continuedFrom: result.continuedFrom.dir } : {}), ...(result.continuation ? { continuation: result.continuation.reason } : {}) })
    if (level === 'full' || level === 'modules') await this.recordTargetedMiss(result, current)
  }

  /**
   * What a modules drive tested, on its result. Of a whole one (`scoped`) also the list it used, beside the one the
   * start was shown (or read itself): a difference is said, never run silently.
   */
  describeModules (result, { configured, drive, record, stored, scoped = true }) {
    result.modules = { affected: drive.affected, ...drive.plan, ...result.modules }
    if (!scoped) return
    const scope = moduleScope({ target: configured, affected: drive.affected, hooks: record?.hooks ?? null, revision: result.revision, stored })
    const difference = scopeDifference(this.run.modules?.preview?.shown ?? this.run.modules?.preview?.atStart ?? null, scope)
    Object.assign(result.modules, { scope, ...(difference ? { sincePreview: { of: this.run.modules.preview.shown ? 'shown' : 'at-start', ...difference } } : {}) })
  }

  /**
   * One modules-tier drive of a fingerprinted candidate: its record's affected
   * modules (computed again for a candidate without a record) and its changed
   * .mjs/.vue files, in the tier's fixed order.
   */
  modulesDriveFor (configured, fp, selection = null, scope = null, stored = null, recorded = this.run.revisions.findLast((r) => r.fingerprint === fp.fingerprint)) {
    // Recorded under the collections being driven, or read again: a refresh may declare modules
    // for an undeclared run, or other collections, and the revision then gets the new reading.
    const sameMapping = JSON.stringify(recorded?.modules?.collections ?? null) === JSON.stringify(configured.modules.collections)
    let affected = sameMapping ? recorded?.affectedModules : null
    if (!affected) {
      const computed = this.revisionModules(fp, { declared: configured.modules })
      affected = computed.affectedModules
      // The hook reading is the revision's own (readRevisionHooks); a new collection mapping keeps it.
      if (recorded?.affectedModules && 'viaHooks' in recorded.affectedModules) affected.viaHooks = recorded.affectedModules.viaHooks
      if (recorded) Object.assign(recorded, computed)
    }
    if (stored?.supported && !affected.dependents) widenAffected(affected, { dependencies: stored.dependencies ?? { reason: recorded ? 'the reader gave no dependencies' : 'the reader did not run on this candidate' }, checksums: moduleChecksums(revisionFiles(fp.entries), configured.modules.collections) })
    const told = !stored?.supported ? null : stored.kind === 'modules' ? { ...stored, modules: driveFilters(configured.modules, affected).map((f) => f.module).filter(Boolean), extra: affected.extra ?? null } : stored
    // What failed in the run's previous modules drive runs first, so its answer comes early.
    const failedFirst = (this.run.checkHistory ?? []).filter((h) => h.tier === 'modules' && Array.isArray(h.modules?.failedFilters)).at(-1)?.modules.failedFilters ?? []
    return { ...modulesDrive(configured, { affected, files: lintFiles(fp.entries), failedFirst, instanceName: instanceName(this.runId, scope), selection, stored: told }), affected }
  }

  /**
   * Every check outcome this run recorded, for replay: current results plus
   * history, as the gates count them (a failure of baseline-known failures only
   * counts as passed). A revision whose check result was accepted, or is being
   * asked to be, reads as passed here too, so replay goes past the review loop
   * to the confirmation with no author round. The records stay what ran.
   */
  checkEvidence () {
    const acceptance = this.run.closure?.acceptedCheckRisk ?? this.run.checkAcceptanceRequest ?? null
    const accepted = acceptance?.revision ?? null
    // Modules timing approved: each round reads its own recording's drive (plan's ofRecording), so a current
    // record says which step, directory and time it is, and an acceptance covers the drive it names only.
    const byRecording = modulesApproved(this.snapshot)
    const scoped = byRecording && acceptance?.check?.dir ? acceptance.check.dir : null
    return [...(this.run.checkHistory ?? []).map((h) => ({ ...h, result: h.gating ?? h.result })),
      ...this.run.checkResults.map((c) => ({ revision: c.revision, ...(c.tier ? { tier: c.tier } : {}), result: gatingResult(c, this.run), ...(inconclusiveBase(c, this.run) ? { inconclusive: true } : {}),
        ...(c.failurePattern ? { failurePattern: c.failurePattern, dir: c.dir } : {}), ...(c.awaitsModules ? { awaitsModules: true } : {}),
        ...(byRecording ? { step: c.step ?? null, dir: c.dir, at: c.at } : {}),
        ...(c.baselineComparison?.selftest?.unstable?.length ? { dir: c.dir, unstableIgnored: c.baselineComparison.selftest.unstable.map(({ command, test }) => ({ command, test })) } : {}) }))]
      .map((c) => c.revision === accepted && (!scoped || c.dir === scoped) ? { ...c, result: 'passed', inconclusive: false, ...(c.result === 'passed' ? {} : { accepted: true }) } : c)
  }

  /** What replay reads besides the steps. A plan without the drives would ask for every answered one again. */
  planEvidence () {
    return { checkResults: this.checkEvidence(), diagnostics: this.run.diagnosticDrives ?? [] }
  }

  /** Checks beside reviews unless the strategy keeps them first (`checks.concurrent: false`). */
  concurrentChecks () {
    return checksConcurrent(this.snapshot)
  }

  /**
   * Start the current revision's checks in the background, once. Idempotent:
   * a result or a run already in flight for the revision starts nothing.
   */
  startChecks (tier = null) {
    if (this.checksInFlight) return this.checksInFlight
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    const level = levelOf(this.snapshot.checks?.target, tier)
    if (!current || this.run.checkResults.some((c) => c.revision === current && (c.tier ?? null) === level)) return null
    this.checksRevision = current
    this.checksTier = tier
    const running = this.whileChecking(() => this.maybeRunChecks({ tier })).finally(() => { this.checksInFlight = null; this.checksRevision = null; this.checksTier = null })
    running.catch(() => { /* surfaced by settleChecks */ })
    this.checksInFlight = running
    return running
  }

  /**
   * What runs as soon as a revision exists: the target (tier null), or only
   * its smoke tier when the full drive waits for approval; null when all of
   * it waits (`timing: approved` without tiers). A repair revision whose failing
   * tests are named runs the targeted tier instead of its smoke.
   */
  earlyChecks (phase) {
    if (!deferredIn(this.snapshot, phase)) return { tier: null }
    if (hasNamedChecks(this.targetedDecision())) return { tier: 'targeted' }
    if (!tiered(this.snapshot)) return null
    return { tier: 'smoke' }
  }

  /**
   * The current revision's targeted decision, made once and kept on the record:
   * reviews update what it reads, so a restart must not decide again. A revision
   * that already has a drive (an author answering with the same bytes) has had its checks.
   */
  targetedDecision () {
    const target = this.run.checkRefresh?.target ?? this.snapshot.checks?.target
    const current = this.run.revisions.at(-1)?.fingerprint ?? null
    if (!targetedConfig(target) || !current) return null
    const held = this.run.targetedSelections?.[current]
    if (held) return held
    if ([...(this.run.checkHistory ?? []), ...this.run.checkResults].some((c) => c.revision === current)) return null
    const selection = selectTargeted({ target, run: this.run, revision: current })
    if (selection) (this.run.targetedSelections ??= {})[current] = selection
    return selection
  }

  /** Wait for background checks; their failure is the run's, as when they ran inline. */
  async settleChecks () {
    if (this.checksInFlight) await this.checksInFlight
  }

  /** Repairs need the named result in the audit prompt. A first-revision regression probe can overlap it. */
  reviewNeedsTargetedResult () {
    return this.checksTier === 'targeted' && this.run.targetedSelections?.[this.checksRevision]?.sources?.[0]?.from !== 'accumulated-browser-failures'
  }
}
