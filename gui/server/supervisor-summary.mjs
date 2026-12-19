import { riskId } from './runtime/residual-risks.mjs'
import { checkSummary } from './runtime/check-summary.mjs'
import { clip, decidedReconciliation, checksVerdict } from './supervisor-summary/readings.mjs'
import { releaseSummary } from './supervisor-summary/preview.mjs'
export { deliveryReading, runReading, progressReading, runDelta, reviewRoundsEvent } from './supervisor-summary/readings.mjs'
export { summarisePreview } from './supervisor-summary/preview.mjs'
export { remainingBudget } from './supervisor-summary/budget.mjs'

/*
 * What the top-level supervisor is shown.
 *
 * A model deciding what to do next needs the shape of a run, not its bytes:
 * the first live sessions handed it 283 KB run views and 300–490 KB prompts.
 * Everything here is a summary with an explicit path to detail — `get_step`
 * for a turn's prompt, response and output; `get_file` for an issue file —
 * so nothing is hidden, only deferred.
 */

/** A run of a packed issue, read from its bundle's record (`record` is run.json): no steps, its ending and its delivery. */
export function summarisePackedRun ({ runId, project, issueId, record }) {
  return { runId, project, issueId, packed: true, actions: [], status: record.status, outcome: record.outcome ?? null, blockedReason: record.blockedReason ?? null,
    budgets: record.budgets ?? null, modelSubstitutions: record.modelSubstitutions ?? [], reviewRounds: record.reviewRounds ?? [],
    landed: record.landed ?? null, reconciliation: decidedReconciliation(record.reconciliations), artifactApplication: record.artifactApplication ?? null,
    delivery: record.delivery ? { action: record.delivery.action, completedAt: record.delivery.completedAt, application: record.delivery.application ?? null } : null,
    integration: record.integration ? { mergeCommit: record.integration.mergeCommit ?? null } : null,
    note: 'The issue is archived and packed; its steps are in the bundle (restore the issue to read them).' }
}

/** A run, as the supervisor needs it. `detail` is the panel's full run view. */
export function summariseRun (detail) {
  if (!detail || typeof detail !== 'object') return detail
  const steps = (detail.timeline ?? []).map((turn) => ({
    step: turn.number,
    stepId: turn.stepId,
    role: turn.role,
    round: turn.round,
    attempt: turn.attempt,
    isRepair: turn.isRepair || false,
    durationMs: turn.timing?.durationMs ?? null,
    outputValid: turn.output?.valid ?? null,
    outputError: turn.output?.error ?? null,
    verdict: turn.verdict ?? null,
    findings: (turn.findings ?? []).map((f) => ({ id: f.id, severity: f.severity, blocking: f.blocking })),
    revision: turn.revision ? turn.revision.slice(0, 23) : null,
    usage: turn.usage ?? null
  }))
  const closure = detail.closure
    ? {
        revision: detail.closure.revision,
        verificationLevel: detail.closure.verificationLevel,
        authorised: detail.closure.authorised,
        conditions: detail.closure.conditions,
        residualRisks: (detail.closure.residualRisks ?? []).map((r) => ({ id: riskId(r.description), accepted: r.accepted ?? null, ...(r.acceptance ? { acceptance: r.acceptance } : {}), relatesTo: r.relatesTo ?? null, description: clip(r.description, 300) })),
        ...(detail.closure.acceptedCheckRisk ? { acceptedCheckRisk: detail.closure.acceptedCheckRisk } : {})
      }
    : null
  return {
    runId: detail.runId,
    supervisorLaunchId: detail.supervisorLaunchId ?? null,
    ...(detail.startOverlap ? { startOverlap: detail.startOverlap } : {}),
    issue: detail.issue,
    playbook: detail.playbook,
    status: detail.status,
    outcome: detail.outcome,
    result: detail.result ?? null,
    resultReason: detail.resultReason ?? null,
    artifactApplication: detail.artifactApplication ?? null,
    landed: detail.landed ?? null,
    reconciliation: decidedReconciliation(detail.reconciliations),
    reconcilePending: detail.reconcilePending === true,
    ...(detail.acceptCheck ? { acceptCheck: detail.acceptCheck } : {}),
    ...(detail.checkAcceptanceRequest ? { checkAcceptanceRequest: detail.checkAcceptanceRequest } : {}),
    ...(detail.checkAcceptanceRefusal ? { checkAcceptanceRefusal: detail.checkAcceptanceRefusal } : {}),
    blockedReason: detail.blockedReason ?? null,
    pause: detail.pause ?? null,
    ownerInput: detail.ownerInput ?? null,
    // Verbatim: the words and parts the run explanation's `next` gives a person.
    ...(detail.explanation?.splitSuggestion ? { splitSuggestion: detail.explanation.splitSuggestion } : {}),
    failure: detail.failure ?? null,
    modelSubstitutions: detail.modelSubstitutions ?? [],
    modelFallbackChecks: (detail.modelFallbackChecks ?? []).map(c => ({ at: c.at, role: c.role, model: c.model, launchReady: c.result?.launchReady })),
    recovery: detail.recovery?.required ? detail.recovery : null,
    phase: detail.phase ?? null,
    checksVerdict: checksVerdict(detail),
    currentWindow: detail.currentWindow ? {id:detail.currentWindow.id,capturedAt:detail.currentWindow.capturedAt,source:detail.currentWindow.source,coverage:detail.currentWindow.coverage} : null,
    reportDisposition: detail.reportDisposition ? {...detail.reportDisposition,response:clip(detail.reportDisposition.response,3000)} : null,
    autoStart: detail.autoStart ?? null,
    release: detail.release ? releaseSummary(detail.release) : null,
    productionRelease: detail.productionRelease ? releaseSummary(detail.productionRelease) : null,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt ?? null,
    budgets: detail.budgets ?? null,
    metrics: detail.metrics ?? null,
    reviewRounds: detail.reviewRounds ?? [],
    ...(detail.extensionDenied ? { extensionDenied: detail.extensionDenied } : {}),
    currentRevision: detail.currentRevision ?? null,
    approvals: (detail.approvals ?? []).map((a) => ({ role: a.role, step: a.step, appliesToCurrentRevision: a.appliesToCurrentRevision })),
    outstandingFindings: (detail.outstandingFindings ?? []).map((f) => ({ id: f.id, severity: f.severity, blocking: f.blocking, source: f.source ?? null, description: clip(f.description, 200) })),
    checkResults: (detail.checkResults ?? []).map(c => checkSummary(c)),
    closure,
    delivery: detail.delivery
      ? { action: detail.delivery.action, completedAt: detail.delivery.completedAt, artifactRef: detail.delivery.artifactRef, bytes: detail.delivery.bytes ?? null, verified: detail.delivery.action === 'apply-to-source' ? detail.delivery.application?.verified === true : detail.delivery.reconstruction?.verified ?? null, application: detail.delivery.application ?? null, error: detail.delivery.error ?? null }
      : null,
    integration: detail.integration
      ? { phase: detail.integration.phase ?? null, targetBranch: detail.integration.targetBranch, mergeCommit: detail.integration.mergeCommit, approvedBy: detail.integration.approvedBy, error: detail.integration.error ?? null, warning: detail.integration.warning ?? null, staleCheckouts: (detail.integration.worktrees?.stale ?? []).map((x) => ({ worktree: x.worktree, error: x.error, remedy: x.remedy ?? null })) }
      : null,
    workspace: detail.workspace ?? null,
    diagnostics: detail.diagnostics ?? null,
    active: detail.active ?? [],
    actions: detail.actions ?? [],
    // The same list under its older name: a session already running was told to read it.
    supportedActions: detail.actions ?? [],
    steps,
    detail: 'Each step\'s prompt, response and structured output: get_step {project, issueId, runId, step}.'
  }
}

/** One turn in full: what was asked, what came back, what the engine made of it. */
export function summariseStep (detail, number, response) {
  const turn = (detail.timeline ?? []).find((t) => String(t.number).padStart(3, '0') === String(number).padStart(3, '0'))
  if (!turn) return null
  return {
    step: turn.number,
    stepId: turn.stepId,
    role: turn.role,
    round: turn.round,
    attempt: turn.attempt,
    participant: turn.participant ?? null,
    timing: turn.timing ?? null,
    prompt: turn.prompt ? { source: turn.prompt.source?.kind ?? null, by: turn.prompt.source?.by ?? null, appended: (turn.prompt.appended ?? []).map((a) => a.reason), rendered: clip(turn.prompt.rendered, 16000), originalChars: turn.prompt.rendered?.length ?? 0, truncated: (turn.prompt.rendered?.length ?? 0) > 16000 } : null,
    response: clip(response ?? '', 60000),
    output: turn.output ?? null,
    findings: turn.findings ?? [],
    revision: turn.revision ?? null,
    usage: turn.usage ?? null
  }
}

/** An issue with its material clipped, and its runs summarised to a line each. */
export function summariseIssue ({ issue, reports, runs }) {
  return {
    issue: {
      id: issue.id, name: issue.name, project: issue.project, status: issue.status, archived: issue.archived,
      openedOn: issue.openedOn, openedBy: issue.openedBy ?? null, report: issue.report ?? null, path: issue.path, disposition: issue.disposition ?? null,
      // The latest triage's sizing: size, each seat's sentence, the modules and the recommended playbook.
      sizing: issue.sizing ?? null,
      ...(issue.repeats ? { repeats: issue.repeats } : {}), ...(issue.repeatLookup ? { repeatLookup: issue.repeatLookup } : {}), ...(issue.sameTitleAs ? { sameTitleAs: issue.sameTitleAs } : {}),
      // How often the fault was reported again while this issue was open (report-occurrences.mjs); texts are on the issue page.
      ...(issue.occurrences?.count ? { occurrences: { count: issue.occurrences.count, firstAt: issue.occurrences.firstAt ?? null, lastAt: issue.occurrences.lastAt ?? null } } : {}),
      // Never clipped: a risk's text, like its id, names it in acceptRisks.
      unacceptedRisks: issue.unacceptedRisks ?? null, acceptedRisks: issue.acceptedRisks ?? [],
      steps: (issue.steps ?? []).map((s) => ({ number: s.number, slug: s.slug, files: (s.files ?? []).map((f) => f.name) })),
      ...(issue.archivedNotes?.length ? { archivedNotes: issue.archivedNotes.map((n) => ({ text: clip(n.text, 2000), at: n.at })) } : {})
    },
    reports: (reports ?? []).map((r) => ({ step: r.step, name: r.name, text: clip(r.text, 6000), truncated: typeof r.text === 'string' && r.text.length > 6000 })),
    runs: (runs ?? []).map((r) => ({ runId: r.runId, playbook: r.playbook, status: r.status, outcome: r.outcome, result: r.result ?? null, blockedReason: r.blockedReason, startedAt: r.startedAt, endedAt: r.endedAt, steps: r.steps, workspaceState: r.workspaceState ?? null })),
    detail: 'Full file text: get_file {project, issueId, step, name}. Full run: get_run; one turn: get_step.'
  }
}
