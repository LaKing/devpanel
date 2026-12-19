// Engine-only playbooks: no seats, their own engine phases.
import { ENGINE_PROGRAMS, engineProgramOf } from '../engine-operations.mjs'
import { FENCE_POLICY, err, sha256, deepFreeze } from './basics.mjs'

// An engine-only playbook (docs/tactical-playbooks.md "Engine-only playbooks") has no seats and binds no
// strategy: what a seat playbook declares is refused with a sentence rather than the schema's "must NOT be valid".
export const ENGINE_ONLY = 'engine-only'

const SEAT_KEYS = ['strategy', 'strategyVersion', 'participants', 'fallbackModels', 'overrides', 'intent', 'checks', 'autoClose', 'workspace', 'delivery', 'budgets']

/** The refusal of a start of an engine-only playbook that names no engine program, before anything is reserved or probed; null for any other. */
export function engineOnlyRefusal (resolved) {
  if (resolved?.kind !== ENGINE_ONLY || resolved.engineProgram) return null
  const error = new Error(resolved.liveExecution.blockers[0]?.reason ?? 'an engine-only playbook cannot be started')
  return Object.assign(error, { status: 422, code: 'ENGINE_ONLY_NOT_RUNNABLE', started: false, retryable: false })
}

export function engineOnlyErrors (data, file, errors) {
  if (data?.kind !== ENGINE_ONLY) return false
  const found = SEAT_KEYS.filter((key) => data[key] !== undefined)
  for (const key of found) err(errors, `an engine-only playbook declares no ${key}: it has no seats, binds no strategy and its phases are engine steps`, file, `/${key}`)
  return found.length > 0
}

/**
 * An engine-only playbook: no seats, no strategy, no prompts. Its phases are engine steps. When they name
 * exactly an engine program (config/engine-operations.mjs: the full verification) it resolves runnable,
 * `engineProgram` naming it, and the supervisor starts it as one run (full-verification-run.mjs). Any other
 * sequence resolves for config:check, preview and the panel's lists with one blocker: a start is refused
 * before anything is reserved (supervisor.mjs start, launch.mjs reserveRun). Preflight never probes a harness.
 */
export function resolveEngineOnly (playbook, { errors, runOptions, project, infrastructure }) {
  const options = Object.keys(runOptions ?? {})
  if (options.length) err(errors, `an engine-only playbook takes no run options (${options.join(', ')}): it has no seats, budgets or workspace to set`, playbook.file, '/runOptions')
  const seen = new Set()
  for (const phase of playbook.phases) {
    if (seen.has(phase.id)) err(errors, `duplicate phase id "${phase.id}"`, playbook.file, '/phases')
    seen.add(phase.id)
  }
  if (errors.length) return { ok: false, errors }
  const operations = [...new Set(playbook.phases.map((p) => p.engine))]
  const engineProgram = engineProgramOf(playbook.phases)
  // Named as a seat playbook's are (resolve-snapshot.mjs configContributions).
  const configInputs = {
    [`playbook ${playbook.id}`]: playbook.hash,
    ...(project ? { [`project configuration ${project.id}`]: project.hash } : {}),
    'seat-access policy': sha256(`fence:${JSON.stringify(FENCE_POLICY)}`)
  }
  const resolved = {
    kind: ENGINE_ONLY,
    fence: { ...FENCE_POLICY },
    infrastructure,
    tactic: null,
    runOptions: {},
    parameterDefinitions: { seats: [], models: [], intents: [], budgetCaps: {}, repairCap: 0, release: null },
    playbook: { id: playbook.id, version: playbook.version, title: playbook.title ?? null, description: playbook.description ?? null, file: playbook.file, hash: playbook.hash },
    strategy: null,
    intent: null,
    participants: {},
    roles: {},
    phases: playbook.phases.map((p) => ({ id: p.id, title: p.title ?? null, engine: p.engine })),
    prompts: {},
    contracts: null,
    budgets: {},
    checks: { requirement: 'none', target: null, boundToRevision: true },
    engineProgram,
    liveExecution: engineProgram ? { eligible: true, blockers: [] } : {
      eligible: false,
      blockers: [{
        kind: 'engine-only-unsupported',
        reason: `the engine does not execute engine steps other than its programs (operations: ${operations.join(', ')}; programs: ${Object.entries(ENGINE_PROGRAMS).map(([id, ops]) => `${id} = ${ops.join(', ')}`).join('; ')}); this playbook can be resolved and previewed, not started`,
        remedy: 'name exactly the operations of an engine program in its phases; no harness is probed and nothing is spent',
        file: playbook.file
      }]
    },
    configHash: sha256(Object.values(configInputs).sort().join('\n')),
    configInputs,
    resolvedAt: new Date().toISOString()
  }
  return { ok: true, resolved: deepFreeze(resolved), errors: [] }
}
