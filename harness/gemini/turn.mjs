// Gemini adapter: the steps of one turn before its launch: the system policy check, the workspace and its read-only
// roots, the ADMIN policy file, the CLI arguments, the environment with the connection's settings, and the observer that
// watches for the policy's acknowledgement. `invokeOnce` (gemini.mjs) calls them in this order; outcome.mjs holds the rest.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ProcessError } from '../../gui/server/runtime/process.mjs'
import { systemPoliciesDir, resolveConnection } from './connection.mjs'
import { acknowledgementPattern, buildPolicy, readOnlyRootsFor } from './policy.mjs'
import { mountReadOnly, systemPolicyFiles, applySettings } from './settings.mjs'
import { streamObserver } from './events.mjs'

export async function refuseSystemPolicies (invocationId) {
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
}

/** The workspace roots and the enforcement report; returns `{ workspaceDirs, readOnlyRoots, carveOuts, sandboxArgv, enforcement }`. */
export async function workspaceFence ({ tooling, supervisorOnly, writesCode, readOnlyTools, fenceSpec, cwd, scratchDir, signal }, { invocationId, policyName }) {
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
      // that turn never runs unfenced (refused in invokeOnce once the fence is tried). Anywhere else the file stays outside the workspace, named.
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
  return { workspaceDirs, readOnlyRoots, carveOuts, sandboxArgv, enforcement }
}

export async function writePolicy ({ supervisorOnly, writesCode, tooling, readOnlyRoots, carveOuts, enforcement }, { invocationId, policyFile }) {
  /*
   * Guard 2 and 3 are set up here. The file is verified after writing (a fence
   * the runtime cannot read is not a fence), and the runtime's own complaint
   * about it, or its silence, aborts the turn later in it.
   */
  const policy = buildPolicy({ supervisorOnly, writesCode, networkAccess: Boolean(tooling?.networkAccess), readOnlyRoots, carveOuts })
  enforcement.policy.sha256 = crypto.createHash('sha256').update(policy).digest('hex')
  await fs.writeFile(policyFile, policy, 'utf8')
  if (await fs.readFile(policyFile, 'utf8').catch(() => null) !== policy) {
    throw new ProcessError('gemini permission policy could not be written; refusing to launch a turn without its fence', {
      kind: 'configuration-error', started: false, invocationId
    })
  }
}

export function turnArguments ({ policyFile, session, sessionId, model, workspaceDirs }) {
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
    // Approval modes are UI, not permission: the admin policy written for this
    // turn is what decides. yolo keeps allowed tools from stalling on a
    // confirmation that nothing can answer in a headless run.
    '--approval-mode', 'yolo',
    '--admin-policy', policyFile
  ]
  if (session?.id) args.push('--resume', session.id)
  else args.push('--session-id', sessionId)
  if (model) args.push('--model', model)
  for (const dir of workspaceDirs) args.push('--include-directories', dir)
  return args
}

/** The child's environment and the connection's settings; sets `turn.runtimeTemp`. Returns `{ env, runtimeTempReport }`. */
export async function turnEnvironment ({ profile, endpointRef, credentialRef, account, hygiene, readSeat, supervisorOnly, cwd, scratchDir, enforcement }, turn) {
  const { invocationId } = turn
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
    env.TMPDIR = turn.runtimeTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-gemini-tmp-'))
    runtimeTempReport = { path: turn.runtimeTemp, mode: (await fs.stat(turn.runtimeTemp)).mode & 0o777 }
  }
  return { env, runtimeTempReport }
}

/** The stream observer and the turn's signal; a policy failure is kept on `turn.policyFailure`. Returns `{ events, invocationSignal }`. */
export function policyObserver ({ observe, signal }, turn) {
  /*
   * The runtime reporting that it could not load our policy — or dropped it —
   * is the one thing that must stop a turn mid-flight: everything it does after
   * that point is unfenced, so its answer is not something to accept. So is a
   * tool running before the policy was acknowledged.
   */
  const environmentAbort = new AbortController()
  const events = streamObserver(observe, {
    acknowledgement: acknowledgementPattern(turn.policyName),
    policyName: turn.policyName,
    onPolicyFailure (failure) {
      if (turn.policyFailure || signal?.aborted) return
      turn.policyFailure = failure
      environmentAbort.abort()
    }
  })
  const invocationSignal = signal ? AbortSignal.any([signal, environmentAbort.signal]) : environmentAbort.signal
  return { events, invocationSignal }
}
