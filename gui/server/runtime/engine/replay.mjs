// The replay: the next turn is derived from the recorded steps, never read from a stored cursor (plan).
import { planOf as releasePlanOf } from '../../config/release-plan.mjs'
import { triageDispositionProblem } from '../triage-sizing.mjs'
import { diagnosticRequestProblem } from '../diagnostic-drive.mjs'
import { priorFindings, criterionIds, revisionBefore, triageProblem, classifiesUnmet, confirmationProblem, reviewProblem, priorBefore, summariseReview, isSubstantial, reopenedFindings } from './findings.mjs'
import { nextStreak, REPEATED_CHECK_LIMIT } from '../repeated-checks.mjs'
import { decisionsOf, turnOf, attemptsOf, terminal, turnKey, returnKey, pause, renderQuestion, continueKey, drivesIgnoring } from './steps.mjs'
import { modulesApproved, isFull, checksAfterApproval } from './check-schedule.mjs'
import { evaluate } from './expressions.mjs'

/**
 * Where are we? A pure function of the snapshot and what has been recorded.
 */
export function plan (snapshot, steps, outputs, { skip = null, checkResults = [], notice = null, diagnostics = [], decided = null } = {}) {
  const policy = snapshot.reviewPolicy
  const maxRepair = policy.protocolRepair.maxAttempts
  const prior = priorFindings(steps, outputs, policy)
  const criteria = criterionIds(steps, outputs)
  const decisions = decisionsOf(steps)
  // The answer to a question is the operator step recorded AFTER the step that
  // asked it. An older answer to the same key belongs to an earlier asking.
  const answerAfter = (key, stepNumber) => decisions.find((d) => d.key === key && d.step > stepNumber) ?? null
  // Modules timing approved: a round's check records are those of its own recording instance.
  // `s` is the revision-carrying step the round's reviews examined; its instance began at
  // `from`, the first step of the unbroken run of steps carrying the same fingerprint (a
  // fingerprint change or a delivery return breaks it). A record counts when its fingerprint
  // matches and it names a step of that instance, or names none while that instance is the
  // run's current one (no later step carries a revision). Other targets read every record of
  // the fingerprint, as before.
  const byModulesRecording = modulesApproved(snapshot)
  const latestRecording = steps.findLast((x) => x.revision) ?? null
  const recordingOf = (t) => {
    const first = t.reviews[0]?.r.done
    if (!byModulesRecording || !first || !t.reviewed) return null
    const s = steps.findLast((x) => x.number < first.number && x.revision)
    if (!s || s.revision !== t.reviewed) return null
    let from = s.number
    for (let i = steps.indexOf(s) - 1; i >= 0; i--) {
      const x = steps[i]
      if (x.decision?.deliveryReturn != null) break
      if (x.revision) { if (x.revision !== s.revision) break; from = x.number }
    }
    return { recordedBy: s.number, from, current: latestRecording?.number === s.number }
  }
  const ofRecording = (revision, recording) => checkResults.filter((c) => c.revision === revision &&
    (!recording || (c.step != null ? c.step >= recording.from && c.step <= recording.recordedBy : recording.current)))

  const inspect = (phase, step, round, recheck = null, drive = null, diagnosticOf = null) => {
    const turn = (phase, step, round, attempt, repair = false) => turnOf(phase, step, round, attempt, repair, recheck, drive, diagnosticOf)
    const attempts = attemptsOf(steps, phase.id, step.id, round, recheck, drive, diagnosticOf)
    if (!attempts.length) return { need: turn(phase, step, round, 1) }
    const last = attempts[attempts.length - 1]
    const out = outputs[last.number]
    if (!out || out.valid !== true) {
      // A malformed result is a protocol failure: the SAME participant is asked
      // to restate. It is never routed to the author as a review finding.
      const repair = { error: out?.error ?? 'no output was recorded', classification: out?.classification ?? 'no-structured-output' }
      if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, repair) }
      return { need: terminal('protocol-blocked') }
    }
    if ((out.contract === 'authorArtifact' || out.contract === 'singleSeatResult') && out.output.basedOnRevision != null) {
      // The revision the author claims to have started from must be the one it
      // was given. A different one means it worked from something else.
      const startedFrom = revisionBefore(steps, last)
      if (startedFrom && out.output.basedOnRevision !== startedFrom) {
        const problem = `basedOnRevision ${out.output.basedOnRevision.slice(0, 23)}… is not the revision this turn started from (${startedFrom.slice(0, 23)}…); echo the revision you were given, or null when none was`
        if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, { error: problem, classification: 'contract-violation' }) }
        return { need: terminal('protocol-blocked') }
      }
    }
    // A diagnostic drive nobody has answered yet; a recorded one stays accepted on replay.
    if (out.contract === 'authorArtifact' && out.output.diagnosticDrive && !diagnostics.some((d) => d.requestStep === last.number)) {
      const problem = diagnosticRequestProblem(out.output.diagnosticDrive, { recordsRevision: step.recordsRevision === true, inLoop: Boolean(phase.loop), used: diagnostics.length })
      if (problem) {
        if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, { error: problem, classification: 'contract-violation' }) }
        return { need: terminal('protocol-blocked') }
      }
    }
    if (out.contract === 'triageResult' || out.contract === 'triageDisposition') {
      const problem = out.contract === 'triageResult' ? triageProblem(out.output) : triageDispositionProblem(out.output)
      if (problem) {
        if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, { error: problem, classification: 'contract-violation' }) }
        return { need: terminal('protocol-blocked') }
      }
    }
    if (out.contract === 'closureConfirmation' && classifiesUnmet(snapshot)) {
      const problem = confirmationProblem(out.output)
      if (problem) {
        if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, { error: problem, classification: 'contract-violation' }) }
        return { need: terminal('protocol-blocked') }
      }
    }
    if (out.contract === 'reviewResult') {
      const expected = phase.loop?.consensus ? revisionBefore(steps, last) : null
      const problem = expected && out.output.artifactRevision !== expected
        ? `artifactRevision must echo the current reviewed revision ${expected}; restate this review against that revision`
        : reviewProblem(out.output, policy, priorBefore(prior, last.number), (step.context ?? []).includes('findings.plan'), criteria)
      if (problem) {
        if (last.attempt <= maxRepair) return { need: turn(phase, step, round, last.attempt + 1, { error: problem, classification: 'contract-violation' }) }
        return { need: terminal('protocol-blocked') }
      }
    }

    return { done: last, output: out.output, contract: out.contract }
  }

  // A reconcile's drive reaches each seat that reviewed the approved revision's
  // round (engine.noticeAuditors): replay of the rounds never sees that drive.
  if (notice) {
    const phase = snapshot.phases.find((p) => p.id === notice.phase)
    const reviews = []
    for (const step of phase?.loop?.steps ?? []) {
      if (!snapshot.participants[step.role] || step.output !== 'reviewResult' || !attemptsOf(steps, phase.id, step.id, notice.round).length) continue
      const r = inspect(phase, step, notice.round, notice.revision, notice.drive)
      if (r.need) return r.need
      reviews.push({ step, done: r.done, output: r.output })
    }
    return { kind: 'notice-complete', reviews }
  }

  for (const phase of snapshot.phases) {
    // A phase guarded by the release plan (the production half of
    // staging-then-production) runs only when its plan says so.
    if (phase.when && !evaluate(phase.when, { release: releasePlanOf(snapshot) })) continue
    if (phase.step) {
      if (!snapshot.participants[phase.step.role]) continue
      // A concurrent step already chosen to run alongside (reviewBatch): look past it.
      if (skip?.has(turnKey(phase, phase.step, 0))) continue
      // Each automatic return of a single seat's work (engine.returnToWorker) gives
      // the step one more round; a phase nothing returned stays at round 0.
      const r = inspect(phase, phase.step, decisions.filter((d) => d.key === returnKey(phase)).length)
      if (r.need) return r.need
      for (const t of phase.transitions ?? []) {
        if (evaluate(t.when, { output: r.output })) {
          if (t.to === 'await-input') {
            // A designed stop for a human. Answered once, the run continues past
            // it; the answer is context for every later step (`decisions`).
            const key = `${phase.id}:${phase.step.id}:transition`
            if (answerAfter(key, r.done.number)) break
            return pause(key, renderQuestion(t.question, { output: r.output, decisions }), { askedBy: { phase: phase.id, stepId: phase.step.id, step: r.done.number } })
          }
          if (t.to === 'ask-owner') {
            // Triage judged that one run cannot finish this without the owner:
            // the run ends here, before any work, instead of pausing on a slot.
            const a = r.output.autonomy ?? {}
            return terminal('ask-owner', 'unresolved', { ownerInput: {
              verdict: a.verdict ?? 'needs-owner-input',
              reason: a.reason ?? r.output.suggestion?.reason ?? null,
              questions: a.questions ?? (a.verdict ? [] : [{ id: 'Q1', question: r.output.suggestion?.reason ?? 'Triage asks for a decision before work starts.', category: 'missing-information', recommendation: null }]),
              split: a.split ?? [],
              askedBy: { phase: phase.id, stepId: phase.step.id, step: r.done.number }
            } })
          }
          return terminal(t.to === 'abort' ? 'abort' : `transition:${t.to}`, t.outcome ?? 'unresolved')
        }
      }
      continue
    }

    let satisfied = false
    // Rounds the operator granted beyond the strategy's cap, one per `continue`.
    const roundsKey = `${phase.id}:rounds`
    const granted = decisions.filter((d) => d.key === roundsKey && d.answer === 'continue').length
    // Continue (engine.continueRun): the operator reopened this loop after it
    // ended. The round recorded last before the decision counts as not passed,
    // and the loop gets the round after it, whatever its cap. An automatic
    // return (engine.returnToReview) reopens it the same way.
    const continued = new Set(decisions.filter((d) => d.key === continueKey(phase) || d.key === returnKey(phase)).map((d) =>
      Math.max(-1, ...steps.filter((s) => s.phase === phase.id && s.role !== 'operator' && Number.isInteger(s.round) && Number(s.number) < Number(d.step)).map((s) => s.round))))
    let maxRounds = Math.max(phase.loop.maxRounds + granted, ...[...continued].map((r) => r + 2))
    // The loop is reopened after its last recorded round, so no earlier round may end it on replay either. One
    // can read as passing in hindsight: approved while its check failed, answered with the same bytes in the
    // round after (which stopped the loop), then passed by Refresh checks; or its check results dropped by a
    // delivery return. Without this the reopened loop would end at that round and skip the author's turn.
    const reopenedAfter = Math.max(-1, ...continued)
    let lastNumber = 0
    // Substantial findings per round (a failed check counts as one): whether the
    // loop is converging, for `extend-if-converging`.
    const weight = []
    // Which substantial finding ids each seat named per round, and the deciding
    // round's reopened ones while the loop has not gone past that round.
    const named = []
    let extensionDenied = null
    // The deciding round's revision when its findings awaited a drive this run cannot have.
    let driveNotRun = null
    // The previous round's revision when only its checks kept it from passing.
    let checksOnlyFailed = null
    let repeated = null
    // A round's reviews folded into its verdict, the revision they examined,
    // their substantial findings and how many of those only the checks'
    // result can settle (`awaitsCheck`).
    const tally = () => ({ review: phase.loop.consensus ? { verdict: 'approved', substantial: false } : null, reviewed: null, findings: 0, substantial: 0, awaiting: 0, reviews: [], named: new Map(), seats: new Map(), blocking: [] })
    const count = (t, step, r) => {
      const result = summariseReview(r.output, policy, priorBefore(prior, r.done.number))
      const blockers = result.findings.filter((f) => isSubstantial([f], policy))
      t.findings += blockers.length
      t.substantial += blockers.length
      t.awaiting += blockers.filter((f) => f.awaitsCheck === true).length
      if (phase.loop.consensus) {
        t.review = { verdict: t.review.verdict === 'approved' && result.verdict === 'approved' ? 'approved' : 'changes-needed', substantial: t.review.substantial || result.substantial }
      } else t.review = result
      t.reviewed = r.output?.artifactRevision ?? t.reviewed
      t.reviews.push({ step, r, blocking: blockers.length > 0 })
      t.named.set(step.role, new Set([...(t.named.get(step.role) ?? []), ...blockers.map((f) => f.id)]))
      // What a decided round reports (`decided`, Engine.recordReviewRounds): each seat's verdict and the
      // round's blocking findings as the engine weighs them, deferred prior findings included.
      t.seats.set(step.role, result.verdict)
      t.blocking.push(...blockers.map((f) => ({ id: f.id, seat: step.role, severity: f.severity ?? null, location: f.location ?? null,
        ...(f.criterion ? { criterion: f.criterion } : {}), ...(f.disposition === 'deferred' ? { deferred: true } : {}), ...(f.source ? { source: f.source } : {}) })))
    }
    // A round the loop has decided, for the caller that records rounds (engine.recordReviewRounds):
    // only where every seat, repair, re-review and check of the round is behind it.
    const decide = (round, t, review, approved, extra = {}) => {
      if (!decided || !t.reviews.length) return
      decided.push({ phase: phase.id, round, reviewed: t.reviewed ?? null, approved, verdict: approved ? 'approved' : 'changes-needed',
        checksFailed: Boolean(review?.checksFailed), operatorContinued: Boolean(review?.operatorContinued), ...extra,
        seats: [...t.seats].map(([role, verdict]) => ({ role, verdict })), blocking: t.blocking })
    }
    for (let round = 0; round < maxRounds && !satisfied; round++) {
      extensionDenied = null
      driveNotRun = null
      let t = tally()
      for (const step of phase.loop.steps) {
        if (!snapshot.participants[step.role]) continue
        if (step.when && !evaluate(step.when, { review: t.review })) continue
        // Turns already chosen to run alongside: planning looks past them to
        // find the next one. Only used to assemble a concurrent review batch; a
        // plan made with `skip` is never acted on beyond that.
        if (skip?.has(turnKey(phase, step, round))) continue
        let r = inspect(phase, step, round)
        // The author asked for a diagnostic drive: the drive runs, then the author
        // has another turn of this step with its result, before any review.
        while (r.done && r.contract === 'authorArtifact' && r.output.diagnosticDrive) {
          const record = diagnostics.find((d) => d.requestStep === r.done.number)
          if (!record) return { kind: 'diagnostic', phase, round, step, requestStep: r.done.number, request: r.output.diagnosticDrive }
          r = inspect(phase, step, round, null, null, record.n)
        }
        if (r.need) return r.need
        lastNumber = Math.max(lastNumber, r.done.number)
        if (r.contract === 'reviewResult') count(t, step, r)
      }
      // Every substantial finding awaited the check, and the full drive of the
      // reviewed revision now has a result: the seats that raised them judge
      // the round again with that result, in the same round and without an
      // author turn. Once per (round, revision): the recorded re-review answers
      // on replay. A failed drive needs none, it fails the round below; a
      // passed one approves nothing by itself, only the new verdicts do.
      {
        const ofReviewed = t.reviewed ? ofRecording(t.reviewed, recordingOf(t)) : []
        const full = ofReviewed.filter(isFull).at(-1)?.result
        // An accepted failure reads as passed (checkEvidence) but the drive failed, so the
        // round was decided without this re-review: replay must not ask for it now, or an
        // acceptance could never reach the confirmation past a round that awaited the check.
        if (t.substantial > 0 && t.awaiting === t.substantial && full != null && ofReviewed.at(-1)?.result !== 'failed' && !ofReviewed.some((c) => c.accepted) && !continued.has(round)) {
          const again = tally()
          for (const { step, r, blocking } of t.reviews) {
            if (!blocking) { count(again, step, r); continue }
            if (skip?.has(turnKey(phase, step, round, t.reviewed))) continue
            const rr = inspect(phase, step, round, t.reviewed)
            if (rr.need) return rr.need
            lastNumber = Math.max(lastNumber, rr.done.number)
            count(again, step, rr)
          }
          t = again
        }
      }
      // A drive of this revision ignored an unstable failure and a seat has not read
      // it: its audit ran beside or before the drive. The seat reviews again in the
      // same round, once per drive, with no author turn: a listed failure is reported
      // to it, never held against the author. A step that read the drive in its prompt
      // (`checksSeen`) answers for it; the re-review's own step answers on replay.
      if (t.substantial === 0 && t.reviewed && !continued.has(round)) {
        const drives = drivesIgnoring(checkResults, t.reviewed)
        if (drives.length) {
          const again = tally()
          for (const { step, r } of t.reviews) {
            let latest = r
            for (const drive of drives) {
              const own = steps.filter((s) => s.phase === phase.id && s.stepId === step.id)
              // This round's re-review answers on replay; a seat that read the drive in any other turn is not asked again.
              if (!own.some((s) => s.round === round && s.recheckDrive === drive) && own.some((s) => s.checksSeen === drive || s.recheckDrive === drive)) continue
              if (skip?.has(turnKey(phase, step, round, t.reviewed, drive))) continue
              const rr = inspect(phase, step, round, t.reviewed, drive)
              if (rr.need) return rr.need
              lastNumber = Math.max(lastNumber, rr.done.number)
              latest = rr
            }
            count(again, step, latest)
          }
          t = again
        }
      }
      let { review } = t
      const { reviewed, findings, substantial, awaiting } = t
      const recording = recordingOf(t)
      // The recording a modules-approved drive is asked for, so the handler records a drive that cannot run for it.
      const owed = recording ? { recordedBy: recording.recordedBy, from: recording.from } : {}
      // Checks run beside the reviews, so a reviewer may approve before a test
      // has failed. A failed check on the revision this round reviewed is a
      // finding the round cannot pass over: the author gets another round, as
      // when reviewers saw the failure first. (Unavailable is not a failure of
      // the candidate; closure's requirement decides that one.)
      const ofReviewed = reviewed ? ofRecording(reviewed, recording) : []
      const verdictOfChecks = ofReviewed.at(-1)?.result
      // `timing: approved` targets run only on a revision every reviewer
      // approved: the round is not decided until its check has a result. With
      // tiers that is the full drive, and a smoke that failed gets none here
      // (the last allowed round, below, is the one exception). A round whose every
      // substantial finding awaits the check's evidence is checked too, or no
      // revision could ever earn it. Once per revision: the recorded result
      // (checkHistory) answers on replay.
      // A targeted failure that only the modules drive can judge (`awaitsModules`, targeted-tier.mjs) does not
      // keep that drive from running, or the round could end only in an author turn with nothing to repair.
      const awaitsCheck = substantial > 0 && awaiting === substantial
      const leftToModules = verdictOfChecks === 'failed' && ofReviewed.at(-1).awaitsModules === true
      if ((review?.verdict === 'approved' || awaitsCheck) && reviewed && ofReviewed.filter(isFull).at(-1)?.result == null && (verdictOfChecks !== 'failed' || leftToModules) && checksAfterApproval(snapshot) && !continued.has(round)) {
        return { kind: 'checks', revision: reviewed, phase, round, ...owed }
      }
      // Failed only because the base's selftest run never finished (after its one redrive): nothing the author
      // could change answers that. Approved, or with every substantial finding awaiting that check, the loop stops for
      // Refresh checks, which drives a fresh base; with findings of their own the reviewers' round goes ahead,
      // without counting the check against the author.
      repeated = review?.verdict === 'approved' && round > reopenedAfter && !ofReviewed.at(-1)?.inconclusive
        ? nextStreak(repeated, ofReviewed.at(-1), reviewed) : null
      const inconclusive = verdictOfChecks === 'failed' && ofReviewed.at(-1)?.inconclusive === true
      if (review && snapshot.checks?.requirement !== 'none' && inconclusive) {
        if ((review.verdict === 'approved' || awaitsCheck) && !continued.has(round)) return terminal('checks-inconclusive')
        checksOnlyFailed = null
      } else if (review && snapshot.checks?.requirement !== 'none' && verdictOfChecks === 'failed') {
        // The reviewers approved, the author answered the failed check with the
        // same bytes, and the recorded result fails it again: further rounds
        // could only replay that result. Stop here; refresh-checks reruns the
        // checks on this revision, Continue asks the author again.
        if (review.verdict === 'approved' && reviewed === checksOnlyFailed && !continued.has(round)) {
          decide(round, t, { ...review, checksFailed: true }, false, { stop: 'checks-failed-unchanged' })
          return terminal('checks-failed-unchanged')
        }
        if (repeated?.revisions.length >= REPEATED_CHECK_LIMIT) {
          decide(round, t, { ...review, checksFailed: true }, false, { stop: 'checks-repeated' })
          return terminal('checks-repeated', 'unresolved', { repeated })
        }
        checksOnlyFailed = review.verdict === 'approved' ? reviewed : null
        review = { ...review, verdict: 'changes-needed', checksFailed: true }
      } else checksOnlyFailed = null
      if (review && continued.has(round)) review = { ...review, verdict: 'changes-needed', operatorContinued: true }
      const passed = Boolean(review && round > reopenedAfter && evaluate(phase.loop.until, { review }))
      if (passed) satisfied = true
      weight[round] = findings + (review?.checksFailed || review?.operatorContinued ? 1 : 0)
      named[round] = t.named
      // One extra round, never asked for, when the last regular round made
      // progress beyond its previous best and brought back nothing an earlier round
      // had closed. Derived from the record, so a replay grants the same round;
      // an extra round already on the record (granted before reopenings counted)
      // stands.
      const base = phase.loop.maxRounds + granted
      if (!satisfied && phase.loop.onExhausted === 'extend-if-converging' && round === base - 1 && round > 0) {
        const reopened = reopenedFindings(named, round)
        const ranExtra = steps.some((s) => s.phase === phase.id && s.role !== 'operator' && Number.isInteger(s.round) && s.round >= base)
        const best = Math.min(...weight.slice(0, round))
        if (ranExtra || (weight[round] < best && !reopened.length)) maxRounds = base + 1
        else if (reopened.length) extensionDenied = { phase: phase.id, round, reopened }
        else if (round >= 2) extensionDenied = { phase: phase.id, round, reopened, best, weights: weight.slice() }
      }
      // The loop ends here with a finding still awaiting the full drive: the drive
      // runs on this revision first, whatever else the audit holds and even after a
      // failed smoke, or a new finding each round would keep any revision from
      // reaching it. Decided after the extension, so `maxRounds` is final. No
      // re-review for a mixed round: the author answers next, and the brief, the
      // author and the next audit (`previousDrive`) get the result. A run that
      // cannot have a drive says so on the record instead (`driveNotRun`), outside
      // the check evidence so it settles no gate and asks for no re-review.
      if (!satisfied && round + 1 >= maxRounds && awaiting > 0 && reviewed && ofReviewed.filter(isFull).at(-1)?.result == null) {
        if (!checksAfterApproval(snapshot)) driveNotRun = { phase: phase.id, round, revision: reviewed, result: 'not-run', reason: snapshot.checks?.target ? 'no-result' : 'no-drive-configured' }
        // A modules tier that waits for approval never drives a revision its round rejected for findings
        // of their own: the record says so, and the author's next turn has the findings.
        else if (modulesApproved(snapshot) && substantial > awaiting) driveNotRun = { phase: phase.id, round, revision: reviewed, result: 'not-run', reason: 'rejected-round' }
        else if (!continued.has(round)) return { kind: 'checks', revision: reviewed, phase, round, ...owed }
      }
      decide(round, t, review, passed)
    }
    if (!satisfied) {
      if (phase.loop.onExhausted === 'await-input') {
        // Exhaustion is a signal, not a verdict: the operator decides whether one
        // more round is worth buying. A `stop` answer after the last round ends it.
        const latest = answerAfter(roundsKey, lastNumber)
        if (!latest) {
          return pause(roundsKey, `Phase "${phase.title ?? phase.id}" used its ${maxRounds} round${maxRounds === 1 ? '' : 's'} without the review passing. Answer "continue" to grant exactly one more round, or "stop" to leave the issue unresolved.`, { options: ['continue', 'stop'], askedBy: { phase: phase.id, stepId: null, step: lastNumber }, kind: 'rounds-exhausted' })
        }
      }
      return terminal('rounds-exhausted', 'unresolved', { ...(extensionDenied ? { extensionDenied } : {}), ...(driveNotRun ? { driveNotRun } : {}) })
    }
  }

  return terminal('complete', 'pending-closure')
}
