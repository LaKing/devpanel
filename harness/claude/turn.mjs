// Claude adapter: the steps of one turn that stand on their own: the seat fence and the per-run home, the CLI settings
// that carry the tooling policy, and the usage a finished turn reports. `invokeOnce` (claude.mjs) calls them in this order.
import fs from 'node:fs/promises'
import path from 'node:path'

import { ProcessError } from '../../gui/server/runtime/process.mjs'
import { hostPlatform } from '../../gui/server/runtime/platform.mjs'
import { assertScratchOutsideWorktree, versionAtLeast, cumulativeDelta } from '../shared.mjs'
import { applyFence, assertFenced } from '../fence.mjs'
import { WORKER_ALLOW, BROKER_TOOLS, READ_ALLOW, fenceManifest } from './tools.mjs'
import { resolveConnection } from './connection.mjs'

/**
 * Since 2.1.277 a headless resume keeps the session's cost total ("headless
 * sessions now save their totals at exit"), so `total_cost_usd` on a resumed
 * session is the SESSION's running total, not this invocation's. Earlier CLIs
 * started at zero on every resume, i.e. reported this invocation's cost. The
 * token counts in `usage` stayed per invocation either way (observed: the
 * cache-read count of a turn equals the previous turn's context, not a sum).
 */
export const CUMULATIVE_COST_SINCE = '2.1.277'

/**
 * The seat fence, decided before the CLI's own settings are built: inside a
 * proved fence the live checkout is not mounted at all, so its Read denial is
 * both redundant and harmful (the CLI's sandbox would try to mount over a
 * path that does not exist there). The connection is resolved here for the
 * manifest; the turn resolves it again for its environment.
 * Returns `{ runtimeTemp, fenced, runHome }`; the caller removes `runtimeTemp`.
 */
export async function prepareFence ({ fence, cliHome, session, cwd, scratchDir, connection, command, signal, invocationId }) {
  const runtimeTemp = scratchDir && hostPlatform().runtimeTempPrefix
    ? await fs.mkdtemp(hostPlatform().runtimeTempPrefix) : null
  let fenced = null
  // The per-run home is chosen when a session starts and recorded on its
  // descriptor; a session begun in the shared home stays there.
  let runHome = null
  if (fence && cliHome) runHome = session?.id ? (session.home ?? null) : cliHome
  if (fence) {
    const early = resolveConnection(connection)
    if (runHome && !early.error) {
      await fs.mkdir(runHome, { recursive: true })
      const placeholder = path.join(runHome, '.credentials.json')
      if (!await fs.lstat(placeholder).then(() => true, () => false)) await fs.writeFile(placeholder, '', { mode: 0o600 })
    }
    fenced = early.error ? { applied: false, reason: early.error } : await applyFence({ spec: { ...fence, cwd }, manifest: await fenceManifest({ binary: command, env: early.env, runtimeTemp, runHome }), command, signal })
    if (!fenced.applied && !session?.home) assertFenced(fenced, { turn: 'a fenced Claude turn', mounts: fence.mounts ?? [] })
    if (!fenced.applied && runHome) {
      if (session?.home) {
        if (runtimeTemp) await fs.rm(runtimeTemp, { recursive: true, force: true })
        throw new ProcessError(`this session lives in its per-run home (${session.home}), which is usable only inside the seat fence, and the fence could not be proved: ${fenced.reason}`, { kind: 'environment-error', started: false, invocationId })
      }
      runHome = null
    }
  }
  return { runtimeTemp, fenced, runHome }
}

/**
 * The tooling policy as CLI arguments and flag settings: `--add-dir` for the allowed roots (pushed onto `args`), deny
 * rules, the Bash sandbox. Returns `{ enforcement, flagSettings, scratchDir }`; a read-only seat's scratch directory
 * comes back resolved.
 */
export async function toolingSettings ({ tooling, args, fenced, scratchDir, cwd, workerHygiene, readSeat, broker, supervisorOnly, invocationId }) {
  // Bubblewrap mount targets must be canonical directories. File-tool rules
  // match spelling instead, so deny both the configured alias and its target.
  // Read is the exception: the runtime folds Read(...) denials into read-deny
  // mounts and mounts a directory spelling verbatim, so a symlink spelling there
  // breaks bubblewrap ("Can't mount on symlink destination"). The runtime resolves
  // tool paths before matching, so the canonical Read denial still covers the alias.
  const enforcement = { readEdit: null, bash: 'not-fenceable', addedRoots: [] }
  let flagSettings = null
  if (tooling) {
    const resolved = new Map()
    const canonical = root => {
      const absolute = path.resolve(root)
      if (!resolved.has(absolute)) resolved.set(absolute, fs.realpath(absolute).catch(error => {
        throw new ProcessError(`Cannot resolve sandbox path ${absolute}: ${error.message}`, {
          kind: 'configuration-error', started: false, invocationId
        })
      }))
      return resolved.get(absolute)
    }
    const canonicalRoots = async roots => [...new Set(await Promise.all(roots.map(canonical)))]
    const deny = []
    const denyTools = async (roots, tools) => {
      const spellings = await Promise.all(roots.map(async root => [path.resolve(root), await canonical(root)]))
      for (const [spelled, real] of spellings) {
        for (const root of new Set([spelled, real])) {
          deny.push(...tools.filter(tool => tool !== 'Read' || root === real).map(tool => `${tool}(/${root}/**)`))
        }
      }
    }
    for (const root of tooling.allowedRoots ?? []) { args.push('--add-dir', root); enforcement.addedRoots.push(root) }
    if (!tooling.allowLiveCheckout && tooling.liveCheckout && !fenced?.applied) {
      await denyTools([tooling.liveCheckout, ...(tooling.liveCheckoutAliases ?? [])], ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep'])
      enforcement.readEdit = { denied: tooling.liveCheckout }
    }
    const scratchRoot = scratchDir ? await canonical(scratchDir) : null
    const addedRoots = await Promise.all((tooling.allowedRoots ?? []).map(async root => ({ root, real: await canonical(root) })))
    const readOnlyRoots = addedRoots.filter(entry => entry.real !== scratchRoot).map(entry => entry.root)
    const editTools = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
    await denyTools(readOnlyRoots, editTools)
    // Tooling mounts (workspace.tooling.mounts) sit inside the worktree and are
    // read-only there: the mount refuses a write, these rules say why.
    const mountTargets = tooling.mountTargets ?? []
    await denyTools(mountTargets, editTools)
    // Hygiene replaces the operator's inherited `auto` mode: what it used to let
    // through without a per-call classifier is allowed explicitly here. Reads and
    // web access keep today's reach (decision 5); denials above still win, and
    // Bash is bounded by the sandbox below.
    const settings = { permissions: { deny, ...(workerHygiene ? { allow: [...(readSeat ? READ_ALLOW : WORKER_ALLOW), ...(broker && !readSeat ? BROKER_TOOLS : [])] } : {}) } }
    if (readOnlyRoots.length && !supervisorOnly) {
      settings.sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
        filesystem: { disabled: false, allowWrite: [cwd, ...(scratchDir ? [scratchDir] : []), ...(tooling.writesCode === true && tooling.gitWorker ? [tooling.gitWorker] : [])], denyWrite: [...readOnlyRoots, ...mountTargets] } }
      enforcement.bash = 'sandbox-required'
    }
    if (tooling.writesCode === false && !supervisorOnly) {
      const { sourceRoot, scratchRoot } = await assertScratchOutsideWorktree(cwd, scratchDir)
      scratchDir = scratchRoot
      const protectedRoots = [...new Set([cwd, sourceRoot, ...(tooling.gitDirectories ?? []), ...readOnlyRoots])]
      await denyTools(protectedRoots, editTools)
      settings.sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
        filesystem: { disabled: false, allowWrite: [scratchDir], denyWrite: protectedRoots } }
      enforcement.source = 'read-only'
      enforcement.bash = 'sandbox-required'
    }
    if (settings.sandbox && workerHygiene) settings.sandbox.autoAllowBashIfSandboxed = true
    // Without a sandbox (no read-only roots and a writing seat) the shell keeps
    // today's reach under an explicit rule instead of the operator's `auto` mode.
    if (!settings.sandbox && workerHygiene) settings.permissions.allow.push('Bash')
    if (settings.sandbox) {
      const filesystem = settings.sandbox.filesystem
      ;[filesystem.allowWrite, filesystem.denyWrite] = await Promise.all([
        canonicalRoots(filesystem.allowWrite), canonicalRoots(filesystem.denyWrite)
      ])
    }
    settings.permissions.deny = [...new Set(deny)]
    if (deny.length || settings.sandbox || workerHygiene) flagSettings = settings
  }
  return { enforcement, flagSettings, scratchDir }
}

/** A finished turn's usage and the session's running cost totals, from the runtime's final record. */
export function turnUsage ({ payload, profile, cliVersion, session }) {
  // Anthropic semantics: cached input is still input the model read. Each
  // category is kept; `tokens` is the provider's total, not input + output.
  const u = payload.usage ?? {}
  // Claude's USD estimate uses Anthropic prices, not the provider's bill.
  const reportedCost = profile === 'default' && typeof payload.total_cost_usd === 'number' ? payload.total_cost_usd : null
  let costUsd = reportedCost
  let costBasis = reportedCost === null ? 'unknown' : 'reported'
  const costTotals = {}
  if (reportedCost !== null && versionAtLeast(cliVersion, CUMULATIVE_COST_SINCE)) {
    const { delta, totals, basis } = cumulativeDelta(session?.costTotals ?? null, { costUsd: reportedCost })
    costUsd = delta.costUsd
    costBasis = basis
    Object.assign(costTotals, totals)
  }
  const usage = {
    // Keep counts only. The CLI's raw denials contain command arguments and paths.
    ...(Array.isArray(payload.permission_denials) ? {
      permissionDenials: payload.permission_denials.length,
      bashDenials: payload.permission_denials.filter((d) => d?.tool_name === 'Bash').length
    } : {}),
    provider: profile === 'default' ? 'anthropic' : profile,
    inputTokens: u.input_tokens ?? null,
    outputTokens: u.output_tokens ?? null,
    cacheCreationTokens: u.cache_creation_input_tokens ?? null,
    cacheReadTokens: u.cache_read_input_tokens ?? null,
    tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0),
    costUsd,
    // What the runtime printed and how costUsd was derived from it, so a
    // ledger can be re-read under a different interpretation later.
    costReportedUsd: reportedCost,
    costBasis
  }
  return { usage, costTotals }
}
