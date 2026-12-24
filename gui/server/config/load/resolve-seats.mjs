// Resolution steps: the roles a playbook binds and the participants that fill them.
import { harnessRefusal } from '../../runtime/confinement-policy.mjs'
import { err } from './basics.mjs'

const offHarness = (cfg, id) => cfg.disabledModels?.has(id) ? ` (its harness, ${cfg.disabledModels.get(id)}, is disabled in the host settings; override this playbook in host-config/playbooks/)` : ''

export function checkRoles ({ errors, runOptions, playbook, strategy }) {
  // Roles bound exactly once, no extras, at most one writer.
  const roles = Object.keys(strategy.roles)
  for (const role of Object.keys(runOptions.participants ?? {})) if (!roles.includes(role)) err(errors, `unknown seat "${role}"`, playbook.file, "/runOptions/participants")
  const bound = Object.keys(playbook.participants)
  for (const role of roles) if (!bound.includes(role) && !strategy.roles[role].optional) err(errors, `role "${role}" is not bound`, playbook.file, '/participants')
  for (const b of bound) if (!roles.includes(b)) err(errors, `"${b}" is not a role in strategy ${strategy.id}`, playbook.file, `/participants/${b}`)
  const writers = roles.filter((r) => strategy.roles[r].writesCode)
  if (writers.includes('coordinator')) err(errors, 'the coordinator delegates source work and cannot be a source writer', strategy.file, '/roles/coordinator/writesCode')
  if (writers.length > 1) err(errors, `strategy declares ${writers.length} code-writing roles; at most one is allowed`, strategy.file, '/roles')
}

export function resolveParticipants ({ cfg, errors, playbook, strategy, platform }) {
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
        ...(playbook.fallbackModels?.length ? { contextWindow: model.contextWindow ?? null } : {}),
        // Its roster price (unhashed, beside the entry): frozen with the run, so a
        // step without a reported cost is estimated at the rate it ran under.
        pricing: model.pricing ?? null
      },
      effort,
      instructions: p.instructions ?? null
    }
  }
  return { participants, blockers }
}
