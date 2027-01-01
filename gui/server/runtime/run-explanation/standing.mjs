// The explanation of a run that is live, paused, waiting, landed or completed.
import { resumeUnavailable, SERVICE_SHUTDOWN } from '../run-control.mjs'
import { runResult } from '../run-result.mjs'
import { openCleanup } from '../cleanup-barrier.mjs'
import { conflictText, UNREADABLE_NEEDS } from '../module-locks.mjs'
import { ROLE, Cap, cleanupUnproved, plural, mergeSummary, firstLine, returnWords, count, interruptionWords, briefWords, panelWords, answeredWords } from './words.mjs'
import { failed } from './failed.mjs'
import { blocked } from './blocked.mjs'

/** A wait for a full verification (cycle-gates.mjs): a wait, not a pause; nothing to answer, it ends at the thaw. */
export function contentWaitStanding ({ since, holders }) {
  const who = holders.map((h) => `run ${h.runId}${h.kind === 'extra' ? ', whose check is testing the other modules of its tree' : ` (${h.kind} drive)`}`).join(', ')
  return { tone: 'waiting', headline: 'Waiting for another run to finish testing the same module content',
    detail: `Its check waits for ${who} (since ${String(since ?? '').slice(11, 19)} UTC): one content is tested by one run at a time. It takes that run's result, or tests the module itself when that run fails or stops. The wait does not count toward the run's time limit.` }
}

export function cycleWaitStanding (cycleWait) {
  return { tone: 'waiting', headline: `Waiting for full verification ${cycleWait.cycleId ?? ''} before its ${cycleWait.kind === 'drive' ? 'drive' : 'delivery'}`.replace('  ', ' '),
    detail: cycleWait.kind === 'drive'
      ? `Its check drive on ${cycleWait.host ?? 'a staging host'} waits until the full verification on that host ends (since ${String(cycleWait.since ?? '').slice(11, 19)} UTC).`
      : `Its ${cycleWait.action ?? 'write'} into a checkout the full verification snapshots waits until the cycle ends (since ${String(cycleWait.since ?? '').slice(11, 19)} UTC).`,
    next: 'It continues by itself when the cycle ends; the wait does not count against its time limit.' }
}

/**
 * A Full verification run (full-verification-run.mjs mirrors the cycle's record into `run.cycleRun`): what the cycle is
 * doing or how it ended, in words. It translates the record and decides nothing.
 */
export function cycleRunStanding (run) {
  const c = run.cycleRun ?? {}
  const cycle = c.cycleId ? `Cycle ${c.cycleId}` : 'The cycle'
  const phase = (c.phases ?? []).find((p) => p.id === run.phase?.id) ?? null
  const thaw = (c.phases ?? []).find((p) => p.id === 'thaw')?.detail ?? null
  const resumedWords = thaw ? `${count(thaw.resumed, 'run')} it paused resumed, ${count(thaw.heldForOperator, 'run')} held for an operator, ${count(thaw.leftPaused, 'run')} of earlier cycles left paused.` : null
  const kept = 'Its record is in issues/.verification/; the Full verification page (/verification) shows its drives.'
  switch (run.status) {
    case 'pending':
    case 'preflighting':
    case 'running': {
      if (!c.cycleId) return { tone: 'progress', headline: 'Full verification: starting', detail: 'Reading what the cycle would verify, what changed and which runs its freeze would pause, before it closes admission.', status: run.status }
      const waiting = (c.phases ?? []).find((p) => p.id === 'wait')?.detail?.waitingOn ?? []
      const progress = run.phase?.id === 'wait' ? (waiting.length ? ` Waiting for ${count(waiting, 'write or drive', 'writes and drives')} in flight.` : '')
        : run.phase?.id === 'stages' && c.stages ? ` ${c.stages.settled} of ${c.stages.total} stages settled.` : ''
      return { tone: 'progress', headline: `Full verification: ${phase?.title ?? run.phase?.id ?? 'running'}`, status: run.status,
        detail: `${cycle} verifies ${count(c.scope, 'project')} (${(c.scope ?? []).join(', ') || 'none'}); admission is closed to their writing runs.${progress}`,
        next: 'Stop ends the cycle as interrupted: admission opens, its instances are destroyed and the runs it paused resume.' }
    }
    case 'stopping':
      return { tone: 'progress', headline: 'Stopping: the cycle is ending as interrupted', status: run.status,
        detail: `${cycle} was asked to stop. Its stage runs are asked to stop, then admission opens and what it paused resumes.` }
    case 'completed': {
      const outcome = (c.phases ?? []).find((p) => p.id === 'outcome')?.detail ?? {}
      if (c.verdict === 'green') {
        return { tone: 'success', headline: 'Full verification green', status: run.status, kept,
          detail: [`${cycle}: every stage of ${(c.scope ?? []).join(', ') || 'its scope'} is green.`, outcome.committed ? 'The checkpoint committed what it tested.' : outcome.withheld?.length ? `The checkpoint was withheld for ${outcome.withheld.join(', ')}: their checkouts moved.` : 'No checkpoint committed.', resumedWords].filter(Boolean).join(' ') }
      }
      if (c.verdict === 'no-stages') return { tone: 'neutral', headline: 'Full verification: nothing to verify', status: run.status, kept, detail: [`${cycle} found no stage to drive.`, resumedWords].filter(Boolean).join(' ') }
      return { tone: 'warning', headline: `Full verification red${c.red?.length ? `: ${c.red.join(', ')}` : ''}`, status: run.status, kept,
        detail: [`${cycle} ended red.`, outcome.issues?.length ? `Issues opened: ${outcome.issues.map((i) => `${i.project}/${i.issueId}`).join(', ')}.` : null, resumedWords].filter(Boolean).join(' '),
        next: 'The red issues carry the failing tests and what changed since the last verification.' }
    }
    case 'cancelled':
      if (!c.cycleId) return { tone: 'neutral', headline: 'Stopped before the cycle started', status: run.status, detail: c.ownerLost ? `${c.ownerLost.detail}. Nothing was frozen.` : 'Nothing was frozen.' }
      return { tone: c.interruption?.reason === 'stopped' ? 'neutral' : 'warning', headline: 'Full verification interrupted', status: run.status, kept,
        detail: [`${cycle}: ${interruptionWords(c)}.`, 'No outcome ran: nothing was checkpointed and no issue was opened.', resumedWords, c.ownerLost ? `${c.ownerLost.detail}.` : null].filter(Boolean).join(' '),
        next: 'Start the playbook again for a new cycle.' }
    case 'failed':
      return { tone: 'error', headline: c.refused ? 'The full verification did not start' : 'The full verification failed', status: run.status,
        cause: run.failure?.message ?? c.error ?? null, detail: c.refused ? 'Nothing was frozen.' : resumedWords, next: 'Start the playbook again once the cause is fixed.' }
    default:
      return { tone: 'neutral', headline: `Full verification: ${run.status}`, status: run.status }
  }
}

export function standingOf (run, { outputs, active, ownership, liveCheckSince = null }) {
  if (run.landed) return landed(run, standingOf({ ...run, landed: undefined }, { outputs, active }))
  const kept = run.workspace?.state === 'retained' ? 'Its workspace and logs are kept.' : 'Its logs are kept.'

  // The run lock names an owner whose liveness cannot be proved (lock.mjs):
  // devpanel neither takes the run over nor stops it.
  if (ownership?.state === 'owner-unknown') {
    return { tone: 'warning', headline: 'Its owner cannot be established', kept,
      detail: `The run lock names process ${ownership.pid} on ${ownership.host}, and whether it is still running cannot be proved, so this server neither takes the run over nor stops it.`,
      next: `If that process is gone, delete ${ownership.file}, then Recover the run. devpanel never removes a lock it cannot prove dead.` }
  }
  const open = openCleanup(run)
  if (open.length && !['pending', 'preflighting', 'running', 'stopping'].includes(run.status)) return cleanupUnproved(run, open, kept)

  // A step still marked in flight on a run that is no longer live: whatever it
  // did is unknown. A panel restart has its own wording (recover), below.
  const interrupted = !['pending', 'preflighting', 'running', 'stopping', 'paused'].includes(run.status) &&
    !['recovery-required', 'owner-lost'].includes(run.blockedReason) &&
    (run.journal?.recoveryRequired || Object.values(run.participants ?? {}).some((p) => p?.pendingInvocation || p?.state === 'recovery-required'))
  if (interrupted) {
    return { tone: 'warning', headline: 'Interrupted — needs recovery', kept,
      detail: 'A step was still in progress when the run stopped, so its result is unknown.',
      cause: firstLine(run.failure?.message ?? run.blockedReason) || null,
      next: 'Abandon keeps the work and logs and lets you start a fresh run.' }
  }

  switch (run.status) {
    case 'pending':
    case 'preflighting':
      return { tone: 'progress', headline: 'Starting', detail: 'Checking that the AI tools are installed and signed in before the first turn.' }
    case 'running': {
      if (run.consulting) {
        return { tone: 'progress', headline: 'The consult panel is answering a question of this run',
          detail: 'A question that would have gone to a person is with the consult panel first: its senior models read the code and the run\'s record and answer independently.',
          next: 'If they agree the run goes on with their answer; otherwise the question comes to you in plain words.' }
      }
      // Waiting for modules another run holds (module-locks.mjs): after a pause the run owes its whole set
      // (`owed`), so whoever answered it should read that the answer is in and what the run waits for.
      const lockWait = run.moduleLocks?.waiting
      if (lockWait?.modules?.length && !active.length) {
        const broken = (lockWait.holders ?? []).find((h) => h.unreadable)
        if (broken) {
          return { tone: 'warning', headline: 'Waiting for a module whose lock cannot be read',
            detail: `${run.moduleLocks.owed?.length ? 'The decision is recorded. ' : ''}Before it goes on this run needs ${lockWait.modules.join(', ')}, and ${conflictText(broken)}.`,
            next: `This wait does not end by itself: ${UNREADABLE_NEEDS}. The run then goes on; the wait does not count against its time limit.` }
        }
        const holders = [...new Set((lockWait.holders ?? []).map((h) => h.runId).filter(Boolean))]
        return { tone: 'waiting', headline: 'Waiting for modules another run is working on',
          detail: `${run.moduleLocks.owed?.length ? 'The decision is recorded. ' : ''}Before it goes on this run needs ${lockWait.modules.join(', ')}, and ${holders.length ? `run ${holders.join(', ')}` : 'another run'} holds ${lockWait.modules.length === 1 ? 'it' : 'part of them'} now.`,
          next: 'It continues by itself once the modules are free; the wait does not count against its time limit.' }
      }
      // A wait for a full verification (cycle-gates.mjs): a wait, not a pause; nothing to answer, it ends at the thaw.
      if (run.cycleWait && !active.length) return cycleWaitStanding(run.cycleWait)
      if (run.contentWait && !active.length) return contentWaitStanding(run.contentWait)
      const working = active.map((a) => ROLE(a.role))
      const doing = working.length ? `${Cap(working.join(' and '))} ${working.length === 1 ? 'is' : 'are'} working.` : 'Between turns.'
      // After a delivery return the author is reconciling a conflict with the project; the later of the two returns is what the run is doing.
      const conflict = (run.deliveryReturns ?? []).at(-1)
      const back = (run.closureReturns ?? []).at(-1)
      if (conflict && !(back && Number(back.step) > Number(conflict.step))) {
        return { tone: 'progress', headline: 'Running: reconciling a conflict with the project',
          detail: `The approved version conflicted with changes made in the project meanwhile (${conflict.conflicts.map((c) => c.path).join(', ')}), so the engine moved the work onto the current project and gave the author another round to reconcile those lines (return ${run.deliveryReturns.length} of 2). The result is checked and reviewed again. ${doing}` }
      }
      if (back) {
        return { tone: 'progress', headline: 'Running: returned to the author after closure',
          detail: `The coordinator found ${back.criteria.map((c) => `${c.id} (${c.unmet})`).join(', ')} not yet met on an approved, checked version, so the engine gave the author another round (return ${run.closureReturns.length} of 2). ${doing}` }
      }
      // A check running with no seat at work is its own state: the page says so rather than "Between turns".
      if (liveCheckSince != null) {
        const since = new Date(liveCheckSince).toISOString().slice(11, 19)
        return working.length
          ? { tone: 'progress', headline: 'Running', detail: `${doing} The checks are running beside them (since ${since} UTC).` }
          : { tone: 'progress', headline: 'Running: checking the candidate', detail: `The project's checks are running on the latest revision (since ${since} UTC); no agent is working.` }
      }
      return { tone: 'progress', headline: 'Running', detail: doing }
    }
    case 'stopping':
      return { tone: 'progress', headline: 'Stopping', detail: 'Waiting for the AI tools to confirm they have stopped.' }
    case 'paused': {
      const p = run.pause ?? {}
      if (p.kind === 'manual') return { tone: 'waiting', headline: 'Paused', detail: 'Everything done so far is saved.', next: 'Resume continues from the next unfinished step.' }
      if (p.kind === 'full-verification') return { tone: 'waiting', headline: 'Paused for the full verification',
        detail: `Admission closed for cycle ${p.cycleId ?? 'unknown'}; everything done so far is saved.`,
        next: p.manualPending ? 'An operator pause was pending as well, so the cycle leaves this run paused: Resume continues it.' : 'It resumes when the cycle ends; Resume continues it after that. The Full verification page (/verification) shows how far the cycle is and what its drives print.' }
      const answered = answeredWords(run)
      if (p.request) {
        // The question is what to answer; the reason is why the run cannot do it.
        const heading = { 'owner-gate': 'Waiting for you: this decision is yours', authorization: 'Waiting for you: this needs your authorization', 'requirement-conflict': "Waiting for you: the requirements can't all be met" }[p.request.category] ?? 'Waiting for you: work the run may not do itself'
        // The panel's wording for a person comes first; the run's own words follow for whoever wants them.
        const plain = briefWords(p.brief)
        return { tone: 'waiting', headline: heading, ...(p.brief ? { brief: p.brief } : {}),
          detail: [plain, panelWords(p.consult), plain ? `In the run's own words: ${p.question}` : p.question, p.request.reason, !plain && p.request.recommendation ? `Recommended: ${p.request.recommendation}` : null, answered].filter(Boolean).join('\n\n') || null,
          next: p.request.projectAction ? `Run the project's "${p.request.projectAction}" action, then answer with what happened.` : p.request.category === 'owner-gate' ? 'Answer below; the run continues from your answer.' : 'Do the work, then answer with what happened.' }
      }
      return { tone: 'waiting', headline: 'Waiting for your answer', detail: [p.question, answered].filter(Boolean).join('\n\n') || null, next: 'Answer below; the run continues from your answer.' }
    }
    case 'cancelled':
      return run.abandonment
        ? { tone: 'neutral', headline: 'Abandoned', detail: `An operator abandoned this run. ${kept}`, next: 'Start a new run to continue.' }
        : run.stoppedBy === SERVICE_SHUTDOWN
          ? { tone: run.autoResumeRefused ? 'warning' : 'neutral', headline: 'Stopped by a service shutdown',
              detail: [`Nothing was delivered. ${kept}`, run.autoResumeRefused ? `It was not resumed automatically: ${run.autoResumeRefused.reason}` : null].filter(Boolean).join(' '),
              next: resumeUnavailable(run) ? 'Start a new run to continue.' : 'Resume it to continue where it stopped, or start a new run.' }
          : { tone: 'neutral', headline: 'Stopped by an operator', detail: `Nothing was delivered. ${kept}`, next: 'Start a new run to continue.' }
    case 'failed':
      return { tone: 'error', kept, ...failed(run) }
    case 'completed': {
      const done = completed(run, outputs)
      const known = run.closure?.checks?.baselineKnown ?? []
      const inherited = run.closure?.checks?.comparison === 'baseline-known' && known.length
        ? `The checks failed only on ${plural(known.length, 'failure')} the unchanged project has too; ${known.length === 1 ? 'it was' : 'they were'} recorded as baseline-known and did not block.` : ''
      const detail = [done.detail, inherited, returnWords(run)].filter(Boolean).join(' ')
      return detail === (done.detail ?? '') ? done : { ...done, detail }
    }
    case 'blocked':
      return blocked(run, outputs, kept)
    default:
      return { tone: 'neutral', headline: Cap(String(run.status ?? 'unknown')) }
  }
}

/**
 * A person recorded that they landed the run's work by hand. That claim is
 * what the run achieved; how the run itself ended is kept beside it, because
 * the landing changes nothing on the record.
 */
function landed (run, before) {
  const l = run.landed
  const where = l.commit ? `commit ${l.commit}` : l.checkout
  return {
    tone: 'success',
    headline: `Landed by hand by ${l.by}`,
    detail: [`${l.by} recorded that ${l.applied} reached ${where}${l.landedAt ? ` on ${l.landedAt}` : ''}.`,
      l.handChanges ? `Changed by hand beyond the patch: ${l.handChanges}` : null,
      `The run itself ended as: ${before.headline}.`].filter(Boolean).join(' '),
    ...(before.kept ? { kept: before.kept } : {}),
    next: 'Check the result, then record what it means for the issue.'
  }
}

function completed (run, outputs) {
  // A triage decision already has its own words in run-result.
  const result = runResult(run, outputs)
  if (result.resultReason === 'triage-disposition') {
    return { tone: 'success', headline: result.resultLabel, detail: firstLine(result.resultSummary, 600) || null, next: 'Record what it means for the issue, or start the next playbook.' }
  }
  if (run.outcome !== 'resolved' && run.ownerInput) {
    const o = run.ownerInput
    const n = o.questions?.length ?? 0
    if (o.answer?.startError) {
      return { tone: 'warning', headline: "Answered, but the next run didn't start", cause: o.answer.startError,
        next: 'Your answers are on the issue as a note; start the playbook again from this page.' }
    }
    if (o.answer) {
      return { tone: 'neutral', headline: o.answer.split === 'accept' ? 'Split into new issues' : 'Answered — the work continues in a new run',
        detail: o.answer.split === 'accept' ? `${plural(o.answer.createdIssues?.length ?? 0, 'issue')} created from the proposed split.` : null }
    }
    if (o.verdict === 'too-large') {
      return { tone: 'waiting', headline: 'Too large for one run: triage proposes a split',
        detail: o.reason ?? null,
        next: 'Accept the split to create the parts as new issues, or decline it to run the whole issue anyway. No work was started.' }
    }
    // A consult that has stood for an hour was cut short; until it is resumed the questions are shown as the owner's.
    if (o.consult?.status === 'running' && Date.now() - Date.parse(o.consult.startedAt ?? 0) < 3_600_000) {
      return { tone: 'progress', headline: n === 1 ? 'The consult panel is answering triage\'s question' : `The consult panel is answering triage's ${n} questions`,
        detail: o.reason ?? null, next: 'If they agree, the work starts by itself with their answers; otherwise the questions come to you. Nothing was started and no slot is held.' }
    }
    const briefs = (o.questions ?? []).filter((q) => q.brief).map((q) => `${q.id}. ${briefWords(q.brief)}`)
    return { tone: 'waiting', headline: n === 1 ? 'Waiting for your answer before any work starts' : `Waiting for your ${n} answers before any work starts`,
      detail: [o.reason, o.consult?.status === 'escalated' ? 'The consult panel was asked first and did not settle every question.' : null, ...briefs].filter(Boolean).join('\n\n') || null,
      next: 'Answer below; the answers start a fresh run. Nothing was started and no slot is held.' }
  }
  if (run.outcome !== 'resolved') {
    return { tone: 'neutral', headline: 'Triage judged this playbook a poor fit', detail: 'Nothing was changed.', next: 'Start a different playbook, or close the issue.' }
  }
  const delivered = run.delivery?.completedAt
  const action = run.delivery?.action
  const next = 'Check the result, then record what it means for the issue.'
  if (run.artifactApplication?.verified) return { tone: 'success', headline: 'Done: the change is in your project', detail: 'The saved patch was applied and verified.', next }
  if (action === 'worktree-diff' && delivered) return { tone: 'success', headline: 'Done: a patch is ready', detail: 'Your project was not changed. Download or apply the patch below.', next }
  if (action === 'apply-to-source' && delivered) {
    const merge = mergeSummary(run.delivery).merged
    return { tone: 'success', headline: 'Done: the change is in your project', detail: `Applied to the project folder and verified; not committed.${merge ? ` ${merge}` : ''}`, next }
  }
  if (action === 'commit' && delivered) return { tone: 'success', headline: 'Done: the change is committed on a branch', detail: run.integration?.mergeCommit ? 'It has also been merged.' : 'It is not merged yet.', next }
  if (action === 'in-place' && delivered) return { tone: 'success', headline: 'Done: changed directly in the project', next }
  const strategy = run.playbook?.strategy
  if (strategy === 'staging') return { tone: 'success', headline: 'Done: installed and tested on staging', next }
  if (strategy === 'deployment' && run.release?.tactic === 'staging' && !run.productionRelease) return { tone: 'success', headline: 'Done: installed and tested on staging', next }
  if (strategy === 'deployment') return { tone: 'success', headline: run.productionRelease ? 'Done: staged, then deployed to production and verified' : 'Done: deployed and verified', next }
  if (run.reportDisposition) {
    const n = run.reportDisposition.issues?.length ?? 0
    const said = firstLine(run.reportDisposition.response, 600)
    return { tone: 'success', headline: n ? `Done: report with ${plural(n, 'finding')}` : 'Done: report finished', detail: said || null, next }
  }
  return { tone: 'success', headline: 'Done', next }
}
