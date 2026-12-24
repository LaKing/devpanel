import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { hashFiles } from './hash-files.mjs'
import { orderedReads } from './ordered-reads.mjs'
import { systemClock } from './clock.mjs'
import { collectionMatcher } from './modules-tier.mjs'
import { generatedFiles } from './generated-files.mjs'

/*
 * Revision fingerprint: the identity of a candidate.
 *
 * Deliberately NOT a git diff (which omits untracked files) and NOT a commit hash
 * (which misses uncommitted work). It is a canonical hash over the complete
 * deliverable content set, with deletions recorded explicitly so removing a file
 * changes the fingerprint.
 */

const DEFAULT_EXCLUDES = ['.git', 'node_modules', '.devpanel-lock']

/*
 * Mount targets a seat turn's fence leaves in the worktree. The Claude CLI's
 * Bash sandbox (harness/claude.mjs `settings.sandbox`) binds /dev/null over these
 * paths for each command; bubblewrap creates each missing one and the CLI removes
 * it when the command ends, so a killed turn leaves them. `.claude/.cc-writes/`
 * (a trailing slash: a directory) the CLI leaves behind even on a clean end. The
 * list is the CLI's and is not published: it was read off a live seat's mount
 * table. A CLI that binds another path shows up as a quarantine naming read-only
 * empty files; change it here. A run keeps the list it was provisioned with (`workspace.fenceStubs`).
 */
export const FENCE_STUBS = Object.freeze([
  '.bash_profile', '.bashrc', '.gitconfig', '.gitmodules', '.idea', '.mcp.json', '.profile', '.ripgreprc', '.vscode', '.zprofile', '.zshrc',
  '.claude/.cc-writes/', '.claude/agents', '.claude/commands', '.claude/hooks', '.claude/launch.json', '.claude/loop.md', '.claude/output-styles',
  '.claude/routines', '.claude/scheduled_tasks.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/skills', '.claude/workflows'
])

/**
 * Which listed files are the fence's, file by file, so a kill inside a sandbox's
 * setup or cleanup leaves nothing that counts: as measured on a live seat's targets,
 * each is an empty regular file with no write bit. Any file with bytes or a write bit
 * is a change, and a path the base holds (`held`) never is a stub. Nothing on disk
 * says who made such a file, so one an author made empty and read-only on purpose
 * reads as a stub and is not delivered, though its existence or mode may have
 * mattered: a known loss the owner confirmed, of unmeasured rarity, with every path
 * it touches kept on the run's record (docs/source-integrity.md).
 */
export async function fenceStubSet (root, stubs = [], held = null) {
  const files = stubs.filter((rel) => !rel.endsWith('/') && !held?.has(rel))
  const stats = await Promise.all(files.map((rel) => fs.lstat(path.join(root, rel)).catch(() => null)))
  return new Set(files.filter((rel, i) => stats[i]?.isFile() && stats[i].size === 0 && !(stats[i].mode & 0o222)))
}

/*
 * How a file's mode enters the fingerprint. `exec-bit` (current) records the
 * executable bit only, the one thing Git carries and a patch can rebuild.
 * `posix` (legacy) recorded every permission bit, which made a candidate with a
 * 0600 file unrebuildable; it is kept only to prove that a revision recorded
 * under it is still byte-for-byte the same content, so it can be re-expressed.
 */
export const FINGERPRINT_RULE = 'exec-bit'
export const LEGACY_FINGERPRINT_RULE = 'posix'

const sha256 = (buf) => 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex')

async function walk (root, excludes, prefix = '', strict = false, projection = {}, seen = null) {
  const out = []
  // Read a bounded number of directories at each depth. Leave each subtree
  // in its parent's sorted position so the original depth-first order survives.
  let level = [{ prefix, out }]
  while (level.length) {
    const below = await orderedReads(level, 8, dir => readDirectory(root, excludes, dir, strict, projection, seen))
    level = below.flat()
  }
  return out.flat(Infinity)
}

async function readDirectory (root, excludes, { prefix, out }, strict, projection, seen) {
  const children = []
  const descend = rel => {
    const files = []
    out.push(files)
    children.push({ prefix: rel, out: files })
  }
  let entries
  try {
    entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true })
  } catch (error) {
    if (strict) throw error
    return children
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // A `.git` entry below the root is a repository the host would resolve
    // (git records it as a gitlink to that repository's HEAD). It is skipped
    // like the root one, but its place is reported (R9-3).
    if (entry.name === '.git' && prefix && seen) seen.nestedGit.push(`${prefix}/.git`)
    if (excludes.includes(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (projection.exclude?.(rel)) continue
    if (!entry.isDirectory() && projection.results?.(rel)) continue
    if (entry.isFile() && projection.stubs?.has(rel)) continue
    if (entry.isFile() && projection.generated?.has(rel)) continue
    // Delivery reads the same materialized source composition as the candidate.
    // This traversal is read-only; delivery routes changes to bound Git owners.
    if (entry.isSymbolicLink() && projection.materialize?.some(p => rel === p || rel.startsWith(p + '/'))) {
      const stat = await fs.stat(path.join(root, rel))
      if (stat.isDirectory()) descend(rel)
      else if (stat.isFile()) out.push({ rel, link: false })
      else throw new Error(`unsupported materialized source entry: ${rel}`)
      continue
    }
    if (entry.isSymbolicLink()) out.push({ rel, link: true })   // never followed: its identity is its target
    else if (entry.isDirectory()) descend(rel)
    else if (entry.isFile()) out.push({ rel, link: false })
    else if (strict) throw new Error(`unsupported source entry: ${rel}`)
  }
  return children
}

/**
 * What Git calls this path's content, the way a delivery's patch names it: its
 * mode and blob id (both hash kinds, a repository uses one). Null when nothing is
 * there, `{ other: true }` for a directory or special file.
 */
export async function gitIdentity (full) {
  const stat = await fs.lstat(full).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })
  if (!stat) return null
  if (!stat.isFile() && !stat.isSymbolicLink()) return { other: true }
  const bytes = stat.isSymbolicLink() ? await fs.readlink(full, { encoding: 'buffer' }) : await fs.readFile(full)
  const digest = (kind) => crypto.createHash(kind).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  return { mode: stat.isSymbolicLink() ? '120000' : (stat.mode & 0o100) ? '100755' : '100644', sha1: digest('sha1'), sha256: digest('sha256') }
}

/**
 * @param dir       the workspace to fingerprint
 * @param baseline  map of path -> contentHash at the base commit, so deletions
 *                  can be recorded rather than silently vanishing
 */
export async function fingerprint (dir, {
  baseCommit = null,
  baseline = new Map(),
  excludes = DEFAULT_EXCLUDES,
  strict = false,
  includePaths = [],
  projection = {},
  clock = systemClock,
  rule = FINGERPRINT_RULE,
  /*
   * Stat-validated reuse, for repeated captures of one tree (integrity checks
   * before and after every turn). `reuse.entries` maps a path to what an earlier
   * capture saw — inode, size, mtime, ctime, permission bits and the resulting
   * hash — and a file whose stat is identical, and was last modified comfortably
   * before that capture began, keeps its hash without being read. ctime cannot
   * be set from user space and changes on every write, rename or chmod, so an
   * identical stat is an unchanged file; a file touched close to the earlier
   * capture (git's "racy" case) is always re-read. `record` receives this
   * capture's stats for the next one.
   */
  reuse = null,
  record = null,
  concurrency = 8
} = {}) {
  if (![FINGERPRINT_RULE, LEGACY_FINGERPRINT_RULE].includes(rule)) throw new Error(`unknown fingerprint rule: ${rule}`)
  // Recorded modes that cannot be read are not "no modes": a fingerprint taken
  // without them would call a mode-only change unchanged. Refuse instead.
  if (baseline.modesError) throw new Error(`cannot fingerprint against a baseline whose recorded modes are unreadable: ${baseline.modesError}`)
  const seenGit = { nestedGit: [] }
  const stubs = projection.stubs ? await fenceStubSet(dir, projection.stubs, baseline) : undefined
  // A result file the base tracks is the project's own source; any other is never the candidate's (candidateProjection).
  const results = projection.results ? (rel) => projection.results(rel) && !baseline.has(rel) : undefined
  // The project's generated files (generated-files.mjs): one predicate with review, given this baseline.
  const generated = projection.generated ? await generatedFiles(dir, projection.generated.rules, { gitDir: projection.generated.gitDir, baseline }) : undefined
  const present = await walk(dir, excludes, '', strict, { ...projection, stubs, results, generated }, seenGit)
  const found = new Set(present.map((p) => p.rel))
  // Tracked paths under exclusions (a committed node_modules can be tens of
  // thousands): stat them in parallel, keep their order.
  const extra = includePaths.filter((rel) => !found.has(rel))
  const stats = await orderedReads(extra, 32, rel => fs.lstat(path.join(dir, rel)).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  }))
  for (const [i, rel] of extra.entries()) {
    const stat = stats[i]
    if (!stat) continue
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`unsupported tracked source entry: ${rel}`)
    present.push({ rel, link: stat.isSymbolicLink() })
  }
  const entries = []

  const hashed = await hashFiles(dir, present, { rule, reuse, record, concurrency })
  for (const [i, { rel }] of present.entries()) {
    const { contentHash, mode } = hashed[i]
    const was = baseline.get(rel)
    // A baseline that carries modes (recorded under the current rule) lets a
    // mode-only change count: content equal, executable bit flipped.
    const wasMode = rule === FINGERPRINT_RULE ? baseline.modes?.get(rel) : undefined
    const sameMode = wasMode === undefined || wasMode === mode
    entries.push({
      path: rel,
      status: was === undefined ? 'added' : (was === contentHash && sameMode) ? 'unchanged' : 'modified',
      mode,
      contentHash
    })
  }

  // Deletions are explicit: a file present at the base and absent now is part of
  // the candidate, and must change the fingerprint.
  const seen = new Set(present.map((p) => p.rel))
  for (const [rel] of baseline) {
    if (seen.has(rel)) continue
    // Destination only. Its validated committed directories are the exact
    // baseline bytes. Candidate fingerprints always read the actual files.
    if (projection.baseOnly?.(rel)) {
      const mode = baseline.modes?.get(rel)
      if (!mode) throw new Error('Missing baseline mode for committed directory entry ' + rel)
      entries.push({ path: rel, status: 'unchanged', contentHash: baseline.get(rel), mode })
    } else entries.push({ path: rel, status: 'deleted', contentHash: null })
  }

  entries.sort((a, b) => a.path.localeCompare(b.path))

  const canonical = entries
    .map((e) => [e.path, e.status, e.mode ?? '', e.contentHash ?? ''].join(' '))
    .join(String.fromCharCode(10))

  return {
    algorithm: 'sha256',
    rule,
    baseCommit,
    scope: { includeUntracked: true, excludes },
    entries,
    fingerprint: sha256(canonical),
    computedAt: clock.iso(),
    // Not part of the fingerprint (a `.git` entry is never content); integrity
    // compares it against the provisioned tree.
    nestedGit: seenGit.nestedGit.sort(),
    // Not part of the fingerprint either: what the project's generated-files rule left out.
    ...(generated ? { generated: [...generated].sort() } : {})
  }
}

/**
 * The identity of a tree's bytes, whatever base it was fingerprinted against:
 * each present file's path, mode and content. A revision fingerprint holds each
 * path's status against its baseline and the deletions, so the same bytes on
 * another base have another fingerprint; this stays the same, for a candidate
 * and for a base drive of the same tree (selftest-history.mjs).
 */
export function treeIdentity (entries) {
  const present = (entries ?? []).filter((e) => e.status !== 'deleted' && e.contentHash)
  return sha256(present.map((e) => [e.path, e.mode ?? '', e.contentHash].join('\0')).sort().join('\n'))
}

/**
 * Content hashes of everything in `dir`, for use as a later fingerprint's
 * baseline. The map carries a `modes` map beside it (path -> mode under the
 * current rule), so a change to nothing but the executable bit still counts.
 */
export async function baselineOf (dir, { excludes = DEFAULT_EXCLUDES, projection = {}, concurrency = 8 } = {}) {
  const map = new Map()
  map.modes = new Map()
  // Nothing on disk before the first turn is a stub: it is what the turn received.
  const files = await walk(dir, excludes, '', false, { ...projection, stubs: undefined, generated: undefined })
  const hashes = await hashFiles(dir, files, { rule: FINGERPRINT_RULE, concurrency })
  for (const [i, { rel }] of files.entries()) {
    const { contentHash, mode } = hashes[i]
    map.set(rel, contentHash)
    map.modes.set(rel, mode)
  }
  return map
}

/**
 * What a workspace's fingerprints leave out beyond the defaults. A worktree
 * never contains the project's snapshot excludes (they are cut from its base),
 * but an in-place run works in the live checkout, where they sit beside the
 * source: runtime state, sockets, secrets and dependency trees a running
 * application keeps changing. Every fingerprint of that checkout skips them.
 * The project's tooling mount targets (`workspace.toolingMounts`) are never
 * the candidate's either: tooling bound read-only into the seat fence. Nor is a
 * fence stub (`workspace.fenceStubs`, FENCE_STUBS), which the tree tells from a
 * real file at that path (fenceStubSet), so it is a list beside `exclude`, not in it.
 */
export function workspaceProjection (workspace) {
  const patterns = workspace?.isolation === 'in-place' ? (workspace.base?.excludes ?? []) : []
  const mounts = workspace?.toolingMounts ?? []
  const stubs = workspace?.fenceStubs ?? []
  // An in-place run works in the live checkout, where the panel itself writes stored results (stored-results.mjs).
  const live = workspace?.liveResults === true && workspace.isolation === 'in-place' ? workspace.resultCollections ?? [] : []
  if (!patterns.length && !mounts.length && !stubs.length && !live.length) return {}
  return {
    ...(live.length ? { results: (rel) => isResultPath(rel, live) } : {}),
    ...(stubs.length ? { stubs } : {}),
    ...(patterns.length || mounts.length ? { exclude: (rel) => mounts.some((t) => rel === t || rel.startsWith(t + '/')) || patterns.some((pattern) => path.matchesGlob(rel, pattern)) } : {})
  }
}

/** The framework's stored selftest result of a module, `<collection>/<module>/testresults.json` (stored-results.mjs). */
export const RESULT_FILE = 'testresults.json'

/** Whether a path is a module's stored result under the declared collections. */
export function isResultPath (rel, collections) {
  if (!collections?.length || !rel.endsWith(`/${RESULT_FILE}`)) return false
  const parts = rel.split('/')
  return parts.length === 3 && collectionMatcher(collections)(parts[0])
}

/**
 * What a CANDIDATE's fingerprints leave out: everything workspaceProjection does, every stored selftest
 * result the base does not track, and the project's generated files (generated-files.mjs). A seat can write one into the worktree, and its word must never reach what
 * runs, what is reported or what is delivered. Integrity captures keep workspaceProjection: they compare whole
 * trees across restarts, and a path left out later would read as a change.
 */
export function candidateProjection (workspace) {
  const collections = workspace?.resultCollections
  const rules = workspace?.generatedFiles
  return { ...workspaceProjection(workspace), ...(collections?.length ? { results: (rel) => isResultPath(rel, collections) } : {}),
    // The project's generated files (`workspace.generatedFiles`, git-worktree runs): untracked, ignored, marked copies a tool regenerates.
    ...(rules?.length ? { generated: { rules, gitDir: workspace.gitDir ?? null } } : {}) }
}

/** The stored results that lie in a tree without being tracked by its base: what candidateProjection leaves out there. */
export async function strayResults (root, collections, baseline = new Map()) {
  const isCollection = collectionMatcher(collections ?? [])
  const out = []
  for (const c of collections?.length ? await fs.readdir(root, { withFileTypes: true }).catch(() => []) : []) {
    if (!isCollection(c.name)) continue
    for (const m of await fs.readdir(path.join(root, c.name)).catch(() => [])) {
      const rel = `${c.name}/${m}/${RESULT_FILE}`
      if (!baseline.has(rel) && await fs.lstat(path.join(root, rel)).then(() => true, () => false)) out.push(rel)
    }
  }
  return out
}

/** The stored results among a change set's paths that the base does not track: a delivery naming one is refused. */
export const resultPathsOf = (paths, collections, baseline = new Map()) => paths.filter((rel) => isResultPath(rel, collections) && !baseline.has(rel))

/** The collections that rule reads for a run: its workspace's, or (a run older code started) its recorded base's. */
export const resultCollectionsOf = (run) => run?.workspace?.resultCollections ?? run?.modules?.base?.collections ?? null

/**
 * Symlinks under `dir` whose target resolves outside `dir`. These are the
 * links through which a candidate could reach — and change — live files.
 */
export async function escapingLinks (dir, { excludes = ['.git'] } = {}) {
  // Isolation has its own traversal: a link under node_modules or any other
  // path the FINGERPRINT ignores still reaches outside the worktree, so the
  // fingerprint's exclusions must not hide it here.
  const root = await fs.realpath(dir)
  const out = []
  for (const { rel, link } of await walk(dir, excludes)) {
    if (!link) continue
    const full = path.join(dir, rel)
    const target = await fs.readlink(full)
    let resolved
    try { resolved = await fs.realpath(full) } catch { resolved = path.resolve(path.dirname(full), target) }
    if (resolved !== root && !resolved.startsWith(root + path.sep)) out.push({ path: rel, target, resolved })
  }
  return out
}
