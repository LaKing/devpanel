// Resolution steps: what the configHash is computed from, and the resolved playbook itself.
// Each input has a name (`configInputs`, name -> hash): a start refused because the hash moved says which one did.
import { canonicalOptions } from '../run-options.mjs'
import { RELEASE_ENVIRONMENTS } from '../release-plan.mjs'
import { localTarget, modulesTarget } from '../../infrastructure.mjs'
import { REQUIREMENT_RANK, FENCE_POLICY, sha256 } from './basics.mjs'

export function configContributions ({ cfg, runOptions, project, playbook, strategy, participants, release, intent, prompts, contracts }) {
  const files = {
    [`playbook ${playbook.id}`]: playbook.hash,
    [`strategy ${strategy.id}`]: strategy.hash,
    'output contracts': contracts.hash,
    ...Object.fromEntries((playbook.fallbackModels ?? []).map(id => ['fallback model ' + id, cfg.roster.get(id).hash])),
    ...(project ? { [`project configuration ${project.id}`]: project.hash } : {}),
    ...(intent ? { [`intent ${intent.id}`]: intent.hash } : {}),
    ...Object.fromEntries(Object.entries(participants).map(([role, p]) => [`model ${p.model.id} of ${role}`, p.model.hash])),
    ...Object.fromEntries(Object.entries(prompts).map(([name, p]) => [`prompt ${name}`, p.hash]))
  }
  const settings = {}

  // autoStart decides what happens after the run, not what the run does: a triage
  // with it stays in the same configuration group as one without.
  const { autoStart: _autoStart, ...hashedOptions } = runOptions
  if (Object.keys(hashedOptions).length) settings['run settings'] = sha256(JSON.stringify(canonicalOptions(hashedOptions)))
  // A filled releaseId is what the run promotes: a different fill is a different run.
  if (release?.releaseIdSource === 'filled') settings[`staged release ${release.releaseId}`] = sha256(`filled-release:${release.releaseId}`)
  // The seat-access policy a run executes under is part of what it is, so a
  // policy step starts a new configuration group (harness/README.md "Seat hygiene").
  settings['seat-access policy'] = sha256(`fence:${JSON.stringify(FENCE_POLICY)}`)
  return { contributing: [...Object.values(files).sort(), ...Object.values(settings)], configInputs: { ...files, ...settings } }
}

export function buildResolved ({ cfg, runOptions, project, infrastructure, playbook, strategy, participants, blockers, release, fullVerification, playbookReq, repairCap, budgets, intent, phases, steps, prompts, contracts, autoClose, completion, sourceDeliveryChoice, toolingMounts, contributing, configInputs }) {
  const { codingHeadTrees, ...projectWorkspace } = project?.workspace ?? {}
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
    ...(playbook.fallbackModels !== undefined ? { fallbackModels: playbook.fallbackModels,
      fallbackHashes: Object.fromEntries(playbook.fallbackModels.map(id => [id, cfg.roster.get(id).hash])) } : {}),
    roles: strategy.roles,
    // The strategy owns isolation and the clean-base rule; the base itself may
    // be chosen by the project, playbook or run, and travels with the run.
    workspace: {
      ...(strategy.tactic ? {retention:{completed:'delete',unsuccessful:'retain'}} : {}),
      isolation: 'git-worktree', requireCleanBase: true, onUnsupported: 'block', base: 'head', symlinks: 'reject',
      ...(strategy.workspace ?? {}),
      ...projectWorkspace,
      ...(codingHeadTrees?.length && !release && !fullVerification && steps.some(({ step }) => step.recordsRevision) ? { codingHeadTrees } : {}),
      tooling: { allowLiveCheckout: false, allowedRoots: [], ...(strategy.workspace?.tooling ?? {}), ...(project?.workspace?.tooling ?? {}), ...(playbook.workspace?.tooling ?? {}),
        // Project-only (refused elsewhere at load): mounts as resolved on this host.
        ...(toolingMounts.length ? { mounts: toolingMounts } : {}), ...(project?.workspace?.tooling?.commands?.length ? { commands: project.workspace.tooling.commands } : {}) },
      ...(playbook.workspace?.allowUntracked !== undefined ? { allowUntracked: playbook.workspace.allowUntracked } : {}),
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
    configInputs,
    resolvedAt: new Date().toISOString()
  }
  return resolved
}
