// Delivery of a candidate from its worktree: the patch against the persisted base, the commit delivery, and the
// rebuild that proves a patch reproduces the revision.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { systemClock } from '../clock.mjs'
import { fingerprint, candidateProjection } from '../fingerprint.mjs'
import { worktreeGitArgs, repositoryGitArgs, engineGitEnv } from '../engine-git.mjs'
import { headTreeConflict } from '../head-trees.mjs'
import { applyToSource } from '../source-delivery.mjs'
import { sourceTimer } from '../source-timing.mjs'
import { publishCandidate } from '../publication.mjs'
import { run, BIG, runEpoch } from './basics.mjs'

/**
 * Writes a patch of the candidate into the run's artifacts, and proves it.
 *
 * Three things the first version got wrong, each of which let an artifact be
 * recorded as a complete capture when it was not:
 *
 *  - It diffed the index against HEAD. An author that commits inside the
 *    worktree moves HEAD, and everything committed vanished from the patch. The
 *    diff is now taken against the PERSISTED base commit the run started from.
 *  - It omitted binary payloads. "Binary files differ" cannot rebuild a file, so
 *    the patch is now generated with full binary content.
 *  - It never checked its own output. The patch is now applied to a throwaway
 *    checkout of the base commit, and that checkout is fingerprinted with the
 *    same baseline as the candidate. Only an identical fingerprint is a
 *    verified capture; anything else is reported and the engine refuses to call
 *    delivery complete, which is what protects the worktree from being deleted.
 *
 * Scope follows the fingerprint, not .gitignore: the fingerprint is the identity
 * of the candidate, so exactly the paths it records as changed are staged,
 * ignored or not.
 */
export const worktreeDiffDelivery = {
  actions: Object.freeze(['worktree-diff', 'commit', 'apply-to-source']),
  // `hooks.cycleGate(repositories)`: the full verification's write gate (cycle-gates.mjs), awaited before a write into
  // a repository; it resolves a ticket, released once the write is done.
  async deliver ({ action, revision, fingerprint: fp = null, baseCommit, baseline = new Map(), workspacePath, workspace, runDir, clock = systemClock, label = null, gitDir = workspace?.gitDir ?? null, hooks = {} }) {
    if (workspace?.base?.headTrees?.length) {
      fp ??= await fingerprint(workspacePath, { baseCommit, baseline, clock, projection: candidateProjection(workspace) })
      const conflict = headTreeConflict(workspace.base.headTrees, fp.entries.filter(e => e.status !== 'unchanged').map(e => e.path))
      if (conflict) throw Object.assign(new Error('Delivery would change a read-only HEAD tree at ' + conflict), { code: 'HEAD_TREE_CONFLICT' })
    }
    if (action === 'apply-to-source') {
      const timer = sourceTimer(clock)
      const cycleGate = hooks.cycleGate && (repos => timer.measure('gateMs', () => hooks.cycleGate(repos)))
      // The applied change is also a verified commit on devpanel/<issue>/<run>
      // in the repository that owns the worktree: what lands in the checkout
      // is never only a working-tree state. The checkout's HEAD and index are
      // still untouched; the operator commits or merges as they see fit.
      const receipt = await timer.measure('artifactMs', async () => {
        fp ??= await fingerprint(workspacePath, { baseCommit, baseline, clock, projection: candidateProjection(workspace) })
        return commitDelivery({ revision, fingerprint: fp, baseCommit, baseline, workspacePath, runDir, clock, label, gitDir, workspace, cycleGate })
      })
      const result = await applyToSource({ workspace, baseline, revision, fingerprint: fp, receipt, runDir, clock, hooks: { cycleGate }, timer })
      return { ...result, sourceTiming: timer.finish() }
    }
    if (action === 'commit') {
      const receipt = await commitDelivery({ revision, fingerprint: fp, baseCommit, baseline, workspacePath, runDir, clock, label, gitDir, workspace, cycleGate: hooks.cycleGate })
      // Integration merges the translation onto the source base; a candidate
      // that has none cannot be integrated, and says why (0d).
      if (receipt.publication?.translation === 'refused' && receipt.reconstruction?.verified) {
        return { ...receipt, reconstruction: { ...receipt.reconstruction, verified: false, detail: `integration-translation-failed: ${receipt.publication.reason}` } }
      }
      return receipt
    }
    if (action !== 'worktree-diff') throw new Error(`delivery action "${action}" is not supported`)
    if (!baseCommit) throw new Error('delivery needs the base commit the workspace was created from')
    // A legacy linked worktree prepares the patch (git add into a temporary index) and verifies it (a registered
    // reconstruction worktree) in the source repository's common dir: the full verification's gate first, held until
    // the reconstruction is removed. A private run does both in its own engine directory, which no cycle snapshots.
    const sharedTicket = hooks.cycleGate && workspace?.repository?.kind !== 'private'
      ? await hooks.cycleGate([(await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()])
      : null
    try {
      return await worktreeDiffPatch({ revision, fp, baseCommit, baseline, workspacePath, workspace, runDir, clock, gitDir })
    } finally {
      sharedTicket?.release()
    }
  }
}

/** The worktree-diff delivery itself: the patch from a throwaway index, written as an artifact and verified by reconstruction. */
async function worktreeDiffPatch ({ revision, fp, baseCommit, baseline, workspacePath, workspace, runDir, clock, gitDir }) {
  {

    // Projected like the engine's own revisions: tooling mount targets never ship.
    const entries = fp?.entries ?? (await fingerprint(workspacePath, { baseCommit, baseline, clock, projection: candidateProjection(workspace) })).entries
    const changed = entries.filter((e) => e.status === 'added' || e.status === 'modified').map((e) => e.path)
    const deleted = entries.filter((e) => e.status === 'deleted').map((e) => e.path)
    const expectedPaths = new Set([...changed, ...deleted])

    // A THROWAWAY index seeded from the base commit. The worktree's own index is
    // never consulted: anything an author (or a tool) staged there — including
    // paths the fingerprint excludes and the reconstruction check therefore
    // cannot see — would otherwise ride into the patch unreviewed.
    const indexFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-index-')), 'index')
    const env = engineGitEnv({ GIT_INDEX_FILE: indexFile })
    const git = (args) => run('git', [...worktreeGitArgs(workspacePath, gitDir), ...args], { ...BIG, env })
    let patch
    try {
      await git(['read-tree', baseCommit])
      // Stage exactly the candidate. --force so a changed ignored file is not
      // silently dropped from a patch whose fingerprint counted it. Literal:
      // these are file names, and a name like `[draft]` read as a glob would
      // stage siblings the fingerprint left out.
      if (changed.length) await git(['--literal-pathspecs', 'add', '--force', '--', ...changed])
      if (deleted.length) await git(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...deleted])
      // --no-renames: a rename is recorded as a deletion and an addition, so the
      // patch names both paths and the touched-path check below can match them
      // against the fingerprint, which knows nothing of renames either.
      patch = (await git(['diff', '--cached', '--binary', '--full-index', '--no-renames', baseCommit])).stdout
    } finally {
      await fs.rm(path.dirname(indexFile), { recursive: true, force: true }).catch(() => {})
    }

    const file = path.join(runDir, 'artifacts', `${revision.replace('sha256:', '').slice(0, 16)}.patch`)
    await fs.writeFile(file, patch, 'utf8')

    const reconstruction = await verifyReconstruction({ workspacePath, baseCommit, baseline, patchFile: file, expected: revision, expectedPaths, clock, gitDir })
    return { artifactRef: path.relative(runDir, file), bytes: Buffer.byteLength(patch), reconstruction,
      patchHash: 'sha256:' + crypto.createHash('sha256').update(patch).digest('hex') }
  }
}

/**
 * Commit delivery: the candidate becomes a commit on a devpanel/ branch in the
 * repository that owns the worktree, parented on the base commit, built from
 * a throwaway index exactly as the patch is. The patch is still written (it
 * is the portable form), and the commit is verified the same way: checked out
 * into a temporary worktree and fingerprinted against the revision. Nothing
 * here touches any branch anyone has checked out; integration is a separate,
 * approved step.
 */
async function commitDelivery (args) {
  const { workspacePath, gitDir = null, workspace = null, cycleGate = null } = args
  const repository = (await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
  const privateRepository = workspace?.repository?.kind === 'private' ? workspace.repository : null
  // A linked worktree writes into the source repository's common dir from the patch's preparation (git add into a
  // temporary index, the reconstruction worktree) through the commit, its branch and the verification worktree and their
  // removal: the full verification's gate first, held until all of it is done. A private run's commit lands in its own
  // engine directory, which no cycle snapshots; its publication asks the gate itself below.
  const branchTicket = cycleGate && !privateRepository ? await cycleGate([repository]) : null
  try {
    return await commitDeliveryHeld({ ...args, repository, privateRepository })
  } finally {
    branchTicket?.release()
  }
}

async function commitDeliveryHeld ({ revision, fingerprint: fp, baseCommit, baseline, workspacePath, runDir, clock, label, gitDir = null, workspace = null, cycleGate = null, repository, privateRepository }) {
  // One projected reading for the patch and the commit, so both stage the same candidate.
  fp ??= await fingerprint(workspacePath, { baseCommit, baseline, clock, projection: candidateProjection(workspace) })
  const patchReceipt = await worktreeDiffDelivery.deliver({ action: 'worktree-diff', revision, fingerprint: fp, baseCommit, baseline, workspacePath, workspace, runDir, clock, gitDir })
  if (patchReceipt.reconstruction?.verified !== true) return { ...patchReceipt, commit: null, branch: null, repository: null }

  const entries = fp.entries
  const changed = entries.filter((e) => e.status === 'added' || e.status === 'modified').map((e) => e.path)
  const deleted = entries.filter((e) => e.status === 'deleted').map((e) => e.path)
  const indexFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-commit-')), 'index')
  // The commit's dates come from the run, not the clock: a replay (finalize,
  // a repeated delivery) of the same revision must rebuild the same commit
  // id, or publication could not tell its own earlier work from a stranger's.
  const date = `${runEpoch(runDir)} +0000`
  const env = engineGitEnv({
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: 'devpanel', GIT_AUTHOR_EMAIL: 'devpanel@localhost', GIT_COMMITTER_NAME: 'devpanel', GIT_COMMITTER_EMAIL: 'devpanel@localhost',
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date
  })
  const git = (args) => run('git', [...worktreeGitArgs(workspacePath, gitDir), ...args], { ...BIG, env })
  let commit
  try {
    await git(['read-tree', baseCommit])
    if (changed.length) await git(['--literal-pathspecs', 'add', '--force', '--', ...changed])
    if (deleted.length) await git(['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...deleted])
    const tree = (await git(['write-tree'])).stdout.trim()
    const message = `${label ?? 'devpanel candidate'}${String.fromCharCode(10)}${String.fromCharCode(10)}Revision: ${revision}${String.fromCharCode(10)}Base: ${baseCommit}`
    commit = (await git(['commit-tree', tree, '-p', baseCommit, '-m', message])).stdout.trim()
  } finally {
    await fs.rm(path.dirname(indexFile), { recursive: true, force: true }).catch(() => {})
  }
  const branch = `devpanel/${path.basename(path.dirname(runDir)) === 'runs' ? path.basename(path.dirname(path.dirname(runDir))) : 'candidate'}/${path.basename(runDir).slice(-8)}`
  await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'update-ref', `refs/heads/${branch}`, commit])

  // Verify the COMMIT, not just the patch: check it out and fingerprint it.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-commit-verify-'))
  let committed = { verified: false, fingerprint: null }
  try {
    await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'worktree', 'add', '--detach', '--quiet', dir, commit])
    const rebuilt = await fingerprint(dir, { baseCommit, baseline, clock })
    committed = { verified: rebuilt.fingerprint === revision, fingerprint: rebuilt.fingerprint }
  } finally {
    await discardReconstruction({ dir, workspacePath, gitDir })
  }
  const reconstruction = { ...patchReceipt.reconstruction, commit: committed, verified: patchReceipt.reconstruction.verified && committed.verified }
  if (!privateRepository) return { ...patchReceipt, reconstruction, commit, branch, repository }
  // Private repositories (0d): the verified commit is published into the
  // source repository, translated onto the source base, before any receipt
  // names it. The receipt names the source repository and the commit
  // integration would merge; the reviewed commit is kept beside it.
  if (!reconstruction.verified) return { ...patchReceipt, reconstruction, commit, branch, repository: null }
  // Publication writes refs and the branch into the source repository (or the Git store): the full verification's gate first.
  const publicationTicket = cycleGate ? await cycleGate([privateRepository.source].filter(Boolean)) : null
  let publication
  try {
    publication = await publishCandidate({ repository: privateRepository, runId: path.basename(runDir), runDir, reviewed: commit, filteredBase: baseCommit,
      sourceBase: workspace.sourceBase ?? baseCommit, branch, materialized: [...(workspace.symlinks?.materialized ?? []), ...(workspace.base?.nested ?? []).map((n) => n.path)] })
  } finally {
    publicationTicket?.release()
  }
  if (!publication.published) {
    return { ...patchReceipt, reconstruction: { ...reconstruction, verified: false, detail: publication.reason }, commit, branch, repository: null, publication }
  }
  return { ...patchReceipt, reconstruction, commit: publication.integration, reviewed: commit, sourceBase: workspace.sourceBase ?? baseCommit, filteredBase: baseCommit,
    branch: publication.integration ? branch : null, repository: publication.repository, publication: { translation: publication.translation, refs: publication.refs, ...(publication.reason ? { reason: publication.reason } : {}) } }
}

/**
 * Rebuild the candidate from the base commit plus the patch, in a temporary
 * worktree, and fingerprint what comes out. The verdict is a comparison of
 * fingerprints, not a "git apply succeeded" — apply can succeed and still leave
 * a file whose mode or content the fingerprint records differently.
 */
export async function verifyReconstruction ({ workspacePath, baseCommit, baseline, patchFile, expected, expectedPaths = null, clock, gitDir = null, rule }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-reconstruct-'))
  const result = { verified: false, fingerprint: null, expected, detail: null, paths: null }
  try {
    const size = (await fs.stat(patchFile)).size

    // The patch may touch only what the fingerprint recorded as changed. A path
    // outside that set is content nobody reviewed, and a path the fingerprint
    // excludes would not even show up in the comparison below — so the set is
    // checked by name, before any bytes are compared.
    if (expectedPaths) {
      const touched = new Set()
      if (size > 0) {
        const { stdout } = await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'apply', '--numstat', '-z', patchFile], BIG)
        for (const line of stdout.split(String.fromCharCode(0))) {
          const m = /^\S+\t\S+\t(.+)$/.exec(line)
          if (m) touched.add(m[1])
        }
      }
      const extra = [...touched].filter((p) => !expectedPaths.has(p))
      const missing = [...expectedPaths].filter((p) => !touched.has(p))
      result.paths = { touched: touched.size, extra, missing }
      if (extra.length) {
        result.detail = `patch touches ${extra.length} path(s) outside the fingerprinted candidate: ${extra.slice(0, 5).join(', ')}`
        return result
      }
      if (missing.length) {
        result.detail = `patch omits ${missing.length} changed path(s): ${missing.slice(0, 5).join(', ')}`
        return result
      }
    }

    await reconstructInto({ dir, workspacePath, baseCommit, patchFile, gitDir })
    const rebuilt = await fingerprint(dir, { baseCommit, baseline, clock, rule })
    result.fingerprint = rebuilt.fingerprint
    result.verified = rebuilt.fingerprint === expected
    if (!result.verified) {
      // Name what differs, so the failure is actionable rather than a hash pair.
      const want = new Map((await fingerprint(workspacePath, { baseCommit, baseline, clock })).entries.map((e) => [e.path, e]))
      const got = new Map(rebuilt.entries.map((e) => [e.path, e]))
      const paths = new Set([...want.keys(), ...got.keys()])
      const diffs = [...paths].filter((p) => JSON.stringify(want.get(p) ?? null) !== JSON.stringify(got.get(p) ?? null))
      result.detail = `reconstruction differs at ${diffs.length} path(s): ${diffs.slice(0, 5).join(', ')}`
    }
  } catch (error) {
    result.detail = `reconstruction failed: ${error.stderr?.toString().trim() || error.message}`
  } finally {
    await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'worktree', 'remove', '--force', dir]).catch(() => {})
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  return result
}

/**
 * One git worktree per run, from an explicit base commit chosen by policy.
 *
 * The base is a decision, recorded on the run, never an accident of what HEAD
 * happened to be:
 *
 *   head           the checked-out commit. With requireCleanBase (the default)
 *                  a checkout with tracked modifications is REFUSED — a
 *                  candidate cut from HEAD while the live tree has moved is a
 *                  patch against something that is not deployed.
 *   working-tree   a snapshot commit of the checkout exactly as it is —
 *                  tracked modifications, untracked files, symlinks — kept
 *                  reachable under refs/devpanel/base/<runId>. For projects
 *                  whose live state is not committed.
 *   { commit }     an explicit ref.
 */
/**
 * Rebuild a candidate into `dir`: a detached worktree of the base commit with
 * the patch applied. Shared by delivery verification and the check runner, so
 * what is checked is exactly what was delivered.
 */
export async function reconstructInto ({ dir, workspacePath, baseCommit, patchFile, gitDir = null }) {
  await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'worktree', 'add', '--detach', '--quiet', dir, baseCommit])
  const size = (await fs.stat(patchFile)).size
  if (size > 0) await run('git', ['-C', dir, 'apply', '--binary', '--whitespace=nowarn', patchFile], BIG)
}

/** Remove a reconstruction worktree, whichever repository registered it. */
export async function discardReconstruction ({ dir, workspacePath, gitDir = null }) {
  await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'worktree', 'remove', '--force', dir]).catch(() => {})
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  // A removal that failed (for example because the entry was tampered with) must
  // not leave the reconstruction registered in the source repository.
  await run('git', [...repositoryGitArgs(workspacePath, gitDir), 'worktree', 'prune']).catch(() => {})
}
