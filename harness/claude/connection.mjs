// Claude adapter: the connection: the environment a turn runs with, an account's config directory, roster references
// and the identity of the login's credential file.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from '../shared.mjs'

/** The credential file's identity: inode, size, mtime and a content hash, or null when absent. */
export async function credentialState (file) {
  try {
    const [stat, bytes] = await Promise.all([fs.stat(file), fs.readFile(file)])
    return { ino: stat.ino, size: stat.size, mtime: stat.mtime.toISOString(), hash: crypto.createHash('sha256').update(bytes).digest('hex') }
  } catch {
    return null
  }
}

/**
 * Whether, and how, the credential file changed between two states: `replaced`
 * (another inode at the path), `rewritten` (same inode, other bytes), `created`
 * or `removed`. The hash decides but is never recorded.
 */
export function credentialChange (file, before, after) {
  const how = !before && !after ? null
    : !before ? 'created'
      : !after ? 'removed'
        : before.ino !== after.ino ? 'replaced'
          : before.hash !== after.hash ? 'rewritten' : null
  const shown = (s) => s && { ino: s.ino, size: s.size, mtime: s.mtime }
  return { file, changed: how !== null, how, atStart: shown(before), atFailure: shown(after) }
}

// Two levels up: this part is in harness/claude/.
const CONFIG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Turn a connection into the environment a process will actually run with.
 *
 * Shared by probe() and invoke() on purpose: a probe that echoes a profile but
 * launches with the default provider proves nothing about that profile, and a
 * default-provider success would be reported under a provider label.
 */
export function resolveConnection ({ profile = 'default', endpointRef = null, credentialRef = null, account = null, hygiene = false } = {}) {
  // Under hygiene the child starts from an allow-list, not the panel's whole
  // environment (see childEnvironment in shared.mjs).
  const env = hygiene ? childEnvironment('claude') : { ...process.env }
  const applied = { profile, endpointRef, credentialRef, account, endpoint: false, credential: false }

  /*
   * A second person's login, not a second provider.
   *
   * Several people collaborate through one panel, each with their own
   * subscription. That is not an endpoint-and-token connection — there is
   * nothing to substitute, because the auth lives in a logged-in config
   * directory. So an `account` names a directory of its own and changes nothing
   * else: same provider, same models, a different person's session.
   *
   * Everything inheritable is cleared first. A config directory that has not been
   * logged in must fail as unauthenticated, not quietly succeed by picking up the
   * ambient account and reporting its work under someone else's name.
   */
  if (account) {
    if (endpointRef || credentialRef) {
      return { env, applied, error: `connection names both an account ("${account}") and an endpoint/credential: it is either another person's login or another provider, never both` }
    }
    delete env.ANTHROPIC_BASE_URL
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    env.ANTHROPIC_API_KEY = ''
    env.CLAUDE_CONFIG_DIR = accountDir(account)
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    return { env, applied, error: null }
  }

  if (profile === 'default') return { env, applied, error: null }

  let endpoint, credential
  try {
    endpoint = deref(endpointRef)
    credential = deref(credentialRef)
  } catch {
    return { env, applied, error: `profile "${profile}" has an unreadable or unsupported endpoint/credential reference` }
  }

  // An unresolvable reference must NOT fall through to the default provider.
  const missing = []
  if (!endpoint) missing.push(endpointRef ?? 'endpointRef')
  if (!credential) missing.push(credentialRef ?? 'credentialRef')
  if (missing.length) {
    return { env, applied, error: `profile "${profile}" cannot be resolved: ${missing.join(', ')} not set` }
  }

  if (endpoint) { env.ANTHROPIC_BASE_URL = endpoint; applied.endpoint = true }
  if (credential) { env.ANTHROPIC_AUTH_TOKEN = credential; applied.credential = true }
  // Provider credentials and sessions must not mix with the default Claude
  // account or workflows' own profile directories.
  env.ANTHROPIC_API_KEY = ''
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  const namespace = crypto.createHash('sha256').update(`${profile}\n${endpoint}`).digest('hex').slice(0, 16)
  env.CLAUDE_CONFIG_DIR = path.join(process.env.DEVPANEL_CLAUDE_PROFILE_ROOT ?? path.join(os.homedir(), '.config/devpanel/claude-profiles'), namespace)
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  if (profile === 'deepseek') env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = process.env.DEEPSEEK_CONTEXT_WINDOW ?? '1000000'
  return { env, applied, error: null }
}

/**
 * Where one account's login lives. Named by the account, not hashed, because a
 * person has to run `claude login` against this directory by hand and needs to
 * be able to type it.
 */
export function accountDir (account) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(account)) throw new Error(`account "${account}" must be lowercase letters, digits and hyphens`)
  return path.join(process.env.DEVPANEL_CLAUDE_PROFILE_ROOT ?? path.join(os.homedir(), '.config/devpanel/claude-profiles'), `account-${account}`)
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
