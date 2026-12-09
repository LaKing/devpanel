// Issue storage part: explicit decisions on an issue: its disposition, its priority, and follow-up issues from unaccepted risks.
import { writeJson } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { acceptRisksError, readAcceptedRisks, riskId, unacceptedRisks } from '../runtime/residual-risks.mjs'
import { updateIssueMeta } from '../issue-meta.mjs'
import { withIssueLock } from '../issue-locks.mjs'

export function decisionsPart (store) {
  /** Archive/restore without moving or deleting any of the issue's files. */
  const DISPOSITIONS = ['resolved', 'partially-resolved', 'split', 'duplicate', 'declined', 'not-reproducible', 'superseded', 'not-resolved']

  // Dispositions that are a statement about OTHER issues name them: a split
  // without its parts, or a duplicate without its original, cannot be followed.
  const RELATED_REQUIRED = { split: 'the issues it was split into', duplicate: 'the issue it duplicates' }

  /*
   * Priority is execution order, and only that.
   *
   * It is deliberately not severity, not customer impact, not a deadline and not
   * blocked-ness: those are separate facts that a single scalar flattens into
   * something nobody can act on. What it answers is one question — what should be
   * worked on before what — and it carries who decided, when, and why, because an
   * ordering without a reason is an assertion nobody can review.
   */
  const PRIORITIES = ['urgent', 'high', 'normal', 'low']

  const DEFAULT_PRIORITY = 'normal'

  /**
   * Record what the issue's state IS, with evidence, separately from what any
   * run did. `runId` ties the decision to the run whose closure it rests on;
   * that run's unaccepted residual risks are copied as `openRisks`, so a
   * "resolved" that leaves risks open is visibly contradictory. `acceptRisks`
   * accepts risks in the same call: every refusal comes before the one write of
   * issue.json, which holds both the acceptances and the disposition, so a refused
   * call leaves neither.
   */
  async function setIssueDisposition (project, id, { value, evidence, runId = null, by = 'operator', override = null, related = null, acceptRisks = null, lockWaitMs = 10000 } = {}) {
    if ((await store.readIssue(project, id).catch(() => null))?.kind === 'inquiry') throw new store.IssueError('an inquiry has no disposition; close or acknowledge it', 409)
    if (!DISPOSITIONS.includes(value)) throw new store.IssueError(`disposition must be one of ${DISPOSITIONS.join(', ')}`)
    if (typeof evidence !== 'string' || !evidence.trim()) throw new store.IssueError('a disposition needs evidence: say what was checked')
    if (!['operator', 'supervisor'].includes(by)) throw new store.IssueError('by must be operator or supervisor')
    const entriesError = acceptRisksError(acceptRisks)
    if (entriesError) throw new store.IssueError(entriesError)
    const dir = await store.issueDir(project, id)
    const links = await relatedIssues(project, id, value, related)

    // The run the decision rests on: the one named, else the newest with a
    // closure record. Omitting the run is not a way around its residuals.
    const summaries = await store.runSummaries(dir)
    let runRecord = null
    if (runId) {
      if (typeof runId !== 'string' || !store.RUN_ID_PATTERN.test(runId)) throw new store.IssueError('invalid run id', 400)
      try { runRecord = JSON.parse(await fs.readFile(path.join(dir, 'runs', runId, 'run.json'), 'utf8')) } catch { throw new store.IssueError(`no run ${runId} on this issue`, 404) }
    } else {
      for (const s of summaries) {
        try { const r = JSON.parse(await fs.readFile(path.join(dir, 'runs', s.runId, 'run.json'), 'utf8')); if (r.closure) { runRecord = r; runId = s.runId; break } } catch { /* skip */ }
      }
    }
    // Everything that reads issue.json and writes it back happens under the
    // issue's lock, the accepted risks included, so no other writer's change is lost.
    await updateIssueMeta(dir, (meta) => {
      const accepted = Array.isArray(meta.acceptedRisks) ? meta.acceptedRisks : []
      const at = new Date().toISOString()
      const newlyAccepted = riskAcceptances(unacceptedRisks(runRecord, accepted), acceptRisks ?? [], { runId, by, at })
      const remaining = unacceptedRisks(runRecord, [...accepted, ...newlyAccepted])
      const openRisks = remaining.map((r) => ({ description: r.description, relatesTo: r.relatesTo ?? null }))
      let overrideRecord = null
      if (value === 'resolved' && openRisks.length) {
        // Only an operator may override, and only by saying why, on the record.
        if (by !== 'operator' || typeof override !== 'string' || !override.trim()) {
          throw new store.IssueError(`run ${runId} left ${openRisks.length} residual risk(s) unaccepted; "resolved" contradicts them — choose partially-resolved, accept each with a reason in acceptRisks [{id or text, reason}] (${[...new Set(remaining.map((r) => riskId(r.description)))].join(', ')}), or (operator only) override with a stated reason`, 409)
        }
        overrideRecord = { reason: override.trim(), openRisksAtOverride: openRisks.length }
      }
      if (newlyAccepted.length) meta.acceptedRisks = [...accepted, ...newlyAccepted]
      meta.disposition = { value, evidence: evidence.trim(), runId: runId ?? null, by, at, openRisks, override: overrideRecord, related: links }
    }, { waitMs: lockWaitMs })
    return store.getIssue(project, id)
  }

  /** The acceptance records `acceptRisks` asks for; an entry that names no unaccepted risk refuses the whole call. */
  function riskAcceptances (open, entries, { runId, by, at }) {
    const records = new Map()
    for (const entry of entries) {
      const matched = open.filter((r) => (entry.id === undefined || riskId(r.description) === entry.id.trim()) && (entry.text === undefined || r.description.trim() === entry.text.trim()))
      if (!matched.length) throw new store.IssueError(`acceptRisks: ${entry.id ?? JSON.stringify(entry.text)} names no unaccepted residual risk of ${runId ? `run ${runId}` : 'a run on this issue'}${open.length ? `; unaccepted: ${[...new Set(open.map((r) => riskId(r.description)))].join(', ')}` : ''}`, 409)
      const reason = entry.reason.trim()
      for (const risk of matched) {
        const earlier = records.get(risk.description)
        if (earlier && earlier.reason !== reason) throw new store.IssueError(`acceptRisks names ${earlier.id} twice with different reasons`)
        records.set(risk.description, { runId, id: riskId(risk.description), text: risk.description, relatesTo: risk.relatesTo ?? null, reason, by, at })
      }
    }
    return [...records.values()]
  }

  /**
   * The issues a disposition names, each proven to exist: `<id>` in the same
   * project, or `<project>/<id>` in another. Never the issue itself. A duplicate
   * names exactly one original.
   */
  async function relatedIssues (project, id, value, related) {
    if (related === null || related === undefined) related = []
    if (!Array.isArray(related) || related.some((r) => typeof r !== 'string' || !r.trim())) throw new store.IssueError('related must be a list of issue ids')
    if (RELATED_REQUIRED[value] && !related.length) throw new store.IssueError(`a ${value} disposition names ${RELATED_REQUIRED[value]} in related`)
    if (value === 'duplicate' && related.length !== 1) throw new store.IssueError('a duplicate names exactly one original issue')
    const out = []
    for (const ref of new Set(related.map((r) => r.trim()))) {
      const [p, i] = ref.includes('/') ? ref.split('/', 2) : [project, ref]
      if (p === project && i === id) throw new store.IssueError('a disposition cannot name its own issue as related')
      await store.issueDir(p, i).catch(() => { throw new store.IssueError(`related issue ${ref} does not exist`, 404) })
      out.push({ project: p, id: i })
    }
    return out
  }

  /**
   * Set an issue's place in the execution order.
   *
   * Operators and the supervisor may both decide it; a coordinator may recommend
   * one in its result and never write one, because the order of the company's work
   * is not a thing a run gets to change from inside itself.
   */
  async function setIssuePriority (project, id, { value, reason, by = 'operator', lockWaitMs = 10000 } = {}) {
    if ((await store.readIssue(project, id).catch(() => null))?.kind === 'inquiry') throw new store.IssueError('an inquiry has no priority', 409)
    if (!PRIORITIES.includes(value)) throw new store.IssueError(`priority must be one of ${PRIORITIES.join(', ')}`)
    if (typeof reason !== 'string' || !reason.trim()) throw new store.IssueError('a priority needs a reason: say why this order')
    if (!['operator', 'supervisor'].includes(by)) throw new store.IssueError('by must be operator or supervisor')
    const dir = await store.issueDir(project, id)
    await updateIssueMeta(dir, (meta) => {
      // The TRAIL is the record, and it only ever grows. Keeping one "previous"
      // value would mean every reordering quietly erased the one before it, and the
      // question a manager actually asks — how often has this moved, and who kept
      // moving it — would have no answer on disk.
      const history = Array.isArray(meta.priorityHistory) ? [...meta.priorityHistory] : []
      // A decision written before the trail existed is not lost to it.
      if (!history.length && meta.priority) history.push({ value: meta.priority.value, reason: meta.priority.reason ?? null, by: meta.priority.by ?? null, at: meta.priority.at ?? null })
      history.push({ value, reason: reason.trim(), by, at: new Date().toISOString() })
      meta.priorityHistory = history
      meta.priority = currentPriority(history)
    }, { waitMs: lockWaitMs })
    return store.getIssue(project, id)
  }

  /** The decision in force, and the one it replaced, derived from the trail. */
  function currentPriority (history) {
    if (!Array.isArray(history) || !history.length) return null
    const current = history[history.length - 1]
    const previous = history[history.length - 2] ?? null
    return {
      ...current,
      previous: previous ? { value: previous.value, at: previous.at, by: previous.by } : null,
      changes: history.length
    }
  }

  /**
   * One follow-up issue per residual risk still unaccepted, linked back to the run, deduplicated by the risk's position in the
   * closure record. The original issue keeps its own disposition: a follow-up
   * tracks work that remains, it never absorbs the defect that was reported.
   */
  async function createFollowUps (project, id, runId, { by = null } = {}) {
    if (typeof runId !== 'string' || !store.RUN_ID_PATTERN.test(runId)) throw new store.IssueError('invalid run id', 400)
    const dir = await store.issueDir(project, id)
    // run.json is read and written back under the issue's run lock (no run or
    // other writer of it in between), and the accepted risks under the issue's
    // step lock (no disposition in between): run, then step, as archiving takes them.
    // Refused as ISSUE_BUSY (409, retryable) while a run or a lifecycle operation holds either lock.
    return withIssueLock(path.join(dir, '.run.lock'), { purpose: 'follow-ups', takeOverDead: false, doing: 'creating follow-ups' }, () =>
      withIssueLock(path.join(dir, '.step-alloc.lock'), { purpose: 'follow-ups', waitMs: 10000, doing: 'creating follow-ups' }, () =>
        followUpsHeld(project, id, runId, dir, by)))
  }

  async function followUpsHeld (project, id, runId, dir, by) {
    const runFile = path.join(dir, 'runs', runId, 'run.json')
    let run
    try { run = JSON.parse(await fs.readFile(runFile, 'utf8')) } catch { throw new store.IssueError(`no run ${runId} on this issue`, 404) }
    const risks = run.closure?.residualRisks ?? []
    if (!run.closure) throw new store.IssueError('the run has no closure record yet', 409)
    const existing = run.closure.followUps ?? []
    const open = unacceptedRisks(run, await readAcceptedRisks(dir))
    const created = []
    for (let index = 0; index < risks.length; index++) {
      const risk = risks[index]
      if (!open.includes(risk)) continue
      const already = existing.find((f) => f.riskIndex === index)
      if (already) { created.push({ ...already, existing: true }); continue }
      const title = `Follow-up: ${risk.description.replace(/\s+/g, ' ').trim().slice(0, 70)}`
      const report = [
        `# ${title}`, '',
        `Residual risk left unaccepted at the closure of run \`${runId}\` on issue \`${id}\`${risk.relatesTo ? ` (relates to ${risk.relatesTo})` : ''}.`, '',
        '## Risk as recorded', '', risk.description, '',
        '## Provenance', '',
        `- Source issue: ${id}`, `- Run: ${runId}`, `- Closing revision: ${run.closure.revision ?? 'none'}`, `- Recorded at: ${run.closure.at ?? 'unknown'}`, '',
        'This follow-up tracks remaining work. The source issue keeps its own disposition; nothing here changes what was or was not fixed there.', ''
      ].join('\n')
      let issue
      try {
        issue = await store.createIssue(project, { input: report, openedBy: { ...(by ?? { user: 'unknown' }), from: { project, issueId: id, runId, via: 'follow-up' } } })
      } catch (error) {
        if (error.status === 409) { created.push({ riskIndex: index, issueId: null, skipped: 'an issue with this name was already opened today' }); continue }
        throw error
      }
      const record = { riskIndex: index, issueId: issue.id, createdAt: new Date().toISOString() }
      existing.push(record)
      created.push(record)
    }
    run.closure.followUps = existing
    await writeJson(runFile, run)
    return { runId, followUps: created }
  }

  return { DISPOSITIONS, PRIORITIES, DEFAULT_PRIORITY, setIssueDisposition, setIssuePriority, currentPriority, createFollowUps }
}
