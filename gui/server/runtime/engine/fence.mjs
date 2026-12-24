// Engine part: the fence of a seat turn: its paths, tooling mounts and the tooling policy stated in prompts.
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProcessError } from '../process.mjs'
import { fencePolicy, unfencedRecord } from '../confinement-policy.mjs'
import * as store from '../store.mjs'
import { ensureMountPoint } from '../tooling-mounts.mjs'
import { relatedSnapshots } from './basics.mjs'

export class EngineFence {
  /**
   * The run's paths for the seat fence (fence.namespace: 1, harness/fence.mjs),
   * or null: runs resolved before the policy step, and in-place runs, whose
   * workspace IS the live checkout, are not fenced (the step records why).
   * The adapter adds its CLI's own install and config paths and proves the
   * whole before launch.
   */
  async fenceSpec ({ coordinationOnly, tooling, scratchDir }) {
    // Without the fence (DEVPANEL_FENCE=off, or macOS under its opt-in;
    // confinement-policy.mjs) the turn runs as namespace 0 and the step
    // records why. Declared mounts were refused before this (assertMountsBound).
    // macOS records it on every run, one resolved before the fence included.
    const policy = this.hostFence()
    if (policy.mode === 'unfenced') {
      this.fenceSkipped = policy.reason
      this.run.unfenced ??= unfencedRecord(policy, this.clock.iso())
      return null
    }
    if (this.snapshot.fence?.namespace !== 1) return null
    if (policy.mode !== 'fence') { this.fenceSkipped = policy.reason; return null }
    // Checked before anything else: a seat told it may run the project's
    // tooling is refused a turn without it, whatever else holds.
    const tool = coordinationOnly ? {} : await this.toolingMounts()
    const panelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
    this.fenceSkipped = null
    if (coordinationOnly) return { cwd: scratchDir, writable: [scratchDir], readOnly: [], entries: [], panelRoot }
    const ws = this.run.workspace
    if (!ws?.path || ws.isolation === 'in-place') { this.fenceSkipped = 'in-place run: the workspace is the live checkout (namespace partial)'; return null }
    this.fenceSkipped = null
    const writer = tooling?.writesCode === true
    const scratch = ws.scratchPath && scratchDir ? scratchDir : ws.scratchPath
    const roots = (tooling?.allowedRoots ?? []).filter((root) => root !== scratch)
    const entry = path.join(ws.path, '.git')
    const isFile = await fs.lstat(entry).then((st) => st.isFile(), () => false)
    const repo = ws.repository?.kind === 'private' ? ws.repository : null
    return {
      ...tool,
      cwd: ws.path,
      // Private repositories (0d): the worker Git directory is the writer's
      // (status, diff, staging, commits), read-only to everyone else; its
      // objects borrow the engine's, mounted read-only (the snapshot and the
      // run's own candidates, nothing else). The engine directory's refs and
      // configuration are never mounted, nor is the source repository.
      writable: [...(writer ? [ws.path] : []), ...(writer && repo ? [repo.worker] : []), ...(scratch ? [scratch] : [])],
      // Runs provisioned before 0d: the source repository's `.git` read-only,
      // so worker `git status/diff/log` keep working, staging does not.
      readOnly: [...(writer ? [] : [ws.path]), ...(repo && !writer ? [repo.worker] : []), ...(repo ? [path.join(repo.engine, 'objects')] : []),
        ...new Set([...roots, ...relatedSnapshots(ws)]), ...(!repo && ws.source?.repository ? [ws.source.repository] : [])],
      // entries bind after the writable worktree. A directory mount before
      // its parent would be hidden by that parent.
      entries: [...(isFile ? [entry] : []), ...(writer ? (ws.base?.headTrees ?? []).map(t => path.join(ws.path, t.path)) : [])],
      panelRoot
    }
  }

  /** A reading triage turn's fence: the worktree and source `.git` read-only, its scratch writable. */
  async readFenceSpec (scratchDir) {
    // Only ever chosen inside the fence (`fenceable`); never a mount point without one.
    if (this.hostFence().mode !== 'fence') throw new ProcessError(`a reading turn needs the seat fence: ${this.hostFence().reason}`, { kind: 'environment-error', started: false })
    const tool = await this.toolingMounts()
    const ws = this.run.workspace
    const panelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
    const entry = path.join(ws.path, '.git')
    const isFile = await fs.lstat(entry).then((st) => st.isFile(), () => false)
    const repo = ws.repository?.kind === 'private' ? ws.repository : null
    const git = repo ? [repo.worker, path.join(repo.engine, 'objects')] : ws.source?.repository ? [ws.source.repository] : []
    return { ...tool, cwd: ws.path, writable: [scratchDir], readOnly: [ws.path, ...git, ...relatedSnapshots(ws)], entries: isFile ? [entry] : [], panelRoot }
  }

  /**
   * The project's tooling mounts for one seat turn (workspace.tooling.mounts,
   * resolved into the snapshot): every source must exist, or the turn is
   * refused naming it (AC1b), and every target becomes an empty directory in
   * the worktree without following a link out of it (tooling-mounts.mjs).
   * Only for a fenced, isolated turn: anywhere else assertMountsBound has
   * already refused a project that declares mounts.
   */
  async toolingMounts () {
    const t = this.snapshot.workspace?.tooling ?? {}
    const ws = this.run.workspace
    if (!(t.mounts?.length || t.commands?.length) || !ws?.path || ws.isolation === 'in-place') return {}
    const refuse = (message) => new ProcessError(message, { kind: 'environment-error', started: false })
    const mounts = []
    for (const m of t.mounts ?? []) {
      const real = m.sourceReal ? await fs.realpath(m.sourceReal).catch(() => null) : null
      if (!real) throw refuse(`tooling mount source ${m.source} does not exist (workspace.tooling.mounts in projects/${this.run.issue.project}.yaml): this project's seat turns are refused until it does`)
      try { mounts.push({ source: real, target: await ensureMountPoint(ws.path, m.target) }) } catch (error) { throw refuse(error.message) }
    }
    const panelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
    return { mounts, toolingBin: path.join(panelRoot, 'harness', 'tooling') }
  }

  /** What this host may run (confinement-policy.mjs), with the engine's platform. */
  hostFence () {
    return fencePolicy({ platform: this.platform })
  }

  /**
   * A seat with tools in a project that declares tooling mounts runs only
   * where a proved fence binds them read-only: a fenced, isolated turn of a
   * run resolved under the seat fence. Anywhere else (fence off, macOS, an
   * in-place run, a run from before the fence) the turn is refused before any
   * mount point is created or the CLI starts, naming the mount (P3-1). An
   * in-place run of such a project is therefore refused; run it isolated.
   */
  assertMountsBound ({ coordinationOnly }) {
    const mounts = this.snapshot.workspace?.tooling?.mounts ?? []
    if (coordinationOnly || !mounts.length) return
    const policy = this.hostFence()
    const ws = this.run.workspace
    const why = policy.mode !== 'fence' ? policy.reason
      : ws?.isolation === 'in-place' || !ws?.path ? 'in-place run: the workspace is the live checkout, where nothing is bound'
        : this.snapshot.fence?.namespace !== 1 ? 'this run was resolved before the seat fence'
          : null
    if (!why) return
    const m = mounts[0]
    throw new ProcessError(`tooling mount ${m.target} (from ${m.source}) cannot be bound read-only in this turn: ${why}. Only a proved Linux seat fence binds a declared mount (workspace.tooling.mounts in projects/${this.run.issue.project}.yaml); this project's seat turns are refused while it declares one here (an isolated run on a fenced Linux host binds it)`,
      { kind: 'environment-error', started: false })
  }

  /** How this turn's declared commands are given: null inside the fence, else unconfined or refused (tooling-commands.mjs). */
  toolingConfinement () {
    const policy = this.hostFence()
    const inPlace = this.run.workspace?.isolation === 'in-place'
    if (policy.mode === 'fence' && !inPlace) return null
    if (policy.mode === 'refused') return { mode: 'refused', reason: policy.reason }
    return { mode: 'unconfined', reason: policy.mode === 'off' ? 'the seat fence is switched off (DEVPANEL_FENCE=off)' : policy.mode === 'unfenced' ? policy.reason : 'in-place run: the workspace is the live checkout, outside any fence' }
  }

  /** The tooling policy for this run, with the live checkout named. */
  toolingPolicy (role = null, step = null) {
    const t = this.snapshot.workspace?.tooling ?? {}
    return {
      // Working in place, the live checkout is the workspace: denying it would deny the work itself.
      allowLiveCheckout: Boolean(t.allowLiveCheckout) || this.run.workspace?.isolation === 'in-place',
      networkAccess: Boolean(this.snapshot.infrastructure),
      // checks/ beside evidence/: the full per-command logs. Read-only like it; without them seats asked the
      // operator whether a criterion could be accepted on the summary, because the names they needed were only there.
      allowedRoots: [...(t.allowedRoots ?? []), ...relatedSnapshots(this.run.workspace), path.join(store.runDir(this.issuePath,this.runId), 'evidence'), path.join(store.runDir(this.issuePath,this.runId), 'checks'), ...(this.run.workspace?.scratchPath ? [this.snapshot.tactic && role ? path.join(this.run.workspace.scratchPath,role) : this.run.workspace.scratchPath] : [])],
      liveCheckout: this.projectPath ?? null,
      liveCheckoutAliases: this.projectAlias ? [this.projectAlias] : [],
      worktree: this.run.workspace?.path ?? null,
      gitDirectories: this.run.integrity?.gitDirectories ?? [],
      // Tooling mount targets: read-only inside the worktree (toolingMounts).
      ...(t.mounts?.length && this.run.workspace?.path && this.run.workspace.isolation !== 'in-place' ? { mountTargets: t.mounts.map((m) => path.join(this.run.workspace.path, m.target)) } : {}),
      // The writer's own Git directory (0d): its CLI sandbox must let `git
      // add/commit` write there. Adapters grant it only to a writing seat.
      ...(this.run.workspace?.repository?.kind === 'private' ? { gitWorker: this.run.workspace.repository.worker } : {}),
      ...(role ? { writesCode: this.snapshot.participants[role].writesCode === true && (!this.snapshot.tactic || !step || step.recordsRevision === true) } : {})
    }
  }
}
