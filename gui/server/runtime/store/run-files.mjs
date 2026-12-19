// A run's durable files: run.json, the resolved snapshot, prompts, outputs and the baseline. Writes are write-then-rename.
import { legacyJournalDisposition } from '../legacy-journal.mjs'
import { writeJson, appendDurable } from '../persistence.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { systemClock } from '../clock.mjs'
import { WALL_CLOCK_RULE } from '../wall-clock.mjs'
import { locksModules } from '../module-locks.mjs'
import { runDir, readJson } from './paths.mjs'
import { inspectRunJournal, inspectJournalReadOnly } from './journal.mjs'

/**
 * Freeze the configuration a run executes, embedding the actual prompt bytes.
 * Paths and hashes are not enough to render from: a hash cannot be un-hashed, and
 * a template can be edited or deleted mid-run. The hashes stay, to prove the
 * snapshot matches what was on disk when the run started.
 */
export async function buildSnapshot (resolved) {
  const prompts = {}
  for (const [name, ref] of Object.entries(resolved.prompts)) {
    prompts[name] = {
      file: ref.file,
      hash: ref.hash,
      body: await fs.readFile(ref.file, 'utf8')
    }
  }
  // Role instructions are embedded for the same reason prompts are: a path is not
  // something a run can render from three hours later.
  const participants = structuredClone(resolved.participants)
  for (const p of Object.values(participants)) {
    if (p.instructions) {
      try { p.instructionsBody = await fs.readFile(p.instructions, 'utf8') } catch { p.instructionsBody = null }
    } else {
      p.instructionsBody = null
    }
  }

  // The output contracts are embedded too. A turn is told the DEFINITION of the
  // shape it must return, and that text must come from the same frozen bytes
  // the validator judges it against, not from whatever the schema file says
  // later.
  let contracts = resolved.contracts ? { ...resolved.contracts, defs: null } : null
  if (resolved.contracts?.file) {
    try {
      contracts.defs = JSON.parse(await fs.readFile(resolved.contracts.file, 'utf8')).$defs ?? null
    } catch { contracts.defs = null }
  }

  return { ...structuredClone(resolved), participants, prompts, contracts, snapshotOf: resolved.configHash }
}

export async function initRun (issuePath, { runId, issue, resolved, clock = systemClock, supervisorLaunchId = null }) {
  const dir = runDir(issuePath, runId)
  await fs.mkdir(path.join(dir, 'outputs'), { recursive: true })
  await fs.mkdir(path.join(dir, 'artifacts'), { recursive: true })

  await writeJson(path.join(dir, 'resolved-playbook.json'), await buildSnapshot(resolved))

  const participants = {}
  for (const [role, p] of Object.entries(resolved.participants)) {
    participants[role] = {
      role,
      model: p.model.id,
      harness: p.model.harness,
      profile: p.model.profile,
      effort: p.effort,
      sessionAssignment: null,
      session: null,
      state: 'uninitialised',
      pendingInvocation: null,
      turns: 0
    }
  }

  const run = {
    runId,
    ...(supervisorLaunchId ? { supervisorLaunchId } : {}),
    issue,
    playbook: {
      id: resolved.playbook.id,
      version: resolved.playbook.version,
      // An engine-only playbook (config/load.mjs) binds no strategy.
      strategy: resolved.strategy?.id ?? null,
      strategyVersion: resolved.strategy?.version ?? null,
      intent: resolved.intent?.id ?? null,
      // The EXACT configuration this run was cut from, not just its name and a
      // version number a person has to remember to raise. Editing a playbook's
      // YAML changes this and nothing else about it, so later statistics group
      // the edited configuration apart instead of silently rewriting what the
      // older runs were runs OF.
      configHash: resolved.configHash ?? null,
      // Whether this configuration writes code (records revisions), for readers that outlive its playbook (handoffs.mjs).
      writesCode: locksModules(resolved)
    },
    status: 'pending',
    outcome: null,
    blockedReason: null,
    startedAt: clock.iso(),
    endedAt: null,
    workspace: { isolation: null, path: null, baseCommit: null, state: 'pending' },
    participants,
    phase: { id: null, round: 0, stepId: null },
    steps: [],
    revisions: [],
    approvals: [],
    checkResults: [],
    outstandingFindings: [],
    budgets: { limits: resolved.budgets, used: { steps: 0 } },
    failures: [],
    failure: null,
    pause: null,
    // Time actually spent waiting on agents, kept apart from wall clock: a run
    // that took an hour of which four minutes were agents is a different problem
    // from one that was busy the whole time.
    timing: { agentMs: 0, abandonedMs: 0, unknownSteps: 0 },
    // Turns that ran and never answered: their time counts against the wall
    // clock (wall-clock.mjs). A record without these two predates the rule.
    interruptedTurns: [],
    wallClockRule: WALL_CLOCK_RULE,
    delivery: null,
    closure: null,
    recovery: { required: false, reason: null, detectedAt: null }
  }

  await appendDurable(path.join(dir, 'events.jsonl'), '', { flag: 'wx' })
  await writeJson(path.join(dir, 'run.json'), run)
  return run
}

/** A pause's id: its own, or for one recorded before pauses had ids, the same derived one every reader uses. */
export const pauseIdOf = (runId, pause) => pause?.id ?? (pause ? 'legacy-' + crypto.createHash('sha256').update(JSON.stringify([runId, pause])).digest('hex') : null)

export async function readRun (issuePath, runId) {
  const run = await readJson(path.join(runDir(issuePath, runId), 'run.json'))
  if (run.pause && !run.pause.id) run.pause.id = pauseIdOf(runId, run.pause)
  const { events, ...journal } = await inspectRunJournal(issuePath, runId)
  return journalOverlay(run, journal)
}

/**
 * What a journal reading adds to a run record, the same for the run detail (readRun, which inspects and may
 * publish a finding) and the list summary (readJournalFinding, which only reads): a damaged journal is a
 * recovery, dated by the run's own recovery or else by the finding's first detection, so both readings name
 * the same occurrence (notifications link to it).
 */
export function journalOverlay (run, journal) {
  run.journal = journal
  if (journal.recoveryRequired && !run.abandonment) {
    run.recovery = { ...run.recovery, required: true, reason: journal.message,
      detectedAt: (run.recovery?.required ? run.recovery?.detectedAt : null) ?? journal.finding?.detectedAt ?? null }
  }
  return run
}

/**
 * readRun for a reader that must write nothing (the start preview, its patch download): the
 * journal is judged by inspectJournalReadOnly, so damage is reported, never persisted as a
 * recovery finding. A journal that is not clean reads as recovery required, as readRun reads damage.
 */
export async function readRunReadOnly (issuePath, runId) {
  const run = await readJson(path.join(runDir(issuePath, runId), 'run.json'))
  if (run.pause && !run.pause.id) run.pause.id = 'legacy-' + crypto.createHash('sha256').update(JSON.stringify([runId, run.pause])).digest('hex')
  const verdict = await inspectJournalReadOnly(issuePath, runId)
  run.journal = { complete: verdict.clean, readOnly: true, reason: verdict.reason }
  if (!verdict.clean && verdict.reason !== 'legacy journal retired' && !run.abandonment) run.recovery = { ...run.recovery, required: true, reason: verdict.reason }
  return run
}

/**
 * The journal as a list reading sees it: the persisted finding and the legacy retirement only. Never parses
 * events.jsonl and never writes, so a list read racing an engine append can neither take a half-written tail
 * for damage nor publish a finding (only the engine, requireCompleteEvents callers and readRun publish one).
 */
export async function readJournalFinding (issuePath, runId) {
  try {
    const disposition = await legacyJournalDisposition(issuePath, runId)
    if (disposition) {
      // The finding it retired stays beside it: when the recovery began, for time to response.
      const finding = await readJson(path.join(runDir(issuePath, runId), 'journal-recovery.json')).catch(() => null)
      return { complete: false, recoveryRequired: false, retired: true, disposition, finding, message: 'Legacy pre-execution failure retired with preserved evidence.' }
    }
  } catch (error) { return { complete: false, recoveryRequired: true, message: error.message, finding: null } }
  let finding
  try { finding = await readJson(path.join(runDir(issuePath, runId), 'journal-recovery.json')) } catch (error) {
    if (error.code === 'ENOENT') return { recoveryRequired: false }
    return { complete: false, recoveryRequired: true, finding: null, message: `Event journal recovery record is unreadable: ${error.code ?? error.message}. Execution requires recovery.` }
  }
  if (!finding || typeof finding.message !== 'string' || finding.recoveryRequired !== true) return { complete: false, recoveryRequired: true, finding: null, message: 'Event journal recovery record is unreadable. Execution requires recovery.' }
  return { complete: false, recoveryRequired: true, finding, message: finding.message + ' A durable recovery finding remains even if journal bytes are subsequently repaired.' }
}

export const readSnapshot = (issuePath, runId) => readJson(path.join(runDir(issuePath, runId), 'resolved-playbook.json'))

export async function writeRun (issuePath, runId, run) {
  await writeJson(path.join(runDir(issuePath, runId), 'run.json'), run)
  return run
}

/**
 * The prompt an agent was actually sent, keyed by invocation. Written before the
 * call, so a turn that never returns still shows what was asked. Kept in run
 * metadata: the step folder holds only response.md.
 */
export const writePrompt = (issuePath, runId, invocationId, data) =>
  writeJson(path.join(runDir(issuePath, runId), 'prompts', `${invocationId}.json`), data)

export async function readPrompts (issuePath, runId) {
  const dir = path.join(runDir(issuePath, runId), 'prompts')
  const out = {}
  let names = []
  try { names = await fs.readdir(dir) } catch { return out }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const record = await readJson(path.join(dir, name))
    out[record.invocationId] = record
  }
  return out
}

export const writeOutput = (issuePath, runId, number, data) =>
  writeJson(path.join(runDir(issuePath, runId), 'outputs', `${number}.json`), data)

/** A run's structured outputs. With `strict` (the panel's refresh) only a missing outputs/ reads as none; any other failure throws. */
export async function readOutputs (issuePath, runId, { strict = false } = {}) {
  const dir = path.join(runDir(issuePath, runId), 'outputs')
  const out = {}
  let names = []
  try { names = await fs.readdir(dir) } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error
    return out
  }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    out[name.replace(/\.json$/, '')] = await readJson(path.join(dir, name))
  }
  return out
}

/**
 * The baseline the run's fingerprints are measured against. Persisted at start:
 * rebuilding it on restart would measure the MODIFIED workspace against itself
 * and silently redefine what "changed" means.
 */
export const writeBaseline = async (issuePath, runId, baseline) => {
  await writeJson(path.join(runDir(issuePath, runId), 'baseline.json'), Object.fromEntries(baseline))
  // Modes beside the hashes, in their own file: baseline.json stays a flat
  // path -> hash map that older runs and readers already understand.
  if (baseline.modes) await writeJson(path.join(runDir(issuePath, runId), 'baseline-modes.json'), Object.fromEntries(baseline.modes))
}

export async function readBaseline (issuePath, runId) {
  let baseline
  try {
    baseline = new Map(Object.entries(await readJson(path.join(runDir(issuePath, runId), 'baseline.json'))))
  } catch {
    return null
  }
  // A run started before modes were recorded has no sidecar: mode-only changes
  // are then invisible to it, exactly as they were. Only absence means that. A
  // sidecar that exists but cannot be read or parsed is carried as an error, so
  // nothing downstream can mistake "unknown" for "unchanged".
  const modesFile = path.join(runDir(issuePath, runId), 'baseline-modes.json')
  try {
    baseline.modes = new Map(Object.entries(await readJson(modesFile)))
  } catch (error) {
    if (error?.code !== 'ENOENT') baseline.modesError = `${modesFile}: ${error.message}`
  }
  return baseline
}

export const newRunId = (clock = systemClock) =>
  `${new Date(clock.now()).toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`
