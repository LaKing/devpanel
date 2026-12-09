// Run supervisor part: supervisor inquiries: their state, close, reopen and packing.
import fs from 'node:fs/promises'
import path from 'node:path'
import { inquiryState, inquiryPackable, inquiryClosed } from '../inquiry.mjs'
import { err } from './basics.mjs'

export function inquiriesPart (sup) {
  // ------------------------------------------------------------- inquiries

  /** What an inquiry's latest run says now, with the facts packing depends on. */
  async function inquiryFacts (project, issueId) {
    const issue = await sup.issues.getIssue(project, issueId)
    if (issue.kind !== 'inquiry') throw err(409, `${issueId} is not an inquiry`)
    if (issue.packed) {
      // The answer stays readable after packing: the latest run's record is in
      // the bundle (audit I4), and its row is the one it packed with.
      const runId = issue.latestRun?.runId ?? issue.runs?.at?.(-1)?.runId ?? null
      const run = runId ? await sup.issues.readRunRecord(project, issueId, runId) : null
      const state = inquiryState({ run, pending: false, unreadable: Boolean(runId) && !run })
      return { issue, packed: true, runId, run, state: { ...state, closable: null } }
    }
    const runId = issue.latestRun?.runId ?? null
    let run = null
    let unreadable = false
    if (runId) {
      try { run = JSON.parse(await fs.readFile(path.join(issue.path, 'runs', runId, 'run.json'), 'utf8')) } catch { unreadable = true }
    }
    const k = sup.key(project, issueId)
    const pending = sup.starting.has(k) || sup.active.has(k)
    const owner = await sup.lockOwner(issue.path, runId)
    const liveness = !owner.record || owner.liveness === 'absent' ? 'none' : owner.liveness
    const settled = !pending && liveness !== 'alive' && (!run?.workspace || run.workspace.state !== 'active')
    return { issue, packed: false, runId, run, unreadable, pending, liveness, settled, state: inquiryState({ run, pending, unreadable }) }
  }

  /** Pack an inquiry when the one predicate allows it. The caller holds the admission lock. */
  async function packInquiryLocked (project, issueId) {
    const f = await inquiryFacts(project, issueId)
    if (f.packed) return { packed: true, already: true }
    const verdict = inquiryPackable({ inquiry: f.issue, run: f.run, latestRunId: f.runId, liveness: f.liveness, settled: f.settled, pending: f.pending, unreadable: f.unreadable })
    if (!verdict.packable) return { packed: false, reason: verdict.reason, state: f.state }
    // Archiving writes the answer, the closure record and the run's result
    // text into the bundle before the folder goes (issue-bundle.mjs).
    // Inside the caller's admission lock (packInquiry, closeInquiry, the end of an inquiry's run): handed over, never taken again.
    await sup.issues.setIssueArchived(project, issueId, true, { overrideReason: `inquiry ${f.state.state}${f.issue.inquiry?.closure ? ` (${f.issue.inquiry.closure.action})` : ''}`, admissionHeld: true })
    return { packed: true, state: f.state }
  }

  async function inquiryStatus ({ project, inquiryId }) {
    const f = await inquiryFacts(project, inquiryId)
    const d = f.run?.reportDisposition ?? null
    return {
      inquiryId, project, packed: f.packed, question: f.issue.inquiry?.question ?? null, relatedIssue: f.issue.inquiry?.relatedIssue ?? null,
      latestRunId: f.runId, ...f.state, closure: f.issue.inquiry?.closure ?? null,
      answer: d ? { disposition: d.disposition, response: d.response, reasoning: d.reasoning, proposals: (d.proposals ?? []).map((p) => ({ key: p.key, kind: p.kind, title: p.title })) } : null,
      ...(f.packed ? { archive: f.issue.archive ?? null } : {})
    }
  }

  /** close (rows 6–9) or acknowledge (row 5), bound to the latest run. */
  async function closeInquiry ({ project, inquiryId, runId, action, reason = null, by = 'operator' }) {
    if (!['close', 'acknowledge'].includes(action)) throw err(400, 'action must be close or acknowledge')
    if (!['operator', 'supervisor'].includes(by)) throw err(400, 'by must be operator or supervisor')
    if (action === 'close' && (typeof reason !== 'string' || !reason.trim())) throw err(400, 'closing an inquiry needs a reason')
    return sup.admission(project, async () => {
      const f = await inquiryFacts(project, inquiryId)
      if (f.packed) throw err(409, `inquiry ${inquiryId} is already packed`)
      if (inquiryClosed(f.issue)) throw err(409, `inquiry ${inquiryId} is already closed; reopen it first`)
      if (!f.runId || runId !== f.runId) throw err(409, `stale: the latest run of ${inquiryId} is ${f.runId ?? 'none'}, not ${runId}`)
      if (f.state.closable !== action) throw err(409, `row ${f.state.row} (${f.state.state}) ${f.state.closable ? `takes ${f.state.closable}, not ${action}` : 'cannot be closed'}`)
      if (f.pending || f.liveness === 'alive' || f.liveness === 'unknown') throw err(409, `the run's owner is ${f.pending ? 'this process' : f.liveness}; wait for it to settle`)
      if (f.run?.recovery?.required) throw err(409, 'recovery is required first; closing never implies recovery')
      await sup.issues.setInquiryClosure(project, inquiryId, { action, by, at: new Date().toISOString(), runId, reason: reason?.trim() ?? null, row: f.state.row })
      const packed = await packInquiryLocked(project, inquiryId)
      return { inquiryId, closed: action, row: f.state.row, packed: packed.packed, ...(packed.packed ? {} : { notPacked: packed.reason }) }
    })
  }

  /** Remove a closure: the inquiry is live again and a new close is needed. */
  async function reopenInquiry ({ project, inquiryId, reason, by = 'operator' }) {
    if (!['operator', 'supervisor'].includes(by)) throw err(400, 'by must be operator or supervisor')
    if (typeof reason !== 'string' || !reason.trim()) throw err(400, 'reopening an inquiry needs a reason')
    return sup.admission(project, async () => {
      let issue = await sup.issues.getIssue(project, inquiryId)
      // The kind is known packed or not (the bundle summary carries it): an
      // ordinary archived issue is never unpacked by this action (audit I9).
      if (issue.kind !== 'inquiry') throw err(409, `${inquiryId} is not an inquiry`)
      if (issue.packed) {
        await sup.issues.setIssueArchived(project, inquiryId, false, { admissionHeld: true })
        issue = await sup.issues.getIssue(project, inquiryId)
      } else if (issue.archived) await sup.issues.setIssueArchived(project, inquiryId, false, { admissionHeld: true })
      if (issue.kind !== 'inquiry') throw err(409, `${inquiryId} is not an inquiry`)
      if (!inquiryClosed(issue)) return { inquiryId, reopened: false, detail: 'it was not closed' }
      await sup.issues.setInquiryClosure(project, inquiryId, null, { reopenedBy: by, reason: reason.trim() })
      return { inquiryId, reopened: true }
    })
  }

  const packInquiry = ({ project, inquiryId }) => sup.admission(project, () => packInquiryLocked(project, inquiryId))

  return { packInquiryLocked, inquiryStatus, closeInquiry, reopenInquiry, packInquiry }
}
