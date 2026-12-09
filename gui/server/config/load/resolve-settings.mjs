// Resolution steps: run scope and release, limits and intent, prompt and contract files,
// completion and delivery, tooling mounts.
import fs from 'node:fs/promises'
import path from 'node:path'
import { releasePlan } from '../release-plan.mjs'
import { stagingTarget } from '../../infrastructure.mjs'
import { tierTarget } from '../../runtime/baseline-cache.mjs'
import { resolveMounts } from '../../runtime/tooling-mounts.mjs'
import { resolveProjectPath } from '../../project-path.mjs'
import { REQUIREMENT_RANK, err, sha256 } from './basics.mjs'

// The run options that belong to one tactic (inquiry, autoStart), then the release plan and the full verification target.
export function resolveRelease ({ errors, runOptions, project, infrastructure, playbook, strategy, stagedRelease, blockers }) {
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
  return { release, fullVerification }
}

export function resolveLimits ({ errors, runOptions, playbook, strategy }) {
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
  return { playbookReq, budgets, repairCap, intent }
}

export async function resolvePrompts ({ errors, strategy, steps }) {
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
  return { prompts }
}

export async function resolveContracts ({ root, errors }) {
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
  return { contracts }
}

export function resolveCompletion ({ errors, runOptions, playbook, strategy }) {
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
  return { autoClose, completion, sourceDeliveryChoice }
}

export async function resolveToolingMounts ({ errors, project }) {
  // Tooling mounts are resolved against this host: a missing source is recorded
  // on the snapshot, not an error, and the engine refuses the project's seat
  // turns naming it (runtime/tooling-mounts.mjs).
  let toolingMounts = []
  if (project?.workspace?.tooling?.mounts?.length) {
    const resolvedMounts = await resolveMounts(project.workspace.tooling.mounts, { projectPath: await resolveProjectPath(project.id).catch(() => null) })
    for (const e of resolvedMounts.errors) err(errors, e.message, project.file, `/workspace/tooling/mounts/${e.index}/source`)
    toolingMounts = resolvedMounts.mounts
  }
  return { toolingMounts }
}
