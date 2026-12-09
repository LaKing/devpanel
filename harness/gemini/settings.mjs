// Gemini adapter: read-only roots mounted through bubblewrap, the system policy files that would outrank the
// adapter's, and the settings written into the connection's own home.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveCommand } from '../../gui/server/runtime/command.mjs'
import { runProcess, ProcessError } from '../../gui/server/runtime/process.mjs'
import { NL, cancelledError } from '../shared.mjs'
import { systemPoliciesDir, hostSystemSettingsPath } from './connection.mjs'

export const BWRAP = () => resolveCommand('bwrap', process.env.DEVPANEL_BWRAP_BIN)

/**
 * The boundary that does not depend on spelling: each read-only root is bind-
 * mounted read-only over itself (bubblewrap, the same tool the claude sandbox
 * uses), in a mount namespace the turn's process tree cannot leave. The kernel
 * applies the mount to whatever a path RESOLVES to — a relative spelling, a
 * stripped NUL, a chain of links through a directory outside the worktree, a
 * shell — so no transformation the runtime applies before writing can reach
 * around it, and a hard link out of the mount is refused as cross-device.
 *
 * The mount is PROVED before the model is launched: a shell in the same
 * sandbox tries to create a file in every root and every attempt must fail.
 * A root that is not an existing directory cannot be mounted and refuses the
 * turn — as does a missing bubblewrap, or a namespace the host will not grant —
 * since a fence that could not be put up is not a fence.
 *
 * Returns the bubblewrap arguments the turn is to be launched with.
 */
export async function mountReadOnly (resolvedRoots, { invocationId, signal }) {
  const refuse = (message) => new ProcessError(message, { kind: 'environment-error', started: false, invocationId })
  for (const root of resolvedRoots) {
    const stat = await fs.stat(root).catch(() => null)
    if (!stat?.isDirectory()) throw refuse(`read-only root ${root} is not an existing directory, so it cannot be mounted read-only for this turn`)
  }
  const argv = ['--die-with-parent', '--dev-bind', '/', '/', ...resolvedRoots.flatMap((root) => ['--ro-bind', root, root])]
  const script = 'status=0; for d in "$@"; do f="$d/.devpanel-ro-probe-$$"; if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo "WRITABLE $d"; status=1; else echo "READ-ONLY $d"; fi; done; exit $status'
  let probe
  try {
    probe = await runProcess({ command: BWRAP(), args: [...argv, '--', '/bin/sh', '-c', script, 'devpanel-ro-probe', ...resolvedRoots], signal, stdin: '', maxBuffer: 65536 })
  } catch (error) {
    throw refuse(`bubblewrap is unavailable (${error.message}); a gemini writer with read-only roots needs it to mount ${resolvedRoots.join(', ')} read-only`)
  }
  const lines = probe.stdout.split(NL)
  const unproved = resolvedRoots.filter((root) => !lines.includes(`READ-ONLY ${root}`))
  if (probe.cancelled) throw cancelledError(probe.termination)
  if (probe.code !== 0 || unproved.length) {
    const detail = (probe.stderr.trim() || lines.filter((l) => l.startsWith('WRITABLE')).join('; ') || `exit ${probe.code}`).slice(0, 400)
    throw refuse(`the read-only mount for ${unproved.length ? unproved.join(', ') : resolvedRoots.join(', ')} could not be proved before launch: ${detail}`)
  }
  return argv
}

/**
 * The names of the system policy files that would make the runtime drop
 * `--admin-policy`. Mirrors the runtime's own test (policy/config.ts, v0.60.0:
 * any `.toml` entry in the system policies directory); an unreadable directory
 * other than a missing one is reported as such rather than assumed empty.
 */
export async function systemPolicyFiles () {
  try {
    return (await fs.readdir(systemPoliciesDir())).filter((f) => f.endsWith('.toml')).sort()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
}

/** The keys this adapter manages in a settings file, merged over what is there; null when nothing would change. */
function mergeManaged (existing, { authType, readSeat }) {
  const next = structuredClone(existing)
  if (authType) next.security = { ...(next.security ?? {}), auth: { ...(next.security?.auth ?? {}), selectedType: authType, enforcedType: authType } }
  if (readSeat) next.context = { ...(next.context ?? {}), fileFiltering: { ...(next.context?.fileFiltering ?? {}), ...READ_SEAT_FILTERING } }
  return JSON.stringify(next) === JSON.stringify(existing) ? null : next
}

/** A settings file as a JSON object: {} when absent, a refusal when it cannot be read as one. */
async function readSettings (file, what, refuse) {
  let raw
  try { raw = await fs.readFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { settings: {}, present: false }
    throw refuse(`${what} ${file} cannot be read (${error.code}); refusing to launch without knowing what it selects`)
  }
  let settings
  try { settings = JSON.parse(raw) } catch { throw refuse(`${what} ${file} are not plain JSON; refusing to guess what they select`) }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw refuse(`${what} ${file} are not a JSON object; refusing to guess what they select`)
  return { settings, present: true }
}

/** What a read seat's file tools must not skip: a consult seat is asked because it can read the ignored files too. */
const READ_SEAT_FILTERING = Object.freeze({ respectGitIgnore: false, respectGeminiIgnore: false })

/**
 * Put this connection's settings where the installed runtime loads them, and
 * refuse what would outrank them.
 *
 * Decision: the USER tier of the connection's own home, not a system settings
 * file. The runtime loads a system settings file only from a path it finds
 * secure: the file and every directory above it owned by root and closed to
 * group and others (its settings loader, v0.60.0). A service that is not root
 * cannot make one, and inside the seat fence even root's files read as another
 * uid. The copy this adapter used to hand over through
 * GEMINI_CLI_SYSTEM_SETTINGS_PATH was skipped with a warning on every turn, so
 * nothing it held was in force.
 *
 * The runtime still picks `security.auth.selectedType` from its merged settings
 * before it looks at any environment variable, and the workspace's own
 * `.gemini/settings.json` outranks the user tier (a headless turn must state
 * trust, so it is loaded). What cannot be outranked is therefore checked before
 * launch: a workspace file, or an account's own settings, that selects or
 * enforces another method is a refused start, never another login. A host's
 * real system settings are the operator's and outrank everything; one that
 * enforces another method is refused the same way.
 *
 * A keyed connection's home is this adapter's (resolveConnection), so the
 * method is written there, selected and enforced, beside whatever the file
 * already holds. An account's home is the person's: it is only read. A read
 * seat's home (its own, `.read`) also turns the ignore filtering off, which
 * `read_file` and `grep_search` offer no parameter for.
 *
 * Pitfall: the file is shared by every turn of that home, and each turn's
 * configuration guard compares it before and after. The content is a function
 * of the home alone, so it changes only the first time (or when this code
 * changes); a turn of the same home running at that moment would see a change
 * it did not make.
 */
export async function applySettings (env, applied, { cwd, readSeat = false, invocationId = null } = {}) {
  if (!applied.authType) return null
  const refuse = (message) => new ProcessError(message, { kind: 'configuration-error', started: false, invocationId })
  const conflict = (settings, file, whose) => {
    const auth = settings.security?.auth ?? {}
    for (const key of ['enforcedType', 'selectedType']) {
      if (auth[key] && auth[key] !== applied.authType) {
        throw refuse(`${whose} ${file} ${key === 'enforcedType' ? 'enforce' : 'select'} authentication "${auth[key]}"; this connection needs "${applied.authType}"`)
      }
    }
  }
  const hostPath = hostSystemSettingsPath(env)
  const host = await readSettings(hostPath, 'gemini system settings', refuse)
  conflict(host.settings, hostPath, 'gemini system settings')

  // The workspace tier: loaded from the directory the turn runs in, unless that is the home itself.
  const workspacePath = path.join(cwd, '.gemini', 'settings.json')
  const userPath = path.join(env.GEMINI_CLI_HOME ?? os.homedir(), '.gemini', 'settings.json')
  let workspace = { settings: {}, present: false }
  if (path.resolve(workspacePath) !== path.resolve(userPath)) {
    workspace = await readSettings(workspacePath, 'the workspace\'s gemini settings', refuse)
    conflict(workspace.settings, workspacePath, 'the workspace\'s gemini settings')
  }
  const user = await readSettings(userPath, applied.account ? 'the account\'s gemini settings' : 'this connection\'s gemini settings', refuse)
  let tier = 'verified'
  if (applied.account) conflict(user.settings, userPath, 'the account\'s gemini settings')
  else {
    const next = mergeManaged(user.settings, { authType: applied.authType, readSeat })
    if (next) {
      await fs.mkdir(path.dirname(userPath), { recursive: true })
      const temp = `${userPath}.${process.pid}.${crypto.randomUUID()}.tmp`
      await fs.writeFile(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temp, userPath)
    }
    tier = 'user'
  }
  const filtering = !readSeat ? null
    : applied.account ? 'not applied: an account\'s home is the person\'s own'
      : workspace.settings.context?.fileFiltering ? 'set, but the workspace\'s settings name their own' : READ_SEAT_FILTERING
  return { selectedType: applied.authType, enforcedType: applied.authType, tier, file: userPath, hostSettings: host.present ? hostPath : null, workspaceSettings: workspace.present ? workspacePath : null, fileFiltering: filtering }
}
