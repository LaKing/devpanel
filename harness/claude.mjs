import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveCommand } from '../gui/server/runtime/command.mjs'
import { runProcess, ProcessError } from '../gui/server/runtime/process.mjs'
import { providerDetail, NL, installationProbe, probeModels, createLedger, cancelledError, runtimeError, withReap } from './shared.mjs'
import { WORKER_TOOLS, brokerServers, READ_TOOLS } from './claude/tools.mjs'
import { credentialState, credentialChange, resolveConnection } from './claude/connection.mjs'
import { runtimeErrors, runtimeResult, finalResult, streamObserver } from './claude/events.mjs'
import { prepareFence, toolingSettings, turnUsage } from './claude/turn.mjs'
export { WORKER_TOOLS, WORKER_ALLOW, BROKER_TOOLS, brokerServers, READ_TOOLS, READ_ALLOW, fenceManifest } from './claude/tools.mjs'
export { credentialState, credentialChange, resolveConnection, accountDir } from './claude/connection.mjs'
export { runtimeErrors, runtimeResult, describeEvent } from './claude/events.mjs'
export { CUMULATIVE_COST_SINCE } from './claude/turn.mjs'

/*
 * Claude Code adapter.
 *
 * Sessions are PRE-ASSIGNED: `--session-id <uuid>` lets the engine choose the id
 * before the turn starts, so a crash mid-invocation is always reconcilable by id.
 *
 * Provider profiles (`deepseek`) use this adapter with endpoint and credential
 * substituted from the roster's references — not a separate runtime.
 */

export const id = 'claude'

export const capabilities = {
  sessionAssignment: 'preassign',
  resume: true,
  effort: true,
  structuredOutput: false,   // no schema constraint on the CLI; fenced JSON + repair
  cancellation: true,
  instructions: true
}

const COMMAND = () => resolveCommand('claude', process.env.DEVPANEL_CLAUDE_BIN)

export async function probe ({ depth = 'installation', models = [], profile = 'default', endpointRef = null, credentialRef = null, account = null, signal = null, timeoutMs = 120000, hygiene = false } = {}) {
  const result = await installationProbe(COMMAND(), { id, depth, models, profile, endpointRef, credentialRef, account, capabilities })
  if (result.installation.status !== 'installed' || depth === 'installation') return result

  // Resolve the connection FIRST. Probing with an unresolvable profile would
  // exercise the default provider and report the result under this profile.
  const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
  if (connection.error) {
    result.usage = { tokens: 0, costUsd: 0, costUnknownCalls: 0 }
    result.invocations = 0
    result.authentication = { status: 'error', detail: connection.error }
    for (const model of models) result.modelAccess[model] = { status: 'unknown', detail: connection.error }
    return result
  }
  result.connection = { ...result.connection, applied: connection.applied }

  // Claude's USD estimate is real only for the default account.
  // A named account is a real Claude subscription, so its cost estimate is as
  // real as the ambient one's.
  // A probe vouches for the connection a turn will use, so it runs with the same
  // environment policy as that turn.
  const probeInvoke = hygiene ? (options) => invoke({ ...options, hygiene }) : invoke
  return probeModels(result, { invoke: probeInvoke, models, profile, endpointRef, credentialRef, account, signal, timeoutMs, costKnown: profile === 'default' })
}

const { record, reconcile } = createLedger('claude-ledger.jsonl')
export { reconcile }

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
  profile = 'default',
  endpointRef = null,
  credentialRef = null,
  account = null,
  graceMs = 5000,
  supervisorOnly = false,
  scratchDir = null,
  observe = null,
  maxBuffer = undefined,
  tooling = null,
  hygiene = false,
  // The run's paths for the seat fence (fence.namespace: 1, harness/fence.mjs);
  // null runs the turn as before.
  fence = null,
  // Where this seat's per-run CLI home goes (runs/<id>/cli-homes/<seat>), used
  // only inside a proved fence; null keeps the connection's shared home.
  cliHome = null,
  // A coordinator turn that may read (Phase 1): read tools inside a proved
  // fence, tool-free otherwise. Passed together with supervisorOnly.
  readOnlyTools = false,
  // Continue a COPY of `session` (--fork-session under a new pre-assigned id):
  // the side conversation with a run's coordinator, which must never add a
  // turn to the session the run resumes.
  fork = false
} = {}, ran = {}) {
  const invocationId = meta.invocationId ?? crypto.randomUUID()
  if (fork && !session?.id) throw new ProcessError('a fork needs the session it copies', { kind: 'configuration-error', started: false, invocationId })
  // The broker's turn token reaches the shim through a 0600 file named in its MCP
  // environment, never the command line (/proc/<pid>/cmdline is readable by others).
  if (broker && !broker.tokenFile) throw new ProcessError('the broker token must be handed to the shim as a file (broker.tokenFile), never on the command line', { kind: 'configuration-error', started: false, invocationId })

  // Pre-assign on the first turn; resume by the same id afterwards. A fork
  // gets an id of its own.
  const sessionId = !fork && session?.id ? session.id : crypto.randomUUID()

  // The seat fence is decided before the CLI's own settings are built (claude/turn.mjs says why).
  const { runtimeTemp, fenced, runHome } = await prepareFence({ fence, cliHome, session, cwd, scratchDir, connection: { profile, endpointRef, credentialRef, account, hygiene }, command: COMMAND(), signal, invocationId })
  // A read-only coordinator turn (Phase 1, step `access: read`) gets its read
  // tools only inside a proved fence; otherwise it stays tool-free, exactly as
  // before, so nothing is exposed that was not.
  const readSeat = readOnlyTools && fenced?.applied === true
  if (readSeat) supervisorOnly = false
  // stream-json rather than json: the same final `result` record arrives as the
  // last line, and every assistant message and tool call before it is visible as
  // it happens. That stream is the only honest source of "is it doing anything"
  // during a seventeen-minute turn.
  const args = ['-p', '--output-format', 'stream-json', '--verbose']
  // Hygiene (fence.hygiene: 1): a worker seat no longer inherits the operator's
  // user settings (their permission mode, allow rules such as `git push`,
  // plugins) or their claude.ai connectors. Project settings still load, so the
  // repository's CLAUDE.md keeps orienting the seat. The permission mode is then
  // stated rather than inherited, for every profile.
  const workerHygiene = hygiene && !supervisorOnly
  if ((profile !== 'default' || workerHygiene) && !supervisorOnly) args.push('--permission-mode', readSeat ? 'default' : 'acceptEdits')
  if (workerHygiene) {
    args.push('--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: brokerServers(broker) }),
      '--tools', (readSeat ? READ_TOOLS : WORKER_TOOLS).join(','))
  }
  if (supervisorOnly) args.push('--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--disable-slash-commands')
  if (fork) args.push('--resume', session.id, '--fork-session', '--session-id', sessionId)
  else if (session?.id) args.push('--resume', session.id)
  else args.push('--session-id', sessionId)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  const shellAdvice = workerHygiene && tooling
    ? 'No interactive approvals are available. Use simple Bash commands with literal paths. Run checks and cleanup separately. Prefer Read for files. Check whether a scratch script expects a file or a directory. For the current directory use . instead of "$PWD". Reuse applicable checks. After a denial, check the permitted roots and simplify the command. Do not retry unchanged or bypass restrictions.'
    : null
  const systemPrompt = [instructions, shellAdvice].filter(Boolean).join('\n\n')
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt)

  const settled = await toolingSettings({ tooling, args, fenced, scratchDir, cwd, workerHygiene, readSeat, broker, supervisorOnly, invocationId })
  const { enforcement, flagSettings } = settled
  scratchDir = settled.scratchDir
  // Thinking is requested as summaries: without this the stream carries only
  // signatures, and the panel shows a turn's reasoning as "Thinking…". Flag
  // settings apply under every --setting-sources choice made above.
  args.push('--settings', JSON.stringify({ ...(flagSettings ?? {}), showThinkingSummaries: true }))

  const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
  if (connection.error) {
    throw new ProcessError(connection.error, { kind: 'configuration-error', profile, account, invocationId })
  }
  const env = connection.env
  // The login's shared credential file, as the turn starts: a failed turn
  // reports whether another process replaced it meanwhile (credentialChange).
  const credentialFile = profile === 'default' ? path.join(env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), '.credentials.json') : null
  if (runHome) env.CLAUDE_CONFIG_DIR = runHome
  if (profile !== 'default' && model) {
    // Prevent internal/subagent calls from silently selecting a Claude alias
    // that a compatible provider might map to a different model.
    for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) env[key] = model
  }
  if (supervisorOnly) { delete env.DEVPANEL_TOKEN; delete env.DEVPANEL_TOKEN_FILE }
  // Durable artifacts belong in scratch. Linux sandbox bridge sockets need a
  // short path: an issue/run scratch path can exceed AF_UNIX's 108-byte limit.
  if (scratchDir) env.DEVPANEL_SCRATCH_DIR = scratchDir

  await record(ledgerDir, { invocationId, marker, phase: 'started', sessionId, at: new Date().toISOString() })

  const body = marker ? `${prompt}${NL}${NL}[${marker}]` : prompt
  const environmentAbort = new AbortController()
  let sandboxFailure = null
  const events = streamObserver(observe, failure => {
    if (sandboxFailure || signal?.aborted) return
    sandboxFailure = failure
    environmentAbort.abort()
  })
  const invocationSignal = signal ? AbortSignal.any([signal, environmentAbort.signal]) : environmentAbort.signal
  if (runtimeTemp || scratchDir) env.TMPDIR = runtimeTemp ?? scratchDir
  // The CLI must not replace itself from inside a read-only install.
  if (fenced?.applied) env.DISABLE_AUTOUPDATER = '1'
  const credentialsAtStart = credentialFile ? await credentialState(credentialFile) : null
  let run
  try {
    const launch = fenced?.applied ? fenced.wrap(COMMAND(), args) : { command: COMMAND(), args }
    run = await runProcess({ command: launch.command, args: launch.args, cwd, env, stdin: body, signal: invocationSignal, graceMs, maxBuffer, observe: events.hooks, reap: true, reapTag: meta.reapTag ?? null })
    ran.run = run
  } catch (error) {
    if (error.kind === 'spawn-error' && error.started === false) {
      await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, code: error.code, at: new Date().toISOString() })
    }
    throw error
  } finally {
    if (runtimeTemp) await fs.rm(runtimeTemp, { recursive: true, force: true })
  }

  if (sandboxFailure) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, classification: 'environment', error: sandboxFailure, at: new Date().toISOString() })
    throw new ProcessError(`Claude Bash sandbox failed: ${sandboxFailure}`, {
      kind: 'environment-error', invocationId, termination: run.termination
    })
  }

  if (run.cancelled) {
    await record(ledgerDir, { invocationId, marker, phase: 'cancelled', sessionId, at: new Date().toISOString() })
    throw cancelledError(run.termination)
  }

  // A failed RUN is not a bad answer. Conflating them sends an author to correct
  // something the agent never said.
  if (run.code !== 0) {
    await record(ledgerDir, { invocationId, marker, phase: 'failed', sessionId, at: new Date().toISOString() })
    // Classified on what the RUNTIME said went wrong — API error messages, a
    // result flagged as an error, stderr — never on the model's own text: an
    // agent working on a rate-limit bug writes "429" in its answer, and taking
    // that for a provider error would hold a healthy model host-wide.
    const result = events.result ?? finalResult(run.stdout)
    const stdout = runtimeErrors(run.stdout)
    const detail = providerDetail(result?.is_error && result.result, stdout, run.stderr)
    throw runtimeError(`claude exited ${run.code}${detail ? ': ' + detail : ''}`, { providerDetail: detail, code: run.code, stderr: run.stderr.trim().slice(-2000), stdout, payload: result ? runtimeResult(result) : null, invocationId,
      credentials: credentialFile ? credentialChange(credentialFile, credentialsAtStart, await credentialState(credentialFile)) : null })
  }

  // The final record is the last `result` event, captured by the line observer
  // as it streamed — independent of how much of stdout the process buffer kept.
  // The retained buffer is only a fallback, for a runtime that ignored
  // --output-format and printed one JSON document.
  const payload = events.result ?? finalResult(run.stdout)
  if (!payload) {
    throw runtimeError('claude produced no result record', { stdout: run.stdout.slice(0, 500), invocationId })
  }

  if (payload.is_error) {
    const detail = providerDetail(payload.result, runtimeErrors(run.stdout), run.stderr)
    throw runtimeError(`claude reported an error: ${payload.subtype ?? 'unknown'}${detail ? ': ' + detail : ''}`, { providerDetail: detail, payload, invocationId,
      credentials: credentialFile ? credentialChange(credentialFile, credentialsAtStart, await credentialState(credentialFile)) : null })
  }

  const response = payload.result ?? ''
  const cliVersion = events.cliVersion ?? session?.cliVersion ?? null
  const { usage, costTotals } = turnUsage({ payload, profile, cliVersion, session })

  // The descriptor carries the running totals the next invocation subtracts —
  // recorded in the ledger too, so a turn adopted by crash recovery keeps them.
  const descriptor = { id: payload.session_id ?? sessionId, cliVersion, ...(fork ? { forkedFrom: session.id } : {}), costTotals: Object.keys(costTotals).length ? costTotals : (session?.costTotals ?? null),
    ...(runHome ? { home: runHome } : {}) }
  await record(ledgerDir, {
    invocationId, marker, phase: 'completed',
    sessionId: payload.session_id ?? sessionId, session: descriptor, cliVersion, response, usage, at: new Date().toISOString()
  })

  return {
    session: descriptor,
    response,
    usage,
    outcome: 'completed',
    diagnostics: { durationMs: run.durationMs, reap: run.leftovers?.scan ?? null, cliVersion, events: events.count, tooling: tooling ? enforcement : null, hygiene: Boolean(hygiene),
      fence: fence ? { namespace: fenced?.applied ? 1 : 0, reason: fenced?.reason ?? null, proof: fenced?.proof ?? null, mounts: fenced?.mounts ?? null, home: runHome ? 'per-run' : 'shared' } : null,
      ...(readOnlyTools ? { access: readSeat ? 'read' : 'none (fence not proved)' } : {}) }
  }
}
