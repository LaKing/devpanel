import { orderedReads } from './ordered-reads.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { snapshotRepositories } from './source-lock.mjs'
import { SHOWN_PATHS, NUL, readGit, bounded, inside, below, commonDir } from './full-verification-snapshot/git.mjs'
export { SHOWN_PATHS, readGit } from './full-verification-snapshot/git.mjs'
export { committedBeyond, testedViews, followedViews, viewReader } from './full-verification-snapshot/commits.mjs'
export { CHANGE_COMMITS, CHANGE_PATHS, rangeCommits, stepCommits, treeReader } from './full-verification-snapshot/changes.mjs'

/*
 * What a full verification cycle knows about the bytes it tested (execution-contract.md
 * "Full verification freeze", "A green cycle commits only what it tested" and "A snapshot
 * taken during edits"):
 *
 * - snapshotRecord: where an entry's snapshot lives and what it held, persisted on the entry
 *   so a later comparison (and recover()) needs nothing from memory;
 * - readCheckouts / motionOf: whether the checkouts were being edited around the snapshot
 *   (information only, no verdict reads it);
 * - snapshotDiff: an entry's snapshot against the same checkout snapshotted again, before
 *   the checkpoint chain;
 * - committedBeyond: a checkpoint's commit against every tested view of that checkout
 *   (approach (a)): each side is listed in the repository that holds it and compared by blob
 *   id, so an instance's snapshot can vouch for a framework commit it cannot resolve.
 *
 * - rangeCommits / stepCommits / treeReader: the commits since the last verification and what
 *   each holds, for the cycle's change list (information only, full-verification.mjs cycleChanges).
 *
 * Every git command here only reads (rev-parse, ls-tree, cat-file, diff-tree, status, log, rev-list, merge-base).
 * Nothing is reverted, stashed or committed.
 */

/** The window before a snapshot in which a changed path means the checkout was moving. */
export const MOTION_WINDOW_MS = 5 * 60 * 1000

/**
 * What an entry's snapshot was, kept on the entry: the repository holding its commit (the
 * project's Git store, else the checkout's common dir), the commit of the project's own tree
 * (the working-tree commit under a materialized one), the paths it never held, and each
 * materialized link with the owning checkout and the owner-relative path it copied.
 */
export async function snapshotRecord ({ workspace, policy = {}, projectDir, git = readGit }) {
  const repository = policy.repository === 1 && policy.store ? await fs.realpath(policy.store) : await commonDir(projectDir, git)
  const symlinks = workspace.symlinks ?? {}
  const materialized = symlinks.materialized ?? []
  const ownCommit = materialized.length ? (await git(['--git-dir', repository, 'rev-parse', `${workspace.baseCommit}^1`])).trim() : workspace.baseCommit
  const toolingMounts = workspace.toolingMounts ?? []
  const consumerExcludes = symlinks.selection?.consumerExcludes ?? [...(policy.excludes ?? []), ...toolingMounts]
  const skipped = (symlinks.selection?.skipped ?? []).map((s) => s.path)
  return {
    repository,
    ownCommit,
    excludes: [...(policy.excludes ?? []), ...toolingMounts, ...(workspace.base?.nested ?? []).map((n) => n.path)],
    links: (symlinks.owners ?? []).filter((o) => o.owner?.path && o.resolved && materialized.includes(o.path)).map((o) => ({
      path: o.path, owner: o.owner.path, prefix: path.relative(o.owner.path, o.resolved),
      consumerExcludes, skipped: skipped.filter((s) => inside(s, o.path)).map((s) => below(s, o.path))
    }))
  }
}

/** The checkouts an entry's snapshot read: the project's and each link's owner. */
export const checkoutsOf = (projectDir, snapshot) => [...new Set([projectDir, ...(snapshot?.links ?? []).map((l) => l.owner)].filter(Boolean))]

/** The checkout a path of a (materialized) snapshot belongs to, and the path in it. */
export function ownerOf (rel, projectDir, links = []) {
  const link = links.find((l) => inside(rel, l.path))
  return link ? { checkout: link.owner, path: [link.prefix, below(rel, link.path)].filter(Boolean).join('/') } : { checkout: projectDir, path: rel }
}

// ------------------------------------------------------------- readings

/** The work trees of the repositories a snapshot of the checkout would read (source-lock.mjs). */
export async function snapshotCheckouts (projectDir, policy = {}) {
  const found = await snapshotRepositories(projectDir, policy).catch(() => ({ repositories: [] }))
  return found.repositories.filter((r) => path.basename(r) === '.git').map((r) => path.dirname(r))
}

/**
 * One reading of checkouts: per checkout, every path git status lists (modified, added,
 * deleted, untracked) with its modification time and size, or `deleted`.
 */
export async function readCheckouts (checkouts, { git = readGit, now = Date.now } = {}) {
  const at = now()
  const readings = await orderedReads([...new Set(checkouts)], 3, async checkout => {
    try {
      const listed = (await git(['-C', checkout, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])).split(NUL).filter(Boolean).map((l) => l.slice(3))
      const pairs = await orderedReads(listed, 8, async rel => {
        const st = await fs.lstat(path.join(checkout, rel)).catch(() => null)
        return [rel, st ? { mtimeMs: st.mtimeMs, size: st.size } : { deleted: true }]
      })
      return { checkout, paths: Object.fromEntries(pairs) }
    } catch (error) {
      return { checkout, error: error.message }
    }
  })
  return { at, checkouts: readings }
}

/**
 * Whether checkouts were moving around a snapshot, from a reading before it and one after:
 * the newest modification among the changed paths, the paths changed within `windowMs` before
 * the snapshot began (or since), and those that differ between the two readings.
 */
export function motionOf ({ before, after, windowMs = MOTION_WINDOW_MS }) {
  const changed = []
  for (const c of after.checkouts) for (const [rel, s] of Object.entries(c.paths ?? {})) changed.push({ checkout: c.checkout, path: rel, ...s })
  const newest = changed.filter((c) => !c.deleted).sort((a, b) => b.mtimeMs - a.mtimeMs)[0] ?? null
  const recent = changed.filter((c) => !c.deleted && c.mtimeMs >= before.at - windowMs).sort((a, b) => b.mtimeMs - a.mtimeMs).map((c) => ({ checkout: c.checkout, path: c.path, at: new Date(c.mtimeMs).toISOString() }))
  const during = []
  for (const c of after.checkouts) {
    const prior = before.checkouts.find((b) => b.checkout === c.checkout)
    if (!prior?.paths || !c.paths) continue
    for (const rel of new Set([...Object.keys(prior.paths), ...Object.keys(c.paths)])) {
      if (JSON.stringify(prior.paths[rel] ?? null) !== JSON.stringify(c.paths[rel] ?? null)) during.push({ checkout: c.checkout, path: rel })
    }
  }
  const unread = [...before.checkouts, ...after.checkouts].filter((c) => c.error).map((c) => ({ checkout: c.checkout, error: c.error }))
  return {
    readAt: { before: new Date(before.at).toISOString(), after: new Date(after.at).toISOString() },
    windowMs,
    newest: newest ? { checkout: newest.checkout, path: newest.path, at: new Date(newest.mtimeMs).toISOString() } : null,
    changed: changed.length,
    recent: bounded(recent),
    during: bounded(during),
    ...(unread.length ? { unread } : {}),
    // A checkout whose reading failed leaves it unknown: never read as still.
    moving: unread.length ? null : recent.length > 0 || during.length > 0
  }
}

/** The paths a moving snapshot's record names first: changed between the readings, then recently. */
export const movingPaths = (motion) => {
  const seen = new Set()
  return [...(motion?.during?.paths ?? []), ...(motion?.recent?.paths ?? [])].filter((p) => { const k = `${p.checkout}\0${p.path}`; return !seen.has(k) && seen.add(k) }).slice(0, SHOWN_PATHS)
}

// -------------------------------------------------- the recheck before the chain

/**
 * An entry's snapshot commit against the same checkout snapshotted again (both cut in the
 * entry's repository): equal trees, or the changed paths grouped by the checkout owning them.
 */
export async function snapshotDiff ({ repository, from, to, projectDir, links = [], git = readGit }) {
  const tree = async (c) => (await git(['--git-dir', repository, 'rev-parse', `${c}^{tree}`])).trim()
  if (await tree(from) === await tree(to)) return { sameTree: true, moved: [] }
  const names = (await git(['--git-dir', repository, 'diff-tree', '-r', '--no-renames', '--name-only', '-z', from, to])).split(NUL).filter(Boolean)
  const byCheckout = new Map()
  for (const rel of names) {
    const { checkout, path: p } = ownerOf(rel, projectDir, links)
    byCheckout.set(checkout, [...(byCheckout.get(checkout) ?? []), p])
  }
  return { sameTree: false, moved: [...byCheckout].map(([checkout, paths]) => ({ checkout, ...bounded(paths) })) }
}

/** Remove a ref the recheck's own snapshot left (it never names anything a run uses). */
export async function forgetRef (repository, ref, git = readGit) {
  await git(['--git-dir', repository, 'update-ref', '-d', ref]).catch(() => {})
}
