import { resolveWithRelease } from '../release-selection.mjs'
import { sizingSummary } from './triage-sizing.mjs'
import { evaluate } from './engine.mjs'
import { conflictMessage, headTreeConflict, inspectHeadTrees, usesHeadTrees } from './head-trees.mjs'
import { conflictText, locksModules, UNREADABLE_NEEDS } from './module-locks.mjs'
import { RUN_RECORD_NEEDS } from './launch.mjs'
import { modulesTiming } from './modules-tier.mjs'
import { latestRefusal, refusedSeatPrerequisite } from './refused-seat.mjs'
import { retainedWork as readRetainedWork, checksOutlook } from './retained-work.mjs'

/*
 * Dry-run preview.
 *
 * Reads configuration and renders what a run WOULD do. It performs no side
 * effects at all: no invocation, no authentication probe, no workspace, no run
 * directory, no lock, no step allocation.
 *
 * Values that only exist at runtime are rendered as visible symbolic slots
 * rather than blanked out. An empty string reads as "this template has nothing
 * there", which is a different and misleading claim.
 */

const OPEN = '«'   // «
const CLOSE = '»'  // »

export const symbolic = (ref, note) => `${OPEN}${ref}${note ? ` · ${note}` : ''}${CLOSE}`

/** Which context references can be resolved before anything has run. */
function knownContext (issue, project, playbook) {
  return {
    issue: {
      name: issue?.name ?? null,
      openedOn: issue?.openedOn ?? null,
      path: issue?.path ?? null,
      project: issue?.project ?? project?.id ?? null
    },
    project: { id: project?.id ?? null, path: project?.path ?? null },
    playbook: { id: playbook.id, title: playbook.title, description: playbook.description ?? null },
    // A sized issue's triage decision (issue.json `sizing`); unsized, the slot says where it comes from.
    ...(issue?.sizing ? { sizing: sizingSummary(issue.sizing) } : {})
  }
}

const resolvePath = (ctx, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), ctx)

/** Describe where a runtime-only value will come from, so the slot is informative. */
function describeRef (ref, stepsById) {
  const step = /^steps\.([a-z0-9-]+)\./.exec(ref)
  if (step) {
    const producer = stepsById.get(step[1])
    return producer ? `produced at runtime by the ${producer.role} in step "${step[1]}"` : 'produced at runtime'
  }
  if (ref.startsWith('acceptanceCriteria')) return 'recorded by the coordinator during triage'
  if (ref.startsWith('findings.outstanding')) return 'from the latest review'
  if (ref.startsWith('findings.plan')) return 'substantial findings raised while the plan was under review'
  if (ref === 'plan.current') return 'the latest plan the author produced, revisions included'
  if (ref === 'plan.approved') return 'the plan the auditor approved, tied to that audit'
  if (ref.startsWith('revision.current')) return 'fingerprint of the candidate, once one exists'
  if (ref.startsWith('checks.latest')) return 'result of the most recent check run'
  if (ref === 'sizing') return "the issue's triage sizing (issue.json sizing: size, each seat's sentence, affected modules), frozen into the run's window"
  return 'not known until the run starts'
}

function renderTemplate (body, ctx, stepsById) {
  const slots = []
  const text = body.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_, ref) => {
    const value = resolvePath(ctx, ref)
    if (value === undefined || value === null) {
      const note = describeRef(ref, stepsById)
      slots.push({ ref, note })
      return symbolic(ref, note)
    }
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  })
  return { text, slots }
}

function indexSteps (phases) {
  const map = new Map()
  for (const phase of phases) {
    for (const step of phase.loop ? phase.loop.steps : [phase.step]) map.set(step.id, { ...step, phase: phase.id })
  }
  return map
}

/**
 * @param issue    optional issue descriptor, so issue-scoped placeholders resolve
 * @param project  optional { id, path }
 * @param pathOverlap  optional ({ deliveryAction }) => the reading of runtime/path-overlap.mjs; read-only, and without it a preview reads configuration alone
 * @param runRecords  optional () => launch.mjs unreadableRunRecords: the issue's run records that cannot be read
 * @param modulesCoverage  optional (target) => the reading of runtime/modules-coverage.mjs: what the modules tier would test
 * @param refusedSeat  optional () => the issue's latest recorded refusal (runtime/refused-seat.mjs); read from issue.path by default
 * @param retainedWork optional ({ resolved, coverage }) => what a follow-up start would build on (runtime/retained-work.mjs); read from issue.path by default
 */
export async function previewRun ({ playbookId, configRoot, issue = null, project = null, deliveryActions = null, runOptions = {}, platform = undefined, pathOverlap = null, selectRelease = null, moduleLocks = null, runRecords = null, modulesCoverage = null, cyclePreview = null, refusedSeat = issue?.path ? () => latestRefusal(issue.path) : null, retainedWork = issue?.path ? (args) => readRetainedWork({ issuePath: issue.path, ...args }) : null } = {}) {
  // A production release with no named releaseId is filled from the issues
  // (release-selection.mjs selectStagedRelease), the same way the start fills it.
  const resolution = await resolveWithRelease(playbookId, { root: configRoot, runOptions, projectId: project?.id ?? issue?.project, platform }, selectRelease)
  if (!resolution.ok) return { ok: false, errors: resolution.errors }

  const r = resolution.resolved
  if (r.kind === 'engine-only') {
    const engine = previewEngineOnly(r)
    // The full verification's program (full-verification-run.mjs preview): the projects it would verify, what changed in
    // them since the last verification and the live runs its freeze would pause. Only the panel process reads those.
    if (r.engineProgram !== 'full-verification') return engine
    const cycle = cyclePreview
      ? await Promise.resolve().then(() => cyclePreview()).catch((error) => ({ error: error.message }))
      : { unread: 'read by the panel process only: the command-line preview carries neither the change list nor the runs the freeze would pause' }
    const prerequisites = [...engine.prerequisites, ...cyclePrerequisites(cycle)]
    return { ...engine, cycle, prerequisites, configurationReady: !prerequisites.some((p) => p.category === 'blocking') }
  }
  const stepsById = indexSteps(r.phases)
  const ctx = knownContext(issue, project, r.playbook)

  // --- participants -------------------------------------------------------
  const participants = Object.entries(r.participants).map(([role, p]) => ({
    role,
    writesCode: p.writesCode,
    model: p.model.id,
    wireModel: p.model.wire,
    connection: {
      harness: p.model.harness,
      profile: p.model.profile,
      account: p.model.account ?? null,
      endpointRef: p.model.endpointRef,
      credentialRef: p.model.credentialRef,
      label: p.model.profile && p.model.profile !== 'default' ? `${p.model.harness}[${p.model.profile}]` : p.model.harness
    },
    effort: p.effort,
    // Declared, not probed — a preview never authenticates.
    verification: p.model.verification?.status ?? 'unverified',
    liveAuthentication: symbolic('authentication', 'not probed by a preview')
  }))

  // --- phases -------------------------------------------------------------
  const describeStep = (step) => {
    const promptSource = step.promptFrom
      ? {
          kind: 'authored-at-runtime',
          by: stepsById.get(/^steps\.([a-z0-9-]+)\./.exec(step.promptFrom)?.[1])?.role ?? 'another participant',
          from: step.promptFrom,
          // The prompt for this turn is written by the coordinator during the run,
          // so it cannot be previewed — only its origin can.
          slot: symbolic(step.promptFrom, 'prompt authored at runtime; not previewable'),
          // What the engine appends regardless of what the author wrote.
          engineAppends: ['every context item below, verbatim', step.output ? `the ${step.output} contract definition` : null, 'the current revision, once one exists', 'the run-owned scratch directory'].filter(Boolean)
        }
      : { kind: 'template', template: step.prompt }

    return {
      id: step.id,
      role: step.role,
      participant: r.participants[step.role]?.model?.id ?? null,
      when: step.when ?? null,
      output: step.output ?? null,
      outputSlot: step.output ? symbolic(`${step.id}.output`, `${step.output} produced at runtime`) : null,
      recordsRevision: Boolean(step.recordsRevision),
      concurrent: step.concurrent === true,
      promptSource,
      context: (step.context ?? []).map((ref) => {
        const value = resolvePath(ctx, ref)
        return value === undefined || value === null
          ? { ref, availability: 'runtime', slot: symbolic(ref, describeRef(ref, stepsById)) }
          : { ref, availability: 'now' }
      })
    }
  }

  const phases = r.phases.map((phase, index) => ({
    order: index + 1,
    id: phase.id,
    title: phase.title ?? null,
    kind: phase.loop ? 'loop' : 'step',
    // Guarded by the release plan (staging-then-production's production half).
    ...(phase.when ? { when: phase.when, runs: evaluate(phase.when, { release: r.release ?? {} }) } : {}),
    loop: phase.loop
      ? { maxRounds: phase.loop.maxRounds, until: phase.loop.until, onExhausted: phase.loop.onExhausted }
      : null,
    steps: (phase.loop ? phase.loop.steps : [phase.step]).map(describeStep),
    // await-input pauses for an operator answer; it is not an outcome.
    branches: (phase.transitions ?? []).map((t) => ({ when: t.when, to: t.to, outcome: t.to === 'await-input' ? 'pauses for a decision' : t.to === 'ask-owner' ? 'ends and asks the issue owner before any work starts' : (t.outcome ?? 'unresolved'), question: t.question ?? null }))
  }))

  // --- strategy-owned prompts --------------------------------------------
  const prompts = {}
  for (const [name, ref] of Object.entries(r.prompts)) {
    const { text, slots } = renderTemplate(ref.body ?? await readBody(ref.file), ctx, stepsById)
    prompts[name] = { file: ref.file, hash: ref.hash, rendered: text, symbolicSlots: slots }
  }

  // --- prerequisites ------------------------------------------------------
  const prerequisites = []
  for (const b of r.liveExecution.blockers) {
    // No green staging release matches: the sentence, and the latest green release the page can offer.
    if (b.kind === 'no-green-staging') { prerequisites.push({ category: 'blocking', kind: b.kind, detail: b.reason, remedy: b.remedy ?? null, latestGreen: b.latestGreen ?? null, file: b.file }); continue }
    prerequisites.push({ category: 'blocking', kind: b.kind ?? (b.model ? 'unverified-model' : 'release-configuration'), detail: b.kind ? `${b.role}: ${b.model} — ${b.reason}. ${b.remedy ?? ''}`.trim() : b.model ? `${b.role}: ${b.model} ${b.reason}. Verify the roster entry before starting.` : b.reason, file: b.file })
  }
  if (r.checks.requirement === 'required' && !r.checks.target) {
    prerequisites.push({ category: 'blocking', kind: 'checks-unsatisfiable', detail: 'Checks are required, but no check target is configured. Configure a target before starting.' })
  }
  if (r.autoClose.minimumVerification === 'verified' && (!r.checks.target || r.workspace.isolation === 'in-place')) {
    prerequisites.push({
      kind: 'closure-unreachable',
      category: 'outcome',
      detail: r.workspace.isolation === 'in-place'
        ? 'Automatic closure requires passed checks, but checks are not run for in-place work (they rebuild base plus patch, which in-place work has neither of). Agents can work and incur costs, but agreement alone will leave the issue unresolved. Use an isolated worktree, or a policy allowing review-only closure.'
        : 'Automatic closure requires passed checks, but no check target is configured. Once startup blockers are resolved, agents can work and incur costs, but agreement alone will leave the issue unresolved. Configure checks or explicitly choose a policy allowing review-only closure.'
    })
  }
  if (r.workspace.isolation === 'in-place') {
    prerequisites.push({
      kind: 'in-place-workspace',
      category: 'information',
      status: 'chosen',
      detail: 'Work happens directly in the project checkout: no isolated worktree and no patch. Edits land in the live tree as they are made, a failed or cancelled turn can leave partial edits there, and the panel never removes the checkout. Delivery is recorded as "in-place"; the base and symlink settings do not apply.'
    })
  }
  if (r.completion.delivery.action !== 'none' && r.workspace.isolation !== 'in-place') {
    const action = r.completion.delivery.action
    const available = deliveryActions === null ? null : deliveryActions.includes(action)
    if (action === 'apply-to-source') prerequisites.push({
      kind: 'source-delivery', category: 'information', status: 'chosen',
      detail: `Starting this run authorizes the engine to apply the approved patch to ${project?.path ?? 'the selected project checkout'} and the bound Git-owner checkouts behind materialized symlinks, then verify the combined source before resolving. Source drift blocks application; the patch remains available to apply manually or rerun. Changed files under materialized symlinks are dispatched to their bound Git-owner checkouts, with repository locks and composition verification; source indexes and history are preserved.`
    })
    prerequisites.push({
      kind: 'delivery-provider',
      category: available === false ? 'blocking' : 'information',
      status: available === true ? 'available' : available === false ? 'unavailable' : 'unknown',
      detail: available === true
        ? `Delivery is configured: ${action === 'worktree-diff' ? 'the panel saves a patch in the run artifacts' : action === 'commit' ? 'the candidate is committed on a devpanel/ branch; integration is a separate, approved step' : action}.`
        : available === false
          ? `The panel has no delivery provider for "${action}". Choose a supported delivery action before starting.`
          : `Delivery action "${action}" requires a provider supplied by the run launcher; this standalone preview cannot check it.`
    })
  }
  // Information, whatever it says: it never makes the configuration unready.
  const overlap = pathOverlap ? await pathOverlap({ deliveryAction: r.workspace.isolation === 'in-place' ? 'in-place' : r.completion.delivery.action }) : null
  if (overlap?.state === 'overlap' || overlap?.state === 'unknown') {
    prerequisites.push({ kind: 'path-overlap', category: 'information', status: overlap.state === 'overlap' || overlap.possible.length ? 'warning' : 'unknown', detail: overlap.detail })
  }
  // What the modules tier would test (modules-coverage.mjs): information, like path-overlap. A drive that tests
  // nothing gates inconclusive, so the warning comes before the start; `tests` adds nothing.
  const coverage = modulesCoverage ? await Promise.resolve().then(() => modulesCoverage(r.checks.target)).catch((error) => ({ state: 'unavailable', detail: error.message })) : null
  if (['nothing', 'unknown', 'unavailable'].includes(coverage?.state)) {
    prerequisites.push({ kind: 'modules-coverage', category: 'information', status: coverage.state === 'nothing' ? 'warning' : 'unknown', detail: coverage.detail })
  }
  const codingTrees = project?.path && usesHeadTrees(r.workspace) ? await inspectHeadTrees(project.path, r.workspace) : null
  if (codingTrees) {
    const module = headTreeConflict(codingTrees.active, issue?.sizing?.affectedModules ?? [])
    if (codingTrees.unavailable || module) prerequisites.push({
      kind: 'head-tree', category: 'information', status: 'occupied', detail: codingTrees.unavailable ?? conflictMessage(module)
    })
    if (codingTrees.expired?.length) prerequisites.push({
      kind: 'head-tree-expired', category: 'information', status: 'warning',
      detail: 'HEAD protection expired for ' + codingTrees.expired.join(', ') + '. Review local edits there before starting. The working tree includes those paths again.'
    })
  }
  // The module pool (module-locks.mjs): a module the issue's triage named that another live run
  // holds refuses a coding playbook's start until that run ends; the preview names the holder.
  const locks = moduleLocks && locksModules(r) ? await Promise.resolve().then(moduleLocks).catch((error) => ({ unavailable: error.message, ...(error.code ? { code: error.code } : {}), ...(error.resolvableBy ? { resolvableBy: error.resolvableBy } : {}) })) : null
  if (locks?.unavailable) prerequisites.push({ kind: 'module-lock', category: 'information', status: 'unknown', detail: locks.unavailable, ...(locks.code ? { code: locks.code } : {}), ...(locks.resolvableBy ? { resolvableBy: locks.resolvableBy } : {}) })
  if (locks?.conflicts?.length) {
    // Information, like path-overlap: occupancy is not a configuration fault, and the start's own refusal is retryable.
    // One that rests on a record nobody can read does not end by itself, and says who clears it.
    const unreadable = locks.conflicts.find((c) => c.unreadable)?.unreadable
    prerequisites.push({ kind: 'module-lock', category: 'information', status: 'occupied', detail: `${locks.conflicts.map(conflictText).join('; ')}: ${unreadable ? `a start is refused until ${UNREADABLE_NEEDS}` : 'the start waits until that run ends (retryable; the supervisor\'s ready queue shows blockedBy module-lock)'}`, ...(unreadable ? { code: unreadable.code, resolvableBy: 'operator' } : {}), holders: locks.conflicts })
  }
  const brokenRuns = runRecords ? await runRecords() : []
  if (brokenRuns.length) {
    prerequisites.push({ kind: 'run-record', category: 'information', status: 'warning', detail: `${brokenRuns.map((b) => `${b.file} of run ${b.runId} cannot be read (${b.error})`).join('; ')}: a start is refused until ${RUN_RECORD_NEEDS}`, code: 'RUN_RECORD_UNREADABLE', resolvableBy: 'operator', records: brokenRuns })
  }
  // The issue's latest run recorded a provider refusal on a seat this start fills with the same
  // model (refused-seat.mjs): information only, it never makes the configuration unready.
  const refusal = refusedSeat ? await Promise.resolve().then(refusedSeat).catch(() => null) : null
  const refused = refusedSeatPrerequisite(refusal, r.participants)
  if (refused) prerequisites.push(refused)
  // What a follow-up start would build on (retained-work.mjs): information only, it never makes the
  // configuration unready, and it reads, never writes. A failure to read it is said, not hidden.
  const retained = retainedWork ? await Promise.resolve().then(() => retainedWork({ resolved: r, coverage, projectId: project?.id ?? issue?.project ?? null })).catch((error) => ({ state: 'unavailable', detail: error.message })) : null
  prerequisites.push({
    kind: 'not-probed',
    category: 'information',
    status: 'pending',
    detail: 'Starting runs paid preflight checks for installation, authentication and model access. This preview invokes nothing.'
  })

  return {
    ok: true,
    runOptions: r.runOptions,
    parameterDefinitions: r.parameterDefinitions,
    playbook: r.playbook,
    strategy: r.strategy,
    tactic: r.tactic ?? null,
    // Where a staging or deployment run releases, and the releaseId production promotes (filled or named).
    release: r.release ?? null,
    intent: r.intent && { id: r.intent.id, title: r.intent.title, description: r.intent.description, source: r.intent.source, steps: Object.keys(r.intent.guidance) },
    participants,
    phases,
    prompts,
    checks: r.checks,
    // When the modules tier drives (every-revision beside the reviews, or approved), null for any other target.
    modulesTiming: modulesTiming(r.checks.target),
    // Whether checks run for this start, and their timing only when they do (retained-work.mjs checksOutlook).
    checksOutlook: checksOutlook(r, coverage, project?.id ?? issue?.project ?? null),
    infrastructure: r.infrastructure,
    autoClose: r.autoClose,
    delivery: { ...r.completion.delivery, destination: r.completion.delivery.action === 'apply-to-source' ? project?.path ?? null : null },
    completion: { requires: r.completion.requires, onFailure: r.completion.onFailure },
    limits: { budgets: r.budgets, rounds: phases.filter((p) => p.loop).map((p) => ({ phase: p.id, maxRounds: p.loop.maxRounds })) },
    workspace: r.workspace,
    reviewPolicy: r.reviewPolicy,
    configHash: r.configHash,
    configInputs: r.configInputs,
    prerequisites,
    ...(overlap ? { pathOverlap: overlap } : {}),
    ...(locks ? { moduleLocks: locks } : {}),
    ...(codingTrees ? { codingTrees } : {}),
    ...(coverage ? { modulesCoverage: coverage } : {}),
    ...(retained ? { retainedWork: retained } : {}),
    configurationReady: !prerequisites.some((p) => p.category === 'blocking'),
    liveEligible: r.liveExecution.eligible
  }
}

/**
 * An engine-only playbook (config/load.mjs resolveEngineOnly): its engine phases and why it cannot start.
 * No seats, models, prompts or paid preflight to describe, and nothing about a workspace or checks is read.
 */
function previewEngineOnly (r) {
  // A runnable engine program has no blocker: nothing is spent and no harness is probed.
  const prerequisites = r.liveExecution.blockers.map((b) => ({ category: 'blocking', kind: b.kind, detail: `${b.reason}. ${b.remedy ?? ''}`.trim(), file: b.file }))
  return {
    ok: true,
    kind: r.kind,
    runOptions: r.runOptions,
    parameterDefinitions: r.parameterDefinitions,
    playbook: r.playbook,
    strategy: null,
    tactic: null,
    release: null,
    intent: null,
    participants: [],
    phases: r.phases.map((phase, index) => ({ order: index + 1, id: phase.id, title: phase.title ?? null, kind: 'engine', engine: phase.engine, loop: null, steps: [], branches: [] })),
    prompts: {},
    checks: r.checks,
    limits: { budgets: {}, rounds: [] },
    configHash: r.configHash,
    configInputs: r.configInputs,
    prerequisites,
    configurationReady: !prerequisites.some((p) => p.category === 'blocking'),
    liveEligible: r.liveExecution.eligible
  }
}

/**
 * What the cycle's reading says about starting it (full-verification-run.mjs preview). A cycle whose scope cannot be decided
 * refuses to start (FULL_VERIFICATION_SCOPE_UNREADABLE); a change list that could not be computed stops nothing.
 */
function cyclePrerequisites (cycle) {
  if (cycle.scope === null && cycle.error) return [{ category: 'blocking', kind: 'cycle-scope-unreadable', detail: `The full verification would not start now: ${cycle.error}` }]
  if (cycle.changes?.state !== 'failed') return []
  return [{ category: 'information', kind: 'change-list-unavailable', status: 'unknown', detail: `What changed since the last verification could not be read (${cycle.changes.error}). The run can still be started: the cycle does not need this list.` }]
}

async function readBody (file) {
  const { readFile } = await import('node:fs/promises')
  return readFile(file, 'utf8')
}
