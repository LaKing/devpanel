// What the recorded steps say about review rounds and the plan: decided rounds, the current and the approved plan,
// release assessments.
import { summariseReview, reviewProblem, criterionIds } from './findings.mjs'

// --- prompt rendering -------------------------------------------------------

/**
 * The plan as it stands, and the plan the auditor approved.
 *
 * `steps.plan.response` is the FIRST draft and never changes; after a revision
 * it is the superseded plan, and a step that reads it works from the wrong
 * document. So the plan is derived from what was recorded:
 *
 *   current   the latest author artifact produced before any candidate existed
 *   approved  the author artifact examined by the approving plan review — the
 *             last such artifact recorded before a plan-stage review that
 *             returned approved with nothing substantial; null until then
 *
 * Both name their steps, so the tie between plan and audit is inspectable.
 */
/*
 * Review rounds for the top-level supervisor's non-convergence wake (docs/top-level-supervisor.md
 * "When a review loop does not converge"). plan() reports the rounds it decided (`decided`); a round
 * counts once the engine has moved past it: its next step is not in the same phase and round (a repair,
 * re-review, recheck or the round's own check) and no check is running on the revision it reviewed. A
 * plan review names no revision, so a running check never holds it.
 */
export function settledRounds (decided, next, { checkingRevision = null } = {}) {
  const openRound = next && ['turn', 'diagnostic', 'checks'].includes(next.kind) && next.phase?.id ? { phase: next.phase.id, round: next.round } : null
  return decided.filter((row) => !(openRound && openRound.phase === row.phase && openRound.round === row.round) &&
    !(checkingRevision != null && row.reviewed === checkingRevision))
}

export const reviewRoundKey = (windowResetAfter, phase, round) => `${windowResetAfter ?? -1}:${phase}:${round}`

/**
 * The run's recorded rounds with the newly settled ones appended, once each: a round is keyed by
 * restart window, loop and round, so a replay, a resumed loop or Continue's reopened round adds no
 * second row. A key in `baseline` (decided before this run was first loaded with this code) is never
 * recorded. `nonApproving` counts the loop's recorded rounds that did not pass, across restart windows.
 */
export function appendReviewRounds (existing = [], rows, { windowResetAfter = null, baseline = [], at = new Date().toISOString() } = {}) {
  const list = [...existing]
  const added = []
  for (const row of rows) {
    const key = reviewRoundKey(windowResetAfter, row.phase, row.round)
    if (baseline.includes(key) || list.some((r) => r.key === key)) continue
    const ofPhase = list.filter((r) => r.phase === row.phase)
    const entry = { key, window: windowResetAfter ?? -1, ...row, ordinal: ofPhase.length + 1,
      ...(row.approved ? {} : { nonApproving: ofPhase.filter((r) => !r.approved).length + 1 }), decidedAt: at }
    list.push(entry)
    added.push(entry)
  }
  return { list, added }
}

export function planOf (steps, outputs, policy) {
  let current = null
  let approved = null
  for (const s of steps) {
    if (s.revision) break                       // the first candidate ends the plan stage
    const out = outputs[s.number]
    if (!out?.valid) continue
    if (out.contract === 'authorArtifact' || out.contract === 'documentArtifact' || out.contract === 'singleSeatResult') current = { response: s.response ?? '', step: s.number, stepId: s.stepId }
    if (out.contract === 'reviewResult' && current) {
      const review = summariseReview(out.output, policy)
      if (review.verdict === 'approved' && !review.substantial) approved = { ...current, approvedByStep: s.number }
    }
  }
  return {
    current: current?.response ?? null,
    currentStep: current?.step ?? null,
    approved: approved?.response ?? null,
    approvedStep: approved?.step ?? null,
    approvedByStep: approved?.approvedByStep ?? null
  }
}

/** The plan of a run, by the rule its kind of run uses. */
export const planOfRun = (snapshot, steps, outputs) => snapshot.tactic ? tacticalPlan(snapshot, steps, outputs) : planOf(steps, outputs, snapshot.reviewPolicy)

function tacticalPlan (snapshot, steps, outputs) {
  const drafts=steps.filter(s => s.phase === 'plan-review' && outputs[s.number]?.valid && outputs[s.number]?.contract === 'authorArtifact')
  const draft=drafts.at(-1)
  if(!draft)return {current:null,approved:null}
  const auditors=Object.keys(snapshot.participants).filter(r=>r.startsWith('auditor-'))
  const approved=auditors.every(role=>{
    const audit=steps.filter(s=>s.phase===draft.phase&&s.round===draft.round&&s.role===role&&s.number>draft.number).at(-1)
    const out=audit&&outputs[audit.number]
    return out?.valid&&out.output.verdict==='approved'&&!reviewProblem(out.output,snapshot.reviewPolicy,[],false,criterionIds(steps,outputs))
  })
  return {current:draft.response,currentStep:draft.number,approved:approved?draft.response:null,approvedStep:approved?draft.number:null}
}

export function releaseAssessmentAccepted (record) {
  if (!record?.valid) return false
  const out = record.output
  if (!['releaseAssessment', 'investigationResult'].includes(record.contract)) return false
  if (out.openQuestions?.length) return false
  if (record.contract === 'investigationResult') return out.findings?.length === 0
  return out.verdict === 'approved' && !out.findings.some(f => f.blocking || ['major','critical'].includes(f.severity))
}
