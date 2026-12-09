// Resolving one playbook into its immutable form: participants, effective settings, prompts with hashes, budgets.
import fs from 'node:fs/promises'
import path from 'node:path'
import { runOptionErrors, applyRunOptions, canonicalOptions } from '../run-options.mjs'
import { releasePlan, RELEASE_ENVIRONMENTS } from '../release-plan.mjs'
import { localTarget, modulesTarget, stagingTarget } from '../../infrastructure.mjs'
import { tierTarget } from '../../runtime/baseline-cache.mjs'
import { approvedModulesShapeErrors } from '../../runtime/modules-tier.mjs'
import { forbiddenRoots, homeExemption, PANEL_ROOT } from '../../runtime/selection.mjs'
import { resolveMounts } from '../../runtime/tooling-mounts.mjs'
import { resolveProjectPath } from '../../project-path.mjs'
import { harnessRefusal } from '../../runtime/confinement-policy.mjs'
import { hostPlatform } from '../../runtime/platform.mjs'
import { CONFIG_ROOT, REQUIREMENT_RANK, FENCE_POLICY, ConfigError, err, sha256, deepFreeze } from './basics.mjs'
import { ENGINE_ONLY, resolveEngineOnly } from './engine-only.mjs'
import { loadConfig } from './read.mjs'
import { applyOverrides, checkWorkflow } from './workflow.mjs'

/**
 * Resolve one playbook into an immutable, fully-resolved object.
 *
 * Hard errors (unbound role, invalid effort, missing prompt) produce ok:false.
 * An unverified model is NOT a hard error — it resolves for preview and is
 * reported through liveExecution.blockers, which preflight enforces.
 */
const offHarness = (cfg, id) => cfg.disabledModels?.has(id) ? ` (its harness, ${cfg.disabledModels.get(id)}, is disabled in the host settings; override this playbook in host-config/playbooks/)` : ''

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

  // Roles bound exactly once, no extras, at most one writer.
  const roles = Object.keys(strategy.roles)
  for (const role of Object.keys(runOptions.participants ?? {})) if (!roles.includes(role)) err(errors, `unknown seat "${role}"`, playbook.file, "/runOptions/participants")
  const bound = Object.keys(playbook.participants)
  for (const role of roles) if (!bound.includes(role) && !strategy.roles[role].optional) err(errors, `role "${role}" is not bound`, playbook.file, '/participants')
  for (const b of bound) if (!roles.includes(b)) err(errors, `"${b}" is not a role in strategy ${strategy.id}`, playbook.file, `/participants/${b}`)
  const writers = roles.filter((r) => strategy.roles[r].writesCode)
  if (writers.includes('coordinator')) err(errors, 'the coordinator delegates source work and cannot be a source writer', strategy.file, '/roles/coordinator/writesCode')
  if (writers.length > 1) err(errors, `strategy declares ${writers.length} code-writing roles; at most one is allowed`, strategy.file, '/roles')

  // Participants.
  const participants = {}
  const blockers = []
  for (const id of playbook.fallbackModels ?? []) {
    if (!cfg.roster.has(id)) err(errors, `fallback model "${id}" is not in the roster${offHarness(cfg, id)}`, playbook.file, '/fallbackModels')
  }
  for (const [role, p] of Object.entries(playbook.participants)) {
    const field = `/participants/${role}`
    const model = cfg.roster.get(p.model)
    if (!model) { err(errors, `model "${p.model}" is not in the roster${offHarness(cfg, p.model)}`, playbook.file, `${field}/model`); continue }
    if (!cfg.harnesses.includes(model.harness)) {
      err(errors, `model "${model.id}" needs harness "${model.harness}", which has no adapter in harness/`, model.file, '/harness')
    }

    // Unknown capability and unsupported capability are different failures.
    let effort = p.effort ?? null
    if (effort != null) {
      if (model.efforts === null) {
        err(errors, `effort "${effort}" cannot be validated: ${model.id} has unknown effort levels (efforts: null). Verify the roster entry first.`, playbook.file, `${field}/effort`)
      } else if (model.efforts.length === 0) {
        err(errors, `${model.id} supports no effort setting; remove effort from this participant`, playbook.file, `${field}/effort`)
      } else if (!model.efforts.includes(effort)) {
        err(errors, `effort "${effort}" is not supported by ${model.id} on harness ${model.harness} (supported: ${model.efforts.join(', ')})`, playbook.file, `${field}/effort`)
      }
    } else {
      effort = model.defaultEffort ?? null
    }

    if (model.verification?.status !== 'verified') {
      blockers.push({ role, model: model.id, reason: 'roster entry is unverified', file: model.file })
    }
    // A harness this host cannot confine (gemini on macOS): previewed, never run.
    const refusal = harnessRefusal(model.harness, { platform })
    if (refusal) blockers.push({ role, model: model.id, kind: 'platform-unsupported', reason: refusal, remedy: 'put this seat on a claude or codex model', file: model.file })

    participants[role] = {
      role,
      coordinationOnly: role === 'coordinator',
      writesCode: Boolean(strategy.roles[role]?.writesCode),
      model: {
        id: model.id, wire: model.model, harness: model.harness, profile: model.profile ?? 'default',
        credentialRef: model.credentialRef ?? null, endpointRef: model.endpointRef ?? null,
        account: model.account ?? null,
        verification: model.verification, file: model.file, hash: model.hash,
        // Its roster price (unhashed, beside the entry): frozen with the run, so a
        // step without a reported cost is estimated at the rate it ran under.
        pricing: model.pricing ?? null
      },
      effort,
      instructions: p.instructions ?? null
    }
  }

  if (runOptions.inquiry && strategy.tactic !== 'analysis') err(errors, `an inquiry runs the analysis tactic only, not ${strategy.tactic ?? strategy.id}`, playbook.file, '/runOptions/inquiry')
  if (runOptions.autoStart !== undefined && strategy.tactic !== 'triage') err(errors, `autoStart only applies to a triage, not ${strategy.tactic ?? strategy.id}`, playbook.file, '/runOptions/autoStart')
  // Where a release goes and which staged release production promotes (release-plan.mjs).
  // The selection is read from the issues by the caller and passed in.
  let release = null
  if (['staging','deployment'].includes(strategy.tactic)) {
    const planned = releasePlan({ tactic: strategy.tactic, infrastructure, runOptions, stagedRelease, file: project?.file ?? null })
    release = planned.plan
    blockers.push(...planned.blockers)
    for (const message of planned.errors) err(errors, message, playbook.file, '/runOptions/releaseId')
  } else if (runOptions.releaseId || runOptions.environment) err(errors,'releaseId/environment only apply to staging or deployment',playbook.file,'/runOptions')
  // The full verification's run: a staging Deployment on a project with a test
  // drive, which also drives the full tier on its snapshot (runtime/full-verification-drive.mjs).
  // The target is the project's own, with no cache or timing: the baseline is the previous green cycle.
  let fullVerification = null
  if (runOptions.fullVerification) {
    if (strategy.tactic !== 'deployment' || release?.mode !== 'staging' || !infrastructure) err(errors, 'fullVerification applies to a Deployment run in environment staging on a project with infrastructure', playbook.file, '/runOptions/fullVerification')
    else {
      // A target without tiers is its full tier already; it is named so either way.
      const { baselineCache: _cache, compareBaseline: _compare, timing: _timing, ...target } = tierTarget(stagingTarget(infrastructure), 'full')
      fullVerification = { target: { ...target, tier: 'full' } }
    }
  }

  // Checks: a playbook may strengthen the requirement, never weaken it.
  const strategyReq = strategy.checks?.requirement ?? 'optional'
  const playbookReq = playbook.checks?.requirement ?? strategyReq
  if (REQUIREMENT_RANK[playbookReq] < REQUIREMENT_RANK[strategyReq]) {
    err(errors, `playbook weakens checks requirement from "${strategyReq}" to "${playbookReq}"; a playbook may only strengthen it`, playbook.file, '/checks/requirement')
  }

  // Budgets: a playbook may only tighten.
  const budgets = {}
  for (const key of ['maxSteps', 'wallClockMinutes', 'maxTokens', 'maxCostUsd']) {
    const s = strategy.budgets?.[key]
    const b = playbook.budgets?.[key]
    if (b != null && s != null && b > s) {
      err(errors, `playbook widens ${key} from ${s} to ${b}; a playbook may only tighten budgets`, playbook.file, `/budgets/${key}`)
    }
    const value = b ?? s
    if (value != null) budgets[key] = value
  }

  const repairCap = strategy.reviewPolicy?.protocolRepair?.maxAttempts ?? 0
  if (runOptions.repairAttempts != null && runOptions.repairAttempts > repairCap) {
    err(errors, `repair attempts exceed the strategy limit of ${repairCap}`, playbook.file, '/repairAttempts')
  }

  // The intent: the playbook's default, or the run's choice. Either must be one
  // the strategy defines; an unknown one is a hard error, not a silent no-op.
  let intent = null
  if (playbook.intent != null) {
    const found = strategy.intents.get(playbook.intent)
    if (!found) err(errors, `intent "${playbook.intent}" is not defined by strategy ${strategy.id} (available: ${[...strategy.intents.keys()].join(', ') || 'none'})`, playbook.file, runOptions.intent ? '/runOptions/intent' : '/intent')
    else intent = { id: found.id, title: found.title, description: found.description, covers: found.covers ?? [], guidance: found.guidance, file: found.file, hash: found.hash, source: runOptions.intent ? 'run' : 'playbook' }
  }

  const phases = applyOverrides(strategy.phases, playbook.overrides, playbook.file, errors)
  const steps = checkWorkflow({ ...strategy, phases }, errors)

  // Prompt templates must exist on disk.
  const prompts = {}
  for (const { phase, step } of steps) {
    if (!step.prompt) continue
    const file = path.join(strategy.dir, 'prompts', step.prompt)
    try {
      const text = await fs.readFile(file, 'utf8')
      prompts[step.prompt] = { file, hash: sha256(text) }
    } catch {
      err(errors, `prompt "${step.prompt}" for step "${step.id}" not found`, strategy.file, `/phases/${phase.id}`)
    }
  }

  // The output contracts are part of what a run executes: a turn is told their
  // definition and judged against it, so they contribute to the config hash and
  // are snapshotted with the prompts.
  const contractsFile = path.join(root, 'schemas', 'agent-outputs.schema.json')
  let contracts = null
  try {
    contracts = { file: contractsFile, hash: sha256(await fs.readFile(contractsFile, 'utf8')) }
  } catch {
    err(errors, 'agent-outputs.schema.json not found', contractsFile, '/')
  }

  const strategyDefault = strategy.completion.autoClose?.minimumVerification ?? 'verified'
  const autoClose = {
    minimumVerification: playbook.autoClose?.minimumVerification ?? strategyDefault,
    justification: playbook.autoClose?.justification ?? null,
    source: playbook.autoClose?.minimumVerification ? 'playbook' : 'strategy',
    strategyDefault
  }

  // One effective policy, stated once. The strategy's own autoClose is folded
  // into the top-level value above and does not travel separately: a consumer
  // reading completion.autoClose would see the strategy default and misreport
  // a playbook that explicitly chose review-only.
  const { autoClose: _strategyAutoClose, ...completionBase } = strategy.completion
  const completion = structuredClone(completionBase)
  // The single seat (prompt) is the Minor path: its checked change goes to the source checkout like any other.
  const sourceDeliveryChoice = ['implementation', 'plan-and-implement', 'prompt'].includes(strategy.tactic)
  if (playbook.delivery?.action) {
    const order = ['none', 'worktree-diff', 'commit', 'merge']
    const sourceSelection = [playbook.delivery.action, completion.delivery.action].includes('apply-to-source')
    if ((sourceSelection || runOptions.delivery !== undefined) && !sourceDeliveryChoice) {
      err(errors, 'source delivery choices belong to Implementation, Plan and implement, Refactoring and Prompt', playbook.file, '/delivery/action')
    } else if (!sourceSelection && order.indexOf(playbook.delivery.action) < order.indexOf(completion.delivery.action)) {
      err(errors, `playbook weakens delivery from "${completion.delivery.action}" to "${playbook.delivery.action}"; a playbook may only strengthen it`, playbook.file, '/delivery/action')
    } else completion.delivery = { ...completion.delivery, action: playbook.delivery.action, source: 'playbook' }
  }

  if (strategy.completion.requires.includes('reportDispositionRecorded')) {
    const steps = strategy.phases.flatMap(p => p.step ? [p.step] : p.loop.steps)
    if (!['triage', 'analysis'].includes(strategy.tactic) || completion.delivery.action !== 'none' ||
        Object.values(strategy.roles).some(r => r.writesCode) ||
        steps.some(s => s.recordsRevision) ||
        !steps.some(s => s.output === 'triageDisposition' || (s.role === 'coordinator' && s.output === 'reportDisposition'))) {
      err(errors, 'reportDispositionRecorded requires read-only assessment with no delivery and a disposition step', strategy.file, '/completion/requires')
    }
  }

  // Tooling mounts are resolved against this host: a missing source is recorded
  // on the snapshot, not an error, and the engine refuses the project's seat
  // turns naming it (runtime/tooling-mounts.mjs).
  let toolingMounts = []
  if (project?.workspace?.tooling?.mounts?.length) {
    const resolvedMounts = await resolveMounts(project.workspace.tooling.mounts, { projectPath: await resolveProjectPath(project.id).catch(() => null) })
    for (const e of resolvedMounts.errors) err(errors, e.message, project.file, `/workspace/tooling/mounts/${e.index}/source`)
    toolingMounts = resolvedMounts.mounts
  }

  // Delivery validation must finish before deciding whether resolution succeeded.
  if (errors.length) return { ok: false, errors }

  const contributing = [
    playbook.hash, strategy.hash, contracts.hash,
    ...(project ? [project.hash] : []),
    ...(intent ? [intent.hash] : []),
    ...Object.values(participants).map((p) => p.model.hash),
    ...Object.values(prompts).map((p) => p.hash)
  ].sort()

  // autoStart decides what happens after the run, not what the run does: a triage
  // with it stays in the same configuration group as one without.
  const { autoStart: _autoStart, ...hashedOptions } = runOptions
  if (Object.keys(hashedOptions).length) contributing.push(sha256(JSON.stringify(canonicalOptions(hashedOptions))))
  // A filled releaseId is what the run promotes: a different fill is a different run.
  if (release?.releaseIdSource === 'filled') contributing.push(sha256(`filled-release:${release.releaseId}`))
  // The seat-access policy a run executes under is part of what it is, so a
  // policy step starts a new configuration group (harness/README.md "Seat hygiene").
  contributing.push(sha256(`fence:${JSON.stringify(FENCE_POLICY)}`))

  const resolved = {
    // Frozen per run: the adapters read it from the snapshot, so a run resolved
    // before a policy step keeps the policy it started with.
    fence: { ...FENCE_POLICY },
    infrastructure,
    tactic: strategy.tactic ?? null,
    windowLimits: {maxInputFiles:100,maxInputBytes:26214400,maxInputFileBytes:26214400,maxPromptChars:60000,...(project?.windowLimits??{})},
    evidence: project?.evidence ?? (infrastructure ? [infrastructure.staging, ...infrastructure.deployments].flatMap(e => Object.entries(e.files ?? {}).map(([name, p]) => ({name:`${e.id}-${name}`,path:p,required:false}))) : []),
    runOptions: canonicalOptions(runOptions),
    ...(release ? { release } : {}),
    ...(fullVerification ? { fullVerification } : {}),
    parameterDefinitions: {
      ...(sourceDeliveryChoice ? { delivery: ['apply-to-source', 'worktree-diff'] } : {}),
      release: ['staging','deployment'].includes(strategy.tactic) ? {
        tactic: strategy.tactic,
        // The three environments by name, staging first and the default; with several
        // production targets each is offered by its id as well (an explicit choice).
        environments: strategy.tactic === 'staging'
          ? [infrastructure?.staging].filter(Boolean).map(e => ({ id: e.id, title: 'Staging', description: e.description ?? null }))
          : [...RELEASE_ENVIRONMENTS.map(e => ({ ...e })), ...((infrastructure?.deployments?.length ?? 0) > 1 ? infrastructure.deployments.map(e => ({ id: e.id, title: `Production: ${e.id}`, description: e.description ?? null })) : [])],
        default: strategy.tactic === 'staging' ? infrastructure?.staging?.id ?? null : 'staging',
        plan: release
      } : null,
      seats: Object.entries(strategy.roles).map(([role, spec]) => ({ role, optional: spec.optional === true, description: spec.description, model: participants[role]?.model.id ?? null })),
      budgetCaps: strategy.budgets ?? {},
      repairCap,
      intents: [...strategy.intents.values()].map((i) => ({ id: i.id, title: i.title, description: i.description, covers: i.covers ?? [] })),
      models: [...cfg.roster.values()].map((m) => ({ id: m.id, title: m.title, harness: m.harness, efforts: m.efforts, defaultEffort: m.defaultEffort ?? null, verification: m.verification.status }))
    },
    playbook: {
      id: playbook.id,
      version: playbook.version,
      title: playbook.title ?? null,
      // Carried through because prompts reference it — dropping it turned a known
      // value into a symbolic slot in the preview.
      description: playbook.description ?? null,
      file: playbook.file,
      hash: playbook.hash
    },
    strategy: { id: strategy.id, version: strategy.version, dir: strategy.dir, file: strategy.file, hash: strategy.hash },
    intent,
    participants,
    ...(playbook.fallbackModels !== undefined ? { fallbackModels: playbook.fallbackModels } : {}),
    roles: strategy.roles,
    // The strategy owns isolation and the clean-base rule; the base itself may
    // be chosen by the project, playbook or run, and travels with the run.
    workspace: {
      ...(strategy.tactic ? {retention:{completed:'delete',unsuccessful:'retain'}} : {}),
      isolation: 'git-worktree', requireCleanBase: true, onUnsupported: 'block', base: 'head', symlinks: 'reject',
      ...(strategy.workspace ?? {}),
      ...(project?.workspace ?? {}),
      tooling: { allowLiveCheckout: false, allowedRoots: [], ...(strategy.workspace?.tooling ?? {}), ...(project?.workspace?.tooling ?? {}), ...(playbook.workspace?.tooling ?? {}),
        // Project-only (refused elsewhere at load): mounts as resolved on this host.
        ...(toolingMounts.length ? { mounts: toolingMounts } : {}), ...(project?.workspace?.tooling?.commands?.length ? { commands: project.workspace.tooling.commands } : {}) },
      ...(playbook.workspace?.base !== undefined ? { base: playbook.workspace.base, baseSource: runOptions.base !== undefined ? 'run' : 'playbook' } : { baseSource: project?.workspace?.base !== undefined ? 'project' : 'strategy' }),
      ...(playbook.workspace?.symlinks !== undefined ? { symlinks: playbook.workspace.symlinks } : {}),
      ...(playbook.workspace?.isolation !== undefined ? { isolation: playbook.workspace.isolation, isolationSource: runOptions.isolation !== undefined ? 'run' : 'playbook' } : {}),
      ...(playbook.workspace?.excludes !== undefined ? { excludes: playbook.workspace.excludes } : {}),
      ...(playbook.workspace?.retention ? {retention:playbook.workspace.retention} : {})
    },
    reviewPolicy: { ...strategy.reviewPolicy, protocolRepair: { ...strategy.reviewPolicy?.protocolRepair, maxAttempts: runOptions.repairAttempts ?? repairCap } },
    retryPolicy: { maxAttempts: 3, baseDelaySeconds: 30, maxDelaySeconds: 600, ...(strategy.retryPolicy ?? {}) },
    checks: infrastructure && steps.some(({ step }) => step.recordsRevision)
      ? { requirement: REQUIREMENT_RANK[playbookReq] > REQUIREMENT_RANK[infrastructure.testDrive.requirement ?? 'required'] ? playbookReq : (infrastructure.testDrive.requirement ?? 'required'), target: modulesTarget(infrastructure), boundToRevision: true, ...(playbook.checks?.concurrent !== undefined ? { concurrent: playbook.checks.concurrent } : {}) }
      : project?.checks && steps.some(({ step }) => step.recordsRevision)
        // A project's own local checks (no SSH staging) replace an absent playbook target the same way.
        ? { requirement: REQUIREMENT_RANK[playbookReq] > REQUIREMENT_RANK[project.checks.requirement ?? 'required'] ? playbookReq : (project.checks.requirement ?? 'required'), target: localTarget(project.checks), boundToRevision: true, ...(playbook.checks?.concurrent !== undefined ? { concurrent: playbook.checks.concurrent } : {}) }
      // A modules tier whose timing is declared in `modules` carries it on the target too, where the engine reads it.
      : { requirement: playbookReq, target: playbook.checks?.target?.modules?.timing ? { ...playbook.checks.target, timing: playbook.checks.target.modules.timing } : (playbook.checks?.target ?? null), boundToRevision: true, ...(playbook.checks?.concurrent !== undefined ? { concurrent: playbook.checks.concurrent } : {}) },
    autoClose,
    budgets,
    completion,
    phases,
    prompts,
    contracts,
    liveExecution: { eligible: blockers.length === 0, blockers },
    configHash: sha256(contributing.join('\n')),
    resolvedAt: new Date().toISOString()
  }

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

  return { ok: true, resolved: deepFreeze(resolved), errors: [] }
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
