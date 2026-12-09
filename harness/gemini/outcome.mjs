// Gemini adapter: the steps of one turn from its launch on: the guarded run, the checks its result must pass (the
// policy, cancellation, the exit, the acknowledgement, the payload, the session), and the usage it reports.
// `invokeOnce` (gemini.mjs) calls them in this order, after the steps in turn.mjs.
import path from 'node:path'

import { runProcess, ProcessError } from '../../gui/server/runtime/process.mjs'
import { NL, cancelledError, runtimeError } from '../shared.mjs'
import { guardLabel, runGuarded, configViolation } from '../config-guard.mjs'
import { LEDGER_FILE } from './connection.mjs'
import { finalResult } from './events.mjs'

/** The launch under the configuration guard; sets `ran.run` and returns the run. */
export async function runTurn ({ config, launch, cwd, env, body, invocationSignal, graceMs, maxBuffer, events, meta, sessionId }, turn, ran) {
  const { record, ledgerDir, invocationId, marker } = turn
  let guarded
  try {
    guarded = await runGuarded({ config, label: guardLabel(meta, invocationId), ledgerFile: ledgerDir ? path.join(ledgerDir, LEDGER_FILE) : null, invocationId, context: meta.questionId ? { questionId: meta.questionId } : null },
      () => runProcess({
        command: launch.command,
        args: launch.args,
        cwd, env, stdin: body, signal: invocationSignal, graceMs, maxBuffer, observe: events.hooks, reap: true, reapTag: meta.reapTag ?? null
      }))
  } catch (error) {
    // Only a guard refusal before the launch is "not started"; the check
    // after the launch is returned with the run, never thrown.
    if (error.started === false) await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, at: new Date().toISOString() })
    throw error
  }
  const run = guarded.run
  if (run) ran.run = run
  if (guarded.integrity?.violations.length) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, error: 'cli-config-integrity', at: new Date().toISOString() })
    throw configViolation(guarded.integrity, { cli: 'gemini', run, thrown: guarded.thrown ?? (turn.policyFailure ? new Error(`the permission policy was not loaded: ${turn.policyFailure}`) : null), invocationId })
  }
  if (guarded.thrown) {
    const error = guarded.thrown
    if (error.kind === 'spawn-error' && error.started === false) {
      await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, code: error.code, at: new Date().toISOString() })
    }
    throw error
  }
  return run
}

/** What the finished run must show before its answer is accepted; returns `{ payload, reported }`. */
export async function checkTurn ({ run, events, sessionId, enforcement }, turn) {
  const { record, ledgerDir, invocationId, marker, policyName, policyFailure } = turn
  // Checked BEFORE cancellation: the abort in policyObserver is how the turn was stopped,
  // and reporting it as a cancellation would hide why.
  if (policyFailure) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, classification: 'environment', error: policyFailure, at: new Date().toISOString() })
    throw new ProcessError(`gemini could not load its permission policy: ${policyFailure}`, {
      kind: 'environment-error', invocationId, termination: run.termination
    })
  }

  if (run.cancelled) {
    await record(ledgerDir, { invocationId, marker, phase: 'cancelled', sessionId, at: new Date().toISOString() })
    throw cancelledError(run.termination)
  }

  const seen = events.seen
  const payload = seen.result ?? finalResult(run.stdout)

  if (run.code !== 0) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, at: new Date().toISOString() })
    throw runtimeError(`gemini exited ${run.code}`, {
      code: run.code,
      // The runtime's own message is what classification reads; the exit code
      // alone says nothing about whether this was a quota, an auth fault or a bug.
      stderr: [payload?.error?.message, run.stderr.trim()].filter(Boolean).join(NL).slice(0, 2000),
      stdout: run.stdout.slice(-2000),
      payload,
      invocationId
    })
  }

  /*
   * Guard 3: silence is not consent. A runtime that never parsed the file says
   * nothing about it, and would have run every tool the model asked for. The
   * answer is refused as an environment failure, whatever it says.
   */
  if (!events.acknowledged) {
    const failure = `no "[ADMIN] Policy file warning in ${policyName}" appeared on stderr, so there is no evidence the runtime loaded the fence at the admin tier`
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, classification: 'environment', error: failure, at: new Date().toISOString() })
    throw new ProcessError(`gemini never acknowledged its permission policy: ${failure}; the answer is not accepted`, {
      kind: 'environment-error', invocationId, stderr: run.stderr.trim().slice(-2000)
    })
  }
  enforcement.policy.acknowledged = true

  if (!payload) {
    throw runtimeError('gemini produced no result record', { stdout: run.stdout.slice(0, 500), invocationId })
  }
  if (payload.status === 'error') {
    throw runtimeError(`gemini reported an error: ${payload.error?.type ?? 'unknown'}`, {
      stderr: payload.error?.message ?? null, payload, invocationId
    })
  }

  /*
   * Continuity is the point of a session. The runtime echoes the id it opened
   * in its `init` event; anything else means this turn ran somewhere other than
   * where the last one left off, which must fail rather than quietly become a
   * fresh conversation carrying none of the run's history.
   */
  const reported = seen.sessionId ?? sessionId
  if (reported !== sessionId) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, reported, at: new Date().toISOString() })
    throw runtimeError(`gemini reported session ${reported} for a turn launched as ${sessionId}`, { invocationId })
  }
  return { payload, reported }
}

export function turnUsage (payload) {
  // Google semantics: the prompt total already includes the cached share, which
  // is reported separately and must not be added again. `total_tokens` is the
  // runtime's own total across every model it used for this turn.
  const stats = payload.stats ?? {}
  return {
    provider: 'google',
    inputTokens: stats.input_tokens ?? null,
    outputTokens: stats.output_tokens ?? null,
    cacheCreationTokens: null,
    cacheReadTokens: stats.cached ?? null,
    // Read by call-cost.mjs: the cached share is inside inputTokens.
    inputIncludesCached: true,
    tokens: stats.total_tokens ?? ((stats.input_tokens ?? 0) + (stats.output_tokens ?? 0)),
    // The CLI reports no money at all, for any auth method.
    costUsd: null
  }
}
