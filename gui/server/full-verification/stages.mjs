// Full verification part: one stage of a cycle: a drive on an instance of the cycle's own with the rerun of failed
// tests, a release stage, and an entry derived from instance entries.
import fs from 'node:fs/promises'
import path from 'node:path'
import { hostSettings } from '../config/host-settings.mjs'
import { TARGET_MISSING } from '../config/release-plan.mjs'
import { writeJson } from '../runtime/persistence.mjs'
import { stagedReleasePassed } from '../runtime/run-result.mjs'
import { cycleRecords, driveFiles, DRIVE_DIR, fullTierRanOf, fullVerificationDrive, instanceCycleTarget, notOnInstanceOf, readReports, suiteRanOf } from '../runtime/full-verification-drive.mjs'
import { flakyHistoryLines, judgeRerun, partitionReruns, rerunCommands, rerunPlan, rerunSettings, rerunVerdicts, runRerunGroups, RERUN_DIR } from '../runtime/full-verification-rerun.mjs'
import { fill, cycleInstanceName } from '../runtime/instance-drive.mjs'
import { parallelBrowserDrive } from '../runtime/parallel-browser.mjs'
import { parallelSelftestDrive } from '../runtime/parallel-selftest.mjs'
import { runChecks } from '../runtime/checks.mjs'
import { recordDrive } from '../runtime/selftest-history.mjs'
import { gitStoreDir } from '../runtime/git-store.mjs'
import { NOT_MATERIALIZED } from '../staging-coverage.mjs'
import { deliveryCounts } from '../verification-trigger.mjs'
import { SHOWN_PATHS, testedViews } from '../runtime/full-verification-snapshot.mjs'
import { stageOf, protectedHosts, hostRefusal, derivedVerdict, driveIdOf } from './scope.mjs'
import { report } from './report.mjs'
import { LIVE } from './constants.mjs'
import { openCycle } from '../runtime/stored-results/cycle.mjs'

export function stagesPart (fv) {
  /** An entry's snapshot as the record keeps it, with where it lives so a later comparison needs nothing from memory. */
  const snapshotOf = async ({ workspace, policy, projectDir }) => ({
    baseCommit: workspace.baseCommit ?? null, base: workspace.base ?? null,
    ...(workspace.baseCommit ? await Promise.resolve().then(() => fv.recordSnapshot({ workspace, policy, projectDir })).catch((error) => ({ recordError: error.message })) : {})
  })

  const pick = (coverage) => coverage && !coverage.error
    ? { basis: coverage.basis ?? null, covered: coverage.covered ?? [], indeterminate: coverage.indeterminate ?? [], notShipped: coverage.notShipped ?? [] }
    : coverage?.error ? { error: coverage.error, covered: [], indeterminate: [], notShipped: [] } : null

  /**
   * A stage on a host with dynamic instances: no run, no release. The cycle snapshots the project's
   * development checkout (gitWorktreeProvider, as a run's working-tree base, under the delivery locks),
   * reads which delivered runs that snapshot covers, drives the full suite on an instance of its own
   * (runChecks takes an instance slot of testDrive.maxInstances, waiting for one, and creates it from
   * the snapshot) and always destroys what the drive id holds and releases the snapshot, however it ended.
   * Everything the instance produced stays in the drive's directory under the cycle record.
   */
  async function runInstanceStage (record, entry, infra) {
    const suite = infra.testDrive.modules.instance.fullSuite
    const driveId = driveIdOf(record.id, entry.project)
    const home = path.join(fv.verificationDir, record.date, record.id, entry.project)
    const target = instanceCycleTarget(infra, cycleInstanceName(record.id, entry.project))
    Object.assign(entry, { state: 'starting', driveId, runDir: home, recordFile: 'drive.json', startedAt: fv.clock.iso(), instance: { name: target.stageInstance.name, root: target.stageInstance.root } })
    let workspace = null
    let projectDir = null
    // What the suite tests, for the stored results a failure or an interruption voids (stored-results/cycle.mjs).
    let content = null
    let driven = null
    try {
      await fs.mkdir(home, { recursive: true })
      const resolution = await fv.resolve('deployment', { root: fv.configRoot, runOptions: { environment: 'staging' }, projectId: entry.project })
      if (!resolution.ok) throw Object.assign(new Error(resolution.errors.map((e) => `${e.field}: ${e.message}`).join('; ')), { code: 'CONFIGURATION_INVALID' })
      const resolved = resolution.resolved
      projectDir = await fv.projectPathOf(entry.project)
      // Always the tree as it stands, uncommitted deliveries included, whatever base the project's runs take (`head`, a commit).
      const policy = { ...(resolved.workspace ?? {}), base: 'working-tree', requireCleanBase: false, selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, store: gitStoreDir(entry.project), nested: hostSettings().nestedRepositories }
      // A reading of the checkouts the snapshot reads, just before and just after it: was somebody editing them?
      const before = await fv.readMotion({ projectDir, policy }).catch((error) => ({ error: error.message }))
      // Interrupted while it resolved or read (late-cycle-work): nothing is provisioned after the bound.
      if (record.interruption || fv.signalOf(record)?.aborted) throw new fv.CycleInterrupted('interrupted before provisioning')
      // The candidate: the development checkout as it stands now, as a run's working-tree base takes it.
      workspace = await fv.provision({ projectPath: projectDir, runId: driveId, root: home, clock: fv.clock, policy, signal: fv.signalOf(record) })
      // Recorded before anything else can throw, so the cleanup below finds and releases it.
      entry.workspace = { path: workspace.path, repository: workspace.repository ?? null }
      if (record.interruption || fv.signalOf(record)?.aborted) throw new fv.CycleInterrupted('interrupted while provisioning')
      const after = await fv.readMotion({ projectDir, policy, extra: (workspace.symlinks?.owners ?? []).map((o) => o.owner?.path).filter(Boolean) }).catch((error) => ({ error: error.message }))
      fv.noteMotion(entry, before, after)
      await fv.noteSnapshotState(entry, after)
      Object.assign(entry, { workspace: { path: workspace.path, repository: workspace.repository ?? null }, snapshot: await snapshotOf({ workspace, policy, projectDir }), snapshotAt: fv.clock.iso(), state: 'running' })
      fv.snapshotInputsOf(record)?.set(entry.project, { projectDir, policy, root: home, runId: driveId })
      await fv.write(record)
      const records = await cycleRecords(fv.verificationDir)
      const counting = (await deliveryCounts({ stages: [{ host: entry.host, stage: entry.stage, projects: [entry.project] }], deliveriesOf: fv.deliveriesOf, records, threshold: 0 }).catch(() => [{ runs: null }]))[0].runs
      entry.coverage = pick(await Promise.resolve().then(() => fv.coverageOf({ project: entry.project, projectPath: projectDir, snapshotPath: workspace.path, snapshotAt: entry.snapshotAt, candidates: counting?.map((r) => r.runId) ?? null }))
        .catch((error) => ({ error: error.message })))
      content = await openCycle({ config: fv.activeInputs?.config, project: entry.project, projectPath: projectDir, modules: infra.testDrive.modules, workspace, home, driveId, clock: fv.clock, signal: fv.signalOf(record) })
        .catch((error) => { entry.storedResults = { error: error.message }; return null })
      await fv.write(record)
      // Interrupted while it read what the snapshot covers (late-cycle-work): no drive is begun after the bound. Nothing
      // is awaited between this check and the drive's start.
      if (record.interruption || fv.signalOf(record)?.aborted) throw new fv.CycleInterrupted('interrupted before the drive')
      const scope = { infra, cycleId: record.id, project: entry.project }
      const selftests = parallelSelftestDrive({ ...scope, drive: fv.drive ?? runChecks })
      const check = await fullVerificationDrive({ target, workspace, runDir: home, runId: driveId, project: entry.project, stage: entry.stage, verificationDir: fv.verificationDir, clock: fv.clock, mode: 'instance', drive: parallelBrowserDrive({ ...scope, drive: selftests }),
        signal: fv.signalOf(record), resolved: fv.pinOf(record, infra.staging?.ssh?.hostRef),
        onInstanceHeld: owner => {
          // Another instance stage (including a deferred framework) keeps slot zero.
          // A shared release on an alias requires the whole host.
          if (record.interruption || fv.signalOf(record)?.aborted || process.env.DEVPANEL_SERIAL_VERIFICATION === '1') return
          const host = fv.pinOf(record, entry.host)?.host
          if (!host || host !== owner.host || entry.instance.name !== owner.name) return
          if (record.projects.some(other => other !== entry && !other.verifiedThrough && other.mode !== 'instance' && other.host &&
            fv.pinOf(record, other.host)?.host === host)) return
          const sharing = suite.sharedSlotLimit ? { ...owner, sharedSlotLimit: suite.sharedSlotLimit } : owner
          if (fv.supervisor.gates?.allowInstances?.(record.id, host, sharing)) {
            entry.parallelChecksAt = fv.clock.iso()
          }
        },
        onDriveWait: async (w) => {
          if (w.phase === 'start') entry.waiting = { reason: w.reason, since: w.from }
          else { entry.waits = [...(entry.waits ?? []), { reason: entry.waiting?.reason ?? null, from: w.from, to: w.to }]; delete entry.waiting }
          await fv.write(record).catch(() => {})
        } })
      driven = check.result
      await writeJson(path.join(home, 'drive.json'), { driveId, cycleId: record.id, project: entry.project, fullVerification: { check } })
      const suiteRan = await suiteRanOf({ runDir: home, check: check.result, target, suiteId: suite.test.id })
      const notOnInstance = await notOnInstanceOf({ runDir: home, check: check.result, target })
      const incomplete = infra.testDrive.modules.browser && !suite.browser
        ? { reason: 'BROWSER_CHECKS_UNBOUND', message: 'the project declares browser checks (testDrive.modules.browser) but modules.instance.fullSuite.browser names no whole browser run on an instance, so they did not run' }
        : null
      const browserDrive = check.result?.browserDrive
      const parts = check.result?.partitions
      const released = check.result?.otherSelftests?.stageInstance?.destroyed
      if (released?.reason === 'selftests-passed') entry.selftestCleanup = released
      const reports = [...target.commands, ...(target.finallyCommands ?? [])].filter((c) => c.report).map((c) => c.id)
      Object.assign(entry, {
        state: 'settled', endedAt: fv.clock.iso(),
        instance: { ...entry.instance, ...(check.result?.stageInstance ?? {}) },
        check: { ...fv.checkRecord(check, await fv.parsedFailures(home, check)), notOnInstance },
        suiteRan,
        ...(parts ? { selftestPartitions: {
          mode: parts.mode, count: parts.count, threads: parts.threads,
          worker: parts.worker.name, others: parts.others.name, dir: parts.others.dir,
          workerMs: parts.worker.command.durationMs, othersMs: parts.others.command.durationMs,
          fallback: check.result.selftestFallback?.reason
        } } : {}),
        ...(check.result?.partitionFailure ? { partitionFailure: check.result.error } : {}),
        ...(browserDrive ? { browserDrive: {
          command: suite.browser.id, dir: browserDrive.dir, instance: browserDrive.stageInstance?.name,
          mode: browserDrive.afterServices ? 'after-services' : browserDrive.stageInstance?.name === entry.instance.name ? 'serial' : 'parallel',
          ...(check.result.browserFallback ? { fallback: check.result.browserFallback.reason } : {}),
          result: browserDrive.result, durationMs: browserDrive.durationMs, destroyed: browserDrive.stageInstance?.destroyed,
          ...(check.result.browserFailure ? { error: check.result.error } : {})
        } } : {}),
        browser: suite.browser ? 'declared' : incomplete ? 'unbound' : 'not-declared',
        evidence: { dir: path.join(home, check.result?.dir ?? DRIVE_DIR), files: Object.keys(await driveFiles(home, check.result)).sort(), selftestReports: reports, browser: suite.browser ? [suite.browser.id] : [], collectors: (target.finallyCommands ?? []).map((c) => c.id) },
        ...(incomplete ? { incomplete } : {}),
        verdict: incomplete ? 'incomplete' : check.gating === 'passed' ? 'green' : 'red'
      })
      // Before the finally below destroys the instance: each failed test alone on it (full-verification-rerun.mjs).
      if (entry.verdict !== 'green' && (record.interruption || fv.signalOf(record)?.aborted)) entry.rerun = { state: 'interrupted', reason: fv.RERUN_INTERRUPTED }
      else if (entry.verdict !== 'green') {
        await rerunFailed(record, { entry, infra, check, target, home, driveId, workspace })
        if (entry.rerun?.drives?.length) await writeJson(path.join(home, 'drive.json'), { driveId, cycleId: record.id, project: entry.project, fullVerification: { check, rerun: entry.rerun } })
      }
    } catch (error) {
      if (fv.cutByInterruption(error)) Object.assign(entry, { state: 'interrupted', verdict: null, interrupted: { at: fv.clock.iso(), reason: error.message } })
      else Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: error.code ?? null, status: error.status ?? null, message: error.message } })
    } finally {
      if (content) entry.storedResults = await content.settle({ check: driven, target, suiteId: suite.test.id, flaky: entry.flaky }).catch((error) => ({ error: error.message }))
      // Only a drive whose whole suite ran proves the deliveries its snapshot holds (verification-trigger.mjs).
      entry.coverageEstablished = Boolean(entry.suiteRan) && entry.verdict !== 'incomplete' && entry.state === 'settled'
      const destroyed = await Promise.resolve().then(() => fv.destroyInstances(driveId, { reason: 'cycle-ended', clock: fv.clock })).catch((error) => [{ name: entry.instance.name, passed: false, error: error.message }])
      const other = (destroyed ?? []).find(d => d?.name === cycleInstanceName(record.id, entry.project + '/selftest-others'))
      if (other) entry.selftestCleanup = other
      const browser = (destroyed ?? []).find(d => d?.name && d.name !== entry.instance.name && d !== other)
      if (browser) entry.browserCleanup = browser
      const mine = (destroyed ?? []).find((d) => d?.name === entry.instance.name)
      entry.instance = { ...entry.instance, destroyed: mine ? { passed: mine.passed, at: mine.at ?? fv.clock.iso(), ...(mine.error ? { error: mine.error } : {}) } : (entry.instance.destroyed ?? { passed: true, at: fv.clock.iso(), held: false }) }
      if (workspace) {
        entry.workspace ??= { path: workspace.path, repository: workspace.repository ?? null }
        await Promise.resolve().then(() => fv.releaseWorkspace({ ...workspace, projectPath: projectDir })).then(() => { entry.workspace.released = true }, (error) => { entry.workspace.retained = error.message })
      }
    }
    entry.endedAt ??= fv.clock.iso()
    entry.durationMs = Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt))
    await fv.write(record)
  }

  /**
   * A red or incomplete instance entry: rerun each failed test alone on the instance the suite used, before it is
   * destroyed, when rerunPlan allows it (full-verification-rerun.mjs); else record why not. One drive per command
   * (`checks/full-verification-rerun-<n>/`), with no load or restart: the instance is still this process's, so the
   * drive is not fresh and runs only the rerun and the collectors. Every test passed alone: the entry is green and
   * names its flaky tests, which leave their lines in the project's selftest history. Never throws: a rerun that
   * breaks leaves the entry as the suite left it.
   */
  async function rerunFailed (record, { entry, infra, check, target, home, driveId, workspace }) {
    const settings = rerunSettings(infra)
    try {
      const reports = check.result ? await readReports({ runDir: home, check: check.result, target }) : []
      const plan = rerunPlan({ settings, incomplete: Boolean(entry.incomplete), check, suiteRan: entry.suiteRan, suiteId: infra.testDrive.modules.instance.fullSuite.test.id,
        reports, baseFailed: check.baseFailed ?? null, previousFlaky: check.baseline?.flaky ?? [] })
      const bound = settings.maxTests ?? null
      if (plan.skip) { entry.rerun = { state: 'skipped', ...plan.skip, bound, ...(plan.reported !== undefined ? { reported: plan.reported } : {}) }; return }
      entry.rerun = { state: 'running', bound, reported: plan.reported, tests: [], drives: [] }
      await fv.write(record).catch(() => {})
      const tests = partitionReruns(plan.tests, check.result.partitions)
      const stopped = () => record.interruption || fv.signalOf(record)?.aborted
      const groups = rerunCommands(tests, settings)
      const reruns = await runRerunGroups(groups, stopped, async (group, i) => {
        const name = group.tests[0].instance
        const original = name && name !== target.stageInstance.name ? instanceCycleTarget(infra, name) : target
        const rerunTarget = { ...original, commands: [fill(group.command, original.stageInstance)] }
        const result = await (fv.drive ?? runChecks)({ target: rerunTarget, revision: null, base: true, dirName: `${RERUN_DIR}-${i + 1}`, baseCommit: workspace.baseCommit, workspacePath: workspace.path, gitDir: workspace.gitDir ?? null, runDir: home, clock: fv.clock, runId: driveId,
          signal: fv.signalOf(record), resolved: fv.pinOf(record, infra.staging?.ssh?.hostRef) })
        if (name && (result.baseCommit !== workspace.baseCommit || result.treeIdentity !== check.result.treeIdentity)) throw new Error('rerun snapshot differs from the partitioned suite')
        const judged = judgeRerun({ drive: result, command: rerunTarget.commands[0], tests: group.tests, reports: await readReports({ runDir: home, check: result, target: rerunTarget }), target: rerunTarget })
        return {
          drive: { dir: result.dir ?? null, ...(name ? { instance: name } : {}), command: group.command.id, result: result.result ?? null, at: result.at ?? fv.clock.iso(), tests: group.tests.map((t) => t.test) },
          tests: judged.map((t) => ({ ...t, first: 'failed', dir: result.dir ?? null }))
        }
      }, completed => {
        entry.rerun.drives = completed.map(r => r.drive)
        entry.rerun.tests = completed.flatMap(r => r.tests)
      })
      if (stopped() || reruns.length !== groups.length) {
        Object.assign(entry.rerun, { state: 'interrupted', reason: fv.RERUN_INTERRUPTED })
        return
      }
      if (!tests.length || entry.rerun.tests.length !== tests.length) throw new Error('incomplete rerun evidence')
      entry.rerun.tests = rerunVerdicts(entry.rerun.tests)
      const flaky = entry.rerun.tests.filter((t) => t.rerun === 'passed')
      Object.assign(entry.rerun, { state: 'ran', outcome: flaky.length === entry.rerun.tests.length ? 'all-passed' : 'some-not-passed' })
      if (flaky.length) {
        entry.flaky = flaky.map(({ command, test, module, dir, observations }) => ({
          command, test, ...(module ? { module } : {}), dir, ...(observations ? { dirs: observations.map(o => o.dir) } : {})
        }))
        try {
          const dir = path.join(fv.issues.ISSUES_DIR, entry.project, '.selftest-history')
          for (const line of flakyHistoryLines({ project: entry.project, driveId, flaky, suiteCheck: check.result, rerunAt: entry.rerun.drives.at(-1)?.at, baseCommit: workspace.baseCommit, at: fv.clock.iso() })) await recordDrive(dir, line, { now: fv.clock.now() })
        } catch (error) {
          entry.rerun.historyError = error.message
        }
      }
      if (entry.rerun.outcome === 'all-passed') entry.verdict = 'green'
    } catch (error) {
      entry.rerun = { ...(entry.rerun ?? {}), state: 'failed', error: error.message }
      delete entry.flaky
    }
  }

  async function runStage (record, entry, hosts = new Map()) {
    // What the freeze decided this stage is, before this function marks it a release.
    const frozen = { host: entry.host, stage: entry.stage, mode: entry.mode ?? 'release' }
    // Never a release to a host with dynamic instances, whoever asks.
    const refused = hostRefusal(entry, hosts)
    if (refused) {
      Object.assign(entry, { state: 'refused', verdict: 'red', refusal: refused, coverageEstablished: false })
      await fv.write(record)
      return
    }
    entry.state = 'starting'
    entry.mode = 'release'
    try {
      const home = await fv.issues.ensureRunHome(entry.project, record.date, report(entry))
      entry.issueId = home.id
      entry.runHome = home.path
      const runOptions = { environment: 'staging', fullVerification: true }
      const resolution = await fv.resolve('deployment', { root: fv.configRoot, runOptions, projectId: entry.project })
      if (!resolution.ok) throw Object.assign(new Error(resolution.errors.map((e) => `${e.field}: ${e.message}`).join('; ')), { code: 'CONFIGURATION_INVALID' })
      const blockers = resolution.resolved.liveExecution?.blockers ?? []
      if (blockers.length) throw Object.assign(new Error(blockers.map((b) => b.reason).join('; ')), { code: blockers.some((b) => b.reason === TARGET_MISSING) ? 'TARGET_MISSING' : 'NOT_LAUNCHABLE' })
      // The run takes its snapshot as it provisions: the readings go around that (before the start, and at the first
      // poll that shows its workspace), with the policy the run's provisioning uses (launch.mjs provisionRun).
      const resolved = resolution.resolved
      const policy = { ...(resolved.workspace ?? {}), selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, store: gitStoreDir(entry.project), nested: hostSettings().nestedRepositories }
      const projectDir = await Promise.resolve().then(() => fv.projectPathOf(entry.project)).catch(() => null)
      const before = projectDir ? await fv.readMotion({ projectDir, policy }).catch((error) => ({ error: error.message })) : { error: 'the project checkout could not be named' }
      let after = null
      // The last step before the start, after every awaited reading: the target and a fresh, complete protected-host read.
      await releaseGuard(entry, frozen, resolution.resolved, hosts)
      // Release scripts open their own SSH connections: the stage's host must still be the one pinned at the freeze.
      const pin = fv.pinOf(record, entry.host)
      if (pin) {
        const now = await Promise.resolve().then(() => fv.resolveHost(resolution.resolved.infrastructure?.staging?.ssh ?? { hostRef: entry.host })).catch((error) => ({ error: error.message }))
        if (now.host !== pin.host) throw Object.assign(new Error(`the staging host ${entry.host} resolves to ${now.host ?? `nothing (${now.error})`} now, not to ${pin.host} as when the cycle froze; not released`), { code: 'STAGE_HOST_MOVED' })
      }
      const started = await fv.supervisor.start({ project: entry.project, issueId: home.id, playbookId: 'deployment', expectConfigHash: resolution.resolved.configHash, runOptions, configRoot: fv.configRoot, cycle: record.id, signal: fv.signalOf(record) })
      Object.assign(entry, { runId: started.runId, runDir: path.join(home.path, 'runs', started.runId), state: 'running', startedAt: fv.clock.iso() })
      // Registered just after the bound (interrupt() stopped only the entries that already had a run): asked to stop now.
      if (record.interruption || fv.signalOf(record)?.aborted) {
        Promise.resolve(fv.supervisor.stop?.({ project: entry.project, issueId: home.id, runId: started.runId })).catch(() => {})
        throw new fv.CycleInterrupted('interrupted as the stage run registered; it was asked to stop')
      }
      await fv.write(record)
      let run = null
      let readFailures = 0
      for (;;) {
        if (fv.stopped) throw new Error('full verification stopped while waiting for stage run')
        if (record.interruption) throw new fv.CycleInterrupted('interrupted while waiting for the stage run')
        run = await fv.readRun(home.path, started.runId).catch(() => null)
        if (!run) {
          if (++readFailures >= 30 && !fv.supervisor.isActive(entry.project, home.id)) throw new Error(`stage run ${started.runId} record could not be read`)
        } else {
          readFailures = 0
        }
        if (run?.workspace && !after && projectDir && !before.error) after = await fv.readMotion({ projectDir, policy, extra: (run.workspace.symlinks?.owners ?? []).map((o) => o.owner?.path).filter(Boolean) }).catch((error) => ({ error: error.message }))
        if (run && !LIVE.includes(run.status) && !fv.supervisor.isActive(entry.project, home.id)) break
        await fv.wait(fv.pollMs)
      }
      fv.noteMotion(entry, before, after ?? { error: 'the run recorded no workspace, so there is no reading after its snapshot' }, { basis: 'around-run-provisioning' })
      await fv.noteSnapshotState(entry, after ?? { error: before.error ?? 'the run recorded no workspace, so there is no reading after its snapshot' })
      if (run.workspace?.baseCommit && projectDir) {
        entry.snapshot = await snapshotOf({ workspace: run.workspace, policy, projectDir })
        fv.snapshotInputsOf(record)?.set(entry.project, { projectDir, policy, root: path.join(fv.verificationDir, record.date, record.id, entry.project), runId: driveIdOf(record.id, entry.project) })
      }
      const check = run.fullVerification?.check ?? null
      // The failures each failed command's own output names (the parser the baseline comparison uses),
      // for a command no comparison judged; an unreadable output names none.
      const parsed = await fv.parsedFailures(entry.runDir, check)
      Object.assign(entry, {
        state: 'settled', status: run.status, outcome: run.outcome ?? null, blockedReason: run.blockedReason ?? null,
        release: run.release ? { status: run.release.status, environment: run.release.environment ?? null } : null,
        endedAt: run.endedAt ?? fv.clock.iso(),
        check: check ? fv.checkRecord(check, parsed) : null,
        verdict: stagedReleasePassed(run.release, run) && check?.gating === 'passed' ? 'green' : 'red',
        // What the release's snapshot carried (staging-coverage.mjs stagingRunCoverage, on the run's record).
        snapshotAt: run.startedAt ?? entry.startedAt,
        coverage: pick(run.release?.coverage)
      })
      // The released snapshot was tested only when its full drive ran every required command to an answer of its own
      // (no skip, timeout, signal or unavailable) and a selftest report parsed out of a report command's output.
      entry.suiteRan = check?.result ? await fullTierRanOf({ runDir: entry.runDir, check: check.result, selftest: check.selftest }) : null
      if (entry.verdict === 'red') entry.rerun = { state: 'skipped', reason: 'release-mode', message: 'a release-mode stage has no instance of the cycle\'s own to rerun a failed test on' }
      entry.coverageEstablished = Boolean(run.release?.status === 'completed' && entry.suiteRan)
    } catch (error) {
      if (fv.cutByInterruption(error)) Object.assign(entry, { state: 'interrupted', verdict: null, interrupted: { at: fv.clock.iso(), reason: error.message }, coverageEstablished: false })
      else Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: error.code ?? null, status: error.status ?? null, message: error.message }, coverageEstablished: false })
    }
    entry.durationMs = entry.startedAt ? Math.max(0, Date.parse(entry.endedAt ?? fv.clock.iso()) - Date.parse(entry.startedAt)) : null
    await fv.write(record)
  }

  /**
   * Before a release starts: the staging target the Deployment run is bound to (its resolved configuration, pinned by
   * expectConfigHash) must be the one the freeze decided (STAGE_DRIFTED otherwise), and a fresh, complete reading of
   * every project must show its host unprotected; a reading that cannot establish that declines it (STAGE_UNVERIFIABLE).
   * The hash binds the resolved configuration only, not where an installed release script sends what it releases.
   */
  async function releaseGuard (entry, frozen, resolved, hosts) {
    const actual = stageOf(entry.project, resolved.infrastructure ?? null)
    if (actual.verifiedThrough || actual.host !== frozen.host || actual.stage !== frozen.stage || (actual.mode ?? 'release') !== frozen.mode) {
      throw Object.assign(new Error(`the staging target changed since the freeze (${frozen.stage} on ${frozen.host} → ${actual.verifiedThrough ? `verified through its instances: ${actual.reason}` : `${actual.stage} on ${actual.host}`}); not released, the next cycle reads the new configuration`), { code: 'STAGE_DRIFTED' })
    }
    const unverifiable = (why) => Object.assign(new Error(`whether ${frozen.host} has dynamic stage instances cannot be established: ${why}; not released`), { code: 'STAGE_UNVERIFIABLE' })
    let fresh
    try { fresh = await fv.cycleInputs() } catch (error) { throw unverifiable(`the configuration could not be read (${error.message})`) }
    if (fresh.unreadable?.length) throw unverifiable(`could not read ${fresh.unreadable.map((u) => `${u.path ?? '?'} (${u.code ?? 'error'})`).join(', ')}`)
    const broken = [...fresh.infras].filter(([, infra]) => infra?.error)
    if (broken.length) throw unverifiable(`the configuration of ${broken.map(([id]) => id).join(', ')} is invalid`)
    const now = new Map(hosts)
    for (const [host, projects] of protectedHosts(fresh.infras)) now.set(host, [...new Set([...(now.get(host) ?? []), ...projects])])
    const refusal = hostRefusal(entry, now)
    if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code })
  }

  /**
   * A framework entry derived from the instance entries whose snapshots materialized its checkout (`sources`): no
   * resolve, snapshot, instance, drive or run home of its own. Its verdict is derivedVerdict's; its deliveries are read
   * through the instances' copies of its checkout (viewReader), a path no copy held leaving a delivery indeterminate
   * (`not-materialized`). It has no snapshot, so its recheck reads no-snapshot and its commits are compared with the
   * instances' copies; otherwise it takes part in judging, the checkpoint chain and the red issues as a driven entry does.
   */
  async function deriveEntry (record, entry, sources, checkouts) {
    Object.assign(entry, { mode: 'derived', state: 'deriving', startedAt: fv.clock.iso() })
    delete entry.derivation
    await fv.write(record).catch(() => {})
    const { verdict, red } = derivedVerdict(sources)
    try {
      const snapshotAt = sources.map((s) => s.snapshotAt).filter(Boolean).sort()[0] ?? null
      const views = [...new Set(checkouts)].flatMap((checkout) => testedViews(checkout, entry.project, sources))
      const counting = (await deliveryCounts({ stages: [{ host: entry.host, stage: entry.stage, projects: [entry.project] }], deliveriesOf: fv.deliveriesOf, records: await cycleRecords(fv.verificationDir), threshold: 0 }).catch(() => [{ runs: null }]))[0].runs
      const coverage = pick(await Promise.resolve().then(() => fv.coverageOf({ project: entry.project, projectPath: checkouts[0] ?? null, snapshotAt, candidates: counting?.map((r) => r.runId) ?? null, views }))
        .catch((error) => ({ error: error.message })))
      const unmaterialized = [...new Set((coverage?.indeterminate ?? []).filter((c) => c.reason === NOT_MATERIALIZED).flatMap((c) => c.paths ?? []))]
      Object.assign(entry, {
        state: 'settled',
        derived: {
          rule: 'green only when every instance entry it is derived from is green, settled, ran its whole suite and established coverage',
          from: sources.map((s) => ({ project: s.project, stage: s.stage ?? null, host: s.host ?? null, mode: s.mode ?? null, verdict: s.verdict ?? null, state: s.state ?? null, suiteRan: Boolean(s.suiteRan), coverageEstablished: s.coverageEstablished === true,
            driveId: s.driveId ?? null, runId: s.runId ?? null, evidence: s.evidence?.dir ?? s.runDir ?? null, links: (s.snapshot?.links ?? []).filter((l) => views.some((v) => v.at === l.path)).map((l) => ({ path: l.path, prefix: l.prefix })) })),
          red,
          unmaterialized: { paths: unmaterialized.slice(0, SHOWN_PATHS), total: unmaterialized.length }
        },
        verdict,
        snapshotAt,
        coverage,
        suiteRan: sources.every((s) => Boolean(s.suiteRan)),
        coverageEstablished: sources.every((s) => s.coverageEstablished === true) && Boolean(coverage) && !coverage.error
      })
    } catch (error) {
      Object.assign(entry, { state: 'refused', verdict: 'red', refusal: { code: 'DERIVATION_FAILED', message: error.message }, coverageEstablished: false })
    }
    entry.endedAt = fv.clock.iso()
    entry.durationMs = Math.max(0, Date.parse(entry.endedAt) - Date.parse(entry.startedAt))
    await fv.write(record)
  }

  return { runInstanceStage, runStage, deriveEntry }
}
