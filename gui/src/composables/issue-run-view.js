import { computed, ref, watch } from 'vue'
import { selectedStep } from '@/run-step'
import { wallClockUsedMinutes } from '@/wall-clock'
import { formatHms, formatMTokens, formatMillis } from '@/format'

export function useIssueRunView (page) {
  const { issue, run, selectedTurn, LIVE, now, runStatus } = page
  const elapsed = computed(() => {
    if (!run.value?.startedAt) return null
    const end = run.value.endedAt ? Date.parse(run.value.endedAt) : now.value
    return formatHms(Math.max(0, end - Date.parse(run.value.startedAt)))
  })

  const budgets = computed(() => {
    const limits = run.value?.budgets?.limits ?? {}
    const used = run.value?.budgets?.used ?? {}
    return Object.entries(limits).map(([key, cap]) => ({
      key,
      cap,
      used: key === 'maxSteps' ? (used.steps ?? 0)
        : key === 'maxTokens' ? (used.tokens ?? 0)
          : key === 'maxCostUsd' ? (used.costUsd ?? 0)
            : wallClockUsedMinutes(run.value, now.value),
      unit: key === 'wallClockMinutes' ? 'min' : ''
    }))
  })

  /** What a human is expected to do about a stopped run. */
  const nextAction = computed(() => {
    if (!run.value) return null
    if (run.value.resultReason === 'triage-completion-mismatch') return run.value.resultSummary
    // A failed run has a reason too, and hiding it leaves the operator with a run
    // that simply stopped for no stated cause.
    if (run.value.status === 'failed') {
      return run.value.blockedReason === 'preflight-refused'
        ? 'The runtime checks did not pass, so no agent was invoked. What the probes found is below.'
        : `This run failed: ${run.value.blockedReason ?? 'no reason was recorded'}`
    }
    if (run.value.status !== 'blocked') return null
    if (run.value.reconcilePending) return 'Approved; automatic reconcile running; do not land by hand. The panel is merging the change onto the project, rechecking it unless only declared inert paths drifted, and delivering it.'
    return {
      'recovery-required': canRecover.value
        ? 'The server restarted while this run was live. Recover run reconciles what was in flight from the runtimes\' own records and continues if nothing is uncertain; Abandon keeps its work and logs and allows a fresh run.'
        : canResolveIntegrity.value
          ? 'A turn left changes the integrity check could not accept. Inspect changes to keep partial work, confirm a restoration, or abandon the run.'
          : 'Execution was interrupted. Its last outcome is unverified. Abandon this run to keep its work and logs and allow a fresh run, or close the issue.',
      'protocol-repair-exhausted': 'A participant could not produce the required output shape after repeated attempts. Review the responses below.',
      'checks-repeated': 'The same errors recurred across three approved revisions. The last candidate is retained for inspection, Refresh checks or Continue.',
      'rounds-exhausted': 'The review loop hit its round cap without agreement. The issue stays open.',
      'budget-exhausted': 'A budget ran out. Resume this run with a larger allowance to keep its completed work and sessions.',
      'closure-not-authorised': 'Everything else is satisfied, but the evidence is review-only and this playbook requires verified. Closing is a human decision.',
      'task-incomplete': 'The seat reported the task as not completed. Its summary and the blockers on the closure record say what is missing; nothing was delivered.',
      'candidate-changed-since-approval': 'The candidate moved after approval, so the approval no longer describes what would be delivered.',
      'delivery-unavailable': 'No delivery provider was configured, so nothing could be delivered. Fix the configuration, then press Finalize run.',
      'delivery-unverifiable': 'A patch was written, but rebuilding the candidate from it did not reproduce the approved revision. The worktree is kept; the patch is not a faithful copy. Fix the cause, then press Finalize run to evaluate closure again from the retained worktree.',
      'delivery-failed': 'The delivery action itself failed. The worktree is kept. Fix the cause, then press Finalize run.',
      'source-delivery-blocked': 'Source delivery did not verify. The patch and worktree are retained. If source drifted, use Reconcile with source when it is offered; otherwise apply manually or rerun against the current checkout. Finalize can recognize an exact manual application; it never overrides drift.',
      'source-delivery-interrupted': 'Source delivery was interrupted. Finalize checks the destination: approved revision means done, base means not applied, anything else requires recovery. The patch and worktree are retained.',
      'delivery-return-interrupted': 'The approved patch conflicted with the source, and moving the worktree onto the current source for the author failed part-way. The worktree may hold part of that merge; the approved patch is retained untouched. Apply it manually, or start a new run: it starts from that patch.'
    }[run.value.blockedReason] ?? 'This run stopped and needs a human.'
  })
  const canRecover = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('recover'))
  const canResolveIntegrity = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('resolve-integrity'))
  /* What the run cost, in tokens (time is the elapsed figure beside it). */
  const costText = computed(() => {
    const used = run.value?.budgets?.used
    return used?.tokens != null ? formatMTokens(used.tokens) : null
  })
  /*
   * Where the run stands, in plain words. The server writes it
   * (runtime/run-explanation.mjs) so this page, Needs attention and the
   * supervisor say the same thing; a server that predates it gets the old
   * status line and next-action text instead.
   */
  const explanation = computed(() => {
    if (!run.value) return null
    if (run.value.explanation) return run.value.explanation
    const tone = LIVE.includes(run.value.status) ? 'progress' : run.value.status === 'failed' ? 'error' : run.value.status === 'completed' ? 'success' : run.value.status === 'paused' ? 'waiting' : 'warning'
    return { tone, headline: runStatus(run.value), detail: nextAction.value }
  })
  const statusOpen = ref(false)
  // A question is read in full before it is answered; only reasoning is folded.
  const statusIsLong = computed(() => explanation.value?.tone !== 'waiting' && ((explanation.value?.detail?.length ?? 0) > 180 || (explanation.value?.unmet ?? []).some((u) => (u.text?.length ?? 0) > 110)))
  watch(() => run.value?.runId, () => { statusOpen.value = false })
  const ended = computed(() => run.value && !LIVE.includes(run.value.status) && run.value.status !== 'paused')

  /* A finished run is not a resolved issue: once one ends, say that deciding is next. */
  const nextStepForIssue = computed(() => {
    if (!ended.value || issue.value?.archived || issue.value?.disposition) return null
    if (run.value.status !== 'completed' || run.value.outcome !== 'resolved') return null
    return 'Then record the outcome under "Your decision".'
  })

  /* What reached the project, in one line. */
  const deliveryLine = computed(() => {
    const r = run.value
    const d = r?.delivery
    if (r?.artifactApplication?.verified) return { ok: true, text: 'The patch was applied to the project at', where: r.artifactApplication.path }
    if (!d) return { ok: false, text: 'Nothing was delivered.' }
    if (!d.completedAt) return { ok: false, text: 'Delivery did not complete.' }
    switch (d.action) {
      case 'apply-to-source': return { ok: true, text: 'Applied to the project (not committed) at', where: d.application?.path ?? null }
      case 'worktree-diff': return { ok: true, text: 'Saved as a patch. The project itself was not changed.' }
      case 'commit': return r.integration?.mergeCommit
        ? { ok: true, text: `Committed and merged into ${r.integration.targetBranch}.` }
        : { ok: true, text: 'Committed on branch', where: d.branch }
      case 'in-place': return { ok: true, text: 'Changed directly in the project.' }
      case 'none': return { ok: true, text: 'The report is the result; no files changed.' }
      default: return { ok: true, text: `Delivered (${d.action}).` }
    }
  })
  const verificationText = computed(() => {
    const c = run.value?.closure
    if (!c) return 'Not checked: the run did not get that far.'
    if (c.verificationLevel === 'verified') return 'Verified: the automated checks passed.'
    return run.value?.checks?.requirement === 'none' ? 'Reviewed by agents; this playbook runs no automated checks.' : 'Reviewed by agents only; no automated check passed.'
  })

  const BUDGET_NAME = { maxSteps: 'turns', maxTokens: 'tokens', wallClockMinutes: 'minutes' }

  /*
   * What the step column has selected: a step number, 'summary', or
   * 'live:<invocationId>' for a turn still in flight. When nothing valid is
   * selected: the turn in flight, else the summary of a finished run, else the
   * latest step. A live turn that has since been recorded stays selected as the
   * step it became.
   */
  function pickTurn (r, current) {
    if (current === 'summary' || current === 'chat') return current
    const step = selectedStep(r, current)
    if (step) return step.live ? current : step.number
    if (r.active.length) return `live:${r.active[0].invocationId}`
    if (!LIVE.includes(r.status) && r.status !== 'paused') return 'summary'
    return r.timeline.at(-1)?.number ?? 'summary'
  }

  /* ---- what remains: residuals, follow-ups, disposition ---- */
  const orderedRisks = computed(() => [...(run.value?.closure?.residualRisks ?? [])].map((r, i) => ({ ...r, index: i })).sort((a, b) => (a.accepted === false ? 0 : 1) - (b.accepted === false ? 0 : 1)))
  const openRisks = computed(() => orderedRisks.value.filter((r) => r.accepted === false))
  const followUpFor = (risk) => (run.value?.closure?.followUps ?? []).find((f) => f.riskIndex === risk.index)?.issueId ?? null
  const reportFindings = computed(() => run.value?.findings ?? [])
  const canStop = computed(() => (run.value?.supportedActions ?? []).includes('stop'))
  const isStopping = computed(() => run.value?.status === 'stopping')
  const isPreflighting = computed(() => run.value?.status === 'preflighting')

  /** What the paid probes cost, whatever they concluded. */
  const preflight = computed(() => run.value?.preflight ?? null)

  /* Agent time against wall clock. A run that took an hour of which four minutes
     were agents is a different problem from one that was busy throughout. */
  const timing = computed(() => run.value?.timing ?? null)

  /*
   * How the run converged, read off the record by the server: loop rounds beside
   * cycle restarts (an evidence refresh or a plan restart resets the round
   * counter, so the two are shown together), the time split between agents and
   * waiting for a person, and distinct findings versus other seats confirming them.
   */
  const metrics = computed(() => {
    const m = run.value?.metrics
    if (!m) return null
    const phases = Object.entries(m.rounds?.byPhase ?? {}).filter(([, p]) => p.roundExecutions > 0)
    const rounds = phases.map(([id, p]) => {
      const name = id.replace(/-review$/, '')
      // "13 rounds in 13 cycles" is the shape of a run that kept restarting;
      // "3 rounds" alone would have read as three rounds of one review.
      return p.cycles > 1 ? `${name} ${p.roundExecutions} rounds in ${p.cycles} cycles, depth ${p.maxDepth}` : `${name} ${p.roundExecutions}`
    }).join(' · ') || 'no rounds yet'
    const restarts = [m.rounds?.cycleRestarts ? `${m.rounds.cycleRestarts} restart${m.rounds.cycleRestarts === 1 ? '' : 's'}${m.rounds.restartsInferred ? ` (${m.rounds.restartsInferred} inferred)` : ''}` : null,
      m.rounds?.ignoredRestartRequests ? `${m.rounds.ignoredRestartRequests} ignored` : null].filter(Boolean)
    const t = m.time ?? {}
    const waits = t.checkBreakdown ?? {}
    const time = [`${formatMillis(t.agentMs ?? 0)} agents`,
      t.operatorWaitMs ? `${formatMillis(t.operatorWaitMs)} waiting on operator` : null,
      t.suspendedMs ? `${formatMillis(t.suspendedMs)} suspended${t.basis === 'inferred' ? ' (inferred)' : ''}` : null,
      t.checksMs ? `${formatMillis(t.checksMs)} checks, ${formatMillis(t.waitingForChecksMs ?? 0)} of it with no agent working` : null,
      waits.verificationWriteMs ? `${formatMillis(waits.verificationWriteMs)} waiting to write during full verification` : null,
      waits.verificationDriveMs ? `${formatMillis(waits.verificationDriveMs)} waiting to test during full verification` : null,
      waits.moduleLockMs ? `${formatMillis(waits.moduleLockMs)} waiting for module locks` : null,
      waits.otherSlotMs ? `${formatMillis(waits.otherSlotMs)} waiting for staging capacity` : null,
      t.inconsistentMs ? `record inconsistent by ${formatMillis(t.inconsistentMs)}` : null].filter(Boolean).join(' · ')
    const f = m.findings
    return {
      roundsText: restarts.length ? `${rounds} (${restarts.join(', ')})` : rounds,
      timeText: time,
      regressionsText: m.regressionsAfterApproval ? `${m.regressionsAfterApproval} check${m.regressionsAfterApproval === 1 ? '' : 's'} failed after approval${m.regressionsBasis !== 'recorded' ? ' (partly inferred)' : ''}` : null,
      findingsText: f && f.reported ? `${f.reported} findings: ${f.distinctSlugs} distinct slug${f.distinctSlugs === 1 ? '' : 's'}, ${f.matchedAcrossSeats} matched by another seat${f.repeatedLater ? `, ${f.repeatedLater} repeated later` : ''} (slug match, not the same defect proven)` : null
    }
  })

  const runDate = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  })
  function runTitle (item) {
    const name = item.playbook.title || item.playbook.id.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    const date = new Date(item.startedAt)
    return `${name} · ${Number.isNaN(date.getTime()) ? 'Date unknown' : runDate.format(date)}`
  }

  const short = (f) => (f ? `${f.slice(0, 19)}…` : '—')

  const selectedTurnData = computed(() => selectedStep(run.value, selectedTurn.value))
  const inspectingStep = computed(() => page.shown('run') && page.shown('detail') && Boolean(selectedTurnData.value))
  return { inspectingStep, elapsed, budgets, nextAction, canRecover, canResolveIntegrity, costText, explanation, statusOpen, statusIsLong, ended, nextStepForIssue, deliveryLine, verificationText, BUDGET_NAME, pickTurn, orderedRisks, openRisks, followUpFor, reportFindings, canStop, isStopping, isPreflighting, preflight, timing, metrics, runDate, runTitle, short, selectedTurnData }
}
