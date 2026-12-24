// The explanation of a blocked run: the unmet closure conditions and every blocked reason.
import { acceptCheckUnavailable, checksOnlyBlock, reconcilePending, reconcileUnavailable, unansweredDeliveryReturn } from '../run-control.mjs'
import { runResult } from '../run-result.mjs'
import { interruptedModuleProof } from '../module-proof.mjs'
import { testedNothing, unreadableReportOnly } from '../baseline-failures.mjs'
import { driveWords, awaitedDriveFailed, ROLE, plural, mergeSummary, firstLine, BUDGET, spentBudget, latestConfirmation, checkFailureWords, modulesWords, selftestWords, returnWords, notReturnedWords, workerNotReturnedWords, deliveryNotReturnedWords } from './words.mjs'

/** Why closure did not happen, from the first condition that failed. */
function closureUnmet (run, confirmation) {
  const c = run.closure?.conditions ?? {}
  const findings = (run.outstandingFindings ?? []).filter((f) => f.blocking)
  if (c.reportDispositionRecorded === false) {
    return { headline: 'Not finished: no report outcome was recorded', detail: 'The coordinator never recorded what the report concluded.', unmet: [] }
  }
  if (c.sameRevisionApproval === false) {
    return { headline: 'Not finished: the final version was never approved', detail: 'Every reviewer has to approve the same, final version of the change; that did not happen.', unmet: [] }
  }
  if (c.checksSatisfied === false) {
    const checks = run.closure?.checks
    const words = (checks?.comparison ? checkFailureWords({ verdict: checks.comparison, reason: checks.reason, newFailures: checks.newFailures, baselineKnown: checks.baselineKnown }) : '') + selftestWords(checks?.selftest)
    const gate = checks?.gate ? `${checks.gate[0].toUpperCase()}${checks.gate.slice(1)}.` : ''
    return { headline: 'Not finished: the automated checks did not pass', detail: [words.trim() || gate || 'The final version failed the project\'s checks, or they could not be run.', workerNotReturnedWords(run)].filter(Boolean).join(' '), unmet: [] }
  }
  if (c.noOutstandingBlockingFindings === false) {
    return {
      headline: `Not finished: reviewers left ${plural(findings.length, 'blocking problem')} open`,
      detail: 'A reviewer found problems that must be fixed before the change can be accepted.',
      unmet: findings.map((f) => ({ id: f.id ?? null, text: f.description }))
    }
  }
  if (c.coordinatorConfirmation === false) {
    const criteria = confirmation?.criteria ?? []
    const missed = criteria.filter((x) => x.met === false)
    return {
      headline: missed.length
        ? `Not finished: ${plural(missed.length, 'goal')} of ${criteria.length} not met`
        : 'Not finished: the coordinator did not sign off',
      detail: firstLine(confirmation?.reasoning, 600) || 'The coordinator judged the result as not meeting the issue\'s goals.',
      unmet: missed.map((x) => ({ id: x.id, text: x.evidence ?? null }))
    }
  }
  return { headline: 'Not finished', detail: 'A condition for finishing was not met; the technical details list which.', unmet: [] }
}

const DELIVERY = {
  'delivery-unavailable': {
    headline: 'Approved, but there was nowhere to deliver it',
    detail: 'No way of delivering the change is configured for this playbook.',
    next: 'Fix the configuration, then Finalize.'
  },
  'delivery-unverifiable': {
    headline: 'Approved, but the saved patch does not reproduce the change',
    detail: 'Rebuilding the change from the patch gave a different result, so the patch is not a faithful copy.',
    next: 'The workspace is kept. Fix the cause, then Finalize.'
  },
  'delivery-failed': {
    headline: 'Approved, but delivering it failed',
    next: 'The workspace is kept. Fix the cause, then Finalize.'
  },
  'candidate-changed-during-delivery': {
    headline: 'Approved, but the change moved while it was being delivered',
    detail: 'Something modified the workspace during delivery.',
    next: 'Finalize to check again; the workspace is kept.'
  },
  'source-delivery-blocked': {
    headline: 'Approved, but it could not be applied to your project',
    detail: 'The project changed while the run was working, so the approved change no longer applies cleanly.',
    next: 'Download the patch and apply it by hand, or start a new run against the current project.'
  },
  'source-delivery-interrupted': {
    headline: 'Approved, but applying it to your project was interrupted',
    next: 'Finalize checks the project and completes or reports what is left.'
  }
}

export function blocked (run, outputs, kept) {
  const reason = run.blockedReason
  const base = { tone: 'warning', kept }
  if (reconcilePending(run)) {
    return { ...base, tone: 'progress', headline: 'Approved; automatic reconcile running; do not land by hand',
      detail: 'The panel is merging the approved change onto the project, rechecking it unless only declared inert paths drifted, and delivering it.',
      next: 'Wait: it delivers the change or says why not.' }
  }
  switch (reason) {
    case 'recovery-required':
    case 'owner-lost':
      if (run.failure?.class === 'refusal' && run.integrity?.status === 'quarantined' && !run.journal?.recoveryRequired) {
        const latest = run.integrity.latest
        const keepable = latest?.writesCode && latest.outcome !== 'completed' && latest.changes && !latest.changes.head
        return { ...base, headline: `Stopped: the provider refused the content of ${ROLE(run.failure.role)}'s turn, and the turn left changes that need a recovery decision`,
          detail: "It was not retried and the model stays available. What happens next is your decision: nothing rewrites the prompt or switches the seat's model on its own.",
          cause: run.failure.message || null,
          next: `Inspect the retained workspace, then ${keepable ? 'keep the partial edits, restore them,' : 'restore the changes'} or abandon the run. Resume is refused until you record that decision; ${keepable ? 'keeping or restoring' : 'restoring'} sends the turn again once, on a fresh session. To change the seat, abandon the run and start a new one with a different model for that seat.` }
      }
      // A source-integrity quarantine is a turn that ended with changes nobody
      // vouched for, not a restart; its cause is the turn's own failure.
      if (run.integrity?.status === 'quarantined' && !run.journal?.recoveryRequired && run.integrity.latest?.changes?.changed) {
        const failed = run.recovery?.cause ? `${run.recovery.cause.class}: ${run.recovery.cause.message}` : null
        return { ...base, headline: 'Stopped: a turn left source changes that need a recovery decision', detail: failed ? `The turn failed (${failed}).` : null,
          cause: run.recovery?.reason ? firstLine(run.recovery.reason) : null,
          next: 'Inspect the retained workspace, then keep the partial edits, restore them, or abandon the run.' }
      }
      return { ...base, headline: 'Interrupted: the panel restarted while this run was working', cause: run.recovery?.reason ? firstLine(run.recovery.reason) : null,
        next: 'Recover picks up where it stopped. Abandon keeps the work and lets you start fresh.' }
    case 'checks-inconclusive': {
      const check = (run.checkResults ?? []).filter((c) => c.revision === run.revisions?.at(-1)?.fingerprint).at(-1)
      const interrupted = interruptedModuleProof(check)
      // The loop stops here too when the reviewers only wait for this check's evidence (replay.mjs): nobody approved then.
      const approved = (run.approvals ?? []).some((a) => a.revision === check?.revision)
      const reviewers = approved ? 'the reviewers approved' : 'the reviewers wait only for the checks'
      if (interrupted) {
        return { ...base, headline: 'Stopped because the module failure comparison was interrupted',
          detail: 'The tests failed, but ' + interrupted + '. Delivery remains blocked. No author round was spent on it.',
          next: 'Check the stage and use Refresh checks when it is ready. This checks the same candidate again.' }
      }
      // Nothing was tested at all: not a failed test, not a report the drive failed to show.
      if (testedNothing(check)) {
        return { ...base, headline: `Stopped: ${reviewers}, but the modules tier tested nothing`,
          detail: `${modulesWords(check, run)}Nothing failed, and nothing was tested. No author round was spent on it.`,
          next: 'Refresh checks and Continue would drive the same paths and test nothing again. Verify this change another way and record the outcome yourself, or start a new run whose change the modules tier can test.' }
      }
      if (unreadableReportOnly(check)) {
        return { ...base, headline: `Stopped: ${reviewers} and every check command passed, but a selftest report could not be read`,
          detail: `${modulesWords(check, run)}No test is known to have failed. No author round was spent on it, since no source change answers a report the drive did not show.`,
          next: 'Look at the staging drive first: the selftest command must print its report (a "== …/selftest.report" line and the JSON array). Then Refresh checks reruns the checks on this candidate. Continue gives the author a round anyway.' }
      }
      return { ...base, headline: `Stopped: ${reviewers}, but the comparison base did not finish its tests`,
        detail: `${selftestWords(check?.baselineComparison?.selftest)}The base was driven twice. No author round was spent on it, since no source change can answer it.`,
        next: 'Refresh checks drives a fresh base and reruns the checks on this candidate. If the base keeps stopping early, look at the staging drive (timeouts, load) first. Continue gives the author a round anyway.' }
    }
    case 'checks-repeated': {
      const streak = run.repeatedChecks
      const tests = streak?.tests?.slice(0, 6).join(', ')
      return { ...base, headline: 'Stopped after the same tests failed on successive revisions',
        detail: 'The reviewers approved each change, but the same diagnostics recurred on ' + (streak?.revisions?.length ?? 'several') + ' different revisions' + (tests ? ' (' + tests + ')' : '') + '. The last candidate and its check logs are retained.',
        next: 'Inspect the repeated failures. Refresh checks after correcting a test environment, or use Continue to give the author new instructions.' }
    }
    case 'checks-failed-unchanged':
    case 'rounds-exhausted': {
      // The reviewers agreed; what stopped the loop was the installed checks on the approved revision.
      if (checksOnlyBlock(run)) {
        const check = (run.checkResults ?? []).filter((c) => c.revision === run.revisions?.at(-1)?.fingerprint).at(-1)
        return { ...base, headline: 'Stopped: the reviewers approved, but the automated checks failed',
          detail: `${check?.tier === 'modules' ? modulesWords(check, run) : checkFailureWords(check?.baselineComparison?.failures, check?.commands)}${selftestWords(check?.baselineComparison?.selftest)}${reason === 'checks-failed-unchanged' ? 'The author answered the failure with an unchanged candidate, so another round could only repeat it.' : 'The review loop reached its round limit.'}`,
          next: `Refresh checks reruns them on this candidate (after a flaky or environmental failure is fixed). ${reason === 'checks-failed-unchanged' ? 'Continue gives the author another round with your instruction.' : 'Resume gives the author one more round.'}${acceptCheckUnavailable(run) ? '' : ' If these failures are unrelated to this change, Accept check result names them with your reason; once the coordinator confirms this version, it goes through normal delivery.'}` }
      }
      const awaited = reason === 'rounds-exhausted' ? awaitedDriveFailed(run) : null
      if (awaited) {
        const how = awaited.timedOut.length ? 'hung' : awaited.outcome === 'unavailable' ? 'was unavailable' : 'failed'
        return { ...base, headline: `Stopped: the last audit only awaited the drive, and the drive ${how}`,
          detail: `The last audit's only blocking findings (${awaited.findings.join(', ')}) awaited the drive of the last revision.${awaited.timedOut.length ? ` Timed out: ${awaited.timedOut.join(', ')}.` : ''}${driveWords(run)}`,
          next: "Resume for one more round; its brief carries the drive's result. If the drive itself is at fault (staging, timeouts), fix that first." }
      }
      const denied = run.extensionDenied
      if (denied?.weights) return { ...base,
        headline: 'Stopped at the review limit without a new best result',
        detail: `Review scores by round (lower is better, a failed check counts as one) — ${denied.weights.join(' → ')}. The last round did not improve on the previous best of ${denied.best}.${driveWords(run)}`,
        next: 'Compare the remaining findings with the best round. Before resuming, identify a different approach and a test that would show progress.' }
      return { ...base, headline: "Stopped: the author and reviewers didn't agree in time",
        detail: `The review loop reached its round limit.${denied ? ` Round ${denied.round + 1} reopened ${denied.reopened.join(', ')}, which an earlier round had closed, so the loop was not converging and got no extra round.` : ''}${driveWords(run)}`,
        next: 'Resume for one more round, or start a new run with clearer guidance.' }
    }
    case 'protocol-repair-exhausted': {
      const last = (run.steps ?? []).at(-1)
      return { ...base, headline: `Stopped: ${ROLE(last?.role)} kept answering in the wrong format`, detail: 'Its replies could not be read even after repair attempts.',
        next: 'Resume for another attempt; if it repeats, use a different model for that seat.' }
    }
    case 'budget-exhausted': {
      const which = spentBudget(run)
      return { ...base, headline: `Stopped: it used up its ${BUDGET[which] ?? 'allowance'}`, detail: 'Nothing done so far is lost.',
        next: 'Resume with a larger allowance.' }
    }
    case 'closure-not-authorised':
      return { ...base, headline: 'Finished, but not verified by automated checks', detail: 'Reviewers approved it, but this playbook only finishes on its own when checks have passed.',
        next: 'Decide yourself: record the outcome, or configure checks and run again.' }
    case 'task-incomplete':
      return { ...base, headline: 'Not finished: the agent says the task is not done',
        detail: [firstLine(((b) => typeof b === 'string' ? b : b?.description)((run.closure?.blockers ?? [])[0])), workerNotReturnedWords(run)].filter(Boolean).join(' ') || null,
        unmet: (run.closure?.blockers ?? []).map((b) => ({ id: null, text: typeof b === 'string' ? b : (b.description ?? JSON.stringify(b)) })),
        next: 'Start a new run once the blockers are addressed.' }
    case 'candidate-changed-since-approval':
      // Not an edit: the engine's own merge after a delivery conflict, which the author never got to answer.
      if (unansweredDeliveryReturn(run)) {
        return { ...base, headline: 'Stopped before the author answered a delivery conflict',
          detail: `Delivery conflicted with the source in ${(run.deliveryReturns.at(-1).conflicts ?? []).map((c) => c.path).join(', ') || 'the approved paths'} and the change went back to its author, but the run ended before that round. The worktree holds the approved change on the current source with the conflicts as markers.`,
          next: 'Continue gives the author the round to reconcile it; the result is checked, reviewed and delivered as usual.' }
      }
      return { ...base, headline: 'Stopped: the change was edited after it was approved', detail: 'The approval no longer describes what would be delivered.', next: 'Start a new run.' }
    case 'closure-conditions-unmet': {
      // An older triage workflow demanded implementation criteria of a
      // triage; run-result already recognises that record and says so.
      const result = runResult(run, outputs)
      if (result.resultReason === 'triage-completion-mismatch') {
        return { ...base, tone: 'neutral', headline: result.resultLabel, detail: result.resultSummary, next: 'Start an implementation run, or record the outcome yourself.' }
      }
      const closed = closureUnmet(run, latestConfirmation(outputs))
      const why = { ...closed, detail: [closed.detail, returnWords(run), notReturnedWords(run.closure?.notReturned)].filter(Boolean).join(' ') || null }
      return { ...base, ...why, next: why.unmet?.length ? 'Start a new run that addresses these points, or record the outcome yourself.' : 'Start a new run, or record the outcome yourself.' }
    }
    case 'full-verification-checks-failed': {
      const c = run.fullVerification?.check
      const fresh = [...(c?.selftest?.newFailures ?? []), ...(c?.failures?.newFailures ?? [])].map((f) => `${f.command}: ${f.test}`)
      return { ...base, headline: 'Stopped: the full verification found failures',
        detail: [`The full check of the released snapshot ${c?.result?.result === 'passed' ? 'passed but its selftest report' : 'did not pass and'} could not be judged inherited from the previous green cycle${c?.baseline?.cycleId ? ` (${c.baseline.cycleId})` : ' (there is none)'}.`, fresh.length ? `New: ${fresh.slice(0, 10).join('; ')}` : null].filter(Boolean).join(' '),
        next: 'The stage keeps what was released. The next cycle verifies again.' }
    }
    case 'refreshed-checks-failed': {
      // A modules gate says in its own words what failed: a failed test, an unread report, or a drive that tested nothing.
      const check = (run.checkResults ?? []).filter((c) => c.revision === run.revisions?.at(-1)?.fingerprint).at(-1)
      const detail = check?.tier === 'modules' ? modulesWords(check, run).trim() : ''
      return { ...base, headline: testedNothing(check) ? 'Stopped: after the evidence was refreshed, the modules tier tested nothing' : 'Stopped: checks failed after the evidence was refreshed', ...(detail ? { detail } : {}), next: 'Start a new run against the current project.' }
    }
    case 'coordinator-requested-source-refresh':
      return { ...base, headline: 'Stopped: the coordinator needs a fresh copy of the project', detail: 'The project changed in ways this run cannot account for.', next: 'Start a new run to work against the current project.' }
    case 'integrity-abandoned':
      return { ...base, headline: 'Abandoned after an unexpected change to its files', next: 'Start a new run.' }
    default:
      break
  }
  if (run.integrity?.status === 'quarantined') {
    return { ...base, tone: 'error', headline: 'On hold: an agent changed files it should not have', cause: firstLine(run.integrity.latest?.reason) || null, next: 'Inspect the changes and decide whether to keep them.' }
  }
  if (DELIVERY[reason]) {
    const d = DELIVERY[reason]
    // Refused for drift on the patch's own paths: say what reconciling did or can do.
    const attempt = run.reconciliations?.at(-1)
    const refused = attempt && attempt.state !== 'accepted' ? ` Reconciling with the project was refused (${attempt.state})${attempt.conflicts?.length ? ` at ${attempt.conflicts.slice(0, 5).join(', ')}` : ''}.` : ''
    const notRun = run.autoReconcile?.state === 'not-run' ? ` The automatic reconcile did not run: ${String(run.autoReconcile.reason).replace(/\.$/, '')}.` : ''
    const next = !reconcileUnavailable(run) ? `Reconcile delivery (the Reconcile with source button) merges it onto the project and rechecks it, unless only declared inert paths drifted; otherwise: ${d.next.charAt(0).toLowerCase()}${d.next.slice(1)}` : d.next
    const conflicts = reason === 'source-delivery-blocked' ? mergeSummary(run.delivery).conflicts : null
    const returned = reason === 'source-delivery-blocked' ? deliveryNotReturnedWords(run) : ''
    return { ...base, headline: d.headline, detail: (d.detail ?? '') + (conflicts ? ` ${conflicts}` : '') + returned + refused + notRun || null, cause: firstLine(run.delivery?.error, 400) || null, next }
  }
  if (reason === 'delivery-return-interrupted') {
    return { ...base, tone: 'error', headline: 'Stopped while moving the work onto the current project',
      detail: 'The approved version conflicted with the project, and the engine was carrying it onto the current project for the author to reconcile when that step failed. The work folder may hold part of that merge; the approved patch is kept untouched.',
      cause: firstLine(run.pendingDeliveryReturn?.error, 400) || null, next: 'Apply the approved patch by hand, or start a new run: it starts from that patch.' }
  }
  if (reason === 'release-staging-not-passed') {
    return { ...base, headline: 'Stopped: staging did not pass, so production was not touched', detail: 'The staging release or one of its assessments did not pass; staging was recovered under its configured policy.', next: 'Read the staging assessments and release commands in the technical details.' }
  }
  if (typeof reason === 'string' && reason.startsWith('release-')) {
    return { ...base, headline: `Stopped: the release ${reason.slice(8).replace(/-/g, ' ')}`, next: 'Check the release commands in the technical details.' }
  }
  return { ...base, headline: 'Stopped and needs a person', detail: reason ? `Reason recorded: ${reason}.` : null }
}
