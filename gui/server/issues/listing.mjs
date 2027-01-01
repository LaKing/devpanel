// Issue storage part: lists: the projects, a project's issues (open and packed, cached per folder signature), an issue's family, and
// the folder of one issue (issueDir).
import { projectLabel, resolveProjectPath } from '../project-path.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ARCHIVE_FILE } from '../issue-archive.mjs'
import { bundleFiles, packedSummaries, packedSummary } from '../issue-bundle.mjs'
import { repeatOutcome } from '../report-identity.mjs'
import { occurrenceSummary } from '../report-occurrences.mjs'
import { brief, families } from '../issue-family.mjs'

export function listingPart (store) {
  async function countIssues (project) {
    try {
      // Inquiries stay out of the issue lists (docs/top-level-supervisor.md "Inquiries"),
      // so the count beside the project must leave them out too.
      return (await scanProject(project)).filter((issue) => issue && !issue.archived && issue.kind !== 'inquiry').length
    } catch {
      return 0
    }
  }

  /**
   * Every project under the projects root, each with how many issues it holds. One list serves both
   * the project overview (those with issues) and the new-issue picker (all of them).
   */
  async function listProjects () {
    const names = await store.projectDirNames()

    return Promise.all(names.map(async (name) => ({
      id: name,
      label: projectLabel(name),
      path: await resolveProjectPath(name, { projectsDir: store.PROJECTS_DIR }),
      issueCount: await countIssues(name)
    })))
  }

  /**
   * Validate a project id from a URL against the directories that actually exist,
   * so a request can neither invent a project nor walk out of ISSUES_DIR.
   */
  async function requireProject (project) {
    if (typeof project !== 'string' || !project || project.includes('/') || project.includes('..')) {
      throw new store.IssueError('no such project', 404)
    }

    const names = await store.projectDirNames()
    if (!names.includes(project)) throw new store.IssueError('no such project', 404)

    return project
  }

  /*
   * Each folder's listed reading (readIssue), reused while nothing it was read from changed. The top-level
   * supervisor's poll lists every project's issues every few seconds, and counts them too: reading every
   * issue.json, archive marker and occurrence record of every issue each time kept the panel's process busy
   * with nothing to learn.
   *
   * The signature is taken BEFORE the read (a write during it shows at the next call), and the reading is kept only
   * if the same paths, found again after it, still sign the same (a run folder created while the paths were being
   * found would otherwise be in the reading without its run.json being signed). It is each path's
   * modification time, change time, size and inode, or '-' when it does not exist: the folder (a new step, run
   * folder, archive marker or occurrence record, and any file written by rename, change its time), issue.json,
   * runs/ (a new run folder), run.json of EVERY run folder in it (one whose record is not written yet is '-' until
   * it is), occurrences.json and the archive marker when present (an edit in place), and the two files outside the
   * folder that readIssue reads: an archived folder's notes and a pending repeat lookup's outcome (both beside the
   * bundles, issue-bundle.mjs). A read readIssue gains outside the folder must join it here. A run summary's own
   * reuse is summaryCache's, keyed on run.json as before; the clock plays no part in a listed reading.
   *
   * Only lists and counts use it; getIssue and every writer read the folder afresh.
   */
  const listedCache = new Map()

  /*
   * One pass over a project's folders, shared by the callers that ask while one is under way. Every list and count of the
   * panel (open pages, the supervisor's poll, a start's admission) used to walk all folders on its own; with 2300 issues
   * that kept the event loop full. A caller never joins the pass already running, which may have read a folder before the
   * caller's own write: it waits for the NEXT pass, and all who wait share that one. The readings are shared, so a caller
   * copies an issue before it changes it.
   */
  const scans = new Map()

  function scanProject (project) {
    const at = scans.get(project)
    if (at?.next) return at.next
    const run = async () => {
      const entries = await fs.readdir(path.join(store.ISSUES_DIR, project), { withFileTypes: true })
      return Promise.all(entries.filter((e) => e.isDirectory()).map((e) => listedIssue(project, e.name)))
    }
    const pass = () => {
      const started = { running: null, next: null }
      scans.set(project, started)
      started.running = run().finally(() => { if (scans.get(project) === started && !started.next) scans.delete(project) })
      return started.running
    }
    if (!at) return pass()
    at.next = at.running.then(pass, pass)
    return at.next
  }

  async function listedIssue (project, dirName) {
    if (!store.ISSUE_PATTERN.test(dirName)) return null
    const dir = path.join(store.ISSUES_DIR, project, dirName)
    const kept = listedCache.get(dir)
    if (kept) {
      const now = await signatureOf(kept.files).catch(() => null)
      if (now === kept.signature) return { ...kept.issue }
      listedCache.delete(dir)
    }
    const files = await listedFiles(project, dirName).catch(() => null)
    const before = files ? await signatureOf(files).catch(() => null) : null
    const issue = await store.readIssue(project, dirName)
    // Kept only when the paths found again after the read are the same and still read as before: a run folder (or any
    // other signed file) that appeared between finding the paths and the read is in the reading but not in `files`.
    const after = before ? await listedFiles(project, dirName).catch(() => null) : null
    const settled = after && after.join('\0') === files.join('\0') && await signatureOf(after).catch(() => null) === before
    if (issue && settled) {
      if (listedCache.size >= store.SUMMARY_CACHE_LIMIT) listedCache.delete(listedCache.keys().next().value)
      listedCache.set(dir, { files, signature: before, issue })
    }
    return issue && { ...issue }
  }

  /** The paths a folder's listed reading is signed by (see listedCache), found by reading the folder and its runs/. */
  async function listedFiles (project, dirName) {
    const dir = path.join(store.ISSUES_DIR, project, dirName)
    const absent = (error) => { if (error.code === 'ENOENT') return null; throw error }
    const [entries, runs] = await Promise.all([
      fs.readdir(dir),
      fs.readdir(path.join(dir, 'runs'), { withFileTypes: true }).catch((error) => absent(error) ?? [])
    ])
    const files = [dir, path.join(dir, store.META_FILE), path.join(dir, 'runs')]
    for (const e of runs) if (e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-')) files.push(path.join(dir, 'runs', e.name, 'run.json'), ...journalFiles(dir, e.name))
    if (entries.includes('occurrences.json')) files.push(path.join(dir, 'occurrences.json'))
    if (entries.includes(ARCHIVE_FILE)) {
      files.push(path.join(dir, ARCHIVE_FILE))
      files.push(bundleFiles(store.ISSUES_DIR, project, dirName).notes)
    }
    // A malformed record is listed from readIssue's fallback and kept like any other (it names no repeat lookup).
    const meta = await fs.readFile(path.join(dir, store.META_FILE), 'utf8').then((text) => { try { return JSON.parse(text) } catch { return null } }, () => null)
    if (meta?.repeatLookup) files.push(bundleFiles(store.ISSUES_DIR, project, dirName).repeatLookup)
    return files
  }

  /** The two journal files a run summary reads besides run.json (store.readJournalFinding). */
  const journalFiles = (dir, runId) => [path.join(dir, 'runs', runId, 'journal-recovery.json'), path.join(dir, 'runs', runId, 'legacy-journal-disposition.json')]

  async function signatureOf (files) {
    const stamps = await Promise.all(files.map((file) => fs.stat(file).then((s) => `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`, (error) => {
      if (error.code === 'ENOENT') return '-'
      throw error
    })))
    return stamps.join('|')
  }

  // A packed parent's summary as a list names it, reused while its summary file is the same (a restore deletes it).
  const packedParents = new Map()

  async function listedPackedSummary (project, id) {
    const file = bundleFiles(store.ISSUES_DIR, project, id).summary
    const signature = await signatureOf([file]).catch(() => null)
    const kept = packedParents.get(file)
    if (signature === '-') { packedParents.delete(file); return null }
    if (kept && signature && kept.signature === signature) return kept.summary
    const summary = await packedSummary(store.ISSUES_DIR, project, id).catch(() => null)
    if (signature) {
      if (packedParents.size >= store.SUMMARY_CACHE_LIMIT) packedParents.delete(packedParents.keys().next().value)
      packedParents.set(file, { signature, summary })
    } else packedParents.delete(file)
    return summary
  }

  /** One project's issues, newest first. */
  async function listIssues (project, { archived = false } = {}) {
    await requireProject(project)

    let issues
    try {
      issues = await scanProject(project)
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }

    // Family links are read across both tabs, so an active child still names its archived parent.
    const family = families(issues.filter(Boolean), project)
    // Archiving packs an issue out of the folders: a parent missing here is looked up on its own, so a child can
    // still name it. Only missing parents are read; the whole archive is not.
    for (const parent of new Set([...family.values()].filter((f) => f.parent && !f.parent.known && f.parent.project === project).map((f) => f.parent.id))) {
      const packed = store.ISSUE_PATTERN.test(parent) ? await listedPackedSummary(project, parent) : null
      if (!packed) continue
      for (const f of family.values()) if (f.parent?.id === parent && f.parent.project === project) Object.assign(f.parent, { known: true, name: packed.issue?.name ?? null, packed: true })
    }
    // Rows carry the occurrence counters only; the issue itself has the kept entries.
    const listed = issues.filter(Boolean).filter((issue) => issue.archived === archived).map((issue) => ({ ...issue, occurrences: occurrenceSummary(issue.occurrences), family: family.get(`${project}/${issue.id}`) }))
    if (archived) {
      // Packed issues are no longer folders here; their summaries stand in.
      const present = new Set(listed.map((i) => i.id))
      for (const summary of await packedSummaries(store.ISSUES_DIR, project)) {
        if (!present.has(summary.issue.id)) listed.push({ ...summary.issue, occurrences: occurrenceSummary(summary.issue.occurrences), ...await repeatOutcome(store.ISSUES_DIR, project, summary.issue.id, summary.issue), archived: true, packed: true, location: bundleFiles(store.ISSUES_DIR, project, summary.issue.id).bundle, bundle: summary.bundle ?? null, stagingOperations: summary.operations?.length ?? 0 })
      }
    }
    return listed.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  }

  /**
   * One issue's family (issue-family.mjs) with every member described, packed issues included, so the issue
   * page can show children and prerequisites a list scan leaves nameless. A cross-project parent or
   * prerequisite is read on its own; one that cannot be read is listed by id with `missing: true`.
   */
  async function issueFamily (project, id) {
    const issue = await store.getIssue(project, id)
    const listed = [...await listIssues(project), ...await listIssues(project, { archived: true })]
    // A folder beside a bundle of its id: the id reads as the folder, the one getIssue gives.
    const folders = new Set(listed.filter((i) => !i.packed).map((i) => i.id))
    const all = listed.filter((i) => !i.packed || !folders.has(i.id))
    if (!all.some((i) => i.id === id)) all.push(issue)
    const links = families(all, project).get(`${project}/${id}`)
    const named = new Map(all.map((i) => [`${i.project ?? project}/${i.id}`, i]))
    const describe = async (p, i) => {
      const found = named.get(`${p}/${i}`) ?? await store.getIssue(p, i).catch(() => null)
      return found ? brief({ project: p, ...found }) : { project: p, id: i, missing: true }
    }
    const from = issue.openedBy?.from
    return {
      repeats: issue.repeats ? { ...await describe(issue.repeats.project ?? project, issue.repeats.id), evidence: issue.repeats.evidence, fingerprint: issue.repeats.fingerprint } : null,
      sameTitleAs: issue.sameTitleAs ? await describe(issue.sameTitleAs.project ?? project, issue.sameTitleAs.id) : null,
      repeatLookup: issue.repeatLookup ?? null,
      parent: from?.issueId ? { ...await describe(from.project ?? project, from.issueId), via: from.via, runId: from.runId ?? null } : null,
      children: await Promise.all(links.children.map((c) => describe(project, c))),
      dependsOn: await Promise.all((issue.dependsOn?.issues ?? []).map((d) => describe(d.project, d.id))),
      dependsOnReason: issue.dependsOn?.reason ?? null,
      blocks: await Promise.all(all.filter((i) => (i.dependsOn?.issues ?? []).some((d) => d.project === project && d.id === id)).map((i) => describe(project, i.id)))
    }
  }

  // --- steps -----------------------------------------------------------------

  async function issueDir (project, id) {
    await requireProject(project)

    // A full verification run home (or cycle home) holds runs and their steps, never an issue.
    if (store.isRunHomeId(id)) {
      const home = store.homePath(project, id)
      if (!(await fs.stat(home).catch(() => null))?.isDirectory()) throw new store.IssueError('no such run home', 404)
      return home
    }

    if (typeof id !== 'string' || !store.ISSUE_PATTERN.test(id)) {
      throw new store.IssueError('no such issue', 404)
    }

    const dir = path.join(store.ISSUES_DIR, project, id)
    // Belt and braces: the resolved path must still sit under the project folder.
    if (path.dirname(path.resolve(dir)) !== path.resolve(path.join(store.ISSUES_DIR, project))) {
      throw new store.IssueError('no such issue', 404)
    }

    try {
      const stat = await fs.stat(dir)
      if (!stat.isDirectory()) throw new store.IssueError('no such issue', 404)
    } catch (err) {
      if (err instanceof store.IssueError) throw err
      // Packed out of the folder by archiving: it exists, and refuses changes
      // exactly as an archived folder does.
      if (await packedSummary(store.ISSUES_DIR, project, id)) {
        throw Object.assign(new store.IssueError('This issue is archived. Restore it before making changes.', 409), { packed: true })
      }
      throw new store.IssueError('no such issue', 404)
    }

    return dir
  }

  return { listProjects, requireProject, journalFiles, signatureOf, listIssues, issueFamily, issueDir }
}
