import { continueUnavailable, CONTINUABLE_BLOCKS, reconcilePending, resumeUnavailable } from './run-control.mjs'
import { acceptedRiskWords, refusedAcceptance } from './run-result.mjs'
import { openCleanup } from './cleanup-barrier.mjs'
import { riskStatement } from './residual-risks.mjs'
import { ignoredSelftests, ignoredWords } from './selftest-history.mjs'
import { plural, firstLine, keptNames } from './run-explanation/words.mjs'
import { cycleWaitStanding, cycleRunStanding, standingOf } from './run-explanation/standing.mjs'
export { briefWords, mergeSummary } from './run-explanation/words.mjs'

// Where a run stands, in words a person reads once and acts on.
//
// Every other field on a run is a record: a status, a reason code, closure
// conditions keyed by name. Those stay the source of truth and stay on screen
// under "technical details". This module only translates them:
//
//   headline  what happened, in one short line
//   detail    why, in a sentence or two, using the run's own evidence where it
//             has any (the coordinator's reasoning)
//   cause     the recorded error text, verbatim, when there is one: evidence
//             for whoever fixes it, shown apart from the explanation
//   kept      what survives, so nobody fears that pressing a button loses work
//   next      what a person can do about it
//   unmet     the specific things that were not satisfied, each with evidence
//   tone      progress | waiting | success | warning | error | neutral
//   unacceptedRisks  what a `resolved` disposition would refuse on, each risk with
//             what names it in acceptRisks, and the choices; absent when nothing is
//   splitSuggestion  the suggestion `next` carries when the run looks larger than one
//             run, with its candidate parts; absent otherwise
//
// It never decides anything. Actions a page may offer come from the run's
// supportedActions; `next` names them in prose and a page shows the buttons.

/** The resumes and Continues that raised a limit. Only those two write limits, and only when told to (engine.continuationLimits). */
export function limitRaises (run) {
  const raised = ({ previousLimits: before, limits }) => Object.entries(limits ?? {}).some(([key, value]) => Number.isFinite(before?.[key]) && value > before[key])
  return [...(run.resumeHistory ?? []), ...(run.continueHistory ?? [])].filter(raised)
}

/*
 * A run that is larger than one run, read off its own record: stopped where
 * another round is on offer, limits raised by hand at least once (a Resume's own
 * extra round raises none), open findings to offer as parts, and new findings that
 * keep naming the same things. It suggests and acts on nothing, and no button
 * splits a run after triage, so the words send a person to what does exist.
 */
function splitSuggestion (run, outputs) {
  if (run.status !== 'blocked' || run.landed || reconcilePending(run) || openCleanup(run).length) return null
  if (!['budget-exhausted', 'rounds-exhausted', ...CONTINUABLE_BLOCKS].includes(run.blockedReason)) return null
  if (resumeUnavailable(run) && continueUnavailable(run)) return null
  const open = run.outstandingFindings ?? []
  const raises = limitRaises(run)
  if (!open.length || !raises.length) return null
  const theme = keptNames(run, outputs, Math.min(...raises.map((r) => Date.parse(r.at))))
  if (!theme.length) return null
  const parts = open.map((f) => ({ id: f.id ?? null, description: firstLine(f.description, 160) || null, criterion: f.criterion ?? null, location: f.location ?? null }))
  const listed = parts.map((p) => [p.id, p.description].filter(Boolean).join(': ')).join('; ')
  const text = `Limits were raised by hand ${plural(raises.length, 'time')} and new findings keep naming ${theme.map((name) => firstLine(name, 80)).join(', ')}, so this may be larger than one run. Consider splitting the issue rather than one more round: no button does that here, so open each part as a new issue and record the split disposition on this one. Candidate parts, from the open findings: ${listed.replace(/\.$/, '')}.`
  return { text, parts, theme, limitRaises: raises.length }
}

/** Where a run stands, for a person. See the header for the fields. */
export function explainRun (run, { outputs = {}, active = [], ownership = null, acceptedRisks = [], liveCheckSince = null } = {}) {
  if (!run) return null
  // A Full verification run (full-verification-run.mjs): the cycle's standing, from what the run mirrored of its record.
  if (run.engineProgram === 'full-verification') return cycleRunStanding(run)
  // An operator's write on a run that is not running (finalize or reconcile of a blocked run, integrate, apply-artifact)
  // waiting for a full verification: the wait is what the run is doing now, whatever its status says.
  if (run.cycleWait && run.status !== 'running') return { ...cycleWaitStanding(run.cycleWait), status: run.status }
  const standing = withReleaseCoverage(run, withSplitSuggestion(run, explainStanding(run, { outputs, active, ownership, liveCheckSince }), outputs, ownership))
  const unaccepted = riskStatement(run, acceptedRisks)
  if (!unaccepted) return standing
  const n = unaccepted.risks.length
  const choice = `${plural(n, 'residual risk')} ${n === 1 ? 'is' : 'are'} unaccepted: to record resolved, accept ${n === 1 ? 'it' : 'each'} with a reason; otherwise record partially-resolved.`
  return { ...standing, next: [standing.next, choice].filter(Boolean).join(' '), unacceptedRisks: unaccepted }
}

/*
 * What a Staging run's release carried of the delivered runs (staging-coverage.mjs),
 * however it ended: a red release's failure belongs to the same runs. The field holds
 * all of them; the sentence the first few.
 */
function withReleaseCoverage (run, standing) {
  const coverage = run.release?.coverage
  if (!coverage) return standing
  const add = (words) => [standing.detail, words].filter(Boolean).join(' ')
  if (coverage.error) return { ...standing, detail: add(`What this release carried could not be recorded: ${coverage.error}.`) }
  const covered = coverage.covered ?? []
  const indeterminate = coverage.indeterminate ?? []
  const names = (list) => `${list.slice(0, 20).map((e) => `${e.runId} (${e.issueId})`).join(', ')}${list.length > 20 ? ` and ${list.length - 20} more` : ''}`
  const words = [
    covered.length ? `This release carried ${names(covered)}.` : 'This release carried no delivered run that was waiting.',
    indeterminate.length ? `Indeterminate, so not covered: ${names(indeterminate)}.` : null
  ].filter(Boolean).join(' ')
  return { ...standing, detail: add(words), releaseCoverage: {
    covered: covered.map((e) => ({ issueId: e.issueId, runId: e.runId })),
    indeterminate: indeterminate.map((e) => ({ issueId: e.issueId, runId: e.runId, reason: e.reason }))
  } }
}

function withSplitSuggestion (run, standing, outputs, ownership) {
  const split = ownership?.state === 'owner-unknown' ? null : splitSuggestion(run, outputs)
  return split ? { ...standing, next: [standing.next, split.text].filter(Boolean).join(' '), splitSuggestion: split } : standing
}

/*
 * The record of an accepted check risk, or of an acceptance asked for and not
 * (yet) given, whatever else stopped the run. Only closure.acceptedCheckRisk
 * reads as accepted: a request or a refusal says the opposite.
 */
function withAcceptance (run, standing) {
  const add = (words) => [standing.detail, words].filter(Boolean).join(' ')
  const accepted = run.closure?.acceptedCheckRisk
  if (accepted) {
    const headline = run.status === 'completed' ? `${standing.headline}, with accepted check failures` : standing.headline
    return { ...standing, headline, detail: add(`${acceptedRiskWords(accepted)} The checks did not pass, so this is not verified.`) }
  }
  const asked = run.checkAcceptanceRequest
  if (asked) {
    return { ...standing, detail: add(`${asked.by} asked to accept the failed checks ${asked.failures.map((f) => f.key).join(', ')}. Nothing is accepted yet: that waits for the coordinator to confirm this version.`) }
  }
  const refused = refusedAcceptance(run)
  if (refused) {
    const criteria = refused.criteria?.length ? ` Not confirmed: ${refused.criteria.map((c) => `${c.id}${c.evidence ? ` (${firstLine(c.evidence)})` : ''}`).join(', ')}.` : ''
    return { ...standing, headline: 'Check result not accepted: the coordinator did not confirm', detail: add(`${refused.by} asked to accept ${refused.failures.map((f) => f.key).join(', ')}; nothing was accepted or delivered, because ${refused.because}.${criteria}`) }
  }
  return standing
}

function explainStanding (run, options) {
  return withIgnoredSelftests(run, withAcceptance(run, standingOf(run, options)))
}

/** A selftest failure the gate passed over is named however the run stands: it may be a real regression. */
function withIgnoredSelftests (run, standing) {
  const ignored = ignoredSelftests(run)
  if (!ignored.length) return standing
  return { ...standing, detail: [standing.detail, ...ignored.map(ignoredWords)].filter(Boolean).join(' ') }
}
