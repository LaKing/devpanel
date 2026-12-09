import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveCommand } from '../gui/server/runtime/command.mjs'
import { runProcess, ProcessError } from '../gui/server/runtime/process.mjs'
import { NL, installationProbe, probeModels, createLedger, assertScratchOutsideWorktree, cancelledError, runtimeError, withReap } from './shared.mjs'
import { applyFence, assertFenced } from './fence.mjs'
import { guardLabel, runGuarded, configViolation, configDiagnostics, recoverPending as recoverGuard, resolveConfig as resolveGuard } from './config-guard.mjs'
import { fenceManifest, LEDGER_FILE, configGuardFor, resolveConnection } from './codex/connection.mjs'
import { parseEvents, codexErrors, FENCE_SETTING, ignoredSettings, streamObserver } from './codex/events.mjs'
import { turnArguments, readResponse, turnUsage } from './codex/turn.mjs'
export { fenceManifest, CONFIGURATION_FILES, CONFIGURATION_DIRS, EMPTY_SAFE_FILES, CHECKED_FILES, configGuardFor, WORKER_SETTINGS, resolveConnection } from './codex/connection.mjs'
export { inspectSession } from './codex/session.mjs'
export { codexErrors, ignoredSettings, describeEvent } from './codex/events.mjs'

/*
 * Codex adapter.
 *
 * Sessions are DISCOVERED: the id exists only once `codex exec` has begun, so it
 * arrives with the first turn's output. That asymmetry with Claude is the reason
 * the contract lets the native session arrive from `invoke()` rather than being
 * created up front, and the reason recovery here leans on the marker rather than
 * on a known id.
 */

export const id = 'codex'

export const capabilities = {
  sessionAssignment: 'discover',
  resume: true,
  effort: true,            // model_reasoning_effort verified on fresh/resumed turns; levels remain model-specific
  structuredOutput: false,
  cancellation: true,
  instructions: true
}

const COMMAND = () => resolveCommand('codex', process.env.DEVPANEL_CODEX_BIN)

export async function probe ({ depth = 'installation', models = [], profile = 'default', endpointRef = null, credentialRef = null, account = null, signal = null, timeoutMs = 120000, hygiene = false } = {}) {
  const result = await installationProbe(COMMAND(), { id, depth, models, profile, endpointRef, credentialRef, account, capabilities })
  if (result.installation.status !== 'installed' || depth === 'installation') return result

  // Resolve FIRST, as the claude adapter does: an unresolvable connection must be
  // one authentication error, not N model failures that each spent a call.
  const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
  if (connection.error) {
    result.usage = { tokens: 0, costUsd: 0, costUnknownCalls: 0 }
    result.invocations = 0
    result.authentication = { status: 'error', detail: connection.error }
    for (const model of models) result.modelAccess[model] = { status: 'unknown', detail: connection.error }
    return result
  }
  result.connection = { ...result.connection, applied: connection.applied }

  // codex reports no cost: every paid call counts as unknown.
  const probeInvoke = hygiene ? (options) => invoke({ ...options, hygiene }) : invoke
  return probeModels(result, { invoke: probeInvoke, models, profile, endpointRef, credentialRef, account, signal, timeoutMs, costKnown: false })
}

/**
 * A discovered session cannot be looked up by an id we chose, so attribution runs
 * through the marker the engine embedded in the turn. Anything we cannot tie to
 * this invocation is uncertain — "the most recent session" is not evidence.
 */
const { record, reconcile: reconcileLedger } = createLedger(LEDGER_FILE, { guarded: true })

/**
 * The ledger's answer, plus what the configuration guard left pending for this
 * invocation (checked now if the turn was interrupted before its own check).
 */
export async function reconcile (invocationId, options = {}) {
  const evidence = await reconcileLedger(invocationId, options)
  if (!options.ledgerDir) return evidence
  const pending = await recoverGuard({ ledgerFile: path.join(options.ledgerDir, LEDGER_FILE), invocationId })
  return pending?.integrity?.violations?.length ? { ...evidence, integrity: pending.integrity } : evidence
}

/** Interrupted guarded invocations in a ledger (one, or all when no id). */
export const recoverPending = ({ ledgerDir, invocationId = null }) => recoverGuard({ ledgerFile: path.join(ledgerDir, LEDGER_FILE), invocationId })
/** The caller persisted its record of an integrity failure: stop replaying it. */
export const resolveConfig = (invocationId, { ledgerDir }) => resolveGuard({ ledgerFile: path.join(ledgerDir, LEDGER_FILE), invocationId })

/** Codex's own input ceiling (observed: `max_chars: 1048576`). */
export const CODEX_MAX_INPUT_CHARS = 1_048_576

/**
 * One turn. An error raised after the runtime ran carries its descendant scan
 * (shared.mjs withReap), so the engine never retries on unproved cleanup.
 */
export async function invoke (options) {
  const ran = {}
  try { return await invokeOnce(options, ran) } catch (error) { throw withReap(error, ran.run) }
}

async function invokeOnce ({
  // The devpanel broker for this turn (Phase 3): { socket, token, shim, node }.
  broker = null,
  session,
  model,
  effort,
  cwd,
  instructions,
  prompt,
  marker,
  signal,
  meta = {},
  ledgerDir = null,
  graceMs = 5000,
  supervisorOnly = false,
  scratchDir = null,
  observe = null,
  maxBuffer = undefined,
  tooling = null,
  profile = 'default',
  endpointRef = null,
  credentialRef = null,
  account = null,
  hygiene = false,
  // The run's paths for the seat fence (fence.namespace: 1, harness/fence.mjs).
  fence = null,
  // A coordinator turn that may read (Phase 1): read-only shell inside a proved
  // fence, tool-free otherwise. Passed together with supervisorOnly.
  readOnlyTools = false,
  // Continue a COPY of `session` (`exec fork`): the side conversation with a
  // run's coordinator, which must never add a turn to the session it resumes.
  fork = false,
  // Called once the seat fence is proved, before the launch, never on an
  // unfenced or fallback turn (coordinator chat replays the configuration
  // guard's pending checks there).
  afterFence = null
} = {}, ran = {}) {
  const invocationId = meta.invocationId ?? crypto.randomUUID()
  if (fork && !session?.id) throw new ProcessError('a fork needs the session it copies', { kind: 'configuration-error', started: false, invocationId })
  // The broker's turn token reaches the shim through a 0600 file named in its MCP
  // environment, never the command line (/proc/<pid>/cmdline is readable by others).
  if (broker && !broker.tokenFile) throw new ProcessError('the broker token must be handed to the shim as a file (broker.tokenFile), never on the command line', { kind: 'configuration-error', started: false, invocationId })

  const readOnlySource = tooling?.writesCode === false && !supervisorOnly
  if (readOnlySource) scratchDir = (await assertScratchOutsideWorktree(cwd, scratchDir)).scratchRoot

  // The last message is written to a file, which is more reliable than scraping
  // it back out of the event stream.
  const lastMessage = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-out-')), 'last.txt')

  // Decided before the arguments: a read-only coordinator turn gets its shell
  // only inside a proved fence.
  let fenced = null
  if (fence) {
    const early = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
    fenced = early.error ? { applied: false, reason: early.error }
      // afterFence (chat's replay) runs inside applyFence, after the first proof and before preparation.
      : await applyFence({ spec: { ...fence, cwd: readOnlySource ? scratchDir : cwd }, manifest: await fenceManifest({ binary: COMMAND(), env: early.env, lastMessageDir: path.dirname(lastMessage) }),
        guard: configGuardFor(early.env), replay: afterFence, command: COMMAND(), signal }).catch(async (error) => { await fs.rm(path.dirname(lastMessage), { recursive: true, force: true }).catch(() => {}); throw error })
    if (!fenced.applied) { await fs.rm(path.dirname(lastMessage), { recursive: true, force: true }).catch(() => {}); assertFenced(fenced, { turn: 'a fenced Codex turn', mounts: fence.mounts ?? [] }) }
  }
  const readSeat = readOnlyTools && fenced?.applied === true
  if (readSeat) supervisorOnly = false

  try {
  const { args, enforcement } = turnArguments({ lastMessage, session, fork, supervisorOnly, readSeat, hygiene, broker, model, effort, tooling, readOnlySource })

  const body = [
    instructions ? `${instructions}${NL}${NL}` : '',
    prompt,
    marker ? `${NL}${NL}[${marker}]` : ''
  ].join('')

  // The runtime refuses more than this many input characters, after a session
  // and a preflight have been paid for. Refused here instead, before anything
  // starts, in the runtime's own words, so Retry input applies exactly as it
  // would to the runtime's rejection.
  if (body.length > CODEX_MAX_INPUT_CHARS) {
    await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: 'input_too_large', at: new Date().toISOString() })
    throw runtimeError(`codex input_too_large: Input exceeds the maximum length of ${CODEX_MAX_INPUT_CHARS} characters (actual ${body.length}); not sent`, { started: false, invocationId, stderr: `input_too_large: Input exceeds the maximum length of ${CODEX_MAX_INPUT_CHARS} characters` })
  }

  await record(ledgerDir, { invocationId, marker, phase: 'started', at: new Date().toISOString() })

  // The same resolution the probe ran under: a probe that proves one account and
  // an invocation that runs as another proves nothing at all.
  const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
  if (connection.error) throw runtimeError(connection.error, { started: false })
  const env = connection.env
  if (supervisorOnly) { delete env.DEVPANEL_TOKEN; delete env.DEVPANEL_TOKEN_FILE }
  if (scratchDir) { env.DEVPANEL_SCRATCH_DIR = scratchDir; env.TMPDIR = scratchDir }
  const events = streamObserver(observe)
  const launch = fenced?.applied ? fenced.wrap(COMMAND(), args) : { command: COMMAND(), args }
  // The operator's configuration (config-guard.mjs): snapshotted before the
  // launch, checked after it whatever the ending. A violation fails the turn,
  // cancelled or not, before anything else is read from it.
  const config = fenced?.applied ? fenced.config ?? null : null
  let guarded
  try {
    guarded = await runGuarded({ config, label: guardLabel(meta, invocationId), ledgerFile: ledgerDir ? path.join(ledgerDir, LEDGER_FILE) : null, invocationId, context: meta.questionId ? { questionId: meta.questionId } : null },
      () => runProcess({ command: launch.command, args: launch.args, cwd: readOnlySource ? scratchDir : cwd, env, stdin: body, signal, graceMs, maxBuffer, observe: events.hooks, reap: true, reapTag: meta.reapTag ?? null }))
  } catch (error) {
    // Only a guard refusal before the launch is "not started"; the check after
    // the launch is returned with the run, never thrown.
    if (error.started === false) await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, at: new Date().toISOString() })
    throw error
  }
  const run = guarded.run
  if (run) ran.run = run
  if (guarded.integrity?.violations.length) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', error: 'cli-config-integrity', at: new Date().toISOString() })
    throw configViolation(guarded.integrity, { cli: 'codex', run, thrown: guarded.thrown, invocationId })
  }
  if (guarded.thrown) {
    const error = guarded.thrown
    if (error.kind === 'spawn-error' && error.started === false) {
      await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, code: error.code, at: new Date().toISOString() })
    }
    throw error
  }

  if (run.cancelled) {
    await record(ledgerDir, { invocationId, marker, phase: 'cancelled', at: new Date().toISOString() })
    throw cancelledError(run.termination)
  }

  if (run.code !== 0) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', at: new Date().toISOString() })
    // The runtime's error events from the JSON stream beside the TAIL of stderr
    // (the error is its last words, not its first); never the model's text.
    throw runtimeError(`codex exited ${run.code}`, { code: run.code, stderr: run.stderr.trim().slice(-2000), stdout: codexErrors(run.stdout), invocationId })
  }

  const ignored = ignoredSettings(run.stdout)
  const unfenced = ignored.filter((key) => FENCE_SETTING.test(key))
  if (unfenced.length) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', error: 'fence-setting-ignored', at: new Date().toISOString() })
    throw new ProcessError(`codex ignored the fence setting${unfenced.length === 1 ? '' : 's'} ${unfenced.join(', ')}: this turn ran without ${unfenced.length === 1 ? 'it' : 'them'} and its answer is not used. The installed Codex no longer knows the key; the adapter must say it another way.`,
      { kind: 'environment-error', invocationId, stderr: `unrecognized configuration setting: ${unfenced.join(', ')}` })
  }

  // Session id and usage come from the observer, which saw every line; the
  // retained buffer is a fallback for what it may have dropped.
  const seen = events.seen
  const parsed = { ...parseEvents(run.stdout) }
  parsed.sessionId = seen.sessionId ?? parsed.sessionId
  parsed.usage = seen.usage ?? parsed.usage
  parsed.text = seen.text ?? parsed.text
  const response = await readResponse(lastMessage, parsed.text)

  if (!parsed.sessionId) {
    throw runtimeError('codex did not report a session id', { stdout: run.stdout.slice(0, 500), invocationId })
  }

  const { usage, totals } = turnUsage(parsed.usage, session)

  // The descriptor goes in the ledger too: a turn adopted by crash recovery
  // must carry the running totals the next resumed turn subtracts, or that turn
  // is charged the whole session again.
  const descriptor = { id: parsed.sessionId, tokenTotals: Object.keys(totals).length ? totals : (session?.tokenTotals ?? null) }
  await record(ledgerDir, {
    invocationId, marker, phase: 'completed',
    sessionId: parsed.sessionId, session: descriptor, response, usage, at: new Date().toISOString()
  })

  return {
    session: descriptor,
    response: response ?? '',
    usage,
    outcome: 'completed',
    diagnostics: { durationMs: run.durationMs, reap: run.leftovers?.scan ?? null, events: parsed.events.length, tooling: enforcement, hygiene: Boolean(hygiene),
      ...(ignored.length ? { ignoredSettings: ignored } : {}),
      fence: fence ? { namespace: fenced?.applied ? 1 : 0, reason: fenced?.reason ?? null, proof: fenced?.proof ?? null, mounts: fenced?.mounts ?? null, config: configDiagnostics(config) } : null,
      ...(readOnlyTools ? { access: readSeat ? 'read' : 'none (fence not proved)' } : {}) }
  }
  } finally { await fs.rm(path.dirname(lastMessage), { recursive: true, force: true }) }
}
