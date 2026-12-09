// What a review, a triage and a confirmation must say, and which findings stand: the policy the replay and the
// engine's review and closure parts read.

export function isSubstantial (findings, policy) {
  return (findings ?? []).some((f) =>
    policy.substantial.anyOf.some((rule) =>
      (rule.blocking === undefined || rule.blocking === f.blocking) &&
      (rule.severity === undefined || rule.severity.includes(f.severity))))
}

/**
 * Findings raised while the plan was under review, before any candidate existed.
 *
 * These are commitments the approved plan carries. A reviewer of the
 * implementation is handed them and must say what became of each, because an
 * approved plan does not make an implementation that quietly dropped one of its
 * fixes acceptable. Deduplicated by id, the latest description wins.
 */
export function planFindings (steps, outputs, policy) {
  const byId = new Map()
  for (const s of steps) {
    if (s.revision) break                       // the first candidate ends the plan stage
    const out = outputs[s.number]
    if (out?.contract !== 'reviewResult' || !out.valid) continue
    for (const f of out.output.findings ?? []) {
      if (!isSubstantial([f], policy)) continue
      byId.set(f.id, { ...f, source: 'plan-review', raisedInStep: s.number, round: s.round })
    }
  }
  return [...byId.values()]
}

/**
 * Findings an automatic return to review (engine.returnToReview) carried: one
 * blocking finding per criterion the closure confirmation left unmet. They are
 * kept on the return's decision step, so replay derives them like the rest.
 */
export const closureFindings = (steps) => steps
  .filter((s) => s.role === 'operator' && s.decision?.automatic && s.decision.key?.endsWith(':return'))
  .flatMap((s) => (s.decision.findings ?? []).map((f) => ({ ...f, source: 'closure-confirmation', raisedInStep: s.number })))

/**
 * The findings an implementation review must give a disposition for: the plan
 * findings and every closure finding raised so far.
 */
export const priorFindings = (steps, outputs, policy) => [...planFindings(steps, outputs, policy), ...closureFindings(steps)]

/**
 * The prior findings that bind the review recorded as step `number`: a review
 * recorded before a return was never asked about its findings, so replay does
 * not ask either.
 */
export const priorBefore = (prior, number) => prior.filter((f) => f.source !== 'closure-confirmation' || Number(f.raisedInStep) < Number(number))

/**
 * Whether a run's closure confirmation must classify unmet criteria: only the
 * code tactics whose unmet confirmation can go back to review, and only when
 * the snapshot's contract defines `unmet` (a run resolved before it replays as
 * it was recorded).
 */
export const classifiesUnmet = (snapshot) => ['implementation', 'plan-and-implement'].includes(snapshot.tactic) &&
  Boolean(snapshot.contracts?.defs?.closureConfirmation?.properties?.criteria?.items?.properties?.unmet)

/** Unmet criteria the engine returns to the author rather than to the operator. */
export const RETURNABLE = ['missing-work', 'missing-evidence']

export const MAX_CLOSURE_RETURNS = 2

/** Further turns the engine gives a single seat whose check failed or whose task it called unfinished (workerReturn). */
export const MAX_WORKER_RETURNS = 2

/** Why a closure confirmation cannot be accepted as it stands, or null. */
export function confirmationProblem (output) {
  const criteria = output?.criteria ?? []
  const unclassified = criteria.filter((c) => c.met === false && !c.unmet).map((c) => c.id)
  if (unclassified.length) return `unmet criteria ${unclassified.join(', ')} carry no classification: give each one \`unmet\` — missing-work or missing-evidence (the author can still fix it; the run goes back to review), or live-checkout, owner-gate, authorization or requirement-conflict (only the operator can)`
  const contradictory = criteria.filter((c) => c.met === true && c.unmet).map((c) => c.id)
  if (contradictory.length) return `criteria ${contradictory.join(', ')} are met but carry \`unmet\`; remove it, or mark them met false`
  return null
}

/**
 * Summarise a review, folding in the plan findings it left unresolved.
 *
 * A plan finding the reviewer marks `deferred` is still open work: it keeps its
 * severity, so it counts as substantial exactly as a fresh finding would. That is
 * what makes "approved, but P1 is deferred" a contradiction the engine repairs
 * rather than a closure the engine has to catch later.
 */
export const summariseReview = (output, policy, prior = []) => {
  const dispositions = new Map((output.priorFindings ?? []).map((d) => [d.id, d]))
  const deferred = prior
    .filter((f) => dispositions.get(f.id)?.disposition === 'deferred')
    .map((f) => ({ ...f, disposition: 'deferred', dispositionReason: dispositions.get(f.id).reason ?? null }))
  const findings = [...(output.findings ?? []), ...deferred]
  return {
    verdict: output.verdict,
    revision: output.artifactRevision,
    findings,
    substantial: isSubstantial(findings, policy),
    deferred
  }
}

/**
 * Why a triage's autonomy verdict contradicts itself, or null.
 *
 * The verdict decides whether a run starts work at all, so its parts must agree:
 * questions belong only to needs-owner-input, a split only to too-large, and a
 * run that will not start writes no first assignment. A triage recorded under
 * an older contract has no verdict and nothing to check.
 */
export function triageProblem (output) {
  const a = output?.autonomy
  if (!a || output.fit === false) return null
  const questions = a.questions?.length ?? 0
  const parts = a.split?.length ?? 0
  if (a.verdict === 'autonomous' && (questions || parts)) return 'autonomy.verdict "autonomous" carries questions or a split; a run that starts asks nothing. Decide the technical questions in the first handoff, or change the verdict'
  if (a.verdict === 'needs-owner-input' && (!questions || parts)) return 'autonomy.verdict "needs-owner-input" needs autonomy.questions (what only the owner can decide) and no split'
  if (a.verdict === 'too-large' && (parts < 2 || questions)) return 'autonomy.verdict "too-large" needs autonomy.split with at least two parts and no questions'
  if (a.verdict !== 'autonomous' && output.firstHandoff) return `autonomy.verdict "${a.verdict}" ends the run after triage; omit firstHandoff`
  if (a.verdict !== 'autonomous' && output.suggestion && output.suggestion.action !== 'needs-input') return `autonomy.verdict "${a.verdict}" asks the owner first; suggestion.action must be needs-input`
  const unworded = (output.acceptanceCriteria ?? []).filter((c) => c.outsideChecks?.handling === 'reworded' && !c.outsideChecks.original?.trim()).map((c) => c.id)
  if (unworded.length) return `acceptanceCriteria ${unworded.join(', ')} are reworded for the checks (outsideChecks.handling "reworded") without outsideChecks.original; keep the requested wording there`
  if (a.verdict === 'autonomous' && output.suggestion?.action === 'needs-input') return 'suggestion.action "needs-input" contradicts autonomy.verdict "autonomous"; a run that needs the owner first is needs-owner-input'
  const ids = (a.questions ?? []).map((q) => q.id)
  const repeated = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
  if (repeated.length) return `autonomy.questions repeats ${repeated.join(', ')}; give each question its own id`
  return null
}

/** The brief's acceptance criteria: those of the latest valid triage, or none. */
export const acceptanceCriteriaOf = (steps, outputs) =>
  steps.map((s) => outputs[s.number]).filter((o) => o?.valid && o.contract === 'triageResult').at(-1)?.output?.acceptanceCriteria ?? []

export const criterionIds = (steps, outputs) => new Set(acceptanceCriteriaOf(steps, outputs).map((c) => c.id))

/** Why a review cannot be accepted as it stands, or null. */
export function reviewProblem (output, policy, prior, expectsPrior, criteria = new Set()) {
  if (expectsPrior && prior.length) {
    const ids = (output.priorFindings ?? []).map((d) => d.id)
    const duplicated = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
    if (duplicated.length) {
      // Two dispositions for one finding is not a disposition. Picking either
      // would let "deferred and addressed" read as addressed.
      return `priorFindings lists ${duplicated.join(', ')} more than once; give exactly one disposition per finding id`
    }
    const given = new Set(ids)
    const missing = prior.filter((f) => !given.has(f.id)).map((f) => f.id)
    if (missing.length) {
      return `priorFindings must state a disposition (addressed, deferred or withdrawn) for every prior finding supplied in the context (plan review or closure return); missing: ${missing.join(', ')}`
    }
  }
  // A finding against one of the brief's criteria is the auditor saying the
  // work is not done, whatever severity it was given; approving beside it is a
  // contradiction, like approving with a deferred plan finding. Only the
  // brief's own criteria count: an auditor does not invent one. Severity is
  // deliberately not a gate here: whether a criterion holds and how bad the
  // defect is are separate questions. Wording-slip rounds are prevented where
  // the criteria are written (the triage/orient prompts refuse chore criteria).
  const contradicting = (output.findings ?? []).filter((f) => f.contradicts !== undefined)
  const invented = contradicting.filter((f) => !criteria.has(f.contradicts))
  if (invented.length) {
    const known = criteria.size ? [...criteria].join(', ') : 'none'
    return `findings ${invented.map((f) => `${f.id} (contradicts "${f.contradicts}")`).join(', ')} name no acceptance criterion of the brief (${known}); name one of them, or drop contradicts and keep the finding's own severity`
  }
  const unblocked = contradicting.filter((f) => f.blocking !== true || output.verdict === 'approved')
  if (unblocked.length) {
    return `${unblocked.map((f) => `${f.id} records that the artifact contradicts acceptance criterion ${f.contradicts}`).join('; ')}: such a finding is blocking whatever its severity, and verdict "approved" cannot accompany it. Set blocking true and return changes-needed, or remove the finding if the artifact meets the criterion`
  }
  // A finding that sends the author around must say what it violates and
  // where. Without both it is an opinion, and the round trip it costs is not
  // justified; the reviewer is asked to cite or downgrade.
  const uncited = (output.findings ?? [])
    .filter((f) => isSubstantial([f], policy))
    .filter((f) => !(typeof f.criterion === 'string' && f.criterion.trim()) || !(typeof f.location === 'string' && f.location.trim()))
    .map((f) => f.id)
  if (uncited.length) {
    return `substantial findings must cite the governing criterion (\`criterion\`: the acceptance criterion, invariant or plan commitment violated) and a \`location\`; missing on ${uncited.join(', ')}. Cite both, or downgrade the finding to minor/info with blocking false`
  }
  const review = summariseReview(output, policy, prior)
  if (review.verdict === 'approved' && review.deferred.some((f) => isSubstantial([f], policy))) {
    return `verdict "approved" contradicts priorFindings: ${review.deferred.map((f) => f.id).join(', ')} deferred while still substantial. Mark each addressed, withdraw it with a reason, or return changes-needed`
  }
  if (review.verdict === 'approved' && review.substantial) {
    return 'verdict "approved" contradicts the findings: a substantial finding is listed. Either downgrade the finding or return changes-needed'
  }
  if (review.verdict === 'changes-needed' && !review.substantial) {
    return 'verdict "changes-needed" contradicts the findings: none is substantial. Either mark a finding blocking/major or return approved'
  }
  return null
}

/** The revision recorded by the last step before `step`, or null. */
export function revisionBefore (steps, step) {
  let last = null
  for (const s of steps) {
    if (s.number === step.number) break
    if (s.revision) last = s.revision
  }
  return last
}

/**
 * The finding ids round `last` of a loop names that an earlier round had closed.
 * Nothing records a closure, so it is derived: a round closes an id when every
 * seat that has named it reviewed that round and no seat names it as substantial
 * (a seat that did not review has closed nothing). Ids compare exactly: seats
 * prefix theirs, so one seat's id is not another's. An id stays reopened for as
 * long as it stays open afterwards.
 *
 * @param rounds per round, Map(seat → Set(substantial finding id))
 */
export function reopenedFindings (rounds, last) {
  const reporters = new Map()
  const closed = new Set()
  for (const seats of rounds.slice(0, last)) {
    const named = new Set([...seats.values()].flatMap((ids) => [...ids]))
    for (const [id, by] of reporters) {
      if (!named.has(id) && [...by].every((seat) => seats.has(seat))) closed.add(id)
    }
    for (const [seat, ids] of seats) {
      for (const id of ids) reporters.set(id, (reporters.get(id) ?? new Set()).add(seat))
    }
  }
  return [...new Set([...rounds[last].values()].flatMap((ids) => [...ids]))].filter((id) => closed.has(id))
}
