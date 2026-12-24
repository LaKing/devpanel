// Provisioning a reserved run's workspace, starting it and resuming it.
import { stagedRelease } from '../release.mjs'
import { planOf } from '../../config/release-plan.mjs'
import { captureWindow } from '../current-window.mjs'
import { freezeHostGuidance } from '../host-guidance.mjs'
import { DEFAULT_CONFIG_ROOT } from '../../config/host-config.mjs'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { preflight } from '../../config/preflight.mjs'
import { systemClock } from '../clock.mjs'
import { baselineOf, workspaceProjection } from '../fingerprint.mjs'
import { generatedRule } from '../generated-files.mjs'
import { exportProject } from '../selection.mjs'
import { resolveProjectPath } from '../../project-path.mjs'
import { runGitStoreDir } from '../git-store.mjs'
import { hostSettings } from '../../config/host-settings.mjs'
import { Engine } from '../engine.mjs'
import { requireUnarchived } from '../../issue-archive.mjs'
import { acquireIssueLock } from '../../issue-locks.mjs'
import { hostPlatform } from '../platform.mjs'
import * as store from '../store.mjs'
import { carryForward, seedApplies } from '../carry-forward.mjs'
import { gitWorktreeProvider } from './worktree-provider.mjs'
import { run, tryAssert } from './basics.mjs'
import { inPlaceProvider, directoryProvider } from './other-providers.mjs'
import { reserveRun, recordPreflight, abandonReservation } from './reservation.mjs'

/**
 * Turn a proven reservation into a driveable engine: workspace, baseline, engine.
 * Called only after preflight gave positive evidence.
 */
export async function provisionRun (reservation, {
  projectPath,
  gitStore,
  projectAlias = projectPath,
  harnesses,
  stepStore,
  workspaceProvider = gitWorktreeProvider,
  hooks = {},
  emit = null,
  deliveryProvider = null,
  configRoot,
  availability = null,
  platform = hostPlatform(),
  // Stops a wait for a delivery lock: a stopped run must not sit in that queue.
  signal = null
}) {
  const { runId, runLock, run, issuePath, clock } = reservation
  projectPath = await fs.realpath(projectPath)

  // Only a production release works from a staged archive; staging and
  // staging-then-production release this run's own snapshot of the checkout.
  const plan = reservation.resolution.resolved.tactic === 'deployment' ? planOf(reservation.resolution.resolved) : null
  const staged = plan?.mode === 'production'
    ? await stagedRelease(path.dirname(issuePath),plan.releaseId,{extractTo:path.join(store.runDir(issuePath, runId),'artifacts','staged-source.tar')}) : null
  if (staged) workspaceProvider = {
    async create ({root,runId}) {
      const dir=path.join(root,`workspace-${runId}`)
      await fs.mkdir(dir)
      await promisify(execFile)('tar',['-xpf',staged.archive,'-C',dir])
      return {path:dir,baseCommit:null,isolation:'none',base:{policy:'staged-release',releaseId:staged.runId,sha256:staged.sha256}}
    },
    async release ({path:dir}) { await fs.rm(dir,{recursive:true,force:true}) }
  }
  if (!staged && reservation.resolution.resolved.workspace.isolation === 'in-place') workspaceProvider = inPlaceProvider
  const workspace = await workspaceProvider.create({
    projectPath, runId, root: path.join(issuePath, 'runs'), signal, clock,
    policy: { ...reservation.resolution.resolved.workspace, selection: reservation.resolution.resolved.fence?.selection ?? 0, repository: reservation.resolution.resolved.fence?.repository ?? 0,
      // The issue lives at <issue root>/<project>/<issue>: the project names its store.
      store: gitStore === undefined
        ? await runGitStoreDir(path.basename(path.dirname(issuePath)), reservation.resolution.resolved, { root: path.dirname(path.dirname(issuePath)) })
        : gitStore,
      nested: hostSettings().nestedRepositories }
  })

  // Run-owned scratch space, outside the worktree so nothing written there can
  // enter the candidate, and inside the run directory so it is kept with the
  // run rather than left under the live project's tree.
  const scratchPath = path.join(store.runDir(issuePath, runId), 'scratch')
  await fs.mkdir(scratchPath, { recursive: true })

  // Related projects (Phase 2): read-only run-start snapshots, never part of
  // the candidate. Only under selection v1, where the export rule is defined.
  const relatedPolicy = reservation.resolution.resolved.workspace.related ?? []
  const related = []
  if (relatedPolicy.length && (reservation.resolution.resolved.fence?.selection ?? 0) === 1 && workspace.isolation !== 'in-place') {
    for (const entry of relatedPolicy) {
      const target = path.join(store.runDir(issuePath, runId), 'related', entry.project)
      try {
        const source = await resolveProjectPath(entry.project)
        related.push({ project: entry.project, reason: entry.reason, ...await exportProject({ projectPath: source, target }) })
      } catch (error) {
        // A related project that cannot be read is reported, not fatal: it is
        // reference material, and the run's own work does not depend on it.
        related.push({ project: entry.project, reason: entry.reason, snapshot: null, error: error.message })
      }
    }
  }

  // Stored selftest results never belong to a candidate (fingerprint.mjs candidateProjection).
  const collections = reservation.resolution.resolved.checks?.target?.modules?.collections
  const resultRule = collections ? { resultCollections: collections, ...(workspace.isolation === 'in-place' ? { liveResults: true } : {}) } : {}
  // The project's generated files (generated-files.mjs), frozen on the run: git-worktree runs only.
  const generatedFiles = generatedRule(reservation.resolution.resolved.workspace, workspace)
  run.workspace = { ...workspace, ...(reservation.resolution.resolved.workspace.retention ? {retention:reservation.resolution.resolved.workspace.retention} : {}), scratchPath, ...(related.length ? { related } : {}), ...resultRule, ...generatedFiles, state: 'active' }
  try {
    if (reservation.resolution.resolved.tactic) run.currentWindow = await captureWindow({ issuePath, runId, workspace, evidence: reservation.resolution.resolved.evidence, limits: reservation.resolution.resolved.windowLimits, accumulate: reservation.resolution.resolved.runOptions?.accumulate === true })
    // The installation's own notes, when the host settings give them to this project (host-guidance.mjs).
    const guidance = await freezeHostGuidance({ issuePath, runId, project: run.issue?.project, root: configRoot ?? DEFAULT_CONFIG_ROOT })
    if (guidance) run.hostGuidance = guidance
    run.status = 'pending'
    await store.writeRun(issuePath, runId, run)

    // The baseline is persisted, not recomputed: rebuilding it on restart would
    // measure the modified workspace against itself.
    const baseline = await baselineOf(workspace.path, { projection: workspaceProjection(run.workspace) })
    await store.writeBaseline(issuePath, runId, baseline)
    // After the baseline, so a carried-forward patch is part of this candidate.
    // The same decision the start preview states (carry-forward.mjs seedApplies).
    if (seedApplies({ participants: reservation.resolution.resolved.participants, isolation: workspace.isolation, stagedRelease: Boolean(staged) }).applies) {
      // The earlier run's base snapshot is in the run's source repository: the
      // panel's Git store when the host keeps one, else the project's.
      const sourceRepository = workspace.repository?.source ?? workspace.source?.repository ?? await promisify(execFile)('git', ['-C', projectPath, 'rev-parse', '--path-format=absolute', '--git-common-dir']).then((r) => r.stdout.trim(), () => null)
      const seed = await carryForward({ issuePath, runId, workspace: run.workspace, sourceRepository })
      if (seed) {
        run.workspace.seed = seed
        await store.writeRun(issuePath, runId, run)
      }
    }

    const engine = new Engine({ issuePath, runId, harnesses, steps: stepStore, clock, hooks, emit, deliveryProvider, configRoot, availability, platform })
    await engine.load()
    engine.baseline = baseline
    engine.workspaceProvider = engine.run.workspace?.isolation === 'in-place' ? inPlaceProvider : engine.run.workspace?.base?.policy === 'staged-release' ? directoryProvider : workspaceProvider
    engine.projectPath = projectPath
    engine.projectAlias = projectAlias
    engine.runLock = runLock
    await engine.initialiseIntegrity()
    return engine
  } catch (error) {
    // No engine will own this workspace, so nothing else would ever settle it:
    // it stayed "active" and its worktree registered forever. No agent has run
    // in it, so the fresh checkout holds nothing that is not in its base.
    let state = 'removed'
    let detail = null
    if (run.workspace.isolation === 'in-place') state = 'released'
    else {
      try {
        await workspaceProvider.release({ ...workspace, projectPath })
        // The git provider swallows its own failure; the directory is the proof.
        if (await fs.access(workspace.path).then(() => true, () => false)) throw new Error('the worktree is still on disk')
      } catch (releaseError) { state = 'retained'; detail = releaseError.message }
    }
    run.workspace = { ...run.workspace, state, retainedReason: state === 'retained' ? `provisioning failed (${error.message}) and the fresh worktree could not be removed: ${detail}` : null }
    await store.writeRun(issuePath, runId, run).catch(() => {})
    throw error
  }
}

/**
 * Start a run, all phases in one call.
 *
 * The gate is explicit: assertLaunchable throws unless preflight returned
 * launchReady === true, and it throws BEFORE a workspace exists — so a rejected
 * preflight cannot produce an invocation. What it does leave behind is the run
 * record, marked failed, holding what the probes cost.
 */
export async function startRun ({
  playbookId,
  issue,
  issuePath,
  projectPath,
  harnesses,
  stepStore,
  workspaceProvider = gitWorktreeProvider,
  configRoot,
  probe,
  depth = 'model',
  clock = systemClock,
  hooks = {},
  emit = null,
  deliveryProvider = null,
  signal = null,
  runOptions = {},
  expectConfigHash = null,
  availability = null,
  // The host's OS (platform.mjs); injectable so a test can be darwin.
  platform = hostPlatform()
}) {
  const reservation = await reserveRun({ playbookId, issue, issuePath, configRoot, clock, runOptions, expectConfigHash, platform })

  let result = null
  let failure = null
  try {
    result = await preflight(reservation.resolution.resolved, { probe, depth, root: configRoot, signal, projectPath, platform })
  } catch (error) {
    failure = error
  }

  // Recorded before the decision, and whatever the decision is: the probes were
  // made, so what they cost is part of the run's history either way.
  const state = failure
    ? 'errored'
    : result.launchReady === true ? 'passed' : result.cancelled ? 'cancelled' : 'refused'
  const refusal = failure ?? (state === 'passed' ? null : tryAssert(result))
  await recordPreflight(reservation, {
    state, result, usage: probe?.spent ?? null, detail: refusal?.message ?? null, depth
  })

  if (state !== 'passed') {
    await abandonReservation(reservation, {
      status: state === 'cancelled' ? 'cancelled' : 'failed',
      blockedReason: state === 'cancelled' ? null : 'preflight-refused'
    })
    throw refusal
  }

  try {
    return await provisionRun(reservation, {
      projectPath, harnesses, stepStore, workspaceProvider, hooks, emit, deliveryProvider, configRoot, availability, platform
    })
  } catch (error) {
    await abandonReservation(reservation, { blockedReason: `workspace-unavailable: ${error.message}` })
    throw error
  }
}

/** Reopen an existing run — the restart path. */
export async function resumeRun ({ issuePath, runId, harnesses, stepStore, clock = systemClock, hooks = {}, emit = null, deliveryProvider = null, configRoot = undefined, workspaceProvider = gitWorktreeProvider, projectPath = null, projectAlias = projectPath, takeLock = true, availability = null }) {
  // The lock first: run.json and the baseline are read under it, so a writer
  // that held the lock until just now is never read stale and then overwritten.
  // A folder that has gone is not brought back (mkdir: false).
  const runLock = takeLock ? await acquireIssueLock(path.join(issuePath, '.run.lock'), { purpose: 'run', runId, clock, doing: 'Resuming the run' }) : null
  try {
    const engine = new Engine({ issuePath, runId, harnesses, steps: stepStore, clock, hooks, emit, deliveryProvider, configRoot, availability })
    engine.runLock = runLock
    await engine.load()

    // The ORIGINAL baseline, or the run's notion of "changed" silently shifts.
    const stored = await store.readBaseline(issuePath, runId)
    if (stored) {
      engine.baseline = stored
    } else {
      engine.baseline = new Map()
      engine.baselineMissing = true
    }

    engine.workspaceProvider = engine.run.workspace?.isolation === 'in-place' ? inPlaceProvider : engine.run.workspace?.base?.policy === 'staged-release' ? directoryProvider : workspaceProvider
    const originalProjectPath = projectPath ?? engine.run.issue?.projectPath ?? null
    engine.projectPath = originalProjectPath ? await fs.realpath(originalProjectPath) : null
    engine.projectAlias = projectAlias ?? originalProjectPath
    await requireUnarchived(issuePath)
    return engine
  } catch (error) {
    await runLock?.release()
    throw error
  }
}
