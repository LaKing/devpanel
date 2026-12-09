import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveCommand } from '../gui/server/runtime/command.mjs'
import { ProcessError } from '../gui/server/runtime/process.mjs'
import { NL, installationProbe, probeModels, createLedger, withReap } from './shared.mjs'
import { hostPlatform } from '../gui/server/runtime/platform.mjs'
import { applyFence, assertFenced } from './fence.mjs'
import { configDiagnostics, recoverPending as recoverGuard, resolveConfig as resolveGuard } from './config-guard.mjs'
import { harnessRefusal } from '../gui/server/runtime/confinement-policy.mjs'
import { LEDGER_FILE, configGuardFor, resolveConnection } from './gemini/connection.mjs'
import { BWRAP } from './gemini/settings.mjs'
import { refuseSystemPolicies, workspaceFence, writePolicy, turnArguments, turnEnvironment, policyObserver } from './gemini/turn.mjs'
import { runTurn, checkTurn, turnUsage } from './gemini/outcome.mjs'
export { CONFIGURATION_DIRS, EMPTY_SAFE_FILES, CHECKED_FILES, configGuardFor, systemConfigDir, resolveConnection, accountDir } from './gemini/connection.mjs'
export { POLICY_CANARY_TOOL, acknowledgementPattern, buildPolicy } from './gemini/policy.mjs'
export { systemPolicyFiles, applySettings } from './gemini/settings.mjs'
export { describeEvent } from './gemini/events.mjs'

/*
 * Gemini CLI adapter.
 *
 * Sessions are PRE-ASSIGNED, as with claude: `--session-id <uuid>` names the
 * session before the turn starts and `--resume <uuid>` reopens exactly that one.
 * The CLI also accepts `--resume latest` and `--resume <index>`; this adapter
 * never uses either. "The most recent session for this project" is not evidence
 * that a session belongs to THIS invocation — harness/README.md's rule — and an
 * unknown uuid is refused by the runtime rather than silently resolved to
 * something else, which is the behaviour that makes id-binding worth having.
 *
 * A session becomes resumable only once it holds real content: a turn that died
 * before the model answered leaves a file the runtime will not list, and
 * `--resume` on it exits non-zero with "No previous sessions found". That is the
 * right shape — the engine only ever resumes a descriptor returned by a turn that
 * COMPLETED, and a crash mid-invocation is reconciled through the ledger and the
 * marker, never by reaching for whatever session happens to be on disk.
 *
 * Tool permissions are NOT carried by approval modes. Gemini's plan mode allows
 * `exit_plan_mode` to the model itself in headless runs (policies/plan.toml,
 * v0.60.0: decision "allow", priority 70, interactive = false), and leaving plan
 * mode restores ordinary tool access, so plan mode cannot fence an auditor.
 * Enforcement here is an ADMIN-tier policy file written per invocation: admin
 * rules resolve at 5.x, above every other tier including YOLO's allow-all at
 * 1.999, so the fence holds no matter what the model or a user config asks for.
 *
 * The runtime fails OPEN around that file in three ways, and each has its own
 * guard (all three are in `invoke`'s steps, gemini/turn.mjs and gemini/outcome.mjs):
 *
 *   1. `--admin-policy` is silently dropped when the host's system policy
 *      directory holds any `.toml` (policy/config.ts, v0.60.0: "Security
 *      Warning: Ignoring --admin-policy because system policies are already
 *      defined"). The directory is checked BEFORE launch, spending nothing, and
 *      the warning aborts the turn if it appears anyway.
 *   2. A malformed file prints "[ADMIN] Policy file error" and the run carries
 *      on in YOLO mode. That message aborts the turn.
 *   3. A missing or unread file produces no message at all. So the policy
 *      carries an ACKNOWLEDGEMENT rule (see `POLICY_CANARY_TOOL`): a rule naming
 *      a tool that does not exist, which the runtime warns about when — and only
 *      when — it has parsed the file at the admin tier. No acknowledgement on
 *      stderr, no accepted answer: the turn is an environment failure.
 *
 * Authentication is PINNED rather than requested. The runtime resolves its auth
 * method from `security.auth.selectedType` in its settings before it consults
 * any environment variable (validateNonInterActiveAuth.ts, v0.60.0), and system
 * settings outrank workspace and user settings. A connection that names a
 * credential or an account therefore runs under a controlled system settings
 * file — the host's own, with the method selected AND enforced — so neither the
 * operator's `~/.gemini` nor a `.gemini/settings.json` in the candidate can
 * route the turn through some other login.
 */

export const id = 'gemini'

export const capabilities = {
  sessionAssignment: 'preassign',
  resume: true,
  // The CLI exposes no effort or thinking control: no flag, no settings key.
  // Thinking levels exist inside its own per-model configs and are not ours to
  // set. Roster entries therefore declare `efforts: []` — supports none — rather
  // than null, which would claim nobody has looked.
  effort: false,
  structuredOutput: false,   // no schema constraint on the CLI; fenced JSON + repair
  cancellation: true,
  instructions: true
}

const COMMAND = () => resolveCommand('gemini', process.env.DEVPANEL_GEMINI_BIN)

/**
 * What the Gemini CLI needs inside the seat fence: its package (a Node script
 * with its dependencies beside it, read-only), the launcher link, its home
 * (`GEMINI_CLI_HOME` or `~/.gemini`, read-write: login and sessions), git's
 * identity, and this invocation's policy and temp directories.
 */
export async function fenceManifest ({ binary, env, writable = [], readOnly = [] }) {
  const home = os.homedir()
  const real = await fs.realpath(binary)
  const pkg = real.includes(`${path.sep}node_modules${path.sep}`) ? real.slice(0, real.lastIndexOf(`${path.sep}bundle${path.sep}`)) || path.dirname(real) : path.dirname(real)
  return {
    home,
    homeBinds: [{ path: pkg, writable: false }, { path: binary, writable: false },
      { path: env.GEMINI_CLI_HOME ?? path.join(home, '.gemini'), writable: true }, { path: path.join(home, '.gitconfig'), writable: false }],
    writable,
    readOnly
  }
}

/*
 * One turn's fence manifest. The policy directory holds the ADMIN policy: the
 * turn's own fence, so it is bound read-only. Nothing shows the CLI must write
 * there; a seat able to rewrite it could lift its own fence for a later read of
 * the same file.
 * Only the runtime's private TMPDIR stays writable.
 */
export function turnFenceManifest ({ binary, env, policyDir, runtimeTemp = null }) {
  return fenceManifest({ binary, env, writable: runtimeTemp ? [runtimeTemp] : [], readOnly: [policyDir] })
}

export async function probe ({ depth = 'installation', models = [], profile = 'default', endpointRef = null, credentialRef = null, account = null, signal = null, timeoutMs = 120000, hygiene = false } = {}) {
  const result = await installationProbe(COMMAND(), { id, depth, models, profile, endpointRef, credentialRef, account, capabilities })
  if (result.installation.status !== 'installed' || depth === 'installation') return result

  // Resolve the connection FIRST: an unresolvable one is a single authentication
  // error, not N model failures that each spent a call.
  const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene })
  if (connection.error) {
    result.usage = { tokens: 0, costUsd: 0, costUnknownCalls: 0 }
    result.invocations = 0
    result.authentication = { status: 'error', detail: connection.error }
    for (const model of models) result.modelAccess[model] = { status: 'unknown', detail: connection.error }
    return result
  }
  result.connection = { ...result.connection, applied: connection.applied }

  // The CLI reports tokens, never money: every paid call counts as unknown.
  const probeInvoke = hygiene ? (options) => invoke({ ...options, hygiene }) : invoke
  return probeModels(result, { invoke: probeInvoke, models, profile, endpointRef, credentialRef, account, signal, timeoutMs, costKnown: false })
}

const { record, reconcile: reconcileLedger } = createLedger(LEDGER_FILE, { guarded: true })

/** The ledger's answer, plus what the configuration guard left pending (codex.mjs reconcile). */
export async function reconcile (invocationId, options = {}) {
  const evidence = await reconcileLedger(invocationId, options)
  if (!options.ledgerDir) return evidence
  const pending = await recoverGuard({ ledgerFile: path.join(options.ledgerDir, LEDGER_FILE), invocationId })
  return pending?.integrity?.violations?.length ? { ...evidence, integrity: pending.integrity } : evidence
}
export const recoverPending = ({ ledgerDir, invocationId = null }) => recoverGuard({ ledgerFile: path.join(ledgerDir, LEDGER_FILE), invocationId })
export const resolveConfig = (invocationId, { ledgerDir }) => resolveGuard({ ledgerFile: path.join(ledgerDir, LEDGER_FILE), invocationId })

/**
 * One turn. An error raised after the runtime ran carries its descendant scan
 * (shared.mjs withReap), so the engine never retries on unproved cleanup.
 */
export async function invoke (options) {
  const ran = {}
  try { return await invokeOnce(options, ran) } catch (error) { throw withReap(error, ran.run) }
}

async function invokeOnce ({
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
  // The run's paths for the seat fence (fence.namespace: 1, harness/fence.mjs).
  fence: fenceSpec = null,
  // A coordinator turn that may read (Phase 1): Gemini's non-writer policy
  // (read tools, no shell) when a fence is requested, tool-free otherwise.
  readOnlyTools = false,
  // The host's OS (platform.mjs); injectable so a test can be darwin.
  platform = hostPlatform(),
  // Called once the seat fence is proved, before the launch (codex.mjs).
  afterFence = null
} = {}, ran = {}) {
  const invocationId = meta.invocationId ?? crypto.randomUUID()
  // Before anything is written, probed or launched: every Gemini seat is
  // refused on a host without bubblewrap (owner decision 3), whoever calls.
  const refusal = harnessRefusal(id, { platform })
  if (refusal) throw new ProcessError(refusal, { kind: 'environment-error', started: false, invocationId })
  if (readOnlyTools && fenceSpec) supervisorOnly = false

  // Declared unsupported, so being asked for one is a configuration fault, not
  // something to drop on the floor and run anyway at an unknown effort.
  if (effort) {
    throw new ProcessError(`gemini exposes no effort control; "${effort}" cannot be honoured`, {
      kind: 'configuration-error', started: false, invocationId
    })
  }

  const writesCode = Boolean(tooling?.writesCode) && !supervisorOnly
  const policyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-gemini-'))
  // Named by invocation, so the runtime's acknowledgement names THIS turn's file.
  const policyName = `devpanel-${String(invocationId).replace(/[^A-Za-z0-9._-]/g, '-')}.toml`
  const policyFile = path.join(policyDir, policyName)
  // What the steps of this turn share (gemini/turn.mjs, gemini/outcome.mjs).
  const turn = { invocationId, marker, ledgerDir, record, policyDir, policyName, policyFile, runtimeTemp: null, policyFailure: null }
  let fenced = null
  let config = null

  try {
    await refuseSystemPolicies(invocationId)
    const { workspaceDirs, readOnlyRoots, carveOuts, sandboxArgv, enforcement } = await workspaceFence({ tooling, supervisorOnly, writesCode, readOnlyTools, fenceSpec, cwd, scratchDir, signal }, turn)
    await writePolicy({ supervisorOnly, writesCode, tooling, readOnlyRoots, carveOuts, enforcement }, turn)

    // Pre-assign on the first turn; resume exactly that id afterwards.
    const sessionId = session?.id ?? crypto.randomUUID()
    const args = turnArguments({ policyFile, session, sessionId, model, workspaceDirs })

    const readSeat = readOnlyTools && Boolean(fenceSpec)
    const { env, runtimeTempReport } = await turnEnvironment({ profile, endpointRef, credentialRef, account, hygiene, readSeat, supervisorOnly, cwd, scratchDir, enforcement }, turn)

    const body = [
      instructions ? `${instructions}${NL}${NL}` : '',
      prompt,
      marker ? `${NL}${NL}[${marker}]` : ''
    ].join('')

    await record(ledgerDir, { invocationId, marker, phase: 'started', sessionId, at: new Date().toISOString() })

    const { events, invocationSignal } = policyObserver({ observe, signal }, turn)
    // The outer seat fence wraps everything, the adapter's own read-only
    // sandbox included (it then binds within the fenced view).
    // afterFence (chat's replay) runs inside applyFence, after the first proof and before preparation.
    fenced = fenceSpec ? await applyFence({ spec: { ...fenceSpec, cwd }, command: COMMAND(), signal, guard: configGuardFor(env), replay: afterFence,
      manifest: await turnFenceManifest({ binary: COMMAND(), env, policyDir, runtimeTemp: turn.runtimeTemp }) }) : null
    assertFenced(fenced, { turn: 'a fenced Gemini turn', mounts: fenceSpec?.mounts ?? [] })
    // A read seat's policy was written before the fence was tried, so here it already holds read tools. Where
    // DEVPANEL_FENCE_UNPROVED=run lets other turns go on unfenced, this one would read its roots with nothing masked
    // (a consult's roots hold the panel's token); the other adapters fall back to a tool-free turn, this one refuses.
    if (readOnlyTools && fenceSpec && !fenced?.applied) {
      throw new ProcessError(`a Gemini read seat gets its read tools only inside a proved seat fence, and the fence could not be proved: ${fenced?.reason ?? 'no fence'}`, {
        kind: 'environment-error', started: false, invocationId
      })
    }
    const inner = { command: sandboxArgv ? BWRAP() : COMMAND(), args: sandboxArgv ? [...sandboxArgv, '--', COMMAND(), ...args] : args }
    const launch = fenced?.applied ? fenced.wrap(inner.command, inner.args) : inner
    // The operator's configuration (config-guard.mjs): checked after the turn
    // whatever its ending; a violation fails it before anything else.
    config = fenced?.applied ? fenced.config ?? null : null
    const run = await runTurn({ config, launch, cwd, env, body, invocationSignal, graceMs, maxBuffer, events, meta, sessionId }, turn, ran)

    const { payload, reported } = await checkTurn({ run, events, sessionId, enforcement }, turn)

    const response = events.seen.text ?? ''
    const usage = turnUsage(payload)

    await record(ledgerDir, {
      invocationId, marker, phase: 'completed',
      sessionId: reported, response, usage, at: new Date().toISOString()
    })

    return {
      session: { id: reported },
      response,
      usage,
      outcome: 'completed',
      diagnostics: {
        durationMs: run.durationMs,
        reap: run.leftovers?.scan ?? null,
        events: events.count,
        hygiene: Boolean(hygiene),
        fence: fenceSpec ? { namespace: fenced?.applied ? 1 : 0, reason: fenced?.reason ?? null, proof: fenced?.proof ?? null, mounts: fenced?.mounts ?? null, config: configDiagnostics(config) } : null,
        tooling: supervisorOnly || tooling ? enforcement : null,
        // What the consult panel and a coordinator's `access: read` turn branch on, as claude and codex report it:
        // 'read' only when the read tools ran inside a proved fence.
        ...(readOnlyTools ? { access: fenced?.applied === true ? 'read' : 'none (fence not proved)' } : {}),
        // Every tool the runtime reported running, with what the policy said.
        // This is what a fence check reads: an attempt that was DENIED is
        // evidence the fence held; a turn with no attempts proves nothing.
        toolCalls: events.toolCalls,
        runtimeTemp: runtimeTempReport
      }
    }
  } finally {
    await fs.rm(policyDir, { recursive: true, force: true }).catch(() => {})
    if (turn.runtimeTemp) await fs.rm(turn.runtimeTemp, { recursive: true, force: true }).catch(() => {})
  }
}
