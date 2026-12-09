// Codex adapter: the steps of one turn that stand on their own: the arguments that carry the seat's policy, the
// response read from the last-message file, and the usage a finished turn reports. `invokeOnce` (codex.mjs) calls them.
import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'

import { cumulativeDelta } from '../shared.mjs'
import { WORKER_SETTINGS } from './connection.mjs'

/**
 * The arguments of `codex exec` for one turn, and what of the tooling policy the runtime enforces (`enforcement`, null
 * for a turn without tools of its own policy).
 */
export function turnArguments ({ lastMessage, session, fork, supervisorOnly, readSeat, hygiene, broker, model, effort, tooling, readOnlySource }) {
  const args = ['exec', '--json', '-o', lastMessage, '--skip-git-repo-check']
  if (session?.id) args.splice(1, 0, fork ? 'fork' : 'resume', session.id)
  // Reasoning summaries in the event stream (item.type reasoning), so the
  // panel can show what a turn is weighing; off unless asked for.
  args.push('-c', 'model_reasoning_summary="detailed"')
  if (supervisorOnly) {
    args.push('--ignore-user-config', '--ignore-rules')
    for (const setting of [
      'sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"',
      'mcp_servers={}', 'features.shell_tool=false', 'features.unified_exec=false',
      'features.apps=false', 'features.plugins=false', 'features.multi_agent=false',
      'features.multi_agent_v2=false', 'features.browser_use=false', 'features.computer_use=false',
      'features.code_mode=false', 'features.code_mode_host=false', 'features.image_generation=false',
      'features.view_image=false', 'features.js_repl=false', 'features.memories=false',
      'features.skill_mcp_dependency_install=false', 'features.skip_host_skill_discovery=true'
    ]) args.push('-c', setting)
  }
  // Hygiene (fence.hygiene: 1): a worker seat no longer reads the operator's
  // config.toml or execpolicy rules (their default sandbox, plugins, trusted
  // paths); what it needs is stated here. The shell, web search and the
  // repository's AGENTS.md are unaffected.
  if (readSeat) {
    // Read-only coordinator (Phase 1): a shell in Codex's read-only sandbox
    // (no writes, no network), no web search, MCP, apps or subagents.
    args.push('--ignore-user-config', '--ignore-rules')
    for (const setting of ['sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"', 'mcp_servers={}',
      'features.apps=false', 'features.plugins=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
      'features.browser_use=false', 'features.computer_use=false', 'features.image_generation=false', 'features.memories=false']) args.push('-c', setting)
  } else if (hygiene && !supervisorOnly) {
    args.push('--ignore-user-config', '--ignore-rules')
    for (const setting of WORKER_SETTINGS) args.push('-c', setting)
    // The one MCP server a worker seat may have: the devpanel broker (Phase 3).
    if (broker) {
      args.push('-c', `mcp_servers.devpanel.command=${JSON.stringify(broker.node)}`, '-c', `mcp_servers.devpanel.args=${JSON.stringify([broker.shim])}`,
        '-c', `mcp_servers.devpanel.env={DEVPANEL_BROKER_SOCKET=${JSON.stringify(broker.socket)},DEVPANEL_BROKER_TOKEN_FILE=${JSON.stringify(broker.tokenFile)}}`,
        // approval_policy is never: without this Codex refuses every MCP call
        // ("requires approval"). The broker is the gate: it checks each call.
        '-c', 'mcp_servers.devpanel.default_tools_approval_mode="approve"')
    }
  }
  if (model) args.push('--model', model)
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`)
  // Codex's sandbox confines WRITES to the working directory; reads are not
  // fenceable. The policy is stated in the prompt and recorded; this is what
  // the runtime can enforce of it.
  const enforcement = tooling && !supervisorOnly && !readSeat ? { writes: 'workspace-write', reads: 'not-fenceable', bash: 'not-fenceable' } : null
  // `exec resume` has no --sandbox option; the config override is supported
  // by both fresh and resumed invocations and preserves the same write fence.
  if (enforcement) args.push('-c', 'sandbox_mode="workspace-write"')
  if (readOnlySource) {
    // workspace-write implicitly includes the working root, so that root must be scratch: it is the PROCESS's working
    // directory, set below (and by the fence's --chdir), on fresh and resumed turns alike. Remove any extra writable
    // roots from user config.
    // Pitfall: there is no setting to say it with. `exec resume` takes no --cd, and a `cwd` config key, passed here
    // until Codex 0.171 began to answer "session-flags: `cwd` is ignored" on every turn, never decided anything: the
    // runtime's own session record (rollout `turn_context.cwd`) shows the process directory either way.
    args.push('-c', 'approval_policy="never"',
      '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true')
    enforcement.writes = 'scratch-only'
    enforcement.source = 'read-only'
  }
  if (enforcement && tooling.networkAccess) args.push('-c', 'sandbox_workspace_write.network_access=true')
  // The writer's own Git directory (0d private repositories) lies outside its
  // working directory; `git add/commit` must be able to write there.
  if (enforcement && !readOnlySource && tooling.writesCode === true && tooling.gitWorker) {
    args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([tooling.gitWorker])}`)
    enforcement.gitWorker = 'writable'
  }
  return { args, enforcement }
}

/** The turn's last message from its file, else `fallback` (the text the event stream carried). */
export async function readResponse (lastMessage, fallback) {
  let response = fallback
  // The file sits where the CLI (and so the model's shell) can write: a link or
  // a FIFO planted at its name must not make the host read another file into
  // the response, or block. Opened without following links and without
  // blocking, and only a regular file is read; anything else falls back to the
  // event stream (the seat-access fence's audit finding R8-1).
  try {
    const handle = await fs.open(lastMessage, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    try {
      if ((await handle.stat()).isFile()) response = await handle.readFile('utf8')
    } finally { await handle.close() }
  } catch { /* fall back to the event stream */ }
  return response
}

/** A finished turn's usage and the session's running token totals, from the usage the runtime reported. */
export function turnUsage (reportedUsage, session) {
  // OpenAI semantics: input_tokens already includes cached input; the cached
  // share is reported separately and is not added again.
  // `turn.completed.usage` is the THREAD's running total: on `exec resume` it
  // includes every earlier invocation of the same session (observed: the
  // counters only ever grow across resumed turns). What this invocation used
  // is the difference from the totals recorded on the session descriptor.
  const u = reportedUsage ?? {}
  const reported = {
    inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : null,
    outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : null,
    cacheReadTokens: typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : null
  }
  const { delta, totals, basis } = cumulativeDelta(session?.tokenTotals ?? null, reported)
  const usage = {
    provider: 'openai',
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
    cacheCreationTokens: null,
    cacheReadTokens: delta.cacheReadTokens,
    tokens: (delta.inputTokens ?? 0) + (delta.outputTokens ?? 0),
    costUsd: null,
    tokensReported: reported,
    tokensBasis: basis
  }
  return { usage, totals }
}
