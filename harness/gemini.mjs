import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveCommand } from '../gui/server/runtime/command.mjs'
import { runProcess, ProcessError } from '../gui/server/runtime/process.mjs'
import { NL, installationProbe, probeModels, createLedger, cancelledError, runtimeError, withReap } from './shared.mjs'
import { hostPlatform } from '../gui/server/runtime/platform.mjs'
import { applyFence, assertFenced } from './fence.mjs'
import { guardLabel, runGuarded, configViolation, configDiagnostics, recoverPending as recoverGuard, resolveConfig as resolveGuard } from './config-guard.mjs'
import { harnessRefusal } from '../gui/server/runtime/confinement-policy.mjs'
import { LEDGER_FILE, configGuardFor, systemPoliciesDir, resolveConnection } from './gemini/connection.mjs'
import { acknowledgementPattern, buildPolicy, readOnlyRootsFor } from './gemini/policy.mjs'
import { BWRAP, mountReadOnly, systemPolicyFiles, applySettings } from './gemini/settings.mjs'
import { finalResult, streamObserver } from './gemini/events.mjs'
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
 * guard (all three are in `invoke`):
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
  let runtimeTemp = null
  let fenced = null
  let config = null

  try {
    /*
     * Guard 1: the runtime drops `--admin-policy` when the host's system policy
     * directory holds any `.toml`, and says so only in a warning. Checked here,
     * before anything is spent: a host configured that way cannot run a fenced
     * turn at all, and the remedy belongs to the operator.
     */
    const systemPolicies = await systemPolicyFiles()
    if (systemPolicies.length) {
      throw new ProcessError(`gemini would ignore devpanel's permission policy: system policies exist in ${systemPoliciesDir()} (${systemPolicies.join(', ')}) and the runtime drops --admin-policy when they do; remove them or run this seat on another harness`, {
        kind: 'environment-error', started: false, invocationId
      })
    }

    // The workspace is what file tools may touch at all: the runtime refuses any
    // path outside it (WorkspaceContext.isPathWithinWorkspace). The project's live
    // checkout is therefore fenced by being absent, not by a rule.
    const workspaceDirs = []
    let readOnlyRoots = []
    let carveOuts = []
    let sandboxArgv = null
    const enforcement = {
      reads: 'workspace-scoped',
      writes: supervisorOnly ? 'denied' : writesCode ? 'workspace-scoped' : 'denied',
      shell: writesCode ? 'not-fenceable' : 'denied',
      mcp: 'denied',
      modeTransitions: 'denied',
      subagents: 'denied',
      workspace: workspaceDirs,
      readOnlyRoots,
      liveCheckout: 'outside the workspace',
      policy: { file: policyName, acknowledged: false }
    }

    if (tooling && !supervisorOnly) {
      for (const root of tooling.allowedRoots ?? []) {
        // `--include-directories` takes directories only: given a file the CLI exits ("Path is not a directory").
        // A single-file root (a consult's project configuration) is reached through its parent directory, and only
        // for a read seat that asked for a fence: inside it the parent holds nothing the fence did not bind, and
        // that turn never runs unfenced (refused below). Anywhere else the file stays outside the workspace, named.
        const isFile = await fs.stat(root).then((s) => !s.isDirectory(), () => false)
        if (!isFile) { workspaceDirs.push(root); continue }
        const parent = path.dirname(root)
        if (readOnlyTools && fenceSpec) { if (!workspaceDirs.includes(parent)) workspaceDirs.push(parent) } else (enforcement.unreachableRoots ??= []).push(root)
      }
      if (tooling.allowLiveCheckout && tooling.liveCheckout) {
        /*
         * Gemini has no read-only workspace root: `--include-directories` grants
         * a directory to the file tools for reading AND writing. For a role that
         * may write, "you may read the live checkout" cannot be expressed without
         * also granting writes to it — so it is refused rather than approximated.
         * Nothing in the normal catalogue asks for this (allowLiveCheckout
         * defaults to false); a playbook that does needs claude or codex.
         */
        if (writesCode) {
          throw new ProcessError('gemini cannot grant read-only access to the live checkout for a role that writes source: its workspace roots are readable and writable together', {
            kind: 'configuration-error', started: false, invocationId
          })
        }
        workspaceDirs.push(tooling.liveCheckout)
        enforcement.liveCheckout = 'in the workspace, read-only by policy'
      }
      if (writesCode) {
        /*
         * Every root but scratch is read-only for the writer too — the engine's
         * evidence directory, a project's configured roots — and the same grant
         * that lets the file tools read them lets them write. The policy denies
         * the writes by argument pattern and takes the shell away for the turn,
         * because no rule can keep a shell out of a directory.
         */
        const fence = await readOnlyRootsFor(tooling.allowedRoots ?? [], [cwd, scratchDir], cwd)
        readOnlyRoots = fence.readOnlyRoots
        carveOuts = fence.carveOuts
        enforcement.readOnlyRoots = readOnlyRoots
        if (readOnlyRoots.length) {
          /*
           * The policy names the roots so the model is told why a write was
           * refused; the MOUNT is what keeps them unchanged, whatever the path
           * was spelled as or resolved through. Proved before anything is spent.
           */
          sandboxArgv = await mountReadOnly(fence.resolvedRoots, { invocationId, signal })
          enforcement.sandbox = { tool: 'bwrap', argv: sandboxArgv, readOnlyMounts: fence.resolvedRoots, proved: true }
          enforcement.writes = 'workspace-scoped; read-only roots mounted read-only (proved), and denied by argument pattern'
          enforcement.shell = 'denied for this turn'
          if (carveOuts.length) enforcement.carveOuts = carveOuts
        }
      }
    }

    /*
     * Guard 2 and 3 are set up here. The file is verified after writing (a fence
     * the runtime cannot read is not a fence), and the runtime's own complaint
     * about it, or its silence, aborts the turn below.
     */
    const policy = buildPolicy({ supervisorOnly, writesCode, networkAccess: Boolean(tooling?.networkAccess), readOnlyRoots, carveOuts })
    enforcement.policy.sha256 = crypto.createHash('sha256').update(policy).digest('hex')
    await fs.writeFile(policyFile, policy, 'utf8')
    if (await fs.readFile(policyFile, 'utf8').catch(() => null) !== policy) {
      throw new ProcessError('gemini permission policy could not be written; refusing to launch a turn without its fence', {
        kind: 'configuration-error', started: false, invocationId
      })
    }

    // Pre-assign on the first turn; resume exactly that id afterwards.
    const sessionId = session?.id ?? crypto.randomUUID()

    /*
     * `-p ''` with the body on stdin: the CLI appends the -p value to stdin, so
     * an empty one delivers the prompt verbatim, the way the other adapters do,
     * without a megabyte of prompt passing through argv.
     */
    const args = [
      '-p', '',
      '--output-format', 'stream-json',
      // Every worktree is a directory the runtime has never seen. Headless runs
      // refuse to start in an untrusted one, so trust is stated explicitly.
      '--skip-trust',
      // Approval modes are UI, not permission: the admin policy above is what
      // decides. yolo keeps allowed tools from stalling on a confirmation that
      // nothing can answer in a headless run.
      '--approval-mode', 'yolo',
      '--admin-policy', policyFile
    ]
    if (session?.id) args.push('--resume', session.id)
    else args.push('--session-id', sessionId)
    if (model) args.push('--model', model)
    for (const dir of workspaceDirs) args.push('--include-directories', dir)

    const readSeat = readOnlyTools && Boolean(fenceSpec)
    const connection = resolveConnection({ profile, endpointRef, credentialRef, account, hygiene, readSeat })
    if (connection.error) {
      throw new ProcessError(connection.error, { kind: 'configuration-error', profile, account, invocationId })
    }
    const env = connection.env
    // Extensions and their policies are configuration this panel did not write.
    env.GEMINI_CLI_TRUST_WORKSPACE = 'true'
    if (supervisorOnly) { delete env.DEVPANEL_TOKEN; delete env.DEVPANEL_TOKEN_FILE }
    enforcement.authentication = await applySettings(env, connection.applied, { cwd, readSeat, invocationId }) ?? { selectedType: null, enforcedType: null, tier: null, file: null, hostSettings: null, workspaceSettings: null, fileFiltering: null }
    /*
     * Durable artifacts belong in scratch, but the runtime's own temporary files
     * belong nowhere near the candidate: TMPDIR is what `os.tmpdir()` resolves to
     * inside the CLI, and a stray temp file written under the worktree would
     * become part of the revision the fingerprint measures. A throwaway directory
     * keeps that impossible even if scratch were ever handed to us inside the
     * workspace. It is reported on the turn so the suite can hold the adapter to
     * it without depending on what the child process happens to see.
     */
    if (scratchDir) env.DEVPANEL_SCRATCH_DIR = scratchDir
    let runtimeTempReport = null
    if (scratchDir) {
      env.TMPDIR = runtimeTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-gemini-tmp-'))
      runtimeTempReport = { path: runtimeTemp, mode: (await fs.stat(runtimeTemp)).mode & 0o777 }
    }

    const body = [
      instructions ? `${instructions}${NL}${NL}` : '',
      prompt,
      marker ? `${NL}${NL}[${marker}]` : ''
    ].join('')

    await record(ledgerDir, { invocationId, marker, phase: 'started', sessionId, at: new Date().toISOString() })

    /*
     * The runtime reporting that it could not load our policy — or dropped it —
     * is the one thing that must stop a turn mid-flight: everything it does after
     * that point is unfenced, so its answer is not something to accept. So is a
     * tool running before the policy was acknowledged.
     */
    const environmentAbort = new AbortController()
    let policyFailure = null
    const events = streamObserver(observe, {
      acknowledgement: acknowledgementPattern(policyName),
      policyName,
      onPolicyFailure (failure) {
        if (policyFailure || signal?.aborted) return
        policyFailure = failure
        environmentAbort.abort()
      }
    })
    const invocationSignal = signal ? AbortSignal.any([signal, environmentAbort.signal]) : environmentAbort.signal
    // The outer seat fence wraps everything, the adapter's own read-only
    // sandbox included (it then binds within the fenced view).
    // afterFence (chat's replay) runs inside applyFence, after the first proof and before preparation.
    fenced = fenceSpec ? await applyFence({ spec: { ...fenceSpec, cwd }, command: COMMAND(), signal, guard: configGuardFor(env), replay: afterFence,
      manifest: await turnFenceManifest({ binary: COMMAND(), env, policyDir, runtimeTemp }) }) : null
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
      throw configViolation(guarded.integrity, { cli: 'gemini', run, thrown: guarded.thrown ?? (policyFailure ? new Error(`the permission policy was not loaded: ${policyFailure}`) : null), invocationId })
    }
    if (guarded.thrown) {
      const error = guarded.thrown
      if (error.kind === 'spawn-error' && error.started === false) {
        await record(ledgerDir, { invocationId, marker, phase: 'not-started', error: error.message, code: error.code, at: new Date().toISOString() })
      }
      throw error
    }

    // Checked BEFORE cancellation: the abort above is how the turn was stopped,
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

    const response = seen.text ?? ''

    // Google semantics: the prompt total already includes the cached share, which
    // is reported separately and must not be added again. `total_tokens` is the
    // runtime's own total across every model it used for this turn.
    const stats = payload.stats ?? {}
    const usage = {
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
    if (runtimeTemp) await fs.rm(runtimeTemp, { recursive: true, force: true }).catch(() => {})
  }
}
