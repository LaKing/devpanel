// The git worktree provider: a run's isolated workspace by base policy, with private Git directories.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { systemClock } from '../clock.mjs'
import { escapingLinks, FENCE_STUBS } from '../fingerprint.mjs'
import { walkSelection, authorizer, knownProjectRoots, forbiddenRootsReport, homeExemption, SELECTION_RULE } from '../selection.mjs'
import { copySelection } from '../selection-io.mjs'
import { orderedReads } from '../ordered-reads.mjs'
import { engineGitEnv, HARDENED, LOCAL_TRANSPORT } from '../engine-git.mjs'
import { ensureGitStore } from '../git-store.mjs'
import * as store from '../store.mjs'
import { classifyUntracked, describeBlocking, includeNested, nestedRepositories, snapshotPathspec, statusCounts } from '../working-tree.mjs'
import { runProcess } from '../process.mjs'
import { activeHeadTrees } from '../head-trees.mjs'
import { sourceTarget, bindSourceOwners } from '../source-delivery.mjs'
import { holdSnapshotLocks } from '../source-lock.mjs'
import { run, BIG, withinCheckout } from './basics.mjs'

export const gitWorktreeProvider = {
  isolation: 'git-worktree',
  /**
   * What reads the live tree (a working-tree snapshot, materialized links) does so
   * holding the delivery lock of every repository it reads, so it never captures a
   * half-applied delivery, waiting for one in progress (source-lock.mjs).
   */
  async create ({ projectPath, runId, root, policy = {}, signal = null, clock = systemClock, discover }) {
    const readsLiveTree = policy.base === 'working-tree' || policy.symlinks === 'materialize'
    const guard = readsLiveTree ? await holdSnapshotLocks({ projectPath, policy, runId, clock, signal, discover }) : null
    try {
      return await gitWorktreeProvider.cut({ projectPath, runId, root, policy, guard, signal })
    } finally {
      await guard?.release()
    }
  },
  async cut ({ projectPath, runId, root, policy, guard, signal = null }) {
    // Stopped (a full verification interrupted at its bound, late-cycle-work): no further Git command of the cut runs,
    // so nothing is written into the repository after the stop.
    const stop = () => { if (signal?.aborted) throw Object.assign(new Error('stopped while the snapshot was being cut'), { name: 'AbortError', code: 'SNAPSHOT_STOPPED' }) }
    const git = (args, opts = {}) => { stop(); return run('git', ['-C', projectPath, ...args], { ...BIG, ...opts }) }
    // The panel's own Git store (git-store.mjs), when the host keeps one: the
    // snapshot's objects and refs and the worktree's registration go there, and
    // the project repository is only read. Private repositories only (0d): a
    // legacy run's worktree stays registered in the project.
    // Asked again after the read and before each of the store's own writes: a stop meanwhile creates or rewrites nothing.
    const gitStore = policy.repository === 1 && policy.store
      ? await ensureGitStore({ dir: policy.store, sourceRepository: (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim(), stop })
      : null
    const objectEnv = gitStore ? { GIT_OBJECT_DIRECTORY: gitStore.objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: gitStore.sourceObjects } : {}
    const repo = gitStore ? (args, opts = {}) => { stop(); return run('git', ['--git-dir', gitStore.dir, ...args], { ...BIG, ...opts }) } : git
    const headCommit = (await git(['rev-parse', 'HEAD'])).stdout.trim()
    const { dirtyPaths, untrackedPaths } = await statusCounts(projectPath)

    const base = policy.base ?? 'head'
    const kind = typeof base === 'object' ? 'commit' : base
    // What a working-tree snapshot leaves out: runtime state, secrets and
    // dependency trees the project keeps beside its source. Pathspec globs, so
    // `**/node_modules` reaches a symlinked one that .gitignore's `node_modules/`
    // (directories only) does not. Under snapshot selection v1
    // (fence.selection: 1) an exclusion is a confidentiality rule and holds for
    // every base policy, not only working-tree.
    const selection = policy.selection === 1
    const excludes = kind === 'working-tree' || selection ? (policy.excludes ?? []) : []
    // The project's tooling mount targets (workspace.tooling.mounts) are never
    // read into the snapshot: the seat fence binds tooling there read-only. An
    // untracked file there is not added; tracked content there leaves the
    // target occupied, and the engine refuses to mount over it.
    const toolingMounts = (policy.tooling?.mounts ?? []).map((m) => m.target)
    // Git refuses a pathspec that reaches through a symlink ("beyond a symbolic
    // link"). Under selection v1 an exclusion inside a materialized link is
    // applied while materializing, so the checkout-level snapshot only gets the
    // ones that stay inside the checkout.
    const checkoutExcludes = selection ? await withinCheckout(projectPath, excludes) : excludes
    const checkoutMounts = await withinCheckout(projectPath, toolingMounts)
    const headTrees = await activeHeadTrees(policy, projectPath, headCommit, args => git(args).then(r => r.stdout))
    const fixed = headTrees.map(tree => tree.path)
    let baseCommit
    let snapshotRef = null
    // Nested repositories whose content the snapshot carries (working-tree only).
    let nestedRoots = []
    let nested = []
    let ref = null
    // A: the commit the snapshot was cut from, before exclusions and
    // materialization. Only what the reviewed delta changes may reach it.
    let sourceBase = null
    // Snapshot commits are a function of their content: no run id in the
    // message, HEAD's committer time as the date. Two runs cut from the same
    // checkout on the same HEAD get the same base commit, as two runs on a
    // `head` base always did, so a baseline keyed on it can be reused across
    // runs (baseline-cache.mjs). Run identity lives in the refs named for it.
    const snapshotDate = `${(await git(['log', '-1', '--format=%ct', headCommit])).stdout.trim()} +0000`
    const snapshotIdentity = { GIT_AUTHOR_NAME: 'devpanel', GIT_AUTHOR_EMAIL: 'devpanel@localhost', GIT_COMMITTER_NAME: 'devpanel', GIT_COMMITTER_EMAIL: 'devpanel@localhost', GIT_AUTHOR_DATE: snapshotDate, GIT_COMMITTER_DATE: snapshotDate }

    if (kind === 'head') {
      if ((policy.requireCleanBase ?? true) && dirtyPaths > 0) {
        const error = new Error(`base policy "head" requires a clean checkout, but ${dirtyPaths} tracked path(s) are modified in ${projectPath}. Choose base "working-tree" to cut from the checkout as it is, name a commit, or clean the checkout.`)
        error.code = 'DIRTY_BASE'
        throw error
      }
      baseCommit = headCommit
      sourceBase = headCommit
    } else if (kind === 'working-tree') {
      // A commit object of the checkout as it is, built through a throwaway
      // index so the project's own index is never touched. Parent HEAD, so
      // history shows what it was cut from.
      // The same classification the launch condition read with. If it says the
      // tree cannot be snapshotted, say so here rather than letting `git add -A`
      // fail halfway through with its own words: a reading and a build that
      // disagree is how a run gets approved and then dies holding the money.
      const scan = await classifyUntracked({ projectPath, excludes: [...checkoutExcludes, ...checkoutMounts, ...fixed], run: (args) => run('git', args, BIG).then((r) => r.stdout) })
      if (policy.allowUntracked === false && (scan.entries.length || scan.unstable.length)) {
        throw Object.assign(new Error('working-tree refuses untracked or moving paths under workspace.allowUntracked=false'), { code: 'UNTRACKED_BASE' })
      }
      if (scan.blocking.length) {
        const error = new Error(`${describeBlocking(scan.blocking)}. Base policy "working-tree" snapshots the checkout as it is, and this path is not something git can record.`)
        error.code = 'UNREADABLE_WORKTREE'
        throw error
      }
      const indexFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-base-')), 'index')
      const env = engineGitEnv({ GIT_INDEX_FILE: indexFile, ...snapshotIdentity, ...objectEnv })
      try {
        await git(['read-tree', headCommit], { env })
        // `git add` without --force fails ("The following paths are ignored…")
        // when an exclude pathspec names a path .gitignore already ignores, as a
        // mount target such as gui/node_modules usually is. An ignored target is
        // never added anyway, so only the unignored ones are excluded here.
        const ignoredMounts = new Set()
        for (const target of checkoutMounts) {
          // check-ignore exits 0 when the path is ignored, 1 when it is not.
          try { await run('git', ['-C', projectPath, 'check-ignore', '-q', '--', target], BIG); ignoredMounts.add(target) } catch { /* not ignored */ }
        }
        await git(['add', '-A', '--', ...snapshotPathspec([...checkoutExcludes, ...fixed, ...checkoutMounts.filter((t) => !ignoredMounts.has(t))])], { env })
        // The throwaway index was seeded with HEAD. A pathspec, Git filter or
        // directory replacement must never smuggle a live change into a pin.
        if (fixed.length) await git(['diff', '--quiet', '--cached', headCommit, '--', ...fixed], { env })
        if (policy.allowUntracked === false) {
          // A new file can appear between the scan and git add. Check the
          // private index against the checkout index before cutting the tree.
          const added = (await git(['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', headCommit], { env })).stdout.split('\0').filter(Boolean)
          if (added.length) {
            const tracked = new Set((await git(['ls-files', '-z'])).stdout.split('\0'))
            if (added.some(name => !tracked.has(name))) throw Object.assign(new Error('Untracked paths entered the working-tree snapshot'), { code: 'UNTRACKED_BASE' })
          }
        }
        // Nested repositories (host settings nestedRepositories: include) are
        // gitlinks in that index; their content replaces them below.
        if (policy.nested === 'include') nestedRoots = await nestedRepositories({ projectPath, git: (args) => git(args, { env }).then((r) => r.stdout) })
        // Private repositories (0d) integrate through the source base A: the
        // checkout as it is, except that an excluded path keeps HEAD's content
        // (tracked) or is left out (untracked), so no excluded secret reaches
        // any commit. S, the snapshot, is A without the excluded tracked paths
        // and with the nested repositories' content in place of their gitlinks.
        if (policy.repository === 1 && (checkoutExcludes.length || nestedRoots.length)) {
          const unfiltered = (await git(['write-tree'], { env })).stdout.trim()
          sourceBase = (await git(['commit-tree', unfiltered, '-p', headCommit, '-m', 'devpanel source base'], { env })).stdout.trim()
        }
        if (nestedRoots.length) {
          nested = await includeNested({ projectPath, nested: nestedRoots, excludes: [...checkoutExcludes, ...checkoutMounts], env, exec: runProcess,
            git: (args, opts) => git(args, opts), onRepository: (rel) => guard?.confirm(path.join(projectPath, rel)) })
        }
        // A path excluded from the snapshot but present in HEAD would otherwise
        // survive through read-tree; the base must not carry what it excludes.
        if (checkoutExcludes.length) await git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...checkoutExcludes.map((p) => `:(glob)${p}`)], { env })
        const tree = (await git(['write-tree'], { env })).stdout.trim()
        baseCommit = (await git(['commit-tree', tree, '-p', sourceBase ?? headCommit, '-m', 'devpanel base snapshot'], { env })).stdout.trim()
        sourceBase ??= baseCommit
      } finally {
        await fs.rm(path.dirname(indexFile), { recursive: true, force: true }).catch(() => {})
      }
      snapshotRef = `refs/devpanel/base/${runId}`
      await repo(['update-ref', snapshotRef, baseCommit])
    } else {
      ref = base.commit
      baseCommit = (await git(['rev-parse', '--verify', `${ref}^{commit}`])).stdout.trim()
      sourceBase = baseCommit
    }

    // Selection v1: a head or commit base with exclusions gets a filtered child
    // commit, so an excluded tracked file is absent from the snapshot's tree and
    // objects, as it already is for working-tree. Nothing changes when the
    // exclusions match nothing.
    let sourceRevision = null
    if (selection && kind !== 'working-tree' && checkoutExcludes.length) {
      const indexFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-filter-')), 'index')
      const env = engineGitEnv({ GIT_INDEX_FILE: indexFile, ...snapshotIdentity, ...objectEnv })
      try {
        await git(['read-tree', baseCommit], { env })
        await git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...checkoutExcludes.map((p) => `:(glob)${p}`)], { env })
        const tree = (await git(['write-tree'], { env })).stdout.trim()
        if (tree !== (await git(['rev-parse', `${baseCommit}^{tree}`])).stdout.trim()) {
          sourceRevision = baseCommit
          baseCommit = (await git(['commit-tree', tree, '-p', baseCommit, '-m', 'devpanel filtered base'], { env })).stdout.trim()
          snapshotRef = `refs/devpanel/base/${runId}`
          await repo(['update-ref', snapshotRef, baseCommit])
        }
      } finally {
        await fs.rm(path.dirname(indexFile), { recursive: true, force: true }).catch(() => {})
      }
    }

    const dir = path.join(root, `worktree-${runId}`)
    await repo(['worktree', 'add', '--detach', dir, baseCommit])

    // Symlinks that leave the worktree are the one way a candidate reaches live
    // files. The policy decides; nothing is silently kept.
    const found = await escapingLinks(dir)
    const symlinks = { policy: policy.symlinks ?? 'reject', escaping: found.map((l) => ({ path: l.path, target: l.target })), materialized: [] }
    // A link whose target does not exist has nothing to materialize: it stays
    // the link it is in the checkout (so snapshot, source and destination
    // agree) and is recorded. Inside the fence its target is not mounted.
    let escaping = found
    if (symlinks.policy === 'materialize') {
      const live = []
      const dangling = []
      for (const l of found) (await fs.stat(path.join(projectPath, l.path)).then(() => true, () => false) ? live : dangling).push(l)
      escaping = live
      if (dangling.length) symlinks.dangling = dangling.map((l) => ({ path: l.path, target: l.target }))
    }
    if (escaping.length && symlinks.policy === 'reject') {
      await repo(['worktree', 'remove', '--force', dir]).catch(() => {})
      const error = new Error(`${escaping.length} symlink(s) in the checkout point outside it (${escaping.slice(0, 3).map((l) => `${l.path} -> ${l.target}`).join(', ')}${escaping.length > 3 ? ', …' : ''}). A write through such a link changes a live file the candidate does not record. Choose symlinks "materialize" to copy their targets into the worktree, or "allow" to accept that.`)
      error.code = 'ESCAPING_SYMLINKS'
      throw error
    }
    if (escaping.length && symlinks.policy === 'materialize') {
      symlinks.owners = await bindSourceOwners(projectPath, { ...symlinks, materialized: escaping.map(l => l.path) }, sourceTarget)
      if (selection) {
        // Selection v1: every target is authorized BEFORE anything is copied,
        // and each carries only what its owning repository would carry.
        const { roots: forbidden, mounts } = await forbiddenRootsReport()
        const authorize = authorizer({ known: await knownProjectRoots(), grants: policy.materializeGrants ?? [], forbidden, exempt: await homeExemption() })
        // How the container mounts were found (read, unreadable, not applicable on darwin).
        const record = { rule: SELECTION_RULE, consumerExcludes: [...excludes, ...toolingMounts], owners: [], skipped: [], mounts }
        let plans
        try {
          const ownerRules = new Map()
          plans = await orderedReads(escaping, 3, async l => {
            stop()
            const files = []
            const skipped = []
            const resolved = await fs.realpath(path.join(projectPath, l.path))
            const owners = await walkSelection({ linkPath: l.path, resolved, consumerExcludes: [...excludes, ...toolingMounts], authorize, ownerRules,
              onFile: (rel, full) => { files.push([rel, full]) }, onSkip: (rel, why) => { skipped.push({ path: rel, reason: why }) },
              onRepository: (dir) => guard?.confirm(dir) })
            for (const { owner } of owners) if (owner) await guard?.confirm(owner)
            return { link: l, files, owners, skipped, directory: (await fs.stat(resolved)).isDirectory() }
          })
        } catch (error) {
          await repo(['worktree', 'remove', '--force', dir]).catch(() => {})
          if (snapshotRef && kind !== 'working-tree') await repo(['update-ref', '-d', snapshotRef]).catch(() => {})
          throw error
        }
        for (const { link, files, directory, owners, skipped } of plans) {
          stop()
          record.owners.push(...owners)
          record.skipped.push(...skipped)
          await fs.rm(path.join(dir, link.path), { force: true })
          // A link to a directory becomes a directory (even if nothing in it is
          // selected); a link to a file becomes that file, or nothing when the
          // owner would not carry it.
          if (directory) await fs.mkdir(path.join(dir, link.path), { recursive: true })
          await copySelection(dir, files, stop)
          symlinks.materialized.push(link.path)
        }
        record.files = plans.reduce((n, p) => n + p.files.length, 0)
        symlinks.selection = record
      } else {
        for (const l of escaping) {
          const full = path.join(dir, l.path)
          await fs.rm(full, { force: true })
          await fs.cp(l.resolved, full, { recursive: true, dereference: true, errorOnExist: false })
          symlinks.materialized.push(l.path)
        }
      }
      // The copies are the base now, not a change: re-snapshot the worktree
      // into a commit and cut from that, so fingerprint, patch and commit all
      // agree on what "unchanged" means.
      const indexFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-materialize-')), 'index')
      const env = engineGitEnv({ GIT_INDEX_FILE: indexFile, ...snapshotIdentity })
      const wt = (args) => { stop(); return run('git', ['-C', dir, ...args], { ...BIG, env }) }
      try {
        await wt(['read-tree', baseCommit])
        // The copied targets stay on disk in full (a dependency tree a test drive
        // needs), but the excluded paths are not committed into the base: they
        // are not source, and every run's base ref would otherwise keep them
        // reachable in the project's repository.
        await wt(['add', '-A', '--force', '--', ...symlinks.materialized, ...[...excludes, ...toolingMounts].map((p) => `:(glob,exclude)${p}`)])
        const tree = (await wt(['write-tree'])).stdout.trim()
        const materializedCommit = (await wt(['commit-tree', tree, '-p', baseCommit, '-m', `devpanel materialized ${symlinks.materialized.length} escaping symlink(s)`])).stdout.trim()
        snapshotRef = `refs/devpanel/base/${runId}`
        await repo(['update-ref', snapshotRef, materializedCommit])
        await run('git', ['-C', dir, 'update-ref', 'HEAD', materializedCommit])
        // The temporary index built the new commit; the candidate's real index
        // still names the original symlinks. Align it with the materialized
        // tree so tracked-path integrity checks see the copied files too.
        // read-tree changes only this detached worktree's index, not its files
        // or the source checkout's index.
        await run('git', ['-C', dir, 'read-tree', materializedCommit])
        baseCommit = materializedCommit
      } finally {
        await fs.rm(path.dirname(indexFile), { recursive: true, force: true }).catch(() => {})
      }
    }

    // The live tree has been read: nothing below looks at it again, and building
    // the run's private repositories must not keep a delivery waiting.
    await guard?.release()

    // Recorded now, before any seat has run: later host Git calls name this
    // directory instead of discovering it through the worktree's `.git` entry,
    // and integrity compares that entry against what was written here.
    let gitDir = await fs.realpath((await run('git', ['-C', dir, 'rev-parse', '--absolute-git-dir'])).stdout.trim())
    let gitEntry = await fs.readFile(path.join(dir, '.git'), 'utf8')
    let repository = null
    if (policy.repository === 1) {
      try {
        stop()
        ;({ gitDir, gitEntry, repository } = await privateRepositories({ projectPath, dir, runDir: path.join(root, runId), runId, baseCommit, snapshotRef, linkedGitDir: gitDir, store: gitStore?.dir ?? null, stop }))
        snapshotRef = repository.snapshotRef
      } catch (error) {
        // Nothing has run in it: take the fresh checkout down with whatever of
        // the repositories was built, and refuse the start with the reason.
        await repo(['worktree', 'remove', '--force', dir]).catch(() => {})
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
        await fs.rm(path.join(root, runId, 'git'), { recursive: true, force: true }).catch(() => {})
        throw Object.assign(new Error(`the run's private repository could not be built: ${error.message.split(String.fromCharCode(10))[0]}`), { code: 'PRIVATE_REPOSITORY' })
      }
    }
    return {
      path: dir,
      baseCommit,
      gitDir,
      gitEntry,
      ...(repository ? { repository, sourceBase } : {}),
      isolation: 'git-worktree',
      base: { policy: kind, ref, headCommit, snapshotRef, dirtyPaths, untrackedPaths, excludes, ...(headTrees.length ? { headTrees } : {}), ...(selection ? { selection: SELECTION_RULE } : {}), ...(sourceRevision ? { sourceRevision } : {}), ...(nested.length ? { nested } : {}), ...(guard ? { snapshotLock: guard.record } : {}) },
      // Left out of every fingerprint of this worktree (workspaceProjection).
      ...(toolingMounts.length ? { toolingMounts } : {}),
      fenceStubs: [...FENCE_STUBS],
      symlinks,
      source: await sourceTarget(projectPath)
    }
  },
  async release ({ projectPath, path: dir, repository = null }) {
    // A private repository's work tree is registered nowhere: it and both Git
    // directories go (fs.rm never follows a link out of the tree).
    if (repository?.kind === 'private') {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rm(repository.root, { recursive: true, force: true })
      return
    }
    await run('git', ['-C', projectPath, 'worktree', 'remove', '--force', dir]).catch(() => {})
  }
}

/**
 * Build the run's engine and worker Git directories (0d; engine-git.mjs) and
 * move the fresh work tree onto them. The snapshot ref is always pinned in the
 * source (the project repository, or the panel's Git store when the host keeps
 * one: base pinning), so the depth-1 fetch and the candidate's parent stay
 * reachable after the run's directories are gone.
 */
async function privateRepositories ({ projectPath, dir, runDir, runId, baseCommit, snapshotRef, linkedGitDir, store = null, stop = () => {} }) {
  const env = engineGitEnv()
  // `stop` (the cut's): once its signal is aborted no further command or write runs, the source's ref and the
  // registration's removal included (late-cycle-work).
  const g = (args) => { stop(); return run('git', [...HARDENED, ...args], { ...BIG, env }) }
  // With the panel's Git store, the store is the run's source repository: the
  // snapshot is pinned and fetched there, and publication writes there.
  const source = store ?? await fs.realpath((await g(['-C', projectPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim())
  if (!linkedGitDir.startsWith(path.join(source, 'worktrees') + path.sep)) throw new Error(`the fresh worktree's git directory ${linkedGitDir} is not a registration of ${source}`)
  const ref = snapshotRef ?? `refs/devpanel/base/${runId}`
  if (!snapshotRef) await g(['--git-dir', source, 'update-ref', ref, baseCommit])
  const root = path.join(runDir, 'git')
  const engine = path.join(root, 'engine')
  const worker = path.join(root, 'worker')
  await fs.mkdir(root, { recursive: true })
  await g(['-c', 'init.defaultBranch=devpanel', 'init', '-q', '--bare', engine])
  // This local, one-commit transfer need not search for new deltas among
  // unrelated files. Keep compression, depth, object checks and the pinned
  // ref. The sending Git subprocess needs its own fixed option.
  await g([...LOCAL_TRANSPORT, '--git-dir', engine, 'fetch', '-q', '--no-tags', '--depth=1',
    '--upload-pack=git -c pack.window=0 upload-pack', `file://${source}`, `+${ref}:refs/devpanel/base`])
  const fetched = (await g(['--git-dir', engine, 'rev-parse', '--verify', 'refs/devpanel/base^{commit}'])).stdout.trim()
  if (fetched !== baseCommit) throw new Error(`the fetched snapshot is ${fetched}, not the base ${baseCommit}`)
  await g(['--git-dir', engine, 'update-ref', '--no-deref', 'HEAD', baseCommit])
  // The empty tree, for diffs against nothing, without writing into the source.
  await g(['--git-dir', engine, 'hash-object', '-w', '-t', 'tree', '/dev/null'])

  await g(['-c', 'init.defaultBranch=devpanel', 'init', '-q', '--bare', worker])
  await g(['--git-dir', worker, 'config', 'core.bare', 'false'])
  await g(['--git-dir', worker, 'config', 'user.name', 'devpanel seat'])
  await g(['--git-dir', worker, 'config', 'user.email', 'seat@devpanel.invalid'])
  await fs.writeFile(path.join(worker, 'objects', 'info', 'alternates'), path.join(engine, 'objects') + String.fromCharCode(10))
  // The base's parent is not in the engine's objects; the worker must know
  // where its history ends, as the engine does.
  await fs.copyFile(path.join(engine, 'shallow'), path.join(worker, 'shallow')).catch(() => {})
  await g(['--git-dir', worker, 'update-ref', '--no-deref', 'HEAD', baseCommit])

  // The work tree now names the worker directory; its registration in the
  // source repository goes, so nothing there refers to the run any more.
  const gitEntry = `gitdir: ${worker}${String.fromCharCode(10)}`
  stop()
  await fs.writeFile(path.join(dir, '.git'), gitEntry)
  stop()
  await fs.rm(linkedGitDir, { recursive: true, force: true })
  // Both indexes describe the same base over the same files. Refresh once,
  // then give the worker an independent copy before any seat starts. Never
  // hard-link the trusted engine index to anything writable by the worker.
  await g(['--git-dir', engine, '--work-tree', dir, 'read-tree', baseCommit])
  await g(['--git-dir', engine, '--work-tree', dir, 'update-index', '-q', '--refresh']).catch(() => {})
  stop()
  await fs.copyFile(path.join(engine, 'index'), path.join(worker, 'index'))
  return { gitDir: engine, gitEntry, repository: { kind: 'private', root, engine, worker, source, snapshotRef: ref } }
}
