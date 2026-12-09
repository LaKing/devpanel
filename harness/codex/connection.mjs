// Codex adapter: the connection: the environment a turn runs with, what the CLI needs inside the seat fence, and the
// operator's configuration files that the configuration guard covers.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { childEnvironment } from '../shared.mjs'
import { configGuard } from '../config-guard.mjs'

/**
 * What the Codex CLI needs inside the seat fence: its home (read-write: login,
 * sessions), the installed packages it runs from (read-only, also when an
 * account home is used), the launcher link, git's identity, and the directory
 * of this turn's last-message file.
 */
export async function fenceManifest ({ binary, env, lastMessageDir = null }) {
  const home = os.homedir()
  const codexHome = env.CODEX_HOME ?? path.join(home, '.codex')
  const homeBinds = [{ path: codexHome, writable: true }, { path: path.join(home, '.codex', 'packages'), writable: false },
    { path: binary, writable: false }, { path: path.join(home, '.gitconfig'), writable: false }]
  // The shared home is writable for the login and the sessions, but what the
  // OPERATOR's own codex reads as configuration is bound read-only over itself:
  // a seat that could rewrite config.toml (notify program, MCP server commands),
  // the global AGENTS.md, hooks, rules or skills would have its text executed by
  // the operator's next interactive session, outside every fence (implementation
  // audit I3). Workers themselves ignore all of it (--ignore-user-config).
  const entries = [], readOnly = []
  for (const name of CONFIGURATION_FILES) if (await fs.lstat(path.join(codexHome, name)).then((st) => st.isFile(), () => false)) entries.push(path.join(codexHome, name))
  for (const name of CONFIGURATION_DIRS) if (await fs.lstat(path.join(codexHome, name)).then((st) => st.isDirectory(), () => false)) readOnly.push(path.join(codexHome, name))
  return { home, homeBinds, entries, readOnly, writable: lastMessageDir ? [lastMessageDir] : [] }
}

/** What the operator's own Codex executes or obeys from its home; never seat-writable. */
export const CONFIGURATION_FILES = Object.freeze(['config.toml', 'AGENTS.md', 'hooks.json', 'requirements.toml'])

export const CONFIGURATION_DIRS = Object.freeze(['rules', 'skills', 'hooks', 'plugins', 'prompts'])

/*
 * Before a fenced seat turn (config-guard.mjs) the missing directories above
 * and these files are created empty, so the binds above cover them: empty TOML
 * is an empty table (every setting at its default) and empty Markdown gives no
 * instructions. The rest cannot be empty placeholders (an empty hooks.json is
 * invalid JSON) and are integrity-checked instead: hooks.json, and the global
 * AGENTS.override.md (read before AGENTS.md) and .env — those two from Codex's
 * published behaviour, not verified from its source.
 */
export const EMPTY_SAFE_FILES = Object.freeze(['config.toml', 'requirements.toml', 'AGENTS.md'])

export const CHECKED_FILES = Object.freeze(['hooks.json', 'AGENTS.override.md', '.env'])

export const LEDGER_FILE = 'codex-ledger.jsonl'

/** The configuration guard for the home a connection resolves to. */
export function configGuardFor (env) {
  const codexHome = env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
  return configGuard({ bindRoot: codexHome, dirs: CONFIGURATION_DIRS, emptyFiles: EMPTY_SAFE_FILES, checkedFiles: CHECKED_FILES })
}

/*
 * What a hygiene worker states instead of inheriting config.toml. The sandbox
 * mode itself is set per turn (codex/turn.mjs: workspace-write, scratch-only for readers).
 */
export const WORKER_SETTINGS = Object.freeze([
  'approval_policy="never"', 'mcp_servers={}', 'features.apps=false', 'features.plugins=false',
  'features.memories=false', 'features.browser_use=false', 'features.computer_use=false'
])

/**
 * Another person's login, the same way the claude adapter does it.
 *
 * The Codex CLI reads `$CODEX_HOME` (default `~/.codex`), so an account is an
 * isolated home that person logs into once. Nothing else about the connection
 * changes: same provider, same models, a different session.
 */
export function resolveConnection ({ profile = 'default', endpointRef = null, credentialRef = null, account = null, hygiene = false } = {}) {
  // Under hygiene the child starts from an allow-list (shared.mjs childEnvironment).
  const env = hygiene ? childEnvironment('codex') : { ...process.env }
  const applied = { profile, endpointRef, credentialRef, account }
  if (!account) return { env, applied, error: null }
  if (endpointRef || credentialRef) {
    return { env, applied, error: `connection names both an account ("${account}") and an endpoint/credential: it is either another person's login or another provider, never both` }
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(account)) return { env, applied, error: `account "${account}" must be lowercase letters, digits and hyphens` }
  // Cleared first: an un-logged-in home must fail as unauthenticated rather than
  // fall through to whoever is logged in ambiently.
  delete env.OPENAI_API_KEY
  env.CODEX_HOME = path.join(process.env.DEVPANEL_CODEX_PROFILE_ROOT ?? path.join(os.homedir(), '.config/devpanel/codex-profiles'), `account-${account}`)
  return { env, applied, error: null }
}
