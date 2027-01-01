// Issue storage part: reading one issue: its record, its run summaries (cached by signature), and how a packed issue or a folder beside
// a bundle is described.
import { readRegularFile } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { blockingTests } from '../runtime/recurring-tests.mjs'
import { runResult } from '../runtime/run-result.mjs'
import { explainRun, limitRaises } from '../runtime/run-explanation.mjs'
import { journalOverlay, pauseIdOf, readJournalFinding, readOutputs } from '../runtime/store.mjs'
import { reconcilePending, recoveryOccurrence } from '../runtime/run-control.mjs'
import { readAcceptedRisks } from '../runtime/residual-risks.mjs'
import { archiveState, issueStatus } from '../issue-archive.mjs'
import { bundleFiles, packedSummary } from '../issue-bundle.mjs'
import { completePendingLookup, repeatOutcome } from '../report-identity.mjs'
import { occurrenceTexts, readOccurrences } from '../report-occurrences.mjs'
import { derivedOpenedBy } from '../opened-by.mjs'

export function readPart (store) {
  // --- issues ----------------------------------------------------------------

  async function readIssue (project, dirName) {
    const match = store.ISSUE_PATTERN.exec(dirName)
    if (!match) return null

    const [, openedOn, slug] = match
    const dir = path.join(store.ISSUES_DIR, project, dirName)
    const archive = await archiveState(dir)

    let meta = {}
    try {
      meta = JSON.parse(await readRegularFile(path.join(dir, store.META_FILE), 'utf8'))
    } catch {
      meta = {}
    }

    let stepCount = 0
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true })
      stepCount = entries.filter((entry) => entry.isDirectory() && store.STEP_PATTERN.test(entry.name)).length
    } catch { /* unreadable */ }

    const unreadable = []
    const runs = await runSummaries(dir, unreadable)
    const recentCheckBlocks = runs.slice(0, 6).filter(r => r.blockingTests?.length)
      .map(r => ({ runId: r.runId, at: r.endedAt ?? r.startedAt, blocking: r.blockingTests }))

    return {
      id: dirName,
      project,
      slug,
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name : slug,
      archived: Boolean(archive),
      archivedAt: archive?.archivedAt ?? null,
      kind: ['bug','feature','inquiry'].includes(meta.kind) ? meta.kind : null,
      // A supervisor inquiry (Phase 4): a question answered by an analysis run
      // that publishes nothing. Kept out of UI lists, never out of admission.
      ...(meta.kind === 'inquiry' ? { inquiry: meta.inquiry ?? {} } : {}),
      ...(meta.fromInquiry ? { fromInquiry: meta.fromInquiry } : {}),
      origin: meta.origin ?? null,
      // Who opened it (user@host) and the issue it came from (opened-by.mjs).
      openedBy: meta.openedBy ?? derivedOpenedBy(meta, project),
      // The models that found it, for a finding of an analysis run (runtime/tactical-issues.mjs).
      foundBy: Array.isArray(meta.foundBy) ? meta.foundBy : null,
      report: meta.report ?? null,
      // The earlier issue a report repeats (a fingerprint match), or why that is not known yet, and an
      // archived issue that only shares its title (report-identity.mjs).
      ...await repeatOutcome(store.ISSUES_DIR, project, dirName, meta),
      sameTitleAs: meta.sameTitleAs ?? null,
      // Later occurrences of the fault this report opened, recorded here instead of new issues (report-occurrences.mjs);
      // getIssue adds each kept entry's text.
      occurrences: await readOccurrences(dir),
      // Distinct from any run's status: an issue stays open while a run is paused,
      // blocked, failed or cancelled.
      status: issueStatus(meta),
      openedOn,
      openedAt: meta.openedAt ?? null,
      path: dir,
      // Where the issue is on disk now, for people to copy: its folder, or its
      // bundle once packed (`path` of a packed issue names the folder it had).
      location: dir,
      hasMetadata: Object.keys(meta).length > 0,
      // An explicit decision about the ISSUE, distinct from any run's outcome:
      // a run can complete its negotiated work and still leave the reported
      // problem in place. Set with evidence, by an operator or the supervisor.
      disposition: meta.disposition ?? null,
      // Stated before any disposition is attempted: what `resolved` would refuse on
      // (the run it would rest on, its risks, the choices), or null. The acceptances
      // on record, each with its reason and who gave it.
      unacceptedRisks: meta.kind === 'inquiry' ? null : runs.find((r) => r.closed)?.explanation?.unacceptedRisks ?? null,
      acceptedRisks: Array.isArray(meta.acceptedRisks) ? meta.acceptedRisks : [],
      // Execution ORDER, decided by a person or the supervisor — not severity, not
      // urgency inferred from the text. Absent means nobody has decided yet, and
      // that is reported as unset rather than defaulted, so a backlog that predates
      // the field does not silently acquire management decisions no one made.
      priority: store.currentPriority(meta.priorityHistory) ?? meta.priority ?? null,
      // Append-only: every decision, in the order they were taken.
      priorityHistory: Array.isArray(meta.priorityHistory) ? meta.priorityHistory : (meta.priority ? [meta.priority] : []),
      // Issues that must be settled first (issue-dependencies.mjs), or null.
      dependsOn: meta.dependsOn ?? null,
      // The latest triage's two-seat sizing, keyed by the run that produced it
      // (runtime/triage-sizing.mjs), or null when the issue was never sized.
      sizing: meta.sizing ?? null,
      archiveOverride: archive?.override ?? null,
      ...(archive ? { archivedNotes: await store.readArchivedNotes(project, dirName) } : {}),
      stepCount,
      runCount: runs.length,
      // The newest run, reduced to what a list can tag an issue with. Read from
      // persisted state, so a run driven by another process is described too.
      latestRun: runs[0] ?? null,
      ...(recentCheckBlocks.length ? { recentCheckBlocks } : {}),
      // Records that exist and cannot be read, started after latestRun: the newest
      // run may be one of these, so latestRun alone cannot say the issue's run settled.
      // A run id starts with its time, so string order is start order.
      unreadableNewerRuns: unreadable.filter((id) => !runs[0] || id > runs[0].runId),
      // Every record that exists and could not be read or summarised, older ones included (time to response).
      unreadableRuns: unreadable
    }
  }

  const LIVE_RUN = ['pending', 'preflighting', 'running', 'stopping', 'paused']

  /*
   * Run summaries by run.json path, reused while the file's mtime and size are
   * unchanged. Every list and overview request used to parse every run.json of
   * every issue (up to megabytes each); a summary depends only on run.json and on
   * the last step's output, which is written once before the step is recorded, so
   * an unchanged run.json means an unchanged summary, unless the acceptances of its
   * risks changed: those are in issue.json and are part of the key.
   */
  const summaryCache = new Map()

  const SUMMARY_CACHE_LIMIT = 5000

  /**
   * Every run under an issue, newest first, as list-sized summaries.
   * A half-written run directory is not a run and is skipped.
   */
  async function runSummaries (dir, unreadable = []) {
    let names = []
    try {
      names = (await fs.readdir(path.join(dir, 'runs'), { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith('worktree-') && !e.name.startsWith('workspace-'))
        .map((e) => e.name)
    } catch (error) {
      // No runs/ yet is no run. A runs/ that exists and cannot be listed may hold the newest run: it is named
      // ('runs/') beside unreadable records, so nothing reads this issue as settled (attention, ready queue).
      if (error.code !== 'ENOENT') unreadable.push('runs/')
      return []
    }
    const out = []
    const acceptedRisks = await readAcceptedRisks(dir)
    for (const runId of names) {
      const file = path.join(dir, 'runs', runId, 'run.json')
      let stat
      try { stat = await fs.stat(file) } catch (error) {
        // No record at all is a half-written directory, not a run.
        if (error.code !== 'ENOENT') unreadable.push(runId)
        continue
      }
      const accepted = JSON.stringify(acceptedRisks.filter((a) => a.runId === runId))
      // The journal's finding and legacy retirement are read too (never events.jsonl), so they sign the entry.
      const journalSig = await store.signatureOf(store.journalFiles(dir, runId)).catch(() => null)
      const cached = summaryCache.get(file)
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.accepted === accepted && journalSig && cached.journalSig === journalSig) { out.push(cached.summary); continue }
      let run
      // Non-blocking, regular files only (the start preview reads the issue through here): a FIFO is unreadable.
      try { run = JSON.parse(await readRegularFile(file, 'utf8')) } catch (error) {
        if (error.code !== 'ENOENT') unreadable.push(runId)
        continue
      }
      // A record that parses but cannot be summarised (a field of the wrong shape) is unreadable like one that
      // does not parse: named on the issue, never a failure of the whole project's listing.
      try {
        journalOverlay(run, await readJournalFinding(dir, runId))
        // The disposition the run detail shows, derived the same way: a triage that
        // judged the playbook unfit is "rejected", not merely unresolved.
        const last = run.steps?.at?.(-1)
        const outputs = {}
        if (last) {
          try { outputs[last.number] = JSON.parse(await readRegularFile(path.join(dir, 'runs', runId, 'outputs', `${last.number}.json`), 'utf8')) } catch { /* no output */ }
        }
        const disposition = runResult(run, outputs)
        const blocking = blockingTests(run).slice(0, 12)
        const summary = {
          ...(blocking.length ? { blockingTests: blocking } : {}),
          runId: run.runId ?? runId,
          status: run.status ?? null,
          outcome: run.outcome ?? null,
          result: disposition.result ?? null,
          resultReason: disposition.resultReason ?? null,
          resultLabel: disposition.resultLabel ?? null,
          blockedReason: run.blockedReason ?? null,
          playbook: run.playbook?.id ?? null,
          writesCode: run.playbook?.writesCode ?? (run.revisions?.length || run.moduleLocks ? true : null),
          intent: run.playbook?.intent ?? null,
          live: LIVE_RUN.includes(run.status),
          reconcilePending: reconcilePending(run),
          recoveryRequired: run.blockedReason === 'recovery-required' || run.recovery?.required === true,
          workspaceRetained: run.workspace?.state === 'retained',
          delivered: Boolean(run.delivery?.completedAt),
          startedAt: run.startedAt ?? null,
          endedAt: run.endedAt ?? null,
          // When the run last changed state: how long something has been waiting.
          updatedAt: new Date(stat.mtimeMs).toISOString(),
          pauseQuestion: run.status === 'paused' ? (run.pause?.question ?? null) : null,
          // When each waiting state began, read from the run's own records (notifications and time-to-response).
          pauseId: run.status === 'paused' ? pauseIdOf(runId, run.pause) : null,
          pauseAt: run.status === 'paused' ? (run.pause?.at ?? null) : null,
          pauseKind: run.status === 'paused' ? (run.pause?.kind ?? null) : null,
          ownerInputAt: run.ownerInput && !run.ownerInput.answer ? (run.ownerInput.at ?? null) : null,
          recoveryDetectedAt: (run.blockedReason === 'recovery-required' || run.recovery?.required === true) ? recoveryOccurrence(run) : null,
          // Triage asked the owner before starting work (runtime/engine.mjs ask-owner).
          ownerInput: run.ownerInput ? { verdict: run.ownerInput.verdict, questions: (run.ownerInput.questions ?? []).map((q) => q.question), parts: run.ownerInput.split?.length ?? 0, answered: Boolean(run.ownerInput.answer) } : null,
          recoveryReason: run.recovery?.required ? (run.recovery.reason ?? null) : null,
          // Only the last output is read here, which is where a closing
          // confirmation sits; the run page reads them all, and so does a run whose
          // limits were raised, since its split suggestion reads every review.
          explanation: explainRun(run, { outputs: limitRaises(run).length ? await readOutputs(dir, runId).catch(() => outputs) : outputs, acceptedRisks }),
          closed: Boolean(run.closure)
        }
        if (summaryCache.size >= SUMMARY_CACHE_LIMIT) summaryCache.delete(summaryCache.keys().next().value)
        summaryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, accepted, journalSig, summary })
        out.push(summary)
      } catch {
        unreadable.push(runId)
      }
    }
    return out.sort((a, b) => ((a.startedAt ?? '') < (b.startedAt ?? '') ? 1 : -1))
  }

  /**
   * One issue with its steps, or a 404. `settle: false` reads without rerunning a pending repeat lookup, so the
   * call writes nothing: the start preview and its readings use it; the issue page keeps settling on read.
   */
  async function getIssue (project, id, { settle = true } = {}) {
    const settleRepeatLookup = settle ? settleRepeatLookupOf : (_project, issue) => issue
    try { await store.issueDir(project, id) } catch (error) {
      // Archived issues are packed out of the project folder; they are read from
      // their summary (issue-bundle.mjs) until restored.
      if (!error.packed) throw error
      return settleRepeatLookup(project, { ...await describePacked(await packedSummary(store.ISSUES_DIR, project, id)), archivedNotes: await store.readArchivedNotes(project, id) })
    }
    const issue = await readIssue(project, id)
    if (!issue) throw new store.IssueError('no such issue', 404)
    const twin = await packedSummary(store.ISSUES_DIR, project, id)
    return settleRepeatLookup(project, { ...issue, occurrences: await occurrenceTexts(issue.path, issue.occurrences), steps: await store.listSteps(project, id), ...(twin ? { archivedTwin: describeTwin(twin, project, id) } : {}) })
  }

  /** A pending repeat lookup is rerun on read, in whatever state the issue is; its outcome is read back. */
  async function settleRepeatLookupOf (project, issue) {
    if (!issue.repeatLookup) return issue
    await completePendingLookup({ issuesDir: store.ISSUES_DIR, project, id: issue.id, record: issue })
    return { ...issue, ...await repeatOutcome(store.ISSUES_DIR, project, issue.id, issue) }
  }

  /*
   * An older issue archived under the id this folder has (an id once named two): the page keeps it readable,
   * since restoring it is refused while the folder stands and its list row opens the folder.
   */
  function describeTwin (summary, project, id) {
    return {
      id,
      name: summary.issue?.name ?? id,
      disposition: summary.issue?.disposition ?? null,
      packedAt: summary.packedAt ?? null,
      location: bundleFiles(store.ISSUES_DIR, project, id).bundle,
      results: summary.results ?? []
    }
  }

  /** A packed issue, described the way the lists and pages describe any issue. */
  async function describePacked (summary) {
    return {
      ...summary.issue,
      ...await repeatOutcome(store.ISSUES_DIR, summary.issue.project, summary.issue.id, summary.issue),
      archived: true,
      packed: true,
      location: bundleFiles(store.ISSUES_DIR, summary.issue.project, summary.issue.id).bundle,
      steps: [],
      archive: { packedAt: summary.packedAt ?? null, bundle: summary.bundle ?? null, runs: summary.runs ?? [], results: summary.results ?? [], operations: summary.operations ?? [] }
    }
  }

  return { readIssue, SUMMARY_CACHE_LIMIT, runSummaries, getIssue }
}
