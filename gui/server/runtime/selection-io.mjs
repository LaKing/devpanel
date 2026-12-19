import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { orderedReads } from './ordered-reads.mjs'

// Keep enough work queued to fill libuv's pool without giving one snapshot
// an unbounded share of the panel's pending file operations.
const width = 8

// A literal mount path cannot match a different subtree. Still let Node decide
// every potential match (including dot files and the semantics of /**).
export function exclusionTest (patterns) {
  const tests = patterns.map(pattern => {
    const literal = process.platform === 'linux' && pattern.split('/').every(part =>
      /^[a-zA-Z0-9._@-]+$/.test(part) && part !== '.' && part !== '..')
    return rel => {
      if (literal && rel !== pattern && !rel.startsWith(pattern + '/')) return false
      return path.matchesGlob(rel, pattern) || path.matchesGlob(rel, pattern + '/**')
    }
  })
  return rel => tests.some(matches => matches(rel))
}

// The index can still list descendants of a directory replaced with a
// symlink. Never reach through that link when reading the old entries. The
// link itself must go through the ordinary authorization/export policy.
export function realParentCheck (root) {
  const checked = new Map()
  return full => {
    const dir = path.dirname(full)
    if (!checked.has(dir)) checked.set(dir, fs.realpath(dir).then(real => real === dir, () => false))
    return checked.get(dir)
  }
}

// Bound the lookahead as well as concurrency. Only metadata of the current
// owner is read ahead. Callback order, link recursion and grants are serial.
export async function * ownerEntries (owner, entries) {
  const realParent = realParentCheck(owner)
  const batch = 64
  for (let start = 0; start < entries.length; start += batch) {
    const rows = await orderedReads(entries.slice(start, start + batch), width, async entry => {
      if (!await realParent(entry.full)) return null
      const stat = await fs.lstat(entry.full).catch(() => null)
      return stat ? { ...entry, stat } : null
    })
    for (const row of rows) if (row) yield row
  }
}

function ensureParents () {
  const directories = new Map()
  return dest => {
    const dir = path.dirname(dest)
    if (!directories.has(dir)) directories.set(dir, fs.mkdir(dir, { recursive: true }))
    return directories.get(dir)
  }
}

/** Copy a regular file, normalizing the mode and keeping just the executable bit. */
export async function copySelected (worktree, consumerRel, sourceFull, prepare = ensureParents()) {
  const dest = path.join(worktree, consumerRel)
  await prepare(dest)
  const stat = await fs.lstat(sourceFull)
  if (!stat.isFile()) throw new Error(`selected file changed during materialization: ${consumerRel}`)
  await fs.copyFile(sourceFull, dest, constants.COPYFILE_FICLONE)
  await fs.chmod(dest, (stat.mode & 0o100) ? 0o755 : 0o644)
}

/** Called only once the entire selection is authorized. Drain before unlocking. */
export async function copySelection (worktree, files, stop) {
  const prepare = ensureParents()
  const unique = new Set(files.map(([rel]) => rel)).size === files.length
  await orderedReads(files, unique ? width : 1, ([rel, full]) => {
    stop()
    return copySelected(worktree, rel, full, prepare)
  })
}

export async function exportFiles (root, target, paths) {
  const prepare = ensureParents()
  const realParent = realParentCheck(root)
  let files = 0, links = 0, bytes = 0, beyondLinks = 0
  const skipped = []
  const rows = await orderedReads(paths, width, async rel => {
    const source = path.join(root, rel)
    if (!await realParent(source)) { beyondLinks++; return }
    const stat = await fs.lstat(source).catch(() => null)
    if (!stat) return
    const dest = path.join(target, rel)
    await prepare(dest)
    if (stat.isSymbolicLink()) return { dest, link: await fs.readlink(source) }
    if (!stat.isFile()) return { path: rel, reason: stat.isDirectory() ? 'nested repository' : 'special file' }
    await fs.copyFile(source, dest, constants.COPYFILE_FICLONE)
    await fs.chmod(dest, (stat.mode & 0o100) ? 0o555 : 0o444)
    files++
    bytes += stat.size
  })
  // Create links last, so parallel writers cannot use one as a parent.
  for (const row of rows) {
    if (row?.reason) skipped.push(row)
    else if (row) { await fs.symlink(row.link, row.dest); links++ }
  }
  return { files, links, bytes, skipped, beyondLinks }
}
