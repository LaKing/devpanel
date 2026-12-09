// Resolving one playbook into its immutable form: participants, effective settings, prompts with hashes, budgets.
import fs from 'node:fs/promises'
import path from 'node:path'
import { runOptionErrors, applyRunOptions } from '../run-options.mjs'
import { approvedModulesShapeErrors } from '../../runtime/modules-tier.mjs'
import { forbiddenRoots, homeExemption, PANEL_ROOT } from '../../runtime/selection.mjs'
import { hostPlatform } from '../../runtime/platform.mjs'
import { CONFIG_ROOT, ConfigError, err, deepFreeze } from './basics.mjs'
import { ENGINE_ONLY, resolveEngineOnly } from './engine-only.mjs'
import { loadConfig } from './read.mjs'
import { applyOverrides, checkWorkflow } from './workflow.mjs'
import { checkRoles, resolveParticipants } from './resolve-seats.mjs'
import { resolveRelease, resolveLimits, resolvePrompts, resolveContracts, resolveCompletion, resolveToolingMounts } from './resolve-settings.mjs'
import { configContributions, buildResolved } from './resolve-snapshot.mjs'

/**
 * Resolve one playbook into an immutable, fully-resolved object.
 *
 * Hard errors (unbound role, invalid effort, missing prompt) produce ok:false.
 * An unverified model is NOT a hard error — it resolves for preview and is
 * reported through liveExecution.blockers, which preflight enforces.
 */
export async function resolvePlaybook (id, { root = CONFIG_ROOT, config = null, runOptions = {}, projectId = null, platform = hostPlatform(), stagedRelease = null } = {}) {
  const optionErrors = runOptionErrors(runOptions)
  if (optionErrors.length) return { ok: false, errors: optionErrors }
  const cfg = config ?? await loadConfig({ root })
  const errors = [...cfg.errors]
  const project = projectId ? cfg.projects.get(projectId) : null
  const infrastructure = project?.infrastructure ?? null

  let playbook = cfg.playbooks.get(id)
  if (!playbook) {
    return { ok: false, errors: [...errors, new ConfigError(`no playbook "${id}"`, { file: path.join(root, 'playbooks') }).toJSON()] }
  }

  if (playbook.kind === ENGINE_ONLY) return resolveEngineOnly(playbook, { errors, runOptions, project, infrastructure })

  playbook = applyRunOptions(playbook, runOptions)

  const strategy = cfg.strategies.get(playbook.strategy)
  if (!strategy) {
    err(errors, `strategy "${playbook.strategy}" not found`, playbook.file, '/strategy')
    return { ok: false, errors }
  }
  if (playbook.strategyVersion != null && playbook.strategyVersion !== strategy.version) {
    err(errors, `pinned strategyVersion ${playbook.strategyVersion} but ${strategy.id} is version ${strategy.version}`, playbook.file, '/strategyVersion')
  }

  // One context for the steps below, created per call: each step reads it and returns what it adds.
  const resolution = { root, cfg, errors, runOptions, project, infrastructure, playbook, strategy, platform, stagedRelease }
  checkRoles(resolution)
  Object.assign(resolution, resolveParticipants(resolution))
  Object.assign(resolution, resolveRelease(resolution))
  Object.assign(resolution, resolveLimits(resolution))

  const phases = applyOverrides(strategy.phases, playbook.overrides, playbook.file, errors)
  const steps = checkWorkflow({ ...strategy, phases }, errors)
  Object.assign(resolution, { phases, steps })

  Object.assign(resolution, await resolvePrompts(resolution))
  Object.assign(resolution, await resolveContracts(resolution))
  Object.assign(resolution, resolveCompletion(resolution))
  Object.assign(resolution, await resolveToolingMounts(resolution))

  // Delivery validation must finish before deciding whether resolution succeeded.
  if (errors.length) return { ok: false, errors }

  const resolved = buildResolved({ ...resolution, contributing: configContributions(resolution) })
  const refused = await refuseUnrunnable(resolved, resolution)
  if (refused) return refused

  return { ok: true, resolved: deepFreeze(resolved), errors: [] }
}

// What resolution refuses once the resolved playbook exists: null when it may run.
export async function refuseUnrunnable (resolved, { playbook, project }) {
  // Checks rebuild the candidate from base plus patch. In place there is neither,
  // so a requirement that must pass could never be met: refuse before anything
  // is spent rather than let the run block at closure with checksSatisfied false.
  if (resolved.workspace.isolation === 'in-place' && resolved.checks.requirement === 'required') {
    const errors = []
    err(errors, 'in-place work cannot satisfy required checks: checks rebuild the candidate from base plus patch, and in-place work has neither. Use an isolated worktree, or a playbook whose checks are optional.', playbook.file, resolved.workspace.isolationSource === 'run' ? '/isolation' : '/workspace/isolation')
    return { ok: false, errors }
  }

  // A modules tier that waits for approval reads the round's verdict: refuse a strategy
  // whose shape the gate cannot serve (R0–R7), before anything is spent.
  {
    const shape = approvedModulesShapeErrors(resolved)
    if (shape.length) {
      const errors = []
      for (const message of shape) err(errors, message, playbook.file, '/checks')
      return { ok: false, errors }
    }
  }

  // The seat fence (fence.namespace: 1) mounts nothing live: an isolated run
  // asking for the live checkout is refused here, not silently unmounted, and
  // every allowed root is checked against what no run may read (R2-5, R3-4;
  // implementation audit I12). In-place runs are namespace: partial by design.
  if (resolved.fence.namespace === 1 && resolved.workspace.isolation !== 'in-place') {
    const errors = []
    const tooling = resolved.workspace.tooling
    if (tooling.allowLiveCheckout === true) err(errors, 'allowLiveCheckout is not available to a fenced, isolated run: the live checkout is never mounted (use isolation in-place, recorded as namespace partial)', playbook.file, '/workspace/tooling/allowLiveCheckout')
    for (const message of await allowedRootErrors(tooling.allowedRoots ?? [], { projectPath: project?.path ?? null })) err(errors, message, project?.file ?? playbook.file, '/workspace/tooling/allowedRoots')
    if (errors.length) return { ok: false, errors }
  }
  return null
}

/**
 * What an allowed root may not be: the real home, `issues/`, the panel's
 * checkout outside its `tools/` subtree (release procedures are the one
 * tooling grant, R3-4), a container mount, or a Git repository root — a root is
 * read-only tooling, never source. A root that does not exist is refused too:
 * the fence would bind nothing and the seat would be told it may read it.
 */
export async function allowedRootErrors (roots, { projectPath = null } = {}) {
  const out = []
  const forbidden = await forbiddenRoots()
  let exempt
  try { exempt = await homeExemption() } catch (error) { return [error.message] }
  const panel = await fs.realpath(PANEL_ROOT).catch(() => PANEL_ROOT)
  const within = (root, p) => p === root || p.startsWith(root + path.sep)
  for (const root of roots) {
    const real = await fs.realpath(root).catch(() => null)
    if (!real) { out.push(`allowedRoots: ${root} does not exist`); continue }
    if (within(panel, real) && !within(path.join(panel, 'tools'), real)) { out.push(`allowedRoots: ${root} is inside the panel's own checkout; only its tools/ subtree may be granted`); continue }
    const hit = [...forbidden].find((f) => f !== panel && (within(f, real) || within(real, f)) && !exempt(f, real))
    if (hit) { out.push(`allowedRoots: ${root} reaches ${hit}, which no run may read`); continue }
    if (projectPath && within(await fs.realpath(projectPath).catch(() => projectPath), real)) { out.push(`allowedRoots: ${root} is inside the project checkout, which the run reads through its snapshot`); continue }
    if (await fs.lstat(path.join(real, '.git')).then(() => true, () => false)) out.push(`allowedRoots: ${root} is a Git repository; a root is read-only tooling, never source`)
  }
  return out
}
