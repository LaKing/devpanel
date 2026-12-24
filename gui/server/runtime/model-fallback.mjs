import { connectionKey, preflight } from '../config/preflight.mjs'
import { parseRetryAfter } from './failure.mjs'

const wire = m => m?.wire ?? m?.model
export const sameModel = (a, b) => Boolean(a?.id && a.id === b?.id) || Boolean(wire(a) && wire(a) === wire(b))

/** Verified alternatives with comparable context, preferring another quota pool. */
export async function fallbackCandidates ({ models, current, excluded = [], allowedModels = null, hashes = null, availability, harnesses = null, coordinator = false, effort = null }) {
  const original = models.find(m => m.id === current.id)
  const minimumContext = current.contextWindow ?? original?.contextWindow ?? 0
  const occupied = excluded.map(m => typeof m === 'string' ? (models.find(v => v.id === m) ?? { id: m }) : m).filter(Boolean)
  const candidates = []
  for (const model of models) {
    if (allowedModels !== null && !allowedModels.includes(model.id)) continue
    if (hashes && (!hashes[model.id] || hashes[model.id] !== model.hash)) continue
    if (!wire(model) || sameModel(model, current) || occupied.some(m => sameModel(m, model)) || model.verification?.status !== 'verified') continue
    if (effort && model.efforts?.length && !model.efforts.includes(effort)) continue
    if (harnesses && !harnesses[model.harness]?.invoke) continue
    if (coordinator && !['claude', 'codex'].includes(model.harness)) continue
    if (minimumContext && (!model.contextWindow || model.contextWindow < minimumContext)) continue
    if (await availability?.check(model.id)) continue
    candidates.push(model)
  }
  return candidates.sort((a, b) => Number(connectionKey(a) === connectionKey(current)) - Number(connectionKey(b) === connectionKey(current)) ||
    Number(b.harness === current.harness) - Number(a.harness === current.harness) || (b.contextWindow ?? 0) - (a.contextWindow ?? 0) || a.id.localeCompare(b.id))
}

export function createQuotaFallback ({ loadModels, availability, probeFor, root }) {
  return async ({ engine, role, spec }) => {
    // The supervisor installs this callback only on opted-in auditor
    // seats. Library clients can also supply it directly to a custom engine.
    if (engine.run.modelOverrides?.[role] || (engine.snapshot.fallbackModels && !allowsAuditorFallback(engine.snapshot, role))) return null
    // Include the original assignments as well as running replacements, even
    // when an alias of their wire model is available on another connection.
    const excluded = [...Object.keys(engine.run.participants).filter(r => r !== role).map(r => engine.participantSpec(r).model),
      ...Object.entries(engine.snapshot.participants).filter(([r]) => r !== role).map(([, p]) => p.model),
      ...(engine.run.modelSubstitutions ?? []).filter(s => s.role !== role).flatMap(s => [s.from, s.to]),
      ...(engine.run.failures ?? []).filter(f => f.class === 'quota').map(f => f.model)]
    const candidates = await fallbackCandidates({ models: await loadModels(), current: spec.model, excluded, allowedModels: engine.snapshot.fallbackModels ?? null, hashes: engine.snapshot.fallbackHashes, effort: engine.snapshot.fallbackModels ? spec.effort : null, availability,
      harnesses: engine.harnesses, coordinator: spec.coordinationOnly === true })
    // At most one extra paid probe. An unsuccessful alternate leaves the
    // original stop and its evidence intact.
    for (const model of candidates.slice(0, 1)) {
      if (engine.controller.signal.aborted) return null
      const replacement = replacementFor(model, spec)
      const probe = probeFor(engine.harnesses)
      let result
      try {
        result = await preflight({ ...engine.snapshot, participants: { [role]: { ...spec, ...replacement } }, liveExecution: { eligible: true, blockers: [] } },
          { probe, root, projectPath: engine.projectPath, signal: engine.controller.signal })
      } catch (error) { result = { launchReady: false, error: error.message } }
      engine.run.modelFallbackChecks ??= []
      const check = { at: engine.clock.iso(), role, model: model.id, result, usage: probe.spent ?? null }
      engine.run.modelFallbackChecks.push(check)
      if (probe.spent) {
        engine.run.budgets.used.costUsd = (engine.run.budgets.used.costUsd ?? 0) + (probe.spent.costUsd ?? 0)
        engine.run.budgets.used.tokens = (engine.run.budgets.used.tokens ?? 0) + (probe.spent.tokens ?? 0)
      }
      await engine.persist({ type: 'model-fallback-check', ...check })
      if (result.launchReady === true && !await availability?.check(model.id)) return { ...replacement, preflight: check }
      const failure = result.failures?.find(f => f.level === 'modelAccess' && f.access === 'quota')
      if (failure) await availability?.recordExhausted?.({ modelId: model.id, harness: model.harness,
        reason: failure.message, retryAfterMs: parseRetryAfter(failure.message), runId: engine.runId, role })
    }
    return null
  }
}

function replacementFor (model, spec) {
  return {
    model: {
      id: model.id, wire: model.model, harness: model.harness, profile: model.profile ?? 'default',
      endpointRef: model.endpointRef ?? null, credentialRef: model.credentialRef ?? null, account: model.account ?? null,
      verification: model.verification, file: model.file, hash: model.hash, pricing: model.pricing ?? null, contextWindow: model.contextWindow ?? null
    },
    effort: (model.efforts ?? []).includes(spec.effort) ? spec.effort : model.defaultEffort ?? null
  }
}

export const allowsAuditorFallback = (snapshot, role) =>
  /^auditor-[1-9]\d*$/.test(role) && Boolean(snapshot.fallbackModels?.length && snapshot.participants?.[role]) &&
  !snapshot.roles?.[role]?.writesCode && !snapshot.participants[role].writesCode &&
  !snapshot.runOptions?.participants?.[role]?.model

export async function alternateAuditor ({ snapshot, role, occupied = [], loadModels, availability, harnesses }) {
  if (!allowsAuditorFallback(snapshot, role)) return null
  const spec = snapshot.participants[role]
  const [next] = await fallbackCandidates({
    models: await loadModels(), current: spec.model, effort: spec.effort, hashes: snapshot.fallbackHashes,
    excluded: [...Object.values(snapshot.participants).map(p => p.model), ...occupied],
    allowedModels: snapshot.fallbackModels, availability, harnesses
  })
  return next ?? null
}

// Scope successful probes to this preflight only. Re-evaluate the entire
// assignment without paying twice for unchanged connections.
function probesForAssignment (probe) {
  const prior = new Map()
  return async (harness, options) => {
    const key = JSON.stringify([connectionKey({ ...options, harness }), options.depth, options.hygiene])
    const result = prior.get(key)
    if (result?.authentication?.status === 'ok' && options.models.every(m => result.modelAccess?.[m]?.status === 'ok')) return result
    const next = await probe(harness, options)
    prior.set(key, next)
    return next
  }
}

// Keep the resolved playbook immutable. A hold or a probe can trigger one
// alternative per seat. Only a successful preflight installs the overrides.
export async function auditorPreflight ({ reservation, harnesses, availability, loadModels, options }) {
  const snapshot = reservation.resolution.resolved
  if (!snapshot.fallbackModels?.length) return preflight(snapshot, options)
  const participants = { ...snapshot.participants }
  const overrides = {}
  const run = reservation.run
  const eligible = { ...options, probe: probesForAssignment(options.probe) }
  const excluded = []
  const attempts = []
  async function replace (role, reason) {
    if (!allowsAuditorFallback(snapshot, role) || overrides[role] || options.signal?.aborted) return false
    const spec = participants[role]
    const model = await alternateAuditor({ snapshot, role, occupied: excluded, loadModels, availability, harnesses })
    if (!model) return false
    const replacement = replacementFor(model, spec)
    overrides[role] = replacement
    participants[role] = { ...spec, ...replacement }
    excluded.push(model)
    attempts.push({ role, from: spec.model.id, to: model.id, reason })
    return true
  }
  for (const [role, spec] of Object.entries(participants)) {
    if (allowsAuditorFallback(snapshot, role) && await availability.check(spec.model.id)) {
      if (!await replace(role, 'held')) throw new Error('No eligible fallback for held auditor ' + role)
    }
  }
  const inspect = async () => {
    const result = await preflight({ ...snapshot, participants }, eligible)
    for (const f of result.failures ?? []) {
      if (f.level !== 'modelAccess' || f.access !== 'quota') continue
      const role = f.roles[0]
      const model = participants[role].model
      await availability?.recordExhausted?.({ modelId: model.id, harness: model.harness, reason: f.message,
        retryAfterMs: parseRetryAfter(f.message), runId: reservation.runId, role })
    }
    return result
  }
  let result = await inspect()
  if (!result.cancelled && result.failures?.length && result.failures.every(f => f.level === 'modelAccess' && f.access === 'quota')) {
    for (const f of result.failures) {
      for (const role of f.roles) if (!await replace(role, f.message)) return result
    }
    result = await inspect()
  }
  if (result.launchReady !== true) return result
  if (options.signal?.aborted) return { ...result, launchReady: false, cancelled: true }
  for (const { model } of Object.values(overrides)) {
    if (await availability?.check(model.id)) throw new Error('The alternate auditor is now on hold: ' + model.id)
  }
  if (attempts.length) (run.auditorFallbacks ??= []).push(...attempts)
  for (const [role, replacement] of Object.entries(overrides)) {
    const { model, effort } = replacement
    run.modelOverrides ??= {}
    run.modelOverrides[role] = replacement
    run.modelSubstitutions ??= []
    run.modelSubstitutions.push({ at: reservation.clock.iso(), role, from: snapshot.participants[role].model.id, to: model.id, reason: 'preflight-quota' })
    Object.assign(run.participants[role], { model: model.id, harness: model.harness, profile: model.profile, effort })
  }
  return result
}
