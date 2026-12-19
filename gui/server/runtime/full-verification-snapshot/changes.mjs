import { orderedReads } from '../ordered-reads.mjs'
// Full verification snapshot: the commits since the previous cycle, for the cycle's change list.
import { NUL, readGit } from './git.mjs'

// ------------------------------------------------- what changed since the last verification

/** Commits of a range kept in a cycle's change list (full-verification.mjs cycleChanges); every list carries its total. */
export const CHANGE_COMMITS = 200

/** Paths kept per list of a cycle's change list (uncommitted paths, a commit's paths no delivery explains). */
export const CHANGE_PATHS = 200

const US = String.fromCharCode(31)

/**
 * The commits of a checkout's range, oldest first: `from..to`, or with no `from` every commit of `to` since `since`. At most
 * `max` (the newest), each with its first parent, author name, author date, subject and the paths it changed against that
 * parent (`--root` for a root commit); `total` counts the whole range, `fromIsAncestor` whether `from` is one of `to`.
 */
export async function rangeCommits ({ checkout, from = null, to, since = null, max = CHANGE_COMMITS, git = readGit }) {
  const where = ['-C', checkout]
  const select = [...(!from && since ? [`--since=${since}`] : []), from ? `${from}..${to}` : to]
  const total = Number((await git([...where, 'rev-list', '--count', ...select])).trim())
  const listed = (await git([...where, 'log', `--max-count=${max}`, '-z', `--format=%H${US}%P${US}%an${US}%aI${US}%s`, ...select])).split(NUL).filter(Boolean)
  const commits = await orderedReads(listed.reverse(), 4, async line => {
    const [sha, parents, author, authoredAt, subject] = line.replace(/^\n/, '').split(US)
    const parent = parents.split(' ').filter(Boolean)[0] ?? null
    const paths = (await git([...where, 'diff-tree', '-r', '-z', '--no-renames', '--name-only', '--no-commit-id', ...(parent ? [parent, sha] : ['--root', sha])])).split(NUL).filter(Boolean)
    return { sha, parent, author, authoredAt, subject, paths }
  })
  const fromIsAncestor = from ? await git([...where, 'merge-base', '--is-ancestor', from, to]).then(() => true, () => false) : null
  return { total, commits, fromIsAncestor }
}

/** The commits `headBefore..commit` of a checkout (a checkpoint step's), or the commit alone when that cannot be listed. */
export async function stepCommits ({ checkout, headBefore = null, commit, git = readGit }) {
  if (!headBefore) return [commit]
  return (await git(['-C', checkout, 'rev-list', `${headBefore}..${commit}`]).catch(() => `${commit}\n`)).split('\n').filter(Boolean)
}

// Keep pathspecs, unusual names and oversized arguments on the single read.
const plainName = (rel) => typeof rel === 'string' && rel.length > 0 && !rel.startsWith(':') &&
  !rel.includes(NUL) && rel.split('/').every((p) => p && p !== '.' && p !== '..') && !/[*?\[\\]/.test(rel) && Buffer.byteLength(rel) <= 1024

function * groups (paths) {
  let batch = []
  let bytes = 0
  for (const rel of paths) {
    if (!plainName(rel)) continue
    const n = Buffer.byteLength(rel) + 1
    if (batch.length >= 512 || bytes + n > 24 * 1024) {
      yield batch
      batch = []
      bytes = 0
    }
    batch.push(rel)
    bytes += n
  }
  if (batch.length) yield batch
}

// A single Git path can also denote a directory. When a batch includes its
// descendant Git may print just one. Keep individual reads for both names.
function ambiguous (names) {
  const overlap = new Set()
  for (const name of names) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
      const prefix = name.slice(0, i)
      if (names.has(prefix)) { overlap.add(name); overlap.add(prefix) }
    }
  }
  return overlap
}

function completeBatch (out, wanted) {
  if (out && !out.endsWith(NUL)) return null
  const rows = new Map()
  for (const line of out.split(NUL).filter(Boolean)) {
    const tab = line.indexOf('\t')
    const rel = line.slice(tab + 1)
    if (tab < 1 || !wanted.has(rel) || rows.has(rel)) return null
    if (!/^[0-7]{6} (?:blob|tree|commit) (?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line.slice(0, tab))) return null
    rows.set(rel, identity(line, tab))
  }
  return rows
}

function identity (line, tab) {
  const [mode, type, oid] = line.slice(0, tab).split(' ')
  return type === 'tree' ? { other: true } : { mode, [oid.length === 64 ? 'sha256' : 'sha1']: oid }
}

/**
 * What a commit of a checkout holds at a path, as staging-coverage.mjs `holds` reads it
 * ({mode, sha1|sha256}, null when absent, `{other: true}` for a directory). The optional
 * prefetch shares the same (commit, path) memo as calls to `treeReader(checkout)(sha)(rel)`.
 */
export function treeReader (checkout, { git = readGit } = {}) {
  const memo = new Map()
  const list = (sha, paths) => git(['-C', checkout, 'ls-tree', '-z', '--full-tree', sha, '--', ...paths])
  const read = (sha) => (rel) => {
    const key = `${sha}${NUL}${rel}`
    if (!memo.has(key)) {
      memo.set(key, list(sha, [rel]).then((out) => {
        for (const line of out.split(NUL).filter(Boolean)) {
          const tab = line.indexOf('\t')
          if (line.slice(tab + 1) === rel) return identity(line, tab)
        }
        return null
      }))
    }
    return memo.get(key)
  }
  read.prefetch = async (sha, paths) => {
    const key = (rel) => `${sha}${NUL}${rel}`
    for (const batch of groups([...paths].filter((rel) => !memo.has(key(rel))))) {
      if (batch.length < 2) continue
      const wanted = new Set(batch)
      let out
      try { out = await list(sha, batch) } catch { continue }
      // Only a successful, well-formed listing proves absence, and only
      // for unambiguous exact names. A failed batch has no effect.
      const rows = completeBatch(out, wanted)
      if (!rows) continue
      const overlaps = ambiguous(wanted)
      for (const rel of wanted) {
        if (overlaps.has(rel) || memo.has(key(rel))) continue
        memo.set(key(rel), Promise.resolve(rows.get(rel) ?? null))
      }
    }
  }
  return read
}
