import crypto from 'node:crypto'

import { activeHeadTrees, conflictMessage, expiredHeadTrees, headTreeConflict } from './runtime/head-trees.mjs'
import { withinCheckout } from './runtime/launch/basics.mjs'
import { inspectSourceRepository } from './runtime/source-repository.mjs'
import { GIT_OUTPUT_LIMIT, classifyUntracked, describeBlocking, gitRead, snapshotPathspec, statusCounts, streamGit } from './runtime/working-tree.mjs'

const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')

// The working-tree diff only feeds the key, so it is hashed as it streams: read
// whole it exceeded any buffer on a checkout whose materialized collections show
// as thousands of deletions (d250, 2026-10-31: "stdout maxBuffer length exceeded"
// refused a start).
async function streamedHash (args) {
  const digest = crypto.createHash('sha256')
  await streamGit(args, (chunk) => digest.update(chunk))
  return digest.digest('hex')
}

// Re-read engine-owned launch inputs; a new preview ID or a model's assertion
// that something changed is not evidence that a persistent failure was fixed.
export const inspectLaunchState = options => inspectInputs(options, true)

// The start path needs only a refusal. It has no persistent launch guard
// to update. Never return an input key built without the binary diff.
export async function inspectBaseConditions (options) {
  const { code, dirtyPaths, blockedReason } = await inspectInputs(options, false)
  return { code, dirtyPaths, blockedReason }
}

async function inspectInputs ({ projectPath, workspace = {}, configHash, listLimit = GIT_OUTPUT_LIMIT, affectedModules = [] }, withKey) {
  // Two runners: one bound to the project, one free — classification has to ask
  // a NESTED repository for its own HEAD.
  const raw = async (args) => (await gitRead('git', args, {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: listLimit
  })).stdout
  const git = async (args) => raw(['-C', projectPath, ...args])
  // The same repository faults the start path refuses, in the same words, so a
  // checkout the panel would name precisely is not described to the supervisor
  // as merely "unreadable". Keyed by the fault, so an unchanged one stays
  // blocked and fixing it is a changed input.
  const fault = await inspectSourceRepository({ projectPath })
  if (fault) return { key: hash({ projectPath, condition: fault.code }), code: fault.code, resolvableBy: fault.resolvableBy, blockedReason: `${fault.message} ${fault.remedy}` }
  try {
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim()
    // Counted as it streams: only whether there are any, and how many, is used.
    const { dirtyPaths } = await statusCounts(projectPath, { untracked: 'no' })
    const base = workspace.base ?? 'head'
    if (base === 'head' && (workspace.requireCleanBase ?? true) && dirtyPaths) {
      // Committing the checkout is exactly what the project's commit action does,
      // so this one is resolvable by the supervisor rather than only by a person.
      return { key: hash({ projectPath, base, condition: 'DIRTY_BASE' }), code: 'DIRTY_BASE', dirtyPaths, resolvableBy: 'commit-action', blockedReason: `base policy "head" requires a clean checkout in ${projectPath}; clean it or explicitly select another base policy. A still-dirty checkout is not a useful retry.` }
    }
    const ref = typeof base === 'object' ? (await git(['rev-parse', '--verify', `${base.commit}^{commit}`])).trim() : head
    const headTrees = await activeHeadTrees(workspace, projectPath, head, git)
    const expired = expiredHeadTrees(workspace, headTrees)
    const protectedModule = headTreeConflict(headTrees, affectedModules)
    if (protectedModule) {
      return { key: hash({ projectPath, configHash, head, condition: 'HEAD_TREE_CONFLICT', protectedModule }), code: 'HEAD_TREE_CONFLICT',
        resolvableBy: 'operator', blockedReason: conflictMessage(protectedModule) }
    }
    const excludes = await withinCheckout(projectPath, [...(workspace.excludes ?? []), ...(workspace.tooling?.mounts ?? []).map(m => m.target), ...headTrees.map(t => t.path)])
    const diff = withKey && base === 'working-tree' ? await streamedHash(['-C', projectPath, 'diff', '--binary', 'HEAD', '--', ...snapshotPathspec(excludes)]) : null
    const untracked = []
    if (base === 'working-tree') {
      // One classification, shared with the snapshot the launch would build, so a
      // reading cannot be more permissive than what `git add -A` will accept.
      let scan = await classifyUntracked({ projectPath, run: raw, excludes })
      // A tree that moved mid-scan describes no single state. Read it once more
      // before saying anything about it.
      if (scan.unstable.length) scan = await classifyUntracked({ projectPath, run: raw, excludes })
      if (scan.blocking.length) {
        return { key: hash({ projectPath, base, condition: 'UNREADABLE_WORKTREE', paths: scan.blocking.map((b) => b.path) }), code: 'UNREADABLE_WORKTREE', resolvableBy: 'operator', blockedReason: `${describeBlocking(scan.blocking)}. A run cut from "working-tree" would fail to build its base, after preflight had already been paid for.` }
      }
      if (scan.unstable.length) {
        return { key: hash({ projectPath, base, condition: 'MOVING_WORKTREE', at: Date.now() }), code: 'MOVING_WORKTREE', resolvableBy: 'operator', blockedReason: `the working tree changed while it was being read (${scan.unstable[0].path}: ${scan.unstable[0].reason}); a base cut from it would not be the tree anyone inspected.` }
      }
      if (workspace.allowUntracked === false && scan.entries.length) {
        const paths = scan.entries.map(([name]) => name)
        return { key: hash({ projectPath, base, condition: 'UNTRACKED_BASE', paths }), code: 'UNTRACKED_BASE', resolvableBy: 'operator',
          blockedReason: `working-tree refuses ${paths.length} untracked path(s) under workspace.allowUntracked=false, including ${paths.slice(0, 3).join(', ')}` }
      }
      if (withKey) untracked.push(...scan.entries)
    }
    if (!withKey) return {}
    // `head` and the key travel together: the key proves whether the source
    // moved, the head says what it was when it was read.
    return { key: hash({ configHash, projectPath, base, ref, diff, untracked }), head, base, ref,
      ...(base === 'working-tree' ? { changes: { ...(headTrees.length ? { headTrees } : {}), ...(expired.length ? { expiredHeadTrees: expired } : {}), dirtyPaths, untrackedPaths: untracked.length,
        untrackedSample: untracked.slice(0, 20).map(([name]) => name.slice(0, 240)) } } : {}) }
  } catch (error) {
    // Readable, but a listing is over the stated limit: not what "unreadable"
    // would send an operator to look for.
    if (['GIT_OUTPUT_LIMIT', 'HEAD_TREE_UNAVAILABLE'].includes(error.code)) return { key: hash({ projectPath, condition: error.code }), code: error.code, resolvableBy: 'operator', blockedReason: error.message }
    return { key: hash({ projectPath, condition: 'unreadable-repository' }), blockedReason: `cannot inspect the source checkout: ${error.stderr?.trim() || error.message}` }
  }
}
