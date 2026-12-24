import { revisionPreflight } from './preflight.mjs'
// Engine part: a turn's recorded context and the first sections of its prompt (runTurn's steps).
import path from 'node:path'
import { checkSummary } from '../check-summary.mjs'
import { writeJson } from '../persistence.mjs'
import * as store from '../store.mjs'
import { describeContract } from '../structured-output.mjs'
import { targetedConfig } from '../targeted-tier.mjs'
import { gatingResult } from '../baseline-failures.mjs'
import { carryForwardBrief } from '../carry-forward.mjs'
import { reconciliationDiff, returnBrief } from '../delivery-return.mjs'
import { candidateDiff, reviewDiff } from '../diff.mjs'
import { NL } from './basics.mjs'
import { buildContext, boundedReports, render, referencedIn, contextKey, materializeContext, previousWindowReports } from './context.mjs'
import { isFull, checksAfterApproval, modulesApproved } from './check-schedule.mjs'
import { resolvePath } from './expressions.mjs'
import { firstBriefAfterTriage } from './steps.mjs'

export class EngineTurnPrompt {
  async turnContext (turn) {
    const { phase, step, role, p, coordinationOnly } = turn
    if (this.snapshot.tactic) {
      for (const prior of this.activeSteps()) {
        if (prior.role === 'operator' || prior.reportFile) continue
        const file = path.join(store.runDir(this.issuePath, this.runId), 'evidence', 'reports', `${prior.number}.json`)
        await writeJson(file, { response: prior.response, output: this.outputs[prior.number] })
        prior.reportFile = file
      }
    }
    const ctx = buildContext(this.snapshot, this.run, this.snapshot.tactic ? this.activeSteps() : this.run.steps, this.outputs)
    // The closure confirmation judges what closure counts: the full drive.
    const latestCheck = step.output === 'closureConfirmation' ? this.run.checkResults.filter(isFull).at(-1) : this.run.checkResults.at(-1)
    if (!latestCheck && this.checksInFlight && this.checksRevision) {
      ctx.checks.latest = { revision: this.checksRevision, result: 'running', instruction: 'The installed checks for this revision are running while you review; no result exists yet, so do not treat them as passed or failed. A failure returns the candidate to the author for another round even if every reviewer approves.' }
    }
    if (latestCheck) {
      const fullEvidence = path.join(store.runDir(this.issuePath, this.runId), 'evidence', 'checks', 'latest.json')
      await writeJson(fullEvidence, latestCheck)
      ctx.checks.latest = checkSummary(latestCheck, fullEvidence)
      if (latestCheck.awaitsModules) ctx.checks.latest.awaitsModules = 'This targeted drive failed only on tests that scan the whole tree and that failed the same way in the last modules drive of this run. Whether the base has the same failure is not known yet: only the modules drive compares with it. The engine runs that drive on this revision once every reviewer approves it, or marks each blocking finding that needs its evidence `awaitsCheck`. Until then the failure is neither proved inherited nor proved to be the author\'s.'
      // A passed drive is the latest on a revision whose smoke failed (the last allowed round): the failure stays in sight.
      const failedSmoke = isFull(latestCheck) ? this.run.checkResults.filter((c) => c.revision === latestCheck.revision && c.tier === 'smoke').at(-1) : null
      if (failedSmoke && gatingResult(failedSmoke, this.run) === 'failed') ctx.checks.latest.failedSmoke = checkSummary(failedSmoke)
      const failedTargeted = isFull(latestCheck) ? this.run.checkResults.filter((c) => c.revision === latestCheck.revision && c.tier === 'targeted').at(-1) : null
      if (failedTargeted && gatingResult(failedTargeted, this.run) === 'failed') ctx.checks.latest.failedTargeted = checkSummary(failedTargeted)
      if (this.run.checkRefresh) ctx.checks.refresh = { requestedAt: this.run.checkRefresh.requestedAt, completedAt: this.run.checkRefresh.completedAt, instruction: 'The operator installed and ran updated checks. Earlier decisions saying those checks cannot run are superseded by this evidence. Reassess every criterion honestly; do not turn a skipped test into a pass.' }
    }
    // Checks that wait for approval: every seat is told so, or a criterion only
    // they can prove leaves the author handing over unchanged revisions and the
    // auditor withholding the approval that would run them.
    if (checksAfterApproval(this.snapshot)) {
      const target = this.snapshot.checks.target
      // The modules tier waiting for approval: the same block, naming the drive, and a mixed last round is not driven.
      const modules = modulesApproved(this.snapshot)
      // The revision under review has a drive of its own (a same-round re-review after its drive): say so, never "not run".
      const drivenRevision = this.run.revisions.at(-1)?.fingerprint ?? null
      const driven = modules && this.run.checkResults.some((c) => c.revision === drivenRevision && isFull(c))
      ctx.checks.latest = { ...(ctx.checks.latest ?? { result: 'not-run-yet' }), timing: {
        timing: 'approved', kind: target.kind, ...(modules ? { tier: 'modules' } : {}), commands: (target.commands ?? []).map((c) => c.id),
        instruction: (modules
          ? 'These checks (the modules drive: lint, load, restart and readiness on the stage instance, then the affected modules\' selftests) ' + (driven ? 'have run on the revision you review: their result is in checks.latest; judge it like any other evidence. They run' : 'have not run on the revision you review: they run')
            + ' only on a revision every reviewer approved, or on a revision whose every substantial finding is marked `awaitsCheck` (once per revision), never on a revision the round rejected for findings of its own; their result then gates the round and closure. Brief:'
          : 'These checks (for example the staging test drive) run only on a revision every reviewer approved, on a revision whose every substantial finding is marked `awaitsCheck`, or on the revision of the last allowed round when any finding is so marked (once per revision); their result then gates the round and closure. Brief:') + ' name the acceptance criteria only these checks can prove, and those triage flagged with `outsideChecks` as beyond them. Author: finish the code for them and do not hand over an unchanged revision to wait for the checks. Auditor: when the only thing still blocking is evidence these checks produce and this revision has no result yet, keep that finding blocking with `awaitsCheck: true`; the engine runs them and asks you to review the same revision again in this round with their result.' + (modules ? '' : ' When other findings stand beside it and this is the last allowed round, they run with no re-review: the next round is told their result.')
      } }
      if (targetedConfig(target)) ctx.checks.latest.timing.instruction += ' Auditor: a blocking finding that says selftests fail names them in `failingTests`, exactly as the report names them. On the repair revision the targeted tier runs those tests before audit. A targeted result never counts for closure.'
      // The revision's own drive has not run, and revision pruning dropped the last
      // one from checkResults: the next audit still sees what it said.
      const current = this.run.revisions.at(-1)?.fingerprint ?? null
      const previous = this.run.checkResults.some((c) => c.revision === current && isFull(c)) ? null
        : (this.run.checkHistory ?? []).filter((h) => isFull(h) && h.revision !== current && h.result !== 'not-run').at(-1)
      if (previous) {
        ctx.checks.latest.previousDrive = { revision: previous.revision, result: previous.result, gating: previous.gating ?? previous.result, at: previous.at, dir: previous.dir ?? null, failures: previous.retryEvidence?.failures ?? [], ...(previous.unstableIgnored ? { unstableIgnored: previous.unstableIgnored } : {}),
          instruction: 'The full drive of an earlier revision, not of this one. It may inform your judgement of a finding that awaited it, but it satisfies no gate and no closure: approving this revision still drives it.' }
      }
    }
    if (coordinationOnly && ctx.window) {
      ctx.window = { ...ctx.window, instruction: 'Workers read the full captured report and evidence. Coordinate from this summary only.' }
    }
    if (coordinationOnly) ctx.reports = boundedReports(this.snapshot, this.run, this.activeSteps(), this.outputs, { coordinationOnly: true })
    // The candidate as a patch, computed now from the worktree: the one context
    // item that cannot be recorded ahead of time because it IS the disk.
    if ((step.context ?? []).includes('revision.diff') && this.run.workspace?.path) {
      const revision = this.run.revisions.at(-1)?.fingerprint
      const audit = !coordinationOnly && step.output === 'reviewResult' && /^sha256:[0-9a-f]{64}$/.test(revision ?? '')
      let diff = await candidateDiff(this.run.workspace.path, { baseCommit: this.run.workspace.baseCommit ?? null, gitDir: this.run.workspace.gitDir ?? null, fenceStubs: this.run.workspace.fenceStubs, resultCollections: this.run.workspace.resultCollections,
        generated: this.run.workspace.generatedFiles ?? null, baseline: this.baseline ?? new Map(), ...(audit ? { maxBytes: Infinity } : {}) })
      if (audit) {
        const prior = this.activeSteps().findLast((s) => s.role === role && s.phase === phase.id && s.stepId === step.id &&
          s.reviewSession && s.reviewSession === p.session?.id && this.outputs[s.number]?.valid && this.outputs[s.number]?.output?.artifactRevision)
        const base = this.run.workspace.baseCommit
        const dir = path.join(store.runDir(this.issuePath, this.runId), 'evidence', 'review-patches', /^[0-9a-f]{40,64}$/.test(base ?? '') ? base : 'worktree')
        diff = await reviewDiff({ diff, dir, revision, previous: this.outputs[prior?.number]?.output?.artifactRevision })
      }
      ctx.revision.diff = diff.text
      ctx.revision.diffMeta = { files: diff.files, bytes: diff.bytes, truncated: diff.truncated }
    }
    return { ctx, latestCheck }
  }

  openPrompt (turn) {
    const { step, ctx, coordinationOnly } = turn
    const appended = []
    const append = (reason, text) => { turn.prompt += `${NL}${NL}${text}`; appended.push({ reason, text }) }
    let authored = null
    let authoredBy = null
    let alreadyRendered = new Set()
    if (step.promptFrom) {
      turn.prompt = resolvePath(ctx, step.promptFrom)
      if (!turn.prompt) throw new Error(`${step.id}: promptFrom ${step.promptFrom} produced no prompt`)
      authored = turn.prompt
      const producer = /^steps\.([a-z0-9-]+)\./.exec(step.promptFrom)?.[1]
      authoredBy = this.run.steps.find((s) => s.stepId === producer)?.role ?? null
    } else {
      // Rendered from the snapshot's embedded bytes — never re-read from disk.
      const body = this.snapshot.prompts[step.prompt].body
      turn.prompt = render(body, ctx)
      alreadyRendered = referencedIn(body)
    }
    Object.assign(turn, { appended, append, authored, authoredBy })
    const trees = this.run.workspace?.base?.headTrees
    if (trees?.length) append('coding-head-trees', 'This coding snapshot uses committed, read-only directories while the owner works on them: ' + trees.map(t => t.path).join(', ') + '. If this task requires editing one, report the dependency to the owner.')

    // Everything the step declares as context is delivered as its recorded value.
    // For an authored prompt that is the whole list — the brief may summarise or
    // point at paths, and neither is the thing itself. For a template it is only
    // what the template did not already render.
    const skip = new Set([...(step.context ?? [])].filter((ref) => alreadyRendered.has(contextKey(ref))))
    const context = materializeContext(step.context ?? [], ctx, { skip })
    if (context) append('context', context)
    if (this.snapshot.tactic) {
      const historical = previousWindowReports(this.snapshot, this.run, this.activeSteps(), this.outputs, { coordinationOnly })
      if (historical.length) append('previous-window-reports', `Historical worker reports from before the window reset. Use their findings to guide follow-up work; they do not establish current approval or satisfy current-window review requirements.${NL}${JSON.stringify(historical)}`)
      if (coordinationOnly) append('evidence-refresh-policy', 'refresh-evidence recaptures external evidence and restarts triage; it does not rerun candidate checks or fix their failures. Use keep and delegate corrections for failed checks. After a refresh, a worker must run before another refresh is accepted.')
    }
  }

  async appendGuidance (turn) {
    const { step, repair, coordinationOnly, readAccess, turnScratch, append } = turn
    // The intent overlay: what this kind of work asks of this step. From the
    // snapshot, like everything else, so a run keeps the intent it started with.
    const planning = turn.phase.id === 'plan-review' && step.output === 'authorArtifact' && !step.recordsRevision
    if ((step.recordsRevision || planning) && !repair && !coordinationOnly && this.snapshot.tactic) {
      append(planning ? 'plan-preflight' : 'revision-preflight', revisionPreflight(turn.ctx, this.acceptedReviews(), { planning }))
    }
    const guidance = this.snapshot.intent?.guidance?.[step.id]
    if (guidance) append('intent', `## Intent: ${this.snapshot.intent.title}${NL}${this.snapshot.intent.description}${NL}${NL}${guidance.trim()}`)
    const carried = carryForwardBrief(this.run.workspace?.seed)
    if (carried) append('carried-forward', carried)
    // After a delivery return every seat is told what the round is: a conflict
    // reconciliation on a moved base, not new work (delivery-return.mjs).
    const returned = this.run.deliveryReturns?.at(-1)
    if (returned) {
      const kind = step.recordsRevision ? 'author' : step.output === 'reviewResult' ? 'review' : 'coordinator'
      const resolved = this.run.steps.some((s) => s.revision && Number(s.number) > Number(returned.step))
      append('delivery-return', returnBrief(returned, { kind, resolved,
        diff: kind === 'review' && resolved ? await reconciliationDiff({ workspace: this.run.workspace, mergeCommit: returned.mergeCommit, baseline: this.baseline ?? new Map() }) : null }))
    }

    // The contract's definition, not merely its name. A coordinator-authored
    // prompt cannot know what shape the engine requires; "matching the
    // authorArtifact contract" told the first live authors nothing they could
    // write to, and their first plans were rejected for missing fields.
    if (step.output && (coordinationOnly || this.snapshot.tactic || step.promptFrom || repair)) {
      const definition = describeContract(step.output, this.snapshot.contracts?.defs?.[step.output])
      append('output-contract', `End your response with a fenced json block matching the \`${step.output}\` contract.${NL}${NL}${definition}`)
    }
    const brief = step.output === 'triageResult' ? firstBriefAfterTriage(this.snapshot) : null
    if (brief) {
      append('first-handoff', `If the playbook fits and the run should continue, also include \`firstHandoff\` in the same JSON: the first assignment for \`${brief.targetRole}\` that you would otherwise write in a separate turn — { "targetRole": "${brief.targetRole}", "prompt": the objective, the acceptance criteria to satisfy and the evidence to return (at most 2400 characters), "windowDecision": "keep" }. It is delivered as that turn, so the same rules apply: ${readAccess ? 'do not design the solution; pass on the facts you established and what the worker must still establish' : 'do not inspect source or design the solution'}. Name in it every criterion you flagged with \`outsideChecks\` and its handling. Omit it when the playbook does not fit or you need input first.`)
      // The first brief is this one when triage writes it: it names the
      // criteria only checks that wait for approval can prove, as brief.md asks.
      if (checksAfterApproval(this.snapshot)) {
        const target = this.snapshot.checks.target
        append('first-handoff-checks', `This run's checks (${target.kind}: ${(target.commands ?? []).map((c) => c.id).join(', ') || 'no commands listed'}, ${modulesApproved(this.snapshot) ? 'the modules drive' : 'for example the staging test drive'}) run only on a revision every reviewer approved. In the firstHandoff prompt, name the acceptance criteria only those checks can prove, or say that none exist, and tell the ${brief.targetRole} to finish the code for them rather than hand over an unchanged revision to wait for the drive: the engine runs it.`)
      }
    }
    // The fingerprint is computed by the engine, never self-reported. The turn
    // is told the revision it starts from; an author echoes that as
    // basedOnRevision, which is answerable, and the engine records the
    // RESULTING revision itself after the turn, which nothing could echo.
    const currentRevision = this.run.revisions.at(-1)?.fingerprint
    if (currentRevision) append('current-revision', `Current revision: ${currentRevision}${step.recordsRevision ? `${NL}This is the revision you start from; echo it as basedOnRevision. The revision your changes produce is computed by the engine after this turn.` : ''}`)
    else if (step.recordsRevision) append('current-revision', 'No candidate exists yet: this turn produces the first revision. Set basedOnRevision to null.')
    if (this.run.workspace?.scratchPath && !coordinationOnly) {
      append('scratch', `Scratch directory for temporary files, test harnesses and notes that must not become part of the candidate: ${turnScratch}${NL}Write outside the worktree only there. It is not delivered and is kept with the run.`)
    }
    return { currentRevision }
  }
}
