// Gemini adapter: the connection: configuration directories, the account's home, and what the child may inherit.
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NL, childEnvironment } from '../shared.mjs'
import { hostPlatform } from '../../gui/server/runtime/platform.mjs'
import { configGuard } from '../config-guard.mjs'

/*
 * The operator's configuration in that home (config-guard.mjs, harness/README.md
 * "Seat hygiene"). It lives in `.gemini` under `GEMINI_CLI_HOME`, else in
 * `~/.gemini` (paths.ts homedir(), v0.60.0: the note under resolveConnection);
 * that directory itself stays writable (OAuth credentials, session transcripts).
 * Before a fenced seat turn the missing directories and the empty-safe file are
 * created and bound read-only; the JSON and .env files cannot be empty
 * placeholders and are integrity-checked. settings.json is the settings file
 * this adapter writes its own keys into (applySettings); extensions, policies,
 * agents and skills exist in the runtime (the denied tools, the system policy
 * directory); their user directories, `commands`, GEMINI.md, trustedFolders.json
 * and .env are taken from the CLI's published behaviour, not verified from its
 * source.
 */
export const CONFIGURATION_DIRS = Object.freeze(['extensions', 'commands', 'policies', 'agents', 'skills'])

export const EMPTY_SAFE_FILES = Object.freeze(['GEMINI.md'])

export const CHECKED_FILES = Object.freeze(['settings.json', 'trustedFolders.json', '.env'])

export const LEDGER_FILE = 'gemini-ledger.jsonl'

/** The configuration guard for the home a connection resolves to. */
export function configGuardFor (env) {
  const bindRoot = env.GEMINI_CLI_HOME ?? path.join(os.homedir(), '.gemini')
  const base = env.GEMINI_CLI_HOME ? path.join(env.GEMINI_CLI_HOME, '.gemini') : bindRoot
  return configGuard({ bindRoot, base, ensureBase: Boolean(env.GEMINI_CLI_HOME), dirs: CONFIGURATION_DIRS, emptyFiles: EMPTY_SAFE_FILES, checkedFiles: CHECKED_FILES })
}

const CONFIG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const PROFILE_ROOT = () => process.env.DEVPANEL_GEMINI_PROFILE_ROOT ?? path.join(os.homedir(), '.config/devpanel/gemini-profiles')

/**
 * Where the runtime keeps host-wide configuration (Storage.getSystemConfigDir,
 * v0.60.0). Its `policies/` subdirectory is what decides whether `--admin-policy`
 * is honoured at all, and its `settings.json` is the layer that outranks every
 * other settings file. `DEVPANEL_GEMINI_SYSTEM_CONFIG_DIR` exists so the suite
 * can stage a host that has system policies; the runtime itself always reads the
 * platform directory, so a wrong override only disables the pre-launch check —
 * the runtime's own warning and the missing acknowledgement still stop the turn.
 */
export const systemConfigDir = () => process.env.DEVPANEL_GEMINI_SYSTEM_CONFIG_DIR ?? hostPlatform().geminiSystemConfigDir

export const systemPoliciesDir = () => path.join(systemConfigDir(), 'policies')

/** The system settings file the runtime would read (GEMINI_CLI_SYSTEM_SETTINGS_PATH wins, as in the runtime). */
export const hostSystemSettingsPath = (env) => env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? path.join(systemConfigDir(), 'settings.json')

/**
 * Everything a login could be inherited from. Cleared before an explicit
 * selection is made: a home nobody has logged into must fail as unauthenticated,
 * not quietly succeed as whoever is authenticated ambiently and file the work
 * under someone else's account.
 */
const INHERITABLE = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GEMINI_BASE_URL'
]

/**
 * Turn a connection into the environment a process will actually run with.
 *
 * Shared by probe() and invoke(), for the reason the claude adapter states: a
 * probe that echoes one connection but launches under another proves nothing
 * about the connection it claims.
 *
 * `applied.authType` is the runtime's own name for the method this connection
 * requires (AuthType, v0.60.0), or null for the ambient route. It is what
 * `invoke` selects and enforces in the connection's settings (applySettings); the
 * environment variables below are set as well, because the method still needs
 * its credential.
 */
export function resolveConnection ({ profile = 'default', endpointRef = null, credentialRef = null, account = null, hygiene = false, readSeat = false } = {}) {
  // Under hygiene the child starts from an allow-list (shared.mjs childEnvironment).
  const env = hygiene ? childEnvironment('gemini') : { ...process.env }
  const applied = { profile, endpointRef, credentialRef, account, endpoint: false, credential: false, auth: 'ambient', authType: null }

  /*
   * An account is another PERSON's login on the same provider.
   *
   * Gemini keeps its whole state — settings, OAuth credentials, session
   * transcripts — under a home directory it reads from `GEMINI_CLI_HOME`
   * (paths.ts homedir(), v0.60.0), with `.gemini` beneath it. That is the lever,
   * not the process HOME: overriding HOME would drag git, npm and ssh
   * configuration along with it and change far more than which login is used.
   */
  if (account) {
    if (endpointRef || credentialRef) {
      return { env, applied, error: `connection names both an account ("${account}") and an endpoint/credential: it is either another person's login or another provider, never both` }
    }
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(account)) return { env, applied, error: `account "${account}" must be lowercase letters, digits and hyphens` }
    for (const key of INHERITABLE) delete env[key]
    env.GEMINI_CLI_HOME = accountDir(account)
    // Name the auth method as well as the directory. Without this an account
    // whose directory has no login could fall through to whatever method the
    // host has configured; with it, an un-logged-in home is an authentication
    // failure, which is the only honest outcome.
    env.GOOGLE_GENAI_USE_GCA = 'true'
    applied.auth = 'login'
    applied.authType = 'oauth-personal'
    return { env, applied, error: null }
  }

  if (profile === 'default' && !credentialRef && !endpointRef) return { env, applied, error: null }

  let endpoint, credential
  try {
    endpoint = deref(endpointRef)
    credential = deref(credentialRef)
  } catch {
    return { env, applied, error: `profile "${profile}" has an unreadable or unsupported endpoint/credential reference` }
  }

  // An unresolvable reference must NOT fall through to the ambient login.
  if (!credential) {
    return { env, applied, error: `profile "${profile}" cannot be resolved: ${credentialRef ?? 'credentialRef'} not set` }
  }
  if (endpointRef && !endpoint) {
    return { env, applied, error: `profile "${profile}" cannot be resolved: ${endpointRef} not set` }
  }

  for (const key of INHERITABLE) delete env[key]
  env.GEMINI_API_KEY = credential
  applied.credential = true
  applied.auth = 'api-key'
  applied.authType = 'gemini-api-key'
  if (endpoint) { env.GOOGLE_GEMINI_BASE_URL = endpoint; applied.endpoint = true; applied.authType = 'gateway' }
  /*
   * Every credential route gets a home of its own, the default profile included.
   * The operator's `~/.gemini` holds their own settings and login; a keyed
   * connection that ran under it would mix its sessions with theirs and could be
   * routed through their login by a `selectedType` they set for themselves.
   */
  const namespace = crypto.createHash('sha256').update(`${profile}${NL}${endpoint ?? 'default'}`).digest('hex').slice(0, 16)
  // A read seat's settings differ (applySettings: no ignore filtering), and settings are per home: it gets its
  // own, so a seat that writes never starts under them. Its sessions live there too; a read seat resumes only itself.
  env.GEMINI_CLI_HOME = path.join(PROFILE_ROOT(), readSeat ? `${namespace}.read` : namespace)
  return { env, applied, error: null }
}

/**
 * Where one account's login lives. Named by the account rather than hashed,
 * because a person has to log into it by hand, once:
 *
 *   GEMINI_CLI_HOME=~/.config/devpanel/gemini-profiles/account-ana gemini
 */
export function accountDir (account) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(account)) throw new Error(`account "${account}" must be lowercase letters, digits and hyphens`)
  return path.join(PROFILE_ROOT(), `account-${account}`)
}

/** Resolve a roster reference. Only references are stored; values live here. */
function deref (ref) {
  if (!ref) return null
  const [kind, ...rest] = ref.split(':')
  const name = rest.join(':')
  if (kind === 'env') return process.env[name] ?? null
  if (kind === 'file') {
    const file = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : path.resolve(CONFIG_ROOT, name)
    return readFileSync(file, 'utf8').trim()
  }
  if (kind === 'agent') return null
  throw new Error('unsupported reference type')
}
