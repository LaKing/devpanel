// Issue storage part: run homes: the folders that hold a full verification's runs. They are never issues.
import { writeAtomic } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'

export function runHomesPart (store) {
  // --- full verification run homes -----------------------------------------

  /*
   * The full verification (server/full-verification.mjs) starts its
   * Deployment runs in a run home, issues/<project>/.verification-<date>/, id
   * verification-<date>. It holds a task report, runs and their steps like an
   * issue folder, but it is not an issue: its name never matches ISSUE_PATTERN,
   * so no list, count or lookup of issues reads it, and getIssue answers 404.
   * Its parent is the project's issue folder, so everything that finds the
   * project from a run's folder (release and action locks, the git store, the
   * cleanup barrier, selftest history) finds the same project an issue would.
   */
  const HOME_PATTERN = /^verification-(\d{4}-\d{2}-\d{2})$/

  const homeIdFor = (date) => `verification-${date}`

  /*
   * A cycle home, issues/<project>/.verification-<date>-cycle/, id verification-<date>-cycle, holds the Full
   * verification playbook runs an entrance started (POST /api/verification/start, the dashboard button, the
   * afterDeliveries trigger, the top-level supervisor's start_verification; full-verification-run.mjs startEntrance).
   * Apart from the Deployment home of the same date, whose runs are the cycle's own: one live run per holder would
   * otherwise set the playbook run against the cycle's Deployment runs. Not an issue either, for the same reasons.
   */
  const CYCLE_HOME_PATTERN = /^verification-(\d{4}-\d{2}-\d{2})-cycle$/

  const cycleHomeIdFor = (date) => `verification-${date}-cycle`

  /** Whether an id names a run home (the Deployment home or the cycle home of a date). */
  const isRunHomeId = (id) => typeof id === 'string' && (HOME_PATTERN.test(id) || CYCLE_HOME_PATTERN.test(id))

  const homePath = (project, id) => {
    const dir = path.join(store.ISSUES_DIR, project, `.${id}`)
    if (path.dirname(path.resolve(dir)) !== path.resolve(path.join(store.ISSUES_DIR, project))) throw new store.IssueError('no such run home', 404)
    return dir
  }

  function describeHome (project, id, dir, runs = []) {
    const cycle = CYCLE_HOME_PATTERN.exec(id)
    const date = (cycle ?? HOME_PATTERN.exec(id))[1]
    return { id, project, name: `Full verification ${date}`, openedOn: date, kind: cycle ? 'verification-cycle' : 'verification', home: true, packed: false, archived: false,
      path: dir, location: dir, latestRun: runs[0] ?? null, runCount: runs.length }
  }

  /** A run home, as the run routes and the supervisor read an issue; 404 when absent. */
  async function getRunHome (project, id) {
    const dir = await store.issueDir(project, id)
    if (!isRunHomeId(id)) throw new store.IssueError('no such run home', 404)
    return { ...describeHome(project, id, dir, await store.runSummaries(dir)), steps: await store.listSteps(project, id) }
  }

  /** What holds a run: an issue, a full verification run home, or a cycle home. */
  const getRunHolder = (project, id) => (isRunHomeId(id) ? getRunHome(project, id) : store.getIssue(project, id))

  async function listHomesMatching (project, pattern) {
    await store.requireProject(project)
    const entries = await fs.readdir(path.join(store.ISSUES_DIR, project), { withFileTypes: true }).catch(() => [])
    const homes = []
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('.') || !pattern.test(e.name.slice(1))) continue
      const dir = path.join(store.ISSUES_DIR, project, e.name)
      homes.push(describeHome(project, e.name.slice(1), dir, await store.runSummaries(dir)))
    }
    return homes.sort((a, b) => (a.id < b.id ? 1 : -1))
  }

  /**
   * Every cycle home of a project, newest first: read only where a live run must be found or settled (the startup
   * reconcile, liveAgents); a Full verification run delivers and releases nothing, so the coverage, delivery and
   * release readers keep to listRunHomes.
   */
  const listCycleHomes = (project) => listHomesMatching(project, CYCLE_HOME_PATTERN)

  /** Create the cycle home of a date once, with the task report its runs read; returns it. */
  async function ensureCycleHome (project, date, report) {
    await store.requireProject(project)
    const id = cycleHomeIdFor(date)
    if (!CYCLE_HOME_PATTERN.test(id)) throw new store.IssueError('invalid cycle home date', 400)
    const dir = homePath(project, id)
    const reportDir = path.join(dir, '000-report')
    await fs.mkdir(reportDir, { recursive: true })
    if (!(await fs.stat(path.join(reportDir, 'response.md')).catch(() => null))) await writeAtomic(path.join(reportDir, 'response.md'), report)
    return getRunHome(project, id)
  }

  /** Every run home of a project, newest first, each with its latest run as listIssues gives one (Deployment homes only). */
  const listRunHomes = (project) => listHomesMatching(project, HOME_PATTERN)

  /** Create the run home of a date once, with the task report its runs read; returns it. */
  async function ensureRunHome (project, date, report) {
    await store.requireProject(project)
    const id = homeIdFor(date)
    if (!HOME_PATTERN.test(id)) throw new store.IssueError('invalid run home date', 400)
    const dir = homePath(project, id)
    const reportDir = path.join(dir, '000-report')
    await fs.mkdir(reportDir, { recursive: true })
    if (!(await fs.stat(path.join(reportDir, 'response.md')).catch(() => null))) await writeAtomic(path.join(reportDir, 'response.md'), report)
    return getRunHome(project, id)
  }

  return {
    HOME_PATTERN, homeIdFor, CYCLE_HOME_PATTERN, cycleHomeIdFor, isRunHomeId, homePath, getRunHome, getRunHolder, listCycleHomes, ensureCycleHome,
    listRunHomes, ensureRunHome
  }
}
