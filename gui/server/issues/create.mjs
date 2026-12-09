// Issue storage part: opening an issue or an inquiry: a free id that no folder and no bundle holds, the folder, the report step.
import { projectPath as projectSourceDir } from '../project-path.mjs'
import { writeJson } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { updateIssueMeta } from '../issue-meta.mjs'
import { acquireIssueLock } from '../issue-locks.mjs'
import { archiveState } from '../issue-archive.mjs'
import { archivedIdHolders, bundleFiles, packedSummaries, packedSummary } from '../issue-bundle.mjs'
import { findRepeat, folderFingerprint, reportFingerprint } from '../report-identity.mjs'
import { findOpenMatch, recordOccurrence } from '../report-occurrences.mjs'
import { openedBy as openedByRecord } from '../opened-by.mjs'

export function createPart (store) {
  const MAX_ID_SUFFIX = 100

  /*
   * The id a new issue may take: `<date>-<slug>`, then `-2`, `-3`, … An archived id is never taken, by anyone. A
   * live one answers as it always has (409 naming it), unless both are reports whose fingerprints differ: that is
   * another fault under one title, and a 409 would make its reporter stop and lose it.
   */
  async function freeIssueId (project, base, slug, fingerprint, lookupSeams, busy = null) {
    let sameTitleAs = null
    for (let n = 1; n <= MAX_ID_SUFFIX; n++) {
      const id = n === 1 ? base : `${base}-${n}`
      // An id another operation holds the bundle lock of (pack, restore, a delete still cleaning up): taken as used.
      if (busy?.has(id)) {
        sameTitleAs ??= { project, id }
        continue
      }
      const dir = path.join(store.ISSUES_DIR, project, id)
      const folder = await fs.stat(dir).then(() => true, () => false)
      const held = (await archivedIdHolders(store.ISSUES_DIR, project, id)).length > 0
      if (!folder && !held) return { id, sameTitleAs }
      // Held with a folder that has no record yet: a restore's reservation, about to become that archived issue.
      const reserved = folder && held && !await fs.stat(path.join(dir, store.META_FILE)).then(() => true, () => false)
      if (!folder || reserved || await archiveState(dir)) {
        sameTitleAs ??= { project, id }
        continue
      }
      let other = null
      if (fingerprint) {
        try { other = await folderFingerprint(store.ISSUES_DIR, project, id, { seams: lookupSeams }) } catch (error) {
          // Packed since it was looked at: an archived id now, not a live one to answer with.
          if (error.code === 'ENOENT' && !await fs.stat(dir).then(() => true, () => false)) {
            sameTitleAs ??= { project, id }
            continue
          }
        }
      }
      if (!other || other === fingerprint) {
        throw Object.assign(new store.IssueError(`"${slug}" was already opened against this project today`, 409), { existingId: id })
      }
    }
    // Some of those ids were only busy (another operation's bundle lock): retryable, nothing was opened.
    if (busy?.size) throw idsBusy(slug)
    throw new store.IssueError(`"${slug}" has taken every id up to ${base}-${MAX_ID_SUFFIX} today; this one was not opened`, 409)
  }

  // Not an IssueError, so the API answers with the code and the retryable flag (index.js).
  const idsBusy = slug => Object.assign(new Error(`"${slug}" could not be given a free id while another operation holds the remaining ones; this one was not opened, try again`), { status: 409, code: 'ISSUE_BUSY', retryable: true })

  // Reports with a fingerprint take turns per project, so each sees every report finished before it.
  const reportTurns = new Map()

  function inReportTurn (project, fn) {
    const turn = (reportTurns.get(project) ?? Promise.resolve()).then(fn)
    reportTurns.set(project, turn.catch(() => {}))
    return turn
  }

  /**
   * Open an issue against a project. Both the project and the name are required.
   * `seams` exist only so a test can land between the steps.
   */
  async function createIssue (project, { name, input, fromInquiry = null, openedBy = null, reportOrigin = null } = {}, seams = {}) {
    // An issue made from an inquiry's proposal came from that inquiry, whoever asked.
    const opener = openedByRecord({ ...(openedBy ?? { user: 'unknown' }), ...(fromInquiry && !openedBy?.from ? { from: { project, issueId: fromInquiry.inquiryId, runId: fromInquiry.runId, via: 'inquiry' } } : {}) })
    // An issue made from an inquiry's proposal names where it came from; the
    // same proposal cannot become two issues.
    if (fromInquiry !== null) {
      const { inquiryId, runId, key } = fromInquiry ?? {}
      if (![inquiryId, runId, key].every((v) => typeof v === 'string' && v.trim())) throw new store.IssueError('fromInquiry needs inquiryId, runId and key')
      // An answered inquiry packs itself once its run has settled, so the
      // proposal is usually read from the bundle, not from a run directory.
      const inquiry = await store.getIssue(project, inquiryId).catch(() => null)
      if (!inquiry || inquiry.kind !== 'inquiry') throw new store.IssueError(`${inquiryId} is not an inquiry of this project`, 404)
      const run = await store.readRunRecord(project, inquiryId, runId)
      if (!run) throw new store.IssueError(`no run ${runId} on inquiry ${inquiryId}`, 404)
      if (!(run.reportDisposition?.proposals ?? []).some((p) => p.key === key)) throw new store.IssueError(`run ${runId} proposed no finding "${key}"`, 404)
      const same = (f) => f && f.inquiryId === inquiryId && f.runId === runId && f.key === key
      for (const entry of await fs.readdir(path.join(store.ISSUES_DIR, project), { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !store.ISSUE_PATTERN.test(entry.name)) continue
        const meta = await fs.readFile(path.join(store.ISSUES_DIR, project, entry.name, store.META_FILE), 'utf8').then(JSON.parse, () => null)
        if (same(meta?.fromInquiry)) throw new store.IssueError(`the proposal "${key}" of ${inquiryId} is already issue ${entry.name}`, 409)
      }
      // A derived issue that was archived and packed still counts.
      for (const summary of await packedSummaries(store.ISSUES_DIR, project)) {
        if (same(summary.issue?.fromInquiry)) throw new store.IssueError(`the proposal "${key}" of ${inquiryId} is already issue ${summary.issue.id} (archived)`, 409)
      }
    }
    await store.requireProject(project)
    let report = null
    let sourcePath = null
    if (input !== undefined) {
      if (typeof input !== 'string' || !input.trim()) throw new store.IssueError('Enter a title, report, or local .md path')
      const value = input.trim()
      if (!value.includes('\n') && (/^(?:\/|\.\.?\/|~\/)/.test(value) || /\.md$/i.test(value))) {
        if (!/\.md$/i.test(value)) throw new store.IssueError('The local file must have a .md extension')
        const projectRoot = await fs.realpath(projectSourceDir(project, store.PROJECTS_DIR)).catch(() => path.resolve(projectSourceDir(project, store.PROJECTS_DIR)))
        sourcePath = path.resolve(projectRoot, value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value)
        const rel = path.relative(projectRoot, sourcePath)
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new store.IssueError('The local Markdown file must reside inside the project directory', 400)
        }
        let handle
        try {
          const realParent = await fs.realpath(path.dirname(sourcePath))
          const parentRel = path.relative(projectRoot, realParent)
          if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
            throw new store.IssueError('The local Markdown file must reside inside the project directory', 400)
          }
          handle = await fs.open(sourcePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
          const stat = await handle.stat()
          if (!stat.isFile()) throw new store.IssueError('The path must reference a regular Markdown file')
          if (stat.size > 1024 * 1024) throw new store.IssueError('Report exceeds 1 MiB')
          report = await handle.readFile('utf8')
        } catch (error) {
          if (error instanceof store.IssueError) throw error
          throw new store.IssueError(`Cannot read Markdown file: ${error.code ?? error.message}`)
        } finally { await handle?.close() }
      } else if (/[\r\n]/.test(value)) report = input
      else name = value
      if (report !== null) {
        if (!report.trim()) throw new store.IssueError('The report is empty')
        const lines = report.split(/\r?\n/)
        name = (lines.find((line) => /^#{1,6}\s+\S/.test(line)) ?? lines.find((line) => line.trim())).replace(/^#{1,6}\s+/, '').trim()
      }
    }
    if (report !== null && Buffer.byteLength(report) > 1024 * 1024) throw new store.IssueError('Report exceeds 1 MiB')
    const { name: finalName, slug } = store.requireName(name, 'an issue', Infinity)

    const openedAt = new Date()
    const base = `${store.today(openedAt)}-${slug}`
    const projectDir = path.join(store.ISSUES_DIR, project)
    const fingerprint = reportOrigin ? (reportOrigin.fingerprint ?? reportFingerprint(report)) : null

    await fs.mkdir(projectDir, { recursive: true })

    const open = (repeat) => openIssueFolder({ project, base, slug, fingerprint, seams, describe: (sameTitleAs) => ({
      name: finalName,
      ...(sourcePath ? { sourcePath } : {}),
      ...(fromInquiry ? { fromInquiry: { inquiryId: fromInquiry.inquiryId, runId: fromInquiry.runId, key: fromInquiry.key } } : {}),
      slug,
      project,
      status: 'open',
      openedOn: store.today(openedAt),
      openedAt: openedAt.toISOString(),
      openedBy: opener,
      // From POST /api/report (report.mjs): {kind, category, reporter, trust}; bounds the supervisor (reporters.mjs).
      ...(reportOrigin ? { report: { ...reportOrigin, ...(fingerprint ? { fingerprint } : {}) } } : {}),
      ...(repeat?.repeats ? { repeats: repeat.repeats } : {}),
      ...(repeat?.repeatLookup ? { repeatLookup: repeat.repeatLookup } : {}),
      ...(sameTitleAs ? { sameTitleAs } : {})
    }), report })

    if (!fingerprint) return open(null)
    // A resubmission is answered here, ahead of any other report's lookup.
    await freeIssueId(project, base, slug, fingerprint, seams.lookup)
    return inReportTurn(project, async () => {
      // A fault an open issue already reports is recorded on it, not opened again (report-occurrences.mjs).
      if ((reportOrigin.kind ?? 'fault') === 'fault') {
        const proved = new Set()
        for (let match; (match = await findOpenMatch({ issuesDir: store.ISSUES_DIR, project, fingerprint, exclude: proved }));) {
          const entry = { at: openedAt.toISOString(), name: finalName, reporter: reportOrigin.reporter ?? null, trust: reportOrigin.trust ?? null, category: reportOrigin.category ?? null, host: opener?.host ?? null }
          const outcome = match.state === 'open' ? await recordOccurrence({ issuesDir: store.ISSUES_DIR, project, id: match.id, entry, text: report ?? '', seams }) : { state: 'unknown' }
          if (outcome.state === 'recorded') throw Object.assign(new store.IssueError(`"${slug}" is already open as ${match.id}; this occurrence was recorded on it`, 409), { existingId: match.id, occurrence: true })
          if (outcome.state !== 'closed') throw Object.assign(new store.IssueError(`${match.id} may be open but could not be read or was busy; this occurrence was not recorded, send it again later`, 503), { existingId: match.id, retryable: true })
          proved.add(match.id)
        }
      }
      return open(await findRepeat({ issuesDir: store.ISSUES_DIR, project, fingerprint, seams: seams.lookup, movesWaitMs: seams.movesWaitMs }))
    })
  }

  /*
   * The folder of a new issue. mkdir fails on anything there, which is how uniqueness among folders is enforced.
   * The chosen id's bundle lock is held from the archive check to the record: pack, restore and delete of an
   * id hold it for their whole operation, so no bundle appears or goes meanwhile, and an id a bundle holds is
   * never made a folder at all (no empty directory a writer could find). Busy means another operation is at
   * work on that id: the next suffix is taken, as for a folder already there.
   */
  async function openIssueFolder ({ project, base, slug, fingerprint, seams, describe, report }) {
    // Ids whose bundle lock was busy: never chosen again by this creation, so it moves on to a free suffix.
    const busy = new Set()
    for (let attempt = 0; attempt < MAX_ID_SUFFIX; attempt++) {
      const { id, sameTitleAs } = await freeIssueId(project, base, slug, fingerprint, seams.lookup, busy)
      await seams.afterIdChosen?.(id)
      let lock
      try {
        lock = await acquireIssueLock(bundleFiles(store.ISSUES_DIR, project, id).lock, { purpose: 'issue-create', waitMs: seams.createLockWaitMs ?? 10000, mkdir: true })
      } catch (error) {
        if (error.code === 'ISSUE_BUSY') { busy.add(id); continue }
        throw error
      }
      try {
        await seams.afterCreateLock?.(id)
        if ((await archivedIdHolders(store.ISSUES_DIR, project, id)).length) continue
        const dir = path.join(store.ISSUES_DIR, project, id)
        try { await fs.mkdir(dir) } catch (error) {
          if (error.code === 'EEXIST') continue
          throw error
        }
        await seams.afterMkdir?.(id)
        try {
          if (report !== null) {
            await fs.mkdir(path.join(dir, '000-report'))
            await fs.writeFile(path.join(dir, '000-report', 'response.md'), report, 'utf8')
          }
          await fs.writeFile(path.join(dir, store.META_FILE), JSON.stringify(describe(sameTitleAs), null, 2) + '\n', 'utf8')
        } catch (error) {
          await fs.rm(dir, { recursive: true, force: true })
          throw error
        }
      } finally {
        await lock.release()
      }
      return store.readIssue(project, id)
    }
    if (busy.size) throw idsBusy(slug)
    throw new store.IssueError(`"${slug}" could not be given a free id; this one was not opened`, 409)
  }

  /**
   * An inquiry (Phase 4): a technical question the supervisor asks without
   * opening a full issue ticket. Stored as an issue with `kind: "inquiry"` whose
   * report is the question, answered by an analysis run that publishes nothing.
   */
  async function createInquiry (project, { question, relatedIssue = null, createdBy = 'supervisor', openedBy = null } = {}) {
    if (typeof question !== 'string' || !question.trim()) throw new store.IssueError('an inquiry needs a question')
    if (!['supervisor', 'operator'].includes(createdBy)) throw new store.IssueError('createdBy must be supervisor or operator')
    if (relatedIssue !== null) {
      if (typeof relatedIssue !== 'string' || !store.ISSUE_PATTERN.test(relatedIssue)) throw new store.IssueError('relatedIssue must be an issue id of this project')
      const related = await fs.stat(path.join(store.ISSUES_DIR, project, relatedIssue)).then((st) => st.isDirectory(), () => false)
      if (!related && !await packedSummary(store.ISSUES_DIR, project, relatedIssue)) throw new store.IssueError(`related issue ${relatedIssue} does not exist in ${project}`, 404)
    }
    const title = question.trim().split(/\r?\n/)[0].replace(/^#{1,6}\s+/, '').slice(0, 80)
    const report = `# Inquiry: ${title}\n\n${question.trim()}\n${relatedIssue ? `\nRelated issue: ${relatedIssue} (read it; do not change it).\n` : ''}\nThis is an inquiry: answer the question with evidence. Findings are proposals for the supervisor; nothing is published as an issue.\n`
    const created = await createIssue(project, { input: report, openedBy: openedBy ?? { user: createdBy } })
    const file = path.join(created.path, store.META_FILE)
    const meta = JSON.parse(await fs.readFile(file, 'utf8'))
    meta.kind = 'inquiry'
    meta.inquiry = { question: question.trim(), relatedIssue, createdBy, createdAt: new Date().toISOString(), closure: null, history: [] }
    await writeJson(file, meta)
    return store.readIssue(project, created.id)
  }

  /** Record or remove an inquiry's closure. Callers hold the project's admission lock. */
  async function setInquiryClosure (project, id, closure, { reopenedBy = null, reason = null } = {}) {
    const dir = await store.issueDir(project, id)
    await updateIssueMeta(dir, (meta) => {
      if (meta.kind !== 'inquiry') throw new store.IssueError(`${id} is not an inquiry`, 409)
      meta.inquiry ??= {}
      // A reopen keeps the closure it removes, with who reopened it and why.
      if (meta.inquiry.closure && closure === null) meta.inquiry.history = [...(meta.inquiry.history ?? []), { ...meta.inquiry.closure, reopened: { by: reopenedBy, reason, at: new Date().toISOString() } }]
      meta.inquiry.closure = closure
    })
    return store.readIssue(project, id)
  }

  return { createIssue, createInquiry, setInquiryClosure }
}
