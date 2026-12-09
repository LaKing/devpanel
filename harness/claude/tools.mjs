// Claude adapter: the tools a seat may have and what the CLI needs inside the seat fence.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/*
 * A hygiene worker's built-in tools, named rather than inherited: file work,
 * the shell, web access (decision 5) and subagents. Left out: scheduling,
 * remote triggers, workflows, notifications, messaging and worktree switching,
 * which act outside the turn or outside the run. Names as the runtime reports
 * them in its init record (2.1.283).
 */
export const WORKER_TOOLS = Object.freeze(['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TaskStop', 'ToolSearch'])

export const WORKER_ALLOW = Object.freeze(['Read', 'WebFetch', 'WebSearch', 'Task', 'TaskStop', 'ToolSearch'])

// The broker's two tools, allowed when the turn carries a broker (Phase 3).
export const BROKER_TOOLS = Object.freeze(['mcp__devpanel__inspect_environment', 'mcp__devpanel__db_query'])

/** The one MCP server a worker seat may have: the devpanel broker, when attached. */
export const brokerServers = (broker) => broker
  ? { devpanel: { command: broker.node, args: [broker.shim], env: { DEVPANEL_BROKER_SOCKET: broker.socket, DEVPANEL_BROKER_TOKEN_FILE: broker.tokenFile } } }
  : {}

/** A read-only coordinator turn (Phase 1): reading and a sandboxed, offline shell. */
export const READ_TOOLS = Object.freeze(['Read', 'Bash', 'ToolSearch'])

export const READ_ALLOW = Object.freeze(['Read', 'ToolSearch'])

/**
 * What the Claude CLI needs inside the seat fence: its installed binary (the
 * launcher link and the versions directory it points into, read-only), the
 * connection's config directory (read-write: its login and sessions; the
 * default connection also keeps `~/.claude.json`, which the CLI rewrites in
 * place when a rename onto a bind mount is refused), git's identity, and the
 * adapter's runtime temp directory for the sandbox bridge.
 */
export async function fenceManifest ({ binary, env, runtimeTemp = null, runHome = null }) {
  const home = os.homedir()
  const real = await fs.realpath(binary)
  const homeBinds = [{ path: path.dirname(real), writable: false }, { path: binary, writable: false }]
  const binds = []
  const source = env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude')
  if (runHome) {
    // A per-run home (Phase 0a): the seat's sessions live in the run, and the
    // connection's credential file is bound in; nothing else of the shared
    // config directory (other runs' and the operator's transcripts) is visible.
    //
    // The bind holds the file's inode at launch. Another process's refresh
    // replaces the file (write, then rename), so the seat keeps reading its
    // old copy for the rest of the turn; the directory is not bound instead
    // because it holds those transcripts. A turn that fails on the rotated
    // token is retried once (failure.mjs, credentialChange below), and the
    // retry's fence binds the current file. The seat's own refresh IS written
    // back: a rename onto the mount is refused (EBUSY), so the CLI rewrites
    // the bound inode in place, which is the shared file unless another
    // process replaced it during the turn. Then the write lands in the
    // replaced, unlinked inode and is lost rather than clobbering the newer
    // token. Two writers cannot clobber each other as long as every other
    // writer replaces the file atomically and re-reads it before refreshing.
    binds.push({ source: path.join(source, '.credentials.json'), target: path.join(runHome, '.credentials.json'), writable: true })
  } else if (env.CLAUDE_CONFIG_DIR) homeBinds.push({ path: env.CLAUDE_CONFIG_DIR, writable: true })
  else homeBinds.push({ path: path.join(home, '.claude'), writable: true }, { path: path.join(home, '.claude.json'), writable: true })
  homeBinds.push({ path: path.join(home, '.gitconfig'), writable: false })
  return { home, homeBinds, binds, writable: [...(runtimeTemp ? [runtimeTemp] : []), ...(runHome ? [runHome] : [])] }
}
