// Workspace providers without isolation: the project checkout itself (in place) and a plain directory.
import fs from 'node:fs/promises'
import path from 'node:path'
import { escapingLinks, FENCE_STUBS } from '../fingerprint.mjs'
import { statusCounts } from '../working-tree.mjs'
import { run, BIG } from './basics.mjs'

/**
 * No isolation at all: the run works directly in the project checkout. Chosen
 * per run (runOptions.isolation = 'in-place') when the operator wants edits to
 * land live rather than arrive as a patch. There is no base commit and nothing
 * to hand off; the fingerprint, the reviews and integrity quarantine still
 * apply to the directory exactly as they would to a worktree. The checkout is
 * never removed, whatever the retention policy says.
 */
export const inPlaceProvider = {
  isolation: 'in-place',
  async create ({ projectPath, policy = {} }) {
    const git = (args) => run('git', ['-C', projectPath, ...args], BIG)
    // The project's snapshot excludes are what fingerprints of the live checkout
    // skip (see workspaceProjection): runtime state and sockets are not source.
    const excludes = policy.excludes ?? []
    let headCommit = null, dirtyPaths = null, untrackedPaths = null
    try {
      headCommit = (await git(['rev-parse', 'HEAD'])).stdout.trim()
      ;({ dirtyPaths, untrackedPaths } = await statusCounts(projectPath))
    } catch { /* not a git repository: still workable in place */ }
    const escaping = await escapingLinks(projectPath)
    return {
      path: projectPath,
      baseCommit: null,
      isolation: 'in-place',
      base: { policy: 'in-place', ref: null, headCommit, snapshotRef: null, dirtyPaths, untrackedPaths, excludes },
      fenceStubs: [...FENCE_STUBS],
      symlinks: { policy: 'allow', escaping: escaping.map((l) => ({ path: l.path, target: l.target })), materialized: [] }
    }
  },
  async release () { /* the live checkout is never removed */ }
}

/** A plain directory workspace, for projects that are not git repositories. */
export const directoryProvider = {
  isolation: 'none',
  async create ({ projectPath, runId, root }) {
    const dir = path.join(root, `workspace-${runId}`)
    await fs.cp(projectPath, dir, { recursive: true })
    return { path: dir, baseCommit: null, isolation: 'none' }
  },
  async release ({ path: dir }) { await fs.rm(dir, { recursive: true, force: true }) }
}
