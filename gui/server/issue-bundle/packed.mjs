// Issue bundle: reading packed issues: summaries, journals, run records, and deleting a bundle.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { removeAllSettled } from '../issue-locks.mjs'
import { readJournalFinding } from '../runtime/store.mjs'
import { run, BIG, archiveRoot, bundleFiles, readJson } from './files.mjs'

/** The summary of one packed issue, or null. */
export async function packedSummary (issuesDir, project, id) {
  return readJson(bundleFiles(issuesDir, project, id).summary).catch(() => null)
}

/** Every packed issue of a project, as summaries. */
export async function packedSummaries (issuesDir, project) {
  const dir = path.join(archiveRoot(issuesDir), project)
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => /^\d{4}-\d{2}-\d{2}-.+\.json$/.test(n) && !n.endsWith('.runs.json') && !n.endsWith('.notes.json') && !n.endsWith('.coverage-receipts.json') && !n.endsWith('.repeat-lookup.json'))
  const out = []
  for (const n of names) {
    const s = await readJson(path.join(dir, n)).catch(() => null)
    if (s?.issue) out.push(s)
  }
  return out
}

export const journalWorthKeeping = (journal) => (journal && (journal.finding || journal.retired || journal.recoveryRequired) ? journal : null)

const packedJournalCache = new Map()

/**
 * The journal findings and retirements of runs packed before runRecords kept `journalTiming`, read from the
 * sidecars inside the bundle (journal-recovery.json, legacy-journal-disposition.json) by the same reader an unpacked
 * issue uses. Only those two files per run are extracted, into a temporary directory; cached per bundle file.
 */
export async function packedJournals (issuesDir, project, id, runIds) {
  const { bundle } = bundleFiles(issuesDir, project, id)
  const stat = await fs.stat(bundle).catch(() => null)
  if (!stat || !runIds.length) return new Map()
  const cacheKey = `${bundle}\0${runIds.join(',')}`
  const cached = packedJournalCache.get(cacheKey)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.journals
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-packed-journal-'))
  const journals = new Map()
  try {
    // Issue and run ids are plain names, so a listing names them as packIssue wrote them.
    const listed = (await run('tar', ['-tzf', bundle], BIG)).stdout.split('\n')
    const names = new Set(listed)
    const present = []
    for (const runId of runIds) {
      const prefix = `${id}/runs/${runId}/`
      // A retirement is checked against the hashes of its run's whole evidence (legacy-journal.mjs), which a
      // retired pre-execution run keeps small by definition: that run directory is extracted whole.
      // Named once, as its directory: tar extracts what is under it (a member named again would be "not found").
      if (names.has(`${prefix}legacy-journal-disposition.json`)) present.push(names.has(prefix) ? prefix : `${prefix}legacy-journal-disposition.json`)
      else if (names.has(`${prefix}journal-recovery.json`)) present.push(`${prefix}journal-recovery.json`)
    }
    if (present.length) await run('tar', ['-C', work, '-xzf', bundle, ...present], BIG)
    for (const runId of runIds) {
      const journal = journalWorthKeeping(await readJournalFinding(path.join(work, id), runId).catch(() => null))
      if (journal) journals.set(runId, journal)
    }
  } finally { await fs.rm(work, { recursive: true, force: true }) }
  packedJournalCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, journals })
  return journals
}

/** The run records of a packed issue, for history statistics. */
export async function packedRuns (issuesDir, project, id) {
  return readJson(bundleFiles(issuesDir, project, id).runs).catch(() => [])
}

/**
 * Remove a packed issue for good. The caller holds the admission and bundle locks
 * (issues.js deleteIssue); every removal settles before this answers.
 */
export async function deletePacked (issuesDir, project, id, { removeFile = null } = {}) {
  const files = bundleFiles(issuesDir, project, id)
  await removeAllSettled([files.bundle, files.summary, files.runs, files.notes, files.receipts, files.repeatLookup], removeFile)
}
