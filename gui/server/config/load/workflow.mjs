// Checks of a strategy's workflow shape and the narrowing a playbook applies to it.
import { OVERRIDE_ALLOW, OUTPUT_FIELDS, err } from './basics.mjs'

// --- resolution ------------------------------------------------------------

export function applyOverrides (phases, overrides, file, errors) {
  const byId = new Map(phases.map((p) => [p.id, p]))
  const out = JSON.parse(JSON.stringify(phases))
  const outById = new Map(out.map((p) => [p.id, p]))

  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!OVERRIDE_ALLOW.test(key)) {
      err(errors, `override "${key}" is not an overridable path`, file, `/overrides/${key}`)
      continue
    }
    const [phaseId, field] = key.split('.')
    const phase = byId.get(phaseId)
    if (!phase) { err(errors, `override targets unknown phase "${phaseId}"`, file, `/overrides/${key}`); continue }
    if (!phase.loop) { err(errors, `phase "${phaseId}" has no loop to override`, file, `/overrides/${key}`); continue }
    if (typeof value !== 'number' || value < 1) {
      err(errors, `override "${key}" must be a positive integer`, file, `/overrides/${key}`); continue
    }
    outById.get(phaseId).loop[field] = value
  }
  return out
}

export function checkWorkflow (strategy, errors) {
  const steps = []
  const phaseIds = new Set()
  const stepOutputs = new Map()

  for (const phase of strategy.phases) {
    const at = `/phases/${phase.id}`
    if (phaseIds.has(phase.id)) err(errors, `duplicate phase id "${phase.id}"`, strategy.file, at)
    phaseIds.add(phase.id)
    for (const step of phase.loop ? phase.loop.steps : [phase.step]) steps.push({ phase, step })
  }

  // Step ids become folder slugs and are referenced by name, so they must be
  // unique across the whole strategy, not merely within a phase.
  for (const { phase, step } of steps) {
    if (stepOutputs.has(step.id)) {
      err(errors, `duplicate step id "${step.id}"; step ids are referenced by name and must be unique`, strategy.file, `/phases/${phase.id}`)
    }
    stepOutputs.set(step.id, step.output ?? null)
  }

  const seen = new Set()
  for (const { phase, step } of steps) {
    const at = `/phases/${phase.id}`
    if (!strategy.roles[step.role]) {
      err(errors, `step "${step.id}" uses role "${step.role}", which the strategy does not define`, strategy.file, at)
    }

    for (const ref of step.context ?? []) {
      const m = /^steps\.([a-z0-9-]+)\.(response|output)(?:\.([A-Za-z0-9_.]+))?$/.exec(ref)
      if (!m) continue
      const [, target, kind, field] = m
      if (!seen.has(target)) {
        err(errors, `step "${step.id}" references steps.${target}, which does not run before it`, strategy.file, at)
        continue
      }
      if (kind === 'output' && !stepOutputs.get(target)) {
        err(errors, `step "${step.id}" reads steps.${target}.output, but step "${target}" declares no output contract`, strategy.file, at)
      }
      if (kind === 'output' && field && stepOutputs.get(target)) {
        const contract = stepOutputs.get(target)
        const root = field.split('.')[0]
        if (!OUTPUT_FIELDS[contract]?.includes(root)) {
          err(errors, `step "${step.id}" reads steps.${target}.output.${root}, which is not a field of the ${contract} contract`, strategy.file, at)
        }
      }
    }

    // promptFrom must name a step that actually produces a handoff prompt.
    if (step.promptFrom) {
      const m = /^steps\.([a-z0-9-]+)\.output\.prompt$/.exec(step.promptFrom)
      if (!m) {
        err(errors, `promptFrom must name a handoff prompt, got "${step.promptFrom}"`, strategy.file, at)
      } else if (!seen.has(m[1])) {
        err(errors, `promptFrom references steps.${m[1]}, which does not run before it`, strategy.file, at)
      } else if (stepOutputs.get(m[1]) !== 'handoff') {
        err(errors, `promptFrom names steps.${m[1]}.output.prompt, but step "${m[1]}" produces "${stepOutputs.get(m[1]) ?? 'no output'}", not a handoff`, strategy.file, at)
      }
    }

    seen.add(step.id)
  }

  // `concurrent: true` lets consecutive single-step phases run at once (the triage
  // investigators). Their order must change nothing that is recorded: no loop,
  // no transition, no source writer, no revision, and none reads another's output.
  let group = []
  for (const phase of strategy.phases) {
    const at = `/phases/${phase.id}`
    for (const step of phase.loop?.steps ?? []) {
      if (step.concurrent) err(errors, `step "${step.id}" is concurrent inside a loop; only a single-step phase may be (review seats of a consensus round already run at once)`, strategy.file, at)
    }
    const step = phase.step
    if (!step?.concurrent) { group = []; continue }
    if (phase.transitions?.length) err(errors, `step "${step.id}" is concurrent but its phase has transitions; a concurrent step cannot decide where the run goes`, strategy.file, at)
    if (step.recordsRevision) err(errors, `step "${step.id}" is concurrent but records a revision`, strategy.file, at)
    if (strategy.roles[step.role]?.writesCode) err(errors, `step "${step.id}" is concurrent but its role "${step.role}" writes code`, strategy.file, at)
    for (const ref of [...(step.context ?? []), step.promptFrom].filter(Boolean)) {
      const target = /^steps\.([a-z0-9-]+)\./.exec(ref)?.[1]
      if (group.includes(target)) err(errors, `step "${step.id}" is concurrent with step "${target}" and reads its ${ref}; concurrent steps cannot read one another`, strategy.file, at)
    }
    group.push(step.id)
  }

  // Transition targets must exist.
  for (const phase of strategy.phases) {
    for (const t of phase.transitions ?? []) {
      if (t.to === 'await-input' && !(typeof t.question === 'string' && t.question.trim())) {
        err(errors, `phase "${phase.id}" transitions to await-input without a question`, strategy.file, `/phases/${phase.id}/transitions`)
      } else if (t.to === 'ask-owner' && phase.step?.output !== 'triageResult') {
        // What the owner is asked is the triage output's autonomy record; no other step carries one.
        err(errors, `phase "${phase.id}" transitions to ask-owner, which only a triageResult step can do`, strategy.file, `/phases/${phase.id}/transitions`)
      } else if (!['abort', 'await-input', 'ask-owner'].includes(t.to) && !phaseIds.has(t.to)) {
        err(errors, `phase "${phase.id}" transitions to "${t.to}", which is not a phase in this strategy`, strategy.file, `/phases/${phase.id}/transitions`)
      }
    }
  }

  return steps
}
