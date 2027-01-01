/*
 * The full verification (docs/tactical-playbooks.md "Full verification cycles",
 * execution-contract.md "Full verification freeze").
 *
 * A cycle starts only as a Full verification playbook run (full-verification-run.mjs): startCycle refuses
 * without the run it belongs to. The entrances that start that run are POST /api/verification/start (the
 * dashboard's button), an issue's start dialog and, only where the host settings ask for it, the delivery check
 * below once `fullVerification.afterDeliveries` deliveries happened on one stage (verification-trigger.mjs; default
 * 0: the engine never starts a cycle on its own). The top-level supervisor starts none. Instead of a start,
 * `fullVerification.remindAfterDays` after the last cycle the panel says that one is due (reminder.mjs, read by
 * attention.mjs). The host settings' `fullVerification.at` starts nothing any more; its `timeZone` still dates the
 * record. A cycle:
 *   1. decides its scope from one reading of the configuration (readCycleConfig, cycleScope:
 *      the projects with infrastructure.staging and their whole module pools; a listing or
 *      configuration it cannot read refuses the cycle, FULL_VERIFICATION_SCOPE_UNREADABLE,
 *      before anything is frozen) and closes admission for the writing runs of those projects
 *      (supervisor.freeze): none starts, continues or delivers, and every live one pauses at
 *      its next step boundary as `full-verification`; read-only runs (no delivery, no release,
 *      not in place) go on, and a run of a project outside the scope is never touched;
 *   2. waits until no writing run or delivery of the scope is left in this process (supervisor.busy);
 *   3. verifies every configured stage, one at a time per staging host and hosts side by
 *      side, against the previous green cycle of the same mode
 *      (runtime/full-verification-drive.mjs):
 *      - on a stage host with dynamic instances (a project there declares
 *        `testDrive.modules.instance`) it starts no run: it snapshots the development
 *        checkout, drives `modules.instance.fullSuite` on an instance of its own (counted
 *        against testDrive.maxInstances, waited for), keeps what the instance produced
 *        under issues/.verification/<date>/<cycle id>/<project>/ and destroys it however
 *        the drive ends. When the suite failed on named tests alone, each failed test runs
 *        again alone on that instance before it is destroyed (runtime/full-verification-rerun.mjs):
 *        one that passes alone is flaky (recorded, in the selftest history, the event and an
 *        issue) and does not make the entry red. Nothing is ever released to, loaded into or restarted on the base
 *        instance of such a host: a project there without an instance is refused
 *        (HOST_HAS_INSTANCES), one without a full suite too (FULL_SUITE_UNDECLARED);
 *      - elsewhere it starts one Deployment run (environment staging, `fullVerification`)
 *        in the project's run home issues/<project>/.verification-<date>/, which releases
 *        the development checkout as it stands and drives the full check tier on it;
 *      a project with no infrastructure, or whose staging declares
 *      `fullVerification: instances`, is recorded as verified through its instances.
 *      A framework (a project others name with `framework:`) one of whose pool instances is
 *      driven in the cycle waits for them; when an instance entry's snapshot materialized
 *      its checkout it gets no drive of its own and its entry is derived from those entries
 *      (deriveEntry: `mode: 'derived'`, green only when every one is green, settled, ran its
 *      whole suite and established coverage; its deliveries read through their copies of it),
 *      otherwise it is driven as any other;
 *      Each entry records the delivered runs its snapshot covered;
 *      Each entry records whether its checkouts were moving around the snapshot
 *      (snapshotMotion, snapshotDuringEdits; information, no verdict reads it);
 *   4. waits until those runs settle and handles the outcome while admission is still
 *      closed: every stage green, each green entry's checkouts are snapshotted again and
 *      compared with what it tested; a pool any of whose checkouts moved runs no
 *      checkpoint (outcome.bump.withheld, outcome.committed false). Otherwise each
 *      framework's `checkpoint` runs with --minor and then each instance's `checkpoint`
 *      (runtime/module-pool.mjs poolMembers order), stopping at the first that fails, and
 *      every attempt's commit is compared with the tested bytes (step.afterCommit,
 *      outcome.bump.untestedCommitted; reported, never reverted); any stage red, no action
 *      runs and one issue opens per red project with its failing tests and their excerpts;
 *      Before the outcome it records what changed since the last verification (cycleChanges, `record.changes`): per
 *      checkout it snapshotted, the commits since the previous cycle's snapshot, each attributed to a cycle checkpoint,
 *      delivered runs (by content) or by hand, the deliveries the last verification did not test and the uncommitted
 *      paths. Information only, bounded by `changesMs` on its own: it never interrupts the cycle or delays the outcome
 *      further, and nothing it records decides anything. A red issue quotes it after its failing tests;
 *   5. opens admission and resumes the runs it paused;
 *   6. writes issues/.verification/<date>/cycle.json at every step, and tells the
 *      top-level supervisor (`onEnded`) the outcome and where the evidence is. The cycle
 *      resolves no issue.
 *
 * Kept in parts under full-verification/: createFullVerification holds the cycle's state and its public
 * operations, and each part reads the shared state as `fv.name`.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { systemClock } from './runtime/clock.mjs'
import { hostSettings } from './config/host-settings.mjs'
import { loadConfig, resolvePlaybook } from './config/load.mjs'
import { projectInfrastructure } from './infrastructure.mjs'
import { startProjectAction } from './project-actions.mjs'
import { projectDiscovery, projectPath, projectsRoot, resolveProjectPath } from './project-path.mjs'
import { cycleRecords } from './runtime/full-verification-drive.mjs'
import { destroyRunInstances } from './runtime/stage-instances.mjs'
import { gitWorktreeProvider } from './runtime/launch.mjs'
import { gitStoreDir } from './runtime/git-store.mjs'
import { resolveDriveHost } from './runtime/drive-slots.mjs'
import { snapshotRepositories } from './runtime/source-lock.mjs'
import { cycleSnapshotCoverage, deliveriesOf as projectDeliveries } from './staging-coverage.mjs'
import { committedBeyond, MOTION_WINDOW_MS, readCheckouts, readGit, snapshotCheckouts, snapshotDiff, snapshotRecord, viewReader } from './runtime/full-verification-snapshot.mjs'
import { cycleScope, readCycleConfig } from './full-verification/scope.mjs'
import { CHANGES_MS, changeList } from './full-verification/changes.mjs'
import { SETTLED_CYCLE } from './full-verification/constants.mjs'
import { controlPart } from './full-verification/control.mjs'
import { recordPart } from './full-verification/record.mjs'
import { triggerPart } from './full-verification/trigger.mjs'
import { cyclePart } from './full-verification/cycle.mjs'
import { stagesPart } from './full-verification/stages.mjs'
import { outcomePart } from './full-verification/outcome.mjs'
import { resumePart } from './full-verification/resume.mjs'
import { reminderPart } from './full-verification/reminder.mjs'
export { scheduleStages } from './full-verification/schedule.mjs'
export { HOUR } from './full-verification/constants.mjs'
export { localDate, stageOf, cycleScope, readCycleConfig, scopeUnreadable, protectedHosts, derivedVerdict, driveIdOf } from './full-verification/scope.mjs'
export { SHOWN_FAILURES, failingTestsOf, excerptOf, failureAttachments, redIssueReport } from './full-verification/report.mjs'
export { CHANGES_MS, CHANGE_LIMITS, cycleChanges, changeList, changesSection } from './full-verification/changes.mjs'

/**
 * The scheduler and the cycle. `supervisor` is the run supervisor (freeze, thaw,
 * busy, start, resume, isActive); `issues` the issue store (listProjects,
 * listIssues, ensureRunHome); everything time-based runs on `clock`.
 */
export function createFullVerification ({
  supervisor,
  issues,
  clock = systemClock,
  settings = () => hostSettings().fullVerification,
  configRoot = process.env.DEVPANEL_CONFIG_ROOT,
  verificationDir = path.join(issues.ISSUES_DIR, '.verification'),
  resolve = (playbookId, options) => resolvePlaybook(playbookId, options),
  infrastructureOf: injectedInfrastructureOf = null,
  readRun = (issuePath, runId) => fs.readFile(path.join(issuePath, 'runs', runId, 'run.json'), 'utf8').then(JSON.parse),
  emit = null,
  /** Told the project whose issues a cycle opened or added a note to. */
  issuesChanged = null,
  /** The projects' configuration (`framework:` declarations). */
  projectsConfig: injectedProjectsConfig = null,
  /*
   * What a cycle decides from, read once (readCycleConfig): the project list, each project's infrastructure and
   * the projects' configuration from one load, and what could not be read. A caller that injects
   * infrastructureOf/projectsConfig (the tests' fakes) gets inputs built from those, with nothing unreadable.
   */
  cycleInputs: injectedCycleInputs = null,
  // The projects root the issue store and supervisor read (issues.js PROJECTS_DIR, fixed at load), never a later reading.
  projectsDir = issues.PROJECTS_DIR,
  discovery = undefined,
  env = process.env,
  /** Run a project action to its end; resolves with its operation record (project-actions.mjs). */
  runAction = async ({ project, actionId, args, signal = null }) => (await startProjectAction({ project, actionId, args, root: configRoot, actor: 'full-verification', emit: emitAction ?? (() => {}), signal })).done,
  emitAction = null,
  /** A project's version: its root `version` file's first line, else package.json's version, else null. */
  versionOf = async (project) => {
    const dir = projectPath(project, projectsRoot())
    const file = await fs.readFile(path.join(dir, 'version'), 'utf8').catch(() => null)
    if (file?.trim()) return file.trim().split('\n')[0].trim()
    return fs.readFile(path.join(dir, 'package.json'), 'utf8').then((t) => JSON.parse(t).version ?? null, () => null)
  },
  maxAttachmentBytes = issues.MAX_FILE_BYTES ?? 25 * 1024 * 1024,
  pollMs = 5000,
  log = console,
  // A cycle on a stage instance (runInstanceStage): the snapshot of a project's checkout and its release,
  // the drive (runtime/checks.mjs runChecks underneath), the destroy of the drive's instances, the coverage
  // of its snapshot, and the project's checkout.
  provision = (args) => gitWorktreeProvider.create(args),
  releaseWorkspace = (workspace) => gitWorktreeProvider.release(workspace),
  drive = undefined,
  destroyInstances = (driveId, options) => destroyRunInstances(driveId, options),
  coverageOf = ({ views, ...args }) => cycleSnapshotCoverage({ ...args, ...(views ? viewReader(views) : {}), listIssues: (p, o) => issues.listIssues(p, o), listHomes: (p) => issues.listRunHomes?.(p) ?? [] }),
  projectPathOf = (project) => resolveProjectPath(project),
  // The delivery trigger (verification-trigger.mjs): how many deliveries a stage takes, and a project's deliveries.
  afterDeliveries = () => hostSettings().verificationTrigger.afterDeliveries,
  /** Days after the last cycle began when the panel says the next is due (reminder.mjs); 0: never. */
  remindAfterDays = () => hostSettings().verificationTrigger.remindAfterDays,
  deliveriesOf = async (project) => projectDeliveries({ project, projectPath: await projectPathOf(project).catch(() => null), listIssues: (p, o) => issues.listIssues(p, o), listHomes: (p) => issues.listRunHomes?.(p) ?? [] }),
  deliveryPollMs = 15 * 60 * 1000,
  /** Told when a cycle ended (the top-level supervisor's verification-ended event); never throws into the cycle. */
  onEnded = null,
  // What the cycle knows of the bytes it tested (runtime/full-verification-snapshot.mjs): a reading of the checkouts a
  // snapshot of `projectDir` reads (plus `extra`), the window before a snapshot in which a change means it was moving,
  // where a snapshot lives, a checkout's HEAD, and a commit compared with the tested views of its checkout.
  readMotion = async ({ projectDir, policy = {}, extra = [] }) => readCheckouts([projectDir, ...await snapshotCheckouts(projectDir, policy), ...extra]),
  motionWindowMs = MOTION_WINDOW_MS,
  recordSnapshot = (args) => snapshotRecord(args),
  compareSnapshots = (args) => snapshotDiff(args),
  headOf = async (checkout) => (await readGit(['-C', checkout, 'rev-parse', 'HEAD'])).trim(),
  compareCommit = (args) => committedBeyond(args),
  // The gates (cycle-gates.mjs): each stage's HostName, resolved once at the freeze and pinned for the gate and for every
  // drive of the cycle; what the cycle snapshots (S), compared with a writer's repositories.
  resolveHost = (ssh) => resolveDriveHost(ssh, { windowMs: 0, retryMs: 0 }),
  snapshottedOf = async (projects) => {
    const repositories = new Set(), worktrees = new Set()
    for (const project of projects) {
      const dir = await projectPathOf(project)
      worktrees.add(await fs.realpath(dir))
      // Each project's own snapshot policy (its resolved workspace and fence, as its stage snapshots it); one that does not
      // resolve is read with the strictest reading, materialized links and owner selection.
      const resolution = await Promise.resolve().then(() => resolve('deployment', { root: configRoot, runOptions: { environment: 'staging' }, projectId: project })).catch(() => null)
      const resolved = resolution?.ok ? resolution.resolved : null
      const policy = resolved
        ? { ...(resolved.workspace ?? {}), base: 'working-tree', requireCleanBase: false, selection: resolved.fence?.selection ?? 0, repository: resolved.fence?.repository ?? 0, nested: hostSettings().nestedRepositories }
        : { base: 'working-tree', symlinks: 'materialize', selection: 1, nested: hostSettings().nestedRepositories }
      const found = await snapshotRepositories(dir, policy)
      for (const r of found.repositories) repositories.add(r)
      // The checkouts the snapshot reads, not dirname(common dir): a linked worktree is not its main checkout.
      for (const w of found.worktrees ?? []) worktrees.add(w)
      const store = gitStoreDir(project)
      if (store) repositories.add(store)
    }
    return { repositories: [...repositories].sort(), worktrees: [...worktrees].sort(), unknown: false }
  },
  // Note 001: whatever the frozen cycle waits for is bounded (fullVerification.maxWaitMinutes, default 240); at the bound
  // the cycle ends interrupted, not run, and admission opens. `graceMs`: how long the stops it asks for are waited for.
  maxWaitMs = null,
  graceMs = 60_000,
  // How long the resumes after the thaw may take before the cycle records its end anyway (a resume that stalls never holds it).
  resumeMs = 60_000,
  // The change list (cycleChanges): what a cycle records of what changed since the last verification, and how long it may take.
  changesOf = null,
  changesMs = CHANGES_MS
} = {}) {
  // What this function shares with its parts (./full-verification/): parameters first, then its own state and functions,
  // then each part's (installed before the return). A part reads all of it as `fv.name`.
  const fv = {
    supervisor, issues, clock, settings, configRoot, verificationDir, resolve, readRun, emit, issuesChanged, runAction, versionOf, maxAttachmentBytes, pollMs,
    log, provision, releaseWorkspace, drive, destroyInstances, coverageOf, projectPathOf, afterDeliveries, remindAfterDays, deliveriesOf, deliveryPollMs, onEnded,
    readMotion, motionWindowMs, recordSnapshot, compareSnapshots, headOf, compareCommit, resolveHost, snapshottedOf, maxWaitMs, graceMs, resumeMs,
    changesOf, changesMs
  }
  const infrastructureOf = injectedInfrastructureOf ?? ((project) => projectInfrastructure(project, { root: configRoot }))
  const projectsConfig = injectedProjectsConfig ?? (async () => (await loadConfig({ root: configRoot })).projects)
  const cycleInputs = injectedCycleInputs ?? (injectedInfrastructureOf || injectedProjectsConfig
    ? async () => {
      const projects = (await issues.listProjects()).map((p) => p.id ?? p)
      const infras = new Map()
      for (const id of projects) infras.set(id, await Promise.resolve().then(() => infrastructureOf(id)).catch((error) => ({ error: error.message })))
      return { projects, infras, config: await Promise.resolve().then(() => projectsConfig()).catch(() => null), unreadable: [] }
    }
    : () => readCycleConfig({ root: configRoot, projectsDir: projectsDir ?? projectsRoot(), discovery: discovery === undefined ? projectDiscovery() : discovery, env }))
  // The inputs of the cycle running now (one at a time): its stages and its checkpoint chain read them, never a later reading.
  fv.activeInputs = null
  fv.cancelDeliveries = null
  // The entrance that starts the Full verification run (setEntrance), the delivery check's refused hosts
  // ({host -> count}) and the runs it started ({runId -> {host, count}}).
  fv.entrance = null
  const refusedAt = new Map()
  const entranceRuns = new Map()
  fv.deliveryCheckRunning = null
  fv.lastDeliveryCheck = null
  fv.current = null
  fv.running = null
  fv.stopped = false
  // The cycle running now: each stage host's pinned connection (by hostRef), and its interruption.
  fv.pinnedHosts = new Map()

  Object.assign(fv, { infrastructureOf, projectsConfig, cycleInputs, refusedAt, entranceRuns })
  Object.assign(fv, controlPart(fv), recordPart(fv), triggerPart(fv), cyclePart(fv), stagesPart(fv), outcomePart(fv), resumePart(fv), reminderPart(fv))
  const { write, latestRecord, readSettings, deliveryCheck, armDeliveries, startCycle, announce, afterCommit, resumeFrozen, reminder } = fv

  return {
    /** Arm the delivery trigger. `fullVerification.at` starts nothing any more: said once when it is set. */
    start () {
      fv.stopped = false
      if (readSettings()?.at) log.warn?.('[devpanel] the host settings name fullVerification.at: a cycle no longer starts at a daily time; a person starts it, and remindAfterDays says when the panel reminds them')
      armDeliveries()
    },
    stop () { fv.stopped = true; fv.cancelDeliveries?.(); fv.cancelDeliveries = null },
    /**
     * What starts the Full verification playbook run when the delivery count is reached (full-verification-run.mjs
     * startEntrance), and whether such a run is being started or driven now (`busy`).
     */
    setEntrance (e) { fv.entrance = e },
    /**
     * The only start of a cycle: a Full verification playbook run's (full-verification-run.mjs), the record naming the
     * run and its entrance (`trigger`: hand, deliveries, supervisor, playbook), interrupted as a stopped cycle when
     * `signal` aborts. `done` settles with the cycle's record once it ended.
     */
    async startForRun ({ by = 'operator', trigger = 'playbook', deliveries = null, run, signal = null }) {
      const cycle = await startCycle({ trigger, by, deliveries, run, signal })
      const record = fv.current?.id === cycle.id ? fv.current : null
      return { cycle, done: Promise.resolve(fv.running).then(() => record ?? cycle) }
    },
    /**
     * A Full verification run an entrance started ended (full-verification-run.mjs): one the delivery check started that
     * the cycle refused makes its host wait for more deliveries (refusedAt), so a refusal never repeats each poll.
     */
    noteEntranceRunEnded ({ runId, refused = false }) {
      const started = entranceRuns.get(runId)
      entranceRuns.delete(runId)
      if (started && refused) refusedAt.set(started.host, started.count)
    },
    /** The projects a cycle started now would verify, from the same reading a start decides from (cycleInputs, cycleScope). */
    async scope () {
      const inputs = await cycleInputs()
      return { projects: cycleScope(inputs), unreadable: inputs.unreadable ?? [] }
    },
    /** One cycle's record by id: the one running now, else the record on disk; null when none has it. */
    async recordOf (cycleId) {
      if (fv.running && fv.current?.id === cycleId) return fv.current
      return (await cycleRecords(verificationDir)).find((r) => r.id === cycleId) ?? null
    },
    /**
     * Deliver every end still owed to the top-level supervisor (a cycle recover() marked interrupted, or one whose
     * announcement failed), once each; called when the supervisor exists. Returns the cycle ids told.
     */
    async announcePending () {
      const told = []
      for (const record of (await cycleRecords(verificationDir)).reverse()) {
        if (record.announce === 'pending' && SETTLED_CYCLE.includes(record.state) && await announce(record)) told.push(record.id)
      }
      return told
    },
    /** A run ended: it may have delivered, so count the stages' deliveries again (coalesced). */
    noteRunEnded: () => deliveryCheck(),
    deliveryCheck,
    /** When the next cycle is due and whether it is now (reminder.mjs); null when nothing reminds. */
    reminder,
    /**
     * A cycle the previous process left unfinished is marked interrupted; the runs it paused are
     * resumed, and what its instance drives left is destroyed and released (the sweep at the panel's
     * start removes an instance whose owner died as well).
     */
    async recover () {
      const record = await latestRecord()
      if (record && !SETTLED_CYCLE.includes(record.state)) {
        // Ended by recovery: owed to the top-level supervisor like any end, told once it exists (announcePending).
        Object.assign(record, { state: 'interrupted', endedAt: clock.iso(), error: 'the service stopped before the cycle ended; its runs were not resumed automatically', announce: 'pending' })
        // A framework entry waiting for its instances or being derived from them has no instance, workspace or run home.
        for (const entry of (record.projects ?? []).filter((e) => !e.driveId && ['deferred', 'deriving'].includes(e.state))) {
          Object.assign(entry, { state: 'interrupted', verdict: 'red', coverageEstablished: false })
        }
        for (const entry of (record.projects ?? []).filter((e) => e.driveId)) {
          if (entry.state !== 'settled' && entry.state !== 'refused') Object.assign(entry, { state: 'interrupted', verdict: entry.verdict ?? 'red', coverageEstablished: false })
          if (!entry.instance?.destroyed) {
            const destroyed = await Promise.resolve().then(() => destroyInstances(entry.driveId, { reason: 'cycle-interrupted', clock })).catch((error) => [{ name: entry.instance?.name, passed: false, error: error.message }])
            const mine = (destroyed ?? []).find((d) => d?.name === entry.instance?.name)
            entry.instance = { ...(entry.instance ?? {}), destroyed: mine ? { passed: mine.passed, at: clock.iso(), ...(mine.error ? { error: mine.error } : {}) } : { passed: true, at: clock.iso(), held: false } }
          }
          if (entry.workspace && !entry.workspace.released && !entry.workspace.retained) {
            const projectDir = await projectPathOf(entry.project).catch(() => null)
            await Promise.resolve().then(() => releaseWorkspace({ ...entry.workspace, projectPath: projectDir })).then(() => { entry.workspace.released = true }, (error) => { entry.workspace.retained = error.message })
          }
        }
        // A checkpoint the stop interrupted may have committed: what it committed is compared now, as after any attempt.
        for (const step of (record.outcome?.bump?.chain ?? []).filter((s) => s.status === 'running')) {
          Object.assign(step, { status: 'interrupted', reason: 'the service stopped while the action ran', versionAfter: await versionOf(step.project).catch(() => null), endedAt: clock.iso() })
          const dir = await Promise.resolve().then(() => projectPathOf(step.project)).catch(() => null)
          await afterCommit(record, step, dir ? await fs.realpath(dir).catch(() => dir) : null, { observedBy: 'recovery' })
          record.outcome.committed = false
        }
        await write(record)
      }
      const resumed = { id: record?.id ?? null, resumed: [], heldForOperator: [], refused: [] }
      await resumeFrozen(resumed)
      return resumed
    },
    async latest () {
      const cycle = fv.running ? fv.current : await latestRecord({ strict: true })
      return {
        // Deliveries per stage after which the engine starts a cycle itself; 0: never (a person starts it).
        afterDeliveries: afterDeliveries(),
        // Information beside the record: a reading that fails leaves the rest of the answer whole.
        reminder: await reminder().catch((error) => { log.warn?.(`[devpanel] the full verification reminder could not be read: ${error.message}`); return null }),
        active: Boolean(fv.running),
        frozen: supervisor.frozen?.() ?? null,
        deliveries: fv.lastDeliveryCheck,
        cycle,
        // What changed since the last verification, per repository: issues delivered, commits by hand, uncommitted (changeList).
        changes: changeList(cycle)
      }
    },
    /** For tests: the cycle in progress settles. */
    settle: () => Promise.resolve(fv.running)
  }
}
