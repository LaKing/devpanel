// Gemini adapter: the ADMIN-tier policy file written per invocation: which tools a seat may use and which paths
// it may name.
import fs from 'node:fs/promises'
import path from 'node:path'
import { NL } from '../shared.mjs'

// --- the permission fence -------------------------------------------------------

/*
 * Tool names as registered by the runtime (v0.60.0). Enumerated rather than
 * matched by `readOnlyHint`, so a tool that arrives later — or one whose
 * annotation changes — is denied by the catch-all instead of being allowed by a
 * description of itself.
 */
const READ_TOOLS = ['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory']

const BOOKKEEPING_TOOLS = ['write_todos', 'update_topic', 'complete_task']

const NETWORK_TOOLS = ['web_fetch', 'google_web_search']

const WRITE_TOOLS = ['write_file', 'replace']

const SHELL_TOOLS = ['run_shell_command', 'list_background_processes', 'read_background_output']

// Mode transitions and anything that runs work we have not fenced. `exit_plan_mode`
// is allowed to the model in headless runs by the shipped plan policy, so it is
// denied here explicitly rather than left to a mode we do not rely on anyway.
const ESCALATION_TOOLS = ['enter_plan_mode', 'exit_plan_mode', 'invoke_agent', 'activate_skill', 'take_snapshot', 'ask_user']

/**
 * The acknowledgement rule's tool name. It names NO tool: `glob_` is one
 * character from `glob`, which is what makes the runtime say so. Loading a
 * policy, the runtime warns about every rule whose tool name it does not
 * recognise but which is within three edits of one it does (validateToolName,
 * policy/config.ts v0.60.0), and prints that warning as
 *
 *   [WARNING] [ADMIN] Policy file warning in <file>:
 *
 * with the TIER it loaded the file at. That line is the only positive evidence
 * the runtime gives that the file was parsed at all; reading the file back from
 * disk proves only that this adapter can read what it wrote. The rule itself is
 * a deny at the lowest priority, so if a tool of this name ever appears it is
 * denied, not allowed.
 */
export const POLICY_CANARY_TOOL = 'glob_'

/** The line the runtime prints when it has loaded `fileName` at the admin tier. */
export const acknowledgementPattern = (fileName) =>
  new RegExp(`\\[ADMIN\\] Policy file warning in ${escapeRegex(fileName)}:`)

/** What the runtime prints when the fence is NOT in force. Each one aborts the turn. */
export const REJECTION_PATTERNS = [
  /\[ADMIN\] Policy file error[^\n]*/,
  /Ignoring --admin-policy[^\n]*/
]

const toml = (value) => Array.isArray(value)
  ? `[${value.map((v) => JSON.stringify(v)).join(', ')}]`
  : JSON.stringify(value)

const escapeRegex = (text) => text.replace(/[-[\]{}()*+?.,\\^$|#\s"]/g, '\\$&')

/**
 * Argument patterns that match a `file_path` under `root`, the way the policy
 * engine sees it. The engine matches `argsPattern` against a stable
 * serialisation of the tool's RAW arguments (policy/stable-stringify.ts,
 * v0.60.0): keys sorted, every top-level `"key":value` pair wrapped in NUL
 * characters, values JSON-encoded. So a write to /a/b/c is checked against
 *
 *   {\0"content":"…"\0,\0"file_path":"/a/b/c"\0}
 *
 * and a root is denied by its JSON-encoded spelling followed by `/` or the
 * closing quote, which is what keeps `/a/b` from also matching `/a/bc`.
 */
function rootPattern (root) {
  const encoded = escapeRegex(JSON.stringify(root).slice(1, -1))
  return `\\x00"file_path":"${encoded}(/|")`
}

/**
 * Spellings of a file path that are not its canonical one. The policy is
 * checked before the runtime resolves the path, so a rule that names a root by
 * its spelling is only as good as the spelling the model chose:
 * `/worktree/../evidence/x`, `/a/./evidence/x` and `/a//evidence/x` all land
 * inside a read-only root after resolution and none of them contains the root's
 * spelling. Rather than enumerate equivalents, every non-canonical spelling is
 * refused: a `..` segment, a `.` segment and an empty segment (`//`), anywhere.
 * What remains is one spelling per file, and that spelling is what the root
 * rules match. Several plain patterns rather than one alternation: the runtime
 * rejects a pattern with a quantifier inside a group that is itself quantified,
 * and plain patterns cannot trip that check.
 */
const SPELLING_PATTERNS = [
  ['a `..` segment', '\\x00"file_path":"\\.\\.(/|")'],
  ['a `..` segment', '\\x00"file_path":"[^\\x00]*/\\.\\.(/|")'],
  ['a `.` segment', '\\x00"file_path":"\\.(/|")'],
  ['a `.` segment', '\\x00"file_path":"[^\\x00]*/\\.(/|")'],
  ['an empty segment (`//`)', '\\x00"file_path":"[^\\x00]*//'],
  // The runtime strips NUL characters before it resolves the path, so
  // `ven\0dor` names `vendor`; the serialiser encodes the NUL as `\u0000`.
  ['a NUL character', '\\x00"file_path":"[^\\x00]*\\\\u0000']
]

/** Is `child` equal to `parent` or beneath it, both already resolved. */
const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/**
 * The admin-tier policy for one turn.
 *
 * Deny-by-default, then name what this seat may do. Priorities are within the
 * admin tier, which resolves above user, workspace and default rules — including
 * `--approval-mode yolo`, whose allow-all lives in the default tier. An
 * allow-list that misses something therefore fails CLOSED (the tool is denied),
 * which is the direction a permission mistake should fail in.
 *
 * `readOnlyRoots` are directories a WRITING seat may read but not change: the
 * engine's evidence directory, a project's configured roots. Gemini has no
 * read-only workspace root (`--include-directories` grants reads and writes
 * together), so the file tools are denied into those roots by argument pattern,
 * and the shell — which no path rule can reach — is denied outright for the
 * turn. The alternative was to refuse the seat; a writer with file tools and no
 * shell is still a writer, and the engine runs the checks itself.
 *
 * `carveOuts` are the writable areas (the worktree, scratch) that lie BENEATH a
 * read-only root, in which case the root is denied as a whole and each of them
 * is allowed back by spelling. Exempting the root instead would have exempted
 * every sibling in it. A read-only root that itself lies inside a carve-out
 * outranks the carve-out, so the order of nesting never decides who wins.
 *
 * Exported so the test suite can assert the artifact the runtime is handed,
 * rather than assert that the adapter meant well.
 */
export function buildPolicy ({ supervisorOnly = false, writesCode = false, networkAccess = false, readOnlyRoots = [], carveOuts = [] } = {}) {
  const shellFenced = writesCode && readOnlyRoots.length > 0
  const allowed = supervisorOnly
    ? []
    : [
        ...READ_TOOLS, ...BOOKKEEPING_TOOLS,
        ...(networkAccess ? NETWORK_TOOLS : []),
        ...(writesCode ? [...WRITE_TOOLS, ...(shellFenced ? [] : SHELL_TOOLS)] : [])
      ]

  const lines = [
    '# devpanel — generated per invocation, admin tier.',
    '# Admin rules resolve at 5.x, above YOLO\'s allow-all at 1.999: nothing the',
    '# model, the user config or an approval mode asks for can widen this.',
    '',
    '# 0. Acknowledgement. This names no tool. The runtime warns about a rule it',
    '#    does not recognise, naming this file and the tier it loaded it at, and',
    '#    that warning is the only evidence that this file was read at all. The',
    '#    adapter refuses the turn\'s answer unless it appeared.',
    '[[rule]]',
    `toolName = ${toml(POLICY_CANARY_TOOL)}`,
    'decision = "deny"',
    'priority = 1',
    '',
    '# 1. Nothing, unless named below.',
    '[[rule]]',
    'toolName = "*"',
    'decision = "deny"',
    'priority = 100',
    'denyMessage = "devpanel: this tool is not available to this role."',
    ''
  ]

  if (allowed.length) {
    lines.push(
      '# 2. What this role may use.',
      '[[rule]]',
      `toolName = ${toml(allowed)}`,
      'decision = "allow"',
      'priority = 110',
      ''
    )
  }

  lines.push(
    '# 3. Never, for any role: MCP servers this panel did not configure.',
    '[[rule]]',
    'toolName = "*"',
    'mcpName = "*"',
    'decision = "deny"',
    'priority = 130',
    'denyMessage = "devpanel: MCP tools are not available."',
    '',
    '# 4. Never, for any role: mode transitions, subagents, skills, prompts.',
    '#    Plan mode auto-approves its own exit in headless runs, so a role that',
    '#    could enter it could also leave it and take its write tools back.',
    '[[rule]]',
    `toolName = ${toml(ESCALATION_TOOLS)}`,
    'decision = "deny"',
    'priority = 140',
    'denyMessage = "devpanel: mode changes, subagents and skills are not available."',
    ''
  )

  if (!writesCode && !supervisorOnly) {
    // Redundant against the catch-all, and kept on purpose: a future edit that
    // widens the allow-list still cannot hand a non-writing role the ability to
    // change the candidate, because this rule outranks the allow.
    lines.push(
      '# 5. A role that is not the writer cannot write or run commands, and this',
      '#    outranks the allow-list above so widening that list cannot undo it.',
      '[[rule]]',
      `toolName = ${toml([...WRITE_TOOLS, ...SHELL_TOOLS])}`,
      'decision = "deny"',
      'priority = 150',
      'denyMessage = "devpanel: this role is read-only; source and Git state are not yours to change."',
      ''
    )
  }

  if (shellFenced) {
    lines.push(
      '# 6. Roots this role may read but must not change. They are mounted',
      '#    read-only for this turn; that mount is the boundary. These rules name',
      '#    them so a refused write is explained. The runtime matches a rule',
      '#    against the tool\'s RAW arguments, before it resolves the path, so',
      '#    each root is denied by its spellings and every other spelling of a',
      '#    path (a `..`, `.`, empty segment or NUL) is refused outright below, at',
      '#    a higher priority than anything that allows a write. The shell is',
      '#    denied for the turn.',
      '[[rule]]',
      `toolName = ${toml(SHELL_TOOLS)}`,
      'decision = "deny"',
      'priority = 155',
      `denyMessage = ${toml(`devpanel: the shell is not available in this turn; ${readOnlyRoots.join(', ')} must stay read-only and no shell rule can guarantee that.`)}`,
      ''
    )
    for (const root of readOnlyRoots) {
      // A root nested inside a writable carve-out outranks the carve-out.
      const nested = carveOuts.some((area) => within(root, area))
      lines.push(
        '[[rule]]',
        `toolName = ${toml(WRITE_TOOLS)}`,
        `argsPattern = ${toml(rootPattern(root))}`,
        'decision = "deny"',
        `priority = ${nested ? 164 : 160}`,
        `denyMessage = ${toml(`devpanel: ${root} is read-only for this role.`)}`,
        ''
      )
    }
    for (const area of carveOuts) {
      lines.push(
        '# 6a. A writable area beneath a read-only root: the root stays denied,',
        '#     this area alone is allowed back, by its spelling only.',
        '[[rule]]',
        `toolName = ${toml(WRITE_TOOLS)}`,
        `argsPattern = ${toml(rootPattern(area))}`,
        'decision = "allow"',
        'priority = 162',
        ''
      )
    }
    lines.push(
      '# 7. Only the canonical spelling of a path is accepted, so the rules above',
      '#    see the same path the runtime will resolve. Above every allow.'
    )
    for (const [what, pattern] of SPELLING_PATTERNS) {
      lines.push(
        '[[rule]]',
        `toolName = ${toml(WRITE_TOOLS)}`,
        `argsPattern = ${toml(pattern)}`,
        'decision = "deny"',
        'priority = 165',
        `denyMessage = ${toml(`devpanel: a file path with ${what} is refused; name the file by its resolved path inside the worktree or scratch.`)}`,
        ''
      )
    }
  }

  return lines.join(NL)
}

/**
 * Which of a turn's roots a writing seat may not change: every root that is not
 * exactly a writable area (scratch, the worktree), compared by resolved path.
 * A root that CONTAINS a writable area is still read-only — exempting it would
 * exempt its every sibling — and the area beneath it is returned as a carve-out.
 * Each is returned in its configured spelling and, when it differs, its
 * resolved one, and — for a root inside the working directory — its relative
 * one, because the policy matches the spelling the model uses. These spellings
 * are what the policy DENIES BY NAME so the model is told why; what keeps the
 * roots unchanged is the read-only mount (`mountReadOnly`), which does not care
 * how a path was spelled or what it was resolved through.
 */
export async function readOnlyRootsFor (roots, writable, cwd) {
  const real = async (p) => fs.realpath(p).catch(() => path.resolve(p))
  const areas = []
  for (const area of writable.filter(Boolean)) areas.push({ spellings: [path.resolve(area), await real(area)], resolved: await real(area) })
  const here = cwd ? await real(cwd) : null
  const spellings = (configured, resolved) => {
    const out = [path.resolve(configured), resolved]
    if (here && within(resolved, here) && resolved !== here) out.push(path.relative(here, resolved))
    return [...new Set(out)]
  }
  const readOnly = []
  const carve = []
  const resolvedRoots = []
  for (const root of roots) {
    const resolved = await real(root)
    if (areas.some((a) => a.resolved === resolved)) continue
    resolvedRoots.push(resolved)
    for (const s of spellings(root, resolved)) if (!readOnly.includes(s)) readOnly.push(s)
    for (const a of areas) {
      if (!within(a.resolved, resolved)) continue
      for (const s of new Set(a.spellings)) if (!carve.includes(s)) carve.push(s)
    }
  }
  return { readOnlyRoots: readOnly, carveOuts: carve, resolvedRoots: [...new Set(resolvedRoots)] }
}
