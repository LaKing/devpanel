// Run supervisor part: what holds a project or its modules now: the checkout holder, module locks and their
// reservations, modules coverage.
import { modulesTarget } from '../infrastructure.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { collectionMatcher, isModulesTarget } from '../runtime/modules-tier.mjs'
import { storedMode, storedSupport } from '../runtime/stored-results.mjs'
import { coverageInput, modulesCoverage as coverageReading } from '../runtime/modules-coverage.mjs'
import { resolveProjectPath } from '../project-path.mjs'
import { hostSettings } from '../config/host-settings.mjs'
import { NOT_EXCLUSIVE, conflicts, exclusivityOf, writesCheckout } from '../run-exclusivity.mjs'
import * as store from '../runtime/store.mjs'
import { loadConfig } from '../config/load.mjs'
import { poolIdOf, poolOf, poolRecord } from '../runtime/module-pool.mjs'
import { conflictsWith, identifyHolder, locksModules, lockRefusal, readPoolLocks, readReservations, reservedAgainst } from '../runtime/module-locks.mjs'
import { runRecordRefusal, unreadableRunRecords } from '../runtime/launch.mjs'

export function readinessPart (sup) {
  /**
   * Which other issue's run of this project a run of kind `mine` cannot run beside
   * (run-exclusivity.mjs). From persisted live runs whose lock owner is alive, however
   * they were started, and this process's own, which include a finalize of a blocked
   * run. A run persisted as live with a dead owner is recovery work, not a running run,
   * and does not block.
   */
  async function exclusiveHolder (project, exceptIssueId, mine, listed = null) {
    let list = listed ?? []
    if (!listed) try { list = await sup.issues.listIssues(project) } catch { list = [] }
    // A cycle's release run holds the project's release target like any other.
    list = [...list, ...await sup.homesOf(project)]
    const conflictOf = async (issuePath, runId) => conflicts(mine, exclusivityOf(await store.readSnapshot(issuePath, runId).catch(() => null)))
    const seen = new Set()
    for (const issue of list) {
      if (issue.id === exceptIssueId) continue
      const latest = issue.latestRun
      if (!latest?.live) continue
      const owner = await sup.lockOwner(issue.path, latest.runId)
      if (!owner.forThisRun || !sup.held(owner)) continue
      seen.add(latest.runId)
      if (await conflictOf(issue.path, latest.runId)) return { runId: latest.runId, issueId: issue.id }
    }
    for (const record of sup.active.values()) {
      if (record.project !== project || record.issueId === exceptIssueId || seen.has(record.runId)) continue
      if (await conflictOf(record.issuePath, record.runId)) return { runId: record.runId, issueId: record.issueId }
    }
    return null
  }

  /**
   * The run holding this project's checkout now, which no start can run beside: a live
   * in-place run, by the test a start is refused on. Another issue's ordinary run holds
   * nothing. Read-only, and it takes a listing the caller already has. An observation:
   * start() decides. A release or in-place run is refused beside more: `mine`, what that playbook is (exclusivityOf).
   */
  function checkoutHolder (project, listed = null, mine = NOT_EXCLUSIVE) {
    return exclusiveHolder(project, null, mine, listed)
  }

  /**
   * The full verification cycle whose freeze start() would refuse this playbook for now (start.mjs), or null: a
   * read-only playbook, a project outside the cycle and a run that can be contained are not held. Read-only.
   */
  async function freezeHolds (project, resolved) {
    const cycleId = sup.freeze?.cycleId
    if (!cycleId || !sup.frozenFor(project) || !writesCheckout(resolved)) return null
    const projectPath = await resolveProjectPath(project, { projectsDir: sup.projectsDir })
    const whole = await sup.provisionWritesSnapshot(project, projectPath, resolved) || await sup.wholeOf(resolved, null)
    return whole && sup.freeze?.cycleId === cycleId ? { cycleId } : null
  }

  /**
   * The project's module pool read now (module-pool.mjs), with each member's modules-tier
   * target for subscriber drives: `{ pool, record }`, or null when the project has none.
   */
  async function modulePoolOf (project, root = sup.configRoot, loaded = null, pools = null) {
    const config = loaded ?? await loadConfig({ root })
    // A pool reads the same for each of its members, and reading it walks every member's checkout: a caller
    // reading several projects at once (the ready queue) passes one map and the pool is walked once for all.
    const id = pools ? poolIdOf(project, config.projects) : null
    if (id && pools.has(id)) return pools.get(id)
    const pool = await poolOf(project, { projects: config.projects, resolvePath: (p) => resolveProjectPath(p, { projectsDir: sup.projectsDir }) })
    if (!pool) return null
    const targets = {}
    for (const m of pool.members) {
      const infra = config.projects.get(m.project)?.infrastructure
      targets[m.project] = infra?.testDrive?.modules ? modulesTarget(infra) : null
    }
    const read = { pool, record: { ...poolRecord(pool), targets } }
    if (id) pools.set(id, read)
    return read
  }

  /** Every run record of the pool's projects, archived issues included: `[{project, issueId, run}]`. What cannot be read is left out. */
  async function poolRunRecords (pool) {
    const out = []
    for (const { project } of pool.members) {
      const listed = async (options) => sup.issues.listIssues(project, options).catch(() => [])
      for (const issue of [...await listed({}), ...await listed({ archived: true })]) {
        for (const run of await sup.issues.readRunRecords(project, issue.id, { unreadable: [] }).catch(() => [])) out.push({ project, issueId: issue.id, run })
      }
    }
    return out
  }

  /**
   * The pool's locks now. One that cannot be read and has no holder note of its own time (taken before notes were
   * written, or the note is gone or broken) is looked up in the run records, which is slow and only done then.
   */
  async function poolLocksOf (pool) {
    return nameHolders(pool, await readPoolLocks(pool.id, { platform: sup.platform, modules: [...pool.modules.keys()] }))
  }

  async function nameHolders (pool, locks) {
    const unnamed = (l) => l.state === 'unreadable' && l.key && l.named !== 'note'
    if (!pool || !locks.some(unnamed)) return locks
    const records = await poolRunRecords(pool)
    return locks.map((l) => unnamed(l) ? identifyHolder(l, records) : l)
  }

  /**
   * The pool's reservations that stand now (module-locks.mjs readReservations); a shutdown's ones only when the next
   * start carries them on. One that cannot be read reserves what its run's record says the run still needs; with that
   * record gone too it is listed and stands in no start's way.
   */
  async function standingReservations (pool) {
    let resumeAfterShutdown = true
    try { resumeAfterShutdown = hostSettings({ ...(sup.configRoot ? { root: sup.configRoot } : {}) }).resumeAfterShutdown !== false } catch {}
    const read = await readReservations(pool.id, { platform: sup.platform, resumeAfterShutdown })
    if (!read.some((r) => r.unreadable && !r.modules.length)) return read
    const records = await poolRunRecords(pool)
    return read.map((r) => {
      const found = r.modules.length ? null : records.find(({ run }) => run.runId === r.runId)
      if (!found) return r
      const { run, project, issueId } = found
      return { ...r, project, issueId, modules: [...new Set([...(run.moduleLocks?.owed ?? []), ...(run.revisions?.at(-1)?.moduleLocks?.pending ?? [])])].sort() }
    })
  }

  /** What stands in the way of an issue's modules: waiters' reservations first, then the locks (module-locks.mjs). */
  async function moduleConflicts (pool, modules, { project, issueId }) {
    const locks = await poolLocksOf(pool)
    return [...reservedAgainst(await standingReservations(pool), locks, modules), ...conflictsWith(locks, modules, { project, issueId })]
  }

  /**
   * The refusal start() would give for a record it cannot read, or null: a run record of the issue, or, for a playbook
   * that locks modules, a lock or reservation of the issue's modules. Read-only, for the supervisor's start gate, which
   * asks before a start is counted (top-supervisor-service.mjs launchState). Plain occupancy is start()'s to refuse.
   */
  async function startRecords ({ project, issueId, issuePath, resolved }) {
    const broken = await unreadableRunRecords(issuePath)
    if (broken.length) return runRecordRefusal(broken)
    const read = locksModules(resolved) ? await modulePoolOf(project) : null
    if (!read) return null
    const issue = await sup.holderOf(project, issueId)
    try {
      const conflicts = await moduleConflicts(read.pool, issue.sizing?.affectedModules ?? [], { project, issueId })
      return conflicts.some((c) => c.unreadable) ? lockRefusal(conflicts) : null
    } catch (error) {
      if (error.resolvableBy) return error   // the pool's locks cannot be listed at all
      throw error
    }
  }

  /**
   * `moduleLocks` for readiness, preview and the project page: the pool, every lock in it
   * and, for an issue, the modules its triage named and which of them another live run
   * holds. Read-only; null when the project has no pool. An observation: start() decides.
   */
  async function moduleLockReading ({ project, issueId = null, playbook = null, config = null, pools = null }) {
    const read = await modulePoolOf(project, sup.configRoot, config, pools)
    if (!read) return null
    const { pool } = read
    const held = (await poolLocksOf(pool)).map((l) => ({ ...l, owner: pool.modules.get(l.module)?.owner ?? null }))
    const issue = issueId ? await sup.issues.getIssue(project, issueId, { settle: false }).catch(() => null) : null
    const expected = issue?.sizing?.affectedModules ?? []
    // Runs whose recorded decision waits for its set, with the modules they reserve and who holds them now.
    const reservations = (await standingReservations(pool)).map((r) => ({ ...r, behind: reservedAgainst([r], held, r.modules).map(({ module, behind }) => ({ module, runIds: behind })) }))
    return {
      pool: pool.id,
      members: pool.members.map((m) => m.project),
      modules: pool.modules.size,
      ...(pool.ambiguous.length ? { ambiguous: pool.ambiguous } : {}),
      ...(pool.unreadable.length ? { unreadable: pool.unreadable } : {}),
      held,
      reservations,
      ...(issueId ? { expected: { modules: expected, source: issue?.sizing ? 'sizing' : 'none' }, conflicts: [...reservedAgainst(reservations, held, expected), ...conflictsWith(held, expected, { project, issueId })] } : {}),
      ...(playbook ? { locks: playbook } : {})
    }
  }

  /**
   * What the live checkout says of a drive's modules before any revision exists: whether its framework stores results,
   * whether the pool declares a reader, and the tree's modules. Null when the checkout cannot be read.
   */
  async function scopeContext ({ project, projectPath, target }) {
    if (!projectPath) return null
    const support = await storedSupport({ root: projectPath, target, projectPath })
    const stored = support.supported ? { ...support, ...storedMode(support) } : support
    const pool = await modulePoolOf(project).catch(() => null)
    const isCollection = collectionMatcher(target.modules.collections)
    const tree = []
    for (const c of support.supported ? (await fs.readdir(projectPath)).filter(isCollection) : []) {
      const directory = path.join(projectPath, c)
      for (const name of await fs.readdir(directory).catch(() => [])) if (await fs.stat(path.join(directory, name)).then((s) => s.isDirectory(), () => false)) tree.push(`${c}/${name}`)
    }
    return { stored, reader: Boolean(pool?.pool.hookReader), tree }
  }

  /**
   * `modulesCoverage` for preview and readiness (runtime/modules-coverage.mjs): what the modules
   * tier would test for the issue's newest recorded change set or expected paths, `unknown` when
   * there are none. Null for a target that is not a declared modules tier. Read-only, never throws.
   */
  async function modulesCoverage ({ project, projectPath = null, issueId = null, issuePath = null, target }) {
    if (!isModulesTarget(target) || !target?.modules) return null
    try {
      const issue = issueId ? await sup.issues.getIssue(project, issueId, { settle: false }).catch(() => null) : null
      const input = await coverageInput({ issuePath: issuePath ?? issue?.path ?? null, target, projectPath })
      const context = await scopeContext({ project, projectPath, target }).catch(() => null)
      return coverageReading({ target, triage: issue?.sizing?.affectedModules ?? [], input, context })
    } catch (error) {
      return { state: 'unavailable', detail: `What the modules tier would test could not be read: ${error.message}` }
    }
  }

  return { exclusiveHolder, checkoutHolder, freezeHolds, modulePoolOf, poolLocksOf, nameHolders, standingReservations, moduleConflicts, startRecords, moduleLockReading, modulesCoverage }
}
