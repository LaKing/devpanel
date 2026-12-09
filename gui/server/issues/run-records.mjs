// Issue storage part: run records of an issue as readers outside a run need them: open and packed issues, journal findings, and the
// coverage receipts written beside a packed issue.
import { writeJson } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { journalOverlay, pauseIdOf, readJournalFinding } from '../runtime/store.mjs'
import { withIssueLock } from '../issue-locks.mjs'
import { archivedIdHolders, bundleFiles, packedJournals, packedRuns, packedSummary } from '../issue-bundle.mjs'

export function runRecordsPart (store) {
  /**
   * One run's record, wherever the issue is: `runs/<runId>/run.json` while the
   * issue is unpacked, the bundle's run records once it is packed. Null when
   * there is none.
   */
  async function readRunRecord (project, issueId, runId) {
    if (!store.ISSUE_PATTERN.test(issueId) || !/^[A-Za-z0-9._-]+$/.test(runId ?? '')) return null
    const dir = path.join(store.ISSUES_DIR, project, issueId)
    const unpacked = await fs.readFile(path.join(dir, 'runs', runId, 'run.json'), 'utf8').then(JSON.parse, () => null)
    if (unpacked) return unpacked
    return (await packedRuns(store.ISSUES_DIR, project, issueId)).find((r) => r?.runId === runId) ?? null
  }

  /**
   * One run as the alert page and time to response read it: an unpacked run with its journal finding overlaid
   * (as the run detail and summary read it) and its pause id derived as everywhere; a packed one from its bundle.
   */
  async function readRunForWaits (project, issueId, runId) {
    if (!store.ISSUE_PATTERN.test(issueId) || !/^[A-Za-z0-9._-]+$/.test(runId ?? '')) return null
    const dir = path.join(store.ISSUES_DIR, project, issueId)
    const unpacked = await fs.readFile(path.join(dir, 'runs', runId, 'run.json'), 'utf8').then(JSON.parse, () => null)
    if (unpacked) return { run: await withJournal(dir, runId, unpacked), packed: false }
    const packed = (await packedRecordsWithJournal(project, issueId)).find((r) => r.runId === runId) ?? null
    return packed ? { run: packed, packed: true } : null
  }

  // A packed run reads its journal from what packing kept (issue-bundle.mjs runRecords `journalTiming`), or, packed
  // before that was kept, from the journal files inside the bundle (packedJournals).
  async function packedRecordsWithJournal (project, issueId, unreadable = null) {
    const records = (await packedRuns(store.ISSUES_DIR, project, issueId)).filter(Boolean)
    const older = records.filter((r) => !Object.hasOwn(r, 'journalTiming')).map((r) => r.runId)
    const fromBundle = older.length ? await packedJournals(store.ISSUES_DIR, project, issueId, older).catch(() => new Map()) : new Map()
    const out = []
    for (const run of records) {
      // Per record, as for an unpacked issue: a field of the wrong shape names that run (when asked), never the issue.
      try {
        if (run.pause && !run.pause.id) run.pause.id = pauseIdOf(run.runId, run.pause)
        const journal = run.journalTiming ?? fromBundle.get(run.runId) ?? null
        out.push(journal ? journalOverlay(run, journal) : run)
      } catch (error) {
        if (!unreadable) throw error
        unreadable.push({ runId: run?.runId ?? null, reason: `run record cannot be read (${error.message})` })
      }
    }
    return out
  }

  async function withJournal (dir, runId, run) {
    if (run.pause && !run.pause.id) run.pause.id = pauseIdOf(runId, run.pause)
    return journalOverlay(run, await readJournalFinding(dir, runId))
  }

  /**
   * Every run record of an issue, wherever it is: its runs/ while unpacked, the bundle's once packed. With an
   * `unreadable` array, a record that exists and cannot be read or parsed is named there ({runId, reason}) and the
   * readable ones are still returned; without one, a record that does not parse rejects the whole reading as before.
   */
  async function readRunRecords (project, issueId, { journal = false, unreadable = null } = {}) {
    if (!store.ISSUE_PATTERN.test(issueId)) return []
    const runsDir = path.join(store.ISSUES_DIR, project, issueId, 'runs')
    const entries = await fs.readdir(runsDir, { withFileTypes: true }).catch(() => null)
    if (!entries) {
      // A folder with no runs has none, whatever a bundle of its id holds.
      if (await fs.stat(path.join(store.ISSUES_DIR, project, issueId)).then(() => true, () => false)) return []
      return journal ? packedRecordsWithJournal(project, issueId, unreadable) : (await packedRuns(store.ISSUES_DIR, project, issueId)).filter(Boolean)
    }
    const read = async (name) => {
      let text
      try { text = await fs.readFile(path.join(runsDir, name, 'run.json'), 'utf8') } catch (error) {
        if (unreadable && error.code !== 'ENOENT') unreadable.push({ runId: name, reason: error.code ?? error.message })
        return null
      }
      let run
      try { run = JSON.parse(text) } catch (error) {
        if (!unreadable) throw error
        unreadable.push({ runId: name, reason: `run.json does not parse (${error.message})` })
        return null
      }
      if (!run || !journal) return run
      // Enriching it (pause id, journal finding) is a per-record step too: a field of the wrong shape names this run.
      try { return await withJournal(path.dirname(runsDir), name, run) } catch (error) {
        if (!unreadable) throw error
        unreadable.push({ runId: name, reason: `run record cannot be read (${error.message})` })
        return null
      }
    }
    const records = await Promise.all(entries.filter((e) => e.isDirectory() && !/^(worktree|workspace)-/.test(e.name)).map((e) => read(e.name)))
    return records.filter(Boolean)
  }

  /** A packed issue's shared staging deployments, as its summary kept them. */
  const packedOperations = async (project, id) => (await packedSummary(store.ISSUES_DIR, project, id))?.operations ?? []

  const packedReceiptsFile = (project, id) => bundleFiles(store.ISSUES_DIR, project, id).receipts

  /*
   * A staging coverage receipt (staging-coverage.mjs), written where the run or operation it
   * describes (`source`: {kind: 'run', runId} | {kind: 'operation', operationId}) is recorded:
   * in the folder, checked and written under its step lock (which deleteRun, pack and delete
   * hold while they remove it) and never creating a directory; else beside a bundle whose
   * summary lists it, under the id's bundle lock; else nowhere ('gone'). Never re-resolved by
   * id alone, so a live folder of the same id never receives a packed issue's receipt.
   */
  async function writeCoverageReceipt (project, id, { source, rel, ref, receipt }, seams = {}) {
    store.requireOwnId(project, id)
    const folder = receiptFolder(project, id)
    const files = bundleFiles(store.ISSUES_DIR, project, id)
    for (let attempt = 0; attempt < 3; attempt++) {
      const inFolder = await store.folderExists(folder)
      await seams.afterFolderRead?.(inFolder)
      if (inFolder) {
        let written
        try {
          written = await withIssueLock(path.join(folder, '.step-alloc.lock'), { purpose: 'coverage-receipt', waitMs: 10000 }, async () => {
            if (!await recordedInFolder(folder, source)) return false
            await writeJson(path.join(folder, rel), receipt, { parents: false })
            return true
          })
        } catch (error) {
          if (error.code === 'ISSUE_MOVED') continue
          if (error.code === 'ENOENT') return 'gone'
          throw error
        }
        if (written) return 'folder'
      }
      if (!(await archivedIdHolders(store.ISSUES_DIR, project, id)).length) {
        // A restore between the two readings published the folder and then removed the bundle: written there next.
        if (await store.folderExists(folder)) continue
        return 'gone'
      }
      const written = await withIssueLock(files.lock, { purpose: 'coverage-receipt', waitMs: 10000, mkdir: true }, async () => {
        const summary = await packedSummary(store.ISSUES_DIR, project, id)
        // Restored while this waited for the bundle lock: the record is back in the folder, written there next.
        if (!summary) return await store.folderExists(folder) ? 'restored' : false
        if (!await recordedInPacked(project, id, summary, source)) return false
        const kept = await fs.readFile(files.receipts, 'utf8').then(JSON.parse, () => ({}))
        await writeJson(files.receipts, { ...kept, [ref]: receipt })
        return true
      })
      if (written === 'restored') continue
      return written ? 'packed' : 'gone'
    }
    return 'gone'
  }

  /**
   * A packed receipt read from inside the bundle and kept beside it, only while the bundle is
   * still there (under its lock): a restore or delete since then gets nothing written, and the
   * receipt is read from the restored folder instead (null when there is none).
   */
  async function fillPackedReceipt (project, id, { rel, ref, read }) {
    store.requireOwnId(project, id)
    const files = bundleFiles(store.ISSUES_DIR, project, id)
    return withIssueLock(files.lock, { purpose: 'coverage-receipt', waitMs: 10000, mkdir: true }, async () => {
      if (!await fs.stat(files.bundle).then(() => true, () => false)) {
        return fs.readFile(path.join(receiptFolder(project, id), rel), 'utf8').then(JSON.parse, () => null)
      }
      const kept = await fs.readFile(files.receipts, 'utf8').then(JSON.parse, () => ({}))
      if (ref in kept) return kept[ref]
      const value = await read()
      await writeJson(files.receipts, { ...kept, [ref]: value })
      return value
    })
  }

  // Where a receipt's run or operation is recorded: a full verification's run home lives in its dot-prefixed
  // directory (as issueDir resolves it), an issue under its id.
  const receiptFolder = (project, id) => store.isRunHomeId(id) ? store.homePath(project, id) : path.join(store.ISSUES_DIR, project, id)

  async function recordedInFolder (folder, source) {
    if (source?.kind === 'run') return fs.stat(path.join(folder, 'runs', source.runId, 'run.json')).then(() => true, () => false)
    if (source?.kind === 'operation') {
      const dir = path.join(folder, 'operations')
      for (const name of (await fs.readdir(dir).catch(() => [])).filter((n) => /^staging-deployment(-.+)?\.json$/.test(n))) {
        if ((await fs.readFile(path.join(dir, name), 'utf8').then(JSON.parse, () => null))?.id === source.operationId) return true
      }
    }
    return false
  }

  async function recordedInPacked (project, id, summary, source) {
    if (source?.kind === 'run') {
      if ((summary.results ?? []).some((r) => r.runId === source.runId)) return true
      return (await packedRuns(store.ISSUES_DIR, project, id)).some((r) => r?.runId === source.runId)
    }
    if (source?.kind === 'operation') return (summary.operations ?? []).some((o) => o.id === source.operationId)
    return false
  }

  return { readRunRecord, readRunForWaits, readRunRecords, packedOperations, packedReceiptsFile, writeCoverageReceipt, fillPackedReceipt }
}
