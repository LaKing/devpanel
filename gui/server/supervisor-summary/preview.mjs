// Supervisor summary: a preview as the top-level supervisor is shown it.

/** A preview, without the rendered prompt bodies. */
/*
 * A check target as a decision needs it: which commands, in which tier, gating
 * or not. Their shell text (11k for one project, repeated under testDrive) is
 * the projects/<id>.yaml configuration; the run's check record and
 * get_check_log hold what each command did.
 */
const compactCommand = (c) => ({ id: c.id, ...(c.required === false ? { required: false } : {}), ...(c.kind ? { kind: c.kind } : {}), ...(c.report ? { report: c.report } : {}) })

function compactTarget (target) {
  if (!target || typeof target !== 'object') return target ?? null
  const out = { ...target }
  for (const key of ['commands', 'finallyCommands']) if (Array.isArray(out[key])) out[key] = out[key].map(compactCommand)
  if (out.baselineCache?.environment) out.baselineCache = { ...out.baselineCache, environment: 'configured (a command)' }
  return out
}

export const releaseSummary = (r) => ({runId:r.runId,environment:r.environment,stage:r.stage??null,status:r.status,sha256:r.sha256,sourceRelease:r.sourceRelease??null,checkpointVerified:r.checkpointVerified,...(r.gate?{gate:r.gate}:{}),commands:(r.commands??[]).map(c=>({id:c.id,status:c.status,error:c.error??null}))})

export function summarisePreview (preview) {
  if (!preview?.ok) return preview
  return {
    ok: true,
    // An engine-only playbook (no seats; top-supervisor.mjs never stores such a preview as startable).
    ...(preview.kind ? { kind: preview.kind } : {}),
    configHash: preview.configHash,
    playbook: preview.playbook ? { id: preview.playbook.id, title: preview.playbook.title, description: preview.playbook.description } : null,
    strategy: preview.strategy ? { id: preview.strategy.id, version: preview.strategy.version } : null,
    tactic: preview.tactic ?? null,
    intent: preview.intent ?? null,
    intents: (preview.parameterDefinitions?.intents ?? []).map((i) => ({ id: i.id, title: i.title })),
    runOptions: preview.runOptions ?? {},
    seats: preview.parameterDefinitions?.seats ?? [],
    // The environments by name (release.environments) and what this preview resolved:
    // releasePlan.mode, releaseId and whether it was filled or named.
    release: preview.parameterDefinitions?.release ? { tactic: preview.parameterDefinitions.release.tactic, environments: preview.parameterDefinitions.release.environments, default: preview.parameterDefinitions.release.default ?? null } : null,
    releasePlan: preview.release ?? null,
    prerequisitesBlocking: (preview.prerequisites ?? []).filter((p) => p.category === 'blocking').map((p) => ({ kind: p.kind, detail: p.detail, ...(p.latestGreen !== undefined ? { latestGreen: p.latestGreen } : {}) })),
    participants: (preview.participants ?? []).map((p) => ({ role: p.role, model: p.model, harness: p.connection?.harness ?? null, effort: p.effort, verification: p.verification })),
    phases: (preview.phases ?? []).map((p) => p.kind === 'engine' ? { id: p.id, kind: 'engine', engine: p.engine } : { id: p.id, kind: p.kind, maxRounds: p.loop?.maxRounds ?? null, steps: p.steps.map((s) => `${s.role}:${s.id}`) }),
    workspace: preview.workspace ?? null,
    ...(preview.codingTrees ? { codingTrees: preview.codingTrees } : {}),
    checks: preview.checks ? { ...preview.checks, target: compactTarget(preview.checks.target) } : null,
    modulesTiming: preview.modulesTiming ?? null,
    infrastructure: preview.infrastructure ? { ...preview.infrastructure, ...(preview.infrastructure.testDrive ? { testDrive: compactTarget(preview.infrastructure.testDrive) } : {}) } : null,
    autoClose: preview.autoClose ?? null,
    delivery: preview.delivery ?? null,
    limits: preview.limits ?? null,
    prerequisites: preview.prerequisites ?? [],
    ...(preview.pathOverlap ? { pathOverlap: preview.pathOverlap } : {}),
    ...(preview.moduleLocks ? { moduleLocks: preview.moduleLocks } : {}),
    ...(preview.modulesCoverage ? { modulesCoverage: preview.modulesCoverage } : {}),
    configurationReady: preview.configurationReady,
    liveEligible: preview.liveEligible
  }
}
