import { reconcilePending, refreshFacts } from './runtime/run-control.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { loadConfig, resolvePlaybook } from './config/load.mjs'
import { previewRun } from './runtime/preview.mjs'
import * as store from './runtime/store.mjs'
import { interruptedFromEvents } from './runtime/wall-clock.mjs'
import { supportedActions } from './supervisor.mjs'
import { runResult } from './runtime/run-result.mjs'
import { explainRun } from './runtime/run-explanation.mjs'
import { readAcceptedRisks } from './runtime/residual-risks.mjs'
import { hostPlatform } from './runtime/platform.mjs'
import { unrecordedCleanup } from './runtime/cleanup-barrier.mjs'
// getRun's steps (runs-api/): what it reads, the timeline, and the sections of the view.
import { err, readOwnership, readRunFiles, readRunRecord } from './runs-api/run-reads.mjs'
import { activeInvocations, runTimeline } from './runs-api/run-timeline.mjs'
import { recoveryPending, runControls, runEvidence, runHeader, runMeasures } from './runs-api/run-view.mjs'

/*
 * Read-only views of runs.
 *
 * Everything here reads from persisted state, never from an in-memory engine, so
 * a reconnecting browser reconstructs exactly what a fresh one would see. Nothing
 * in this module starts, stops or mutates a run.
 */

// What holds the runs: an issue, or a full verification run home (issues.getRunHolder).
const holderOf = (issues, project, id) => (issues.getRunHolder ?? issues.getIssue)(project, id)

async function issueDir (issues, project, id) {
  const issue = await holderOf(issues, project, id)   // throws IssueError(404) if absent
  return issue
}

/**
 * Every run recorded against an issue, newest first. With `strict` (the panel's run list) a run directory
 * or record that exists but cannot be read is an error (503), never left out: a page must not read an
 * incomplete list as current (issues.js markArchived refuses the same failure). Only a missing runs/ or a
 * run directory with no run.json yet (reserved, not written) is absent.
 */
export async function listRuns (issuePath, { strict = false } = {}) {
  let names = []
  try {
    names = (await fs.readdir(store.runsDir(issuePath), { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-'))
      .map((e) => e.name)
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw err(503, `the issue's runs cannot be listed: ${error.message}`)
    return []
  }

  const runs = []
  const acceptedRisks = await readAcceptedRisks(issuePath)
  for (const runId of names) {
    try {
      const run = await store.readRun(issuePath, runId)
      const outputs = await store.readOutputs(issuePath, runId, { strict })
      runs.push({
        runId: run.runId,
        supervisorLaunchId: run.supervisorLaunchId ?? null,
        playbook: run.playbook,
        status: run.status,
        outcome: run.outcome,
        ...runResult(run, outputs),
        blockedReason: run.blockedReason,
        // What archiving the issue would be refused for (issues.js markArchived): the page checks Close against it.
        reconcilePending: reconcilePending(run),
        recoveryPending: recoveryPending(run),
        // Open cleanup entries the project barrier does not hold (supervisor.mjs deleteRun, issues.js requireCleanupRecorded).
        cleanupUnrecorded: (await unrecordedCleanup(path.dirname(issuePath), run)).length > 0,
        explanation: explainRun(run, { outputs, acceptedRisks }),
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        steps: run.steps.length,
        budgets: run.budgets,
        timing: run.timing ?? null,
        // A Full verification run (full-verification-run.mjs): its cycle, phases and scope.
        ...(run.cycleRun ? { engineProgram: run.engineProgram ?? null, cycleRun: run.cycleRun } : {}),
        preflight: run.preflight ? { state: run.preflight.state, attempts: run.preflight.attempts } : null,
        workspaceState: run.workspace?.state ?? null,
        // Only a blocked run can offer refresh-checks, which needs its snapshot.
        supportedActions: supportedActions(run, run.status === 'blocked' ? { refresh: refreshFacts(await store.readSnapshot(issuePath, run.runId).catch(() => null)) } : {})
      })
    } catch (error) {
      // A half-written run directory (no run.json yet) is not a run; any other failure is one under strict.
      if (strict && !(error.code === 'ENOENT' && error.path === path.join(store.runsDir(issuePath), runId, 'run.json'))) {
        throw err(503, `run ${runId} cannot be read: ${error.message}`)
      }
    }
  }
  return runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
}

/**
 * One run, assembled into the shape a timeline needs: every turn with its role,
 * model, prompt, response, structured output and revision.
 */
export async function getRun (issuePath, runId, { issues, project, issueId, isActive = false, liveCheckSince = null, strict = false, platform = hostPlatform(), classify = null }) {
  const run = await readRunRecord(issuePath, runId)
  const ownership = await readOwnership(issuePath, runId, run, { isActive, platform })

  const { snapshot, outputs, prompts, events } = await readRunFiles(issuePath, runId, { strict })

  const issue = await holderOf(issues, project, issueId)
  const stepsOnDisk = new Map(issue.steps.map((s) => [s.number, s]))

  // A record from before interrupted turns were kept reads them off its journal, as the engine will.
  const counted = Array.isArray(run.interruptedTurns) ? run : { ...run, interruptedTurns: interruptedFromEvents(events.events, run) }

  const currentRevision = run.revisions.at(-1)?.fingerprint ?? null

  const timeline = runTimeline(run, { outputs, prompts, snapshot, stepsOnDisk, currentRevision })

  const active = activeInvocations(run)

  const acceptedRisks = await readAcceptedRisks(issuePath)
  const approvals = run.approvals.map((a) => ({ ...a, appliesToCurrentRevision: a.revision === currentRevision }))
  const actions = supportedActions(run, { active: isActive, refresh: refreshFacts(snapshot) })
  const checkResults = run.checkResults.map((c) => ({ ...c, appliesToCurrentRevision: c.revision === currentRevision }))

  // What the sections of the view read: created here, never kept. Their fields are spread in the order they are returned.
  const view = { issuePath, runId, run, snapshot, outputs, counted, currentRevision, ownership, active, acceptedRisks, approvals, actions, checkResults, liveCheckSince, classify }
  return {
    ...(await runHeader(view)),
    ...(await runControls(view)),
    ...runMeasures(view),
    ...(await runEvidence(view)),
    // Why the protocol failed, attempt by attempt, so a reader — human or
    // supervisor — can tell an agent that broke the contract from an engine
    // that could not read what the agent wrote, before paying for a retry.
    diagnostics: { protocol: protocolDiagnostics(run, outputs) },
    timeline,
    journal: { ...events, events: undefined },
    events: events.events.slice(-200)
  }
}

/** Every attempt whose structured output was rejected, with the validator's words. */
export function protocolDiagnostics (run, outputs) {
  return run.steps
    .map((step) => ({ step, output: outputs[step.number] }))
    .filter(({ output }) => output && output.contract && output.valid !== true)
    .map(({ step, output }) => ({
      step: step.number,
      stepId: step.stepId,
      role: step.role,
      round: step.round,
      attempt: step.attempt,
      contract: output.contract,
      classification: output.classification ?? null,
      error: output.error ?? null,
      candidates: output.diagnostics?.candidates ?? null
    }))
}

/**
 * The runtime's output for one invocation. A plain `after` read is the full
 * suffix, as it always was; `limit`, `tail`, `before` or `entry` ask for a
 * bounded page or slice (store.readLiveView).
 */
export async function readLiveOutput (issuePath, runId, invocationId, query = {}) {
  const run = await store.readRun(issuePath, runId).catch(() => null)
  if (!run) throw err(404, 'no such run')
  const pending = Object.values(run.participants).some((p) => p.pendingInvocation?.invocationId === invocationId)
  const view = await store.readLiveView(store.liveFile(issuePath, runId, invocationId), query)
  if (!view) throw err(404, 'no such entry')
  if (view.legacy) return { invocationId, entries: view.entries, next: view.next, live: pending }
  return { invocationId, ...view, live: pending }
}

/** A step's response, as text. Kept separate: it can be large. */
export async function readStepResponse (issues, project, issueId, number) {
  const issue = await holderOf(issues, project, issueId)
  const step = issue.steps.find((s) => s.number === number)
  if (!step) throw err(404, 'no such step')
  try {
    return await fs.readFile(path.join(step.path, 'response.md'), 'utf8')
  } catch {
    throw err(404, 'that step has no response yet')
  }
}

/** Playbooks available to start, with their resolution state. */
export async function listPlaybooks ({ root, includeDeprecated = false, config: loaded } = {}) {
  const config = loaded ?? await loadConfig({ root })
  const out = []
  for (const id of config.playbooks.keys()) {
    if (config.playbooks.get(id).deprecated && !includeDeprecated) continue
    const resolution = await resolvePlaybook(id, { config, root: config.root })
    out.push(resolution.ok
      ? {
          id,
          title: resolution.resolved.playbook.title,
          description: resolution.resolved.playbook.description,
          kind: resolution.resolved.kind ?? 'seats',
          strategy: resolution.resolved.strategy?.id ?? null,
          intent: resolution.resolved.intent?.id ?? null,
          intents: resolution.resolved.parameterDefinitions.intents,
          ...(resolution.resolved.kind === 'engine-only' ? { phases: resolution.resolved.phases } : {}),
          participants: Object.fromEntries(Object.entries(resolution.resolved.participants)
            .map(([role, p]) => [role, { model: p.model.id, harness: p.model.harness, effort: p.effort }])),
          liveEligible: resolution.resolved.liveExecution.eligible,
          blockers: resolution.resolved.liveExecution.blockers,
          configHash: resolution.resolved.configHash,
          ok: true
        }
      : { id, ok: false, errors: resolution.errors })
  }
  return out
}

export const preview = (playbookId, options) => previewRun({ playbookId, ...options })
