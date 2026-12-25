// Top-level supervisor part: carrying out the one action a reply proposes (act).
import { issuesPage, overviewFor, readResult } from '../supervisor-payload.mjs'
import crypto from 'node:crypto'
import { remainingBudget } from '../supervisor-summary.mjs'
import { CONTEXT_BLOCKS } from '../supervisor-context.mjs'
import { rememberStart } from '../ready-queue.mjs'
import { CONSULT_FIRST } from '../supervisor-response.mjs'
import { fail, MAX_CONTINUES, PRODUCTION_MODES, AUTHORIZATION_OPTIONS, releaseAuthorization, MAX_CONSULTS } from './basics.mjs'

export function actionsPart (ts) {
  /*
   * Project identity is checked, not project permission.
   *
   * Scope used to do two unrelated jobs — deciding what the supervisor could SEE
   * and deciding where it could spend — and coupling them is what made it report
   * partial truths as facts: asked about a project outside its selection it said
   * the work did not exist, because from where it stood it did not. Visibility is
   * now company-wide and safety is carried by the capabilities themselves:
   * budgets, concurrency, per-issue retry caps, archive policy, and an action
   * vocabulary that contains no way to touch source at all.
   */
  let knownProjects = null

  async function known (a) {
    knownProjects ??= (await ts.tools.projects()).map((p) => p.id ?? p.name)
    if (!knownProjects.includes(a.project)) {
      knownProjects = (await ts.tools.projects()).map((p) => p.id ?? p.name)   // a project created since the last look
      if (!knownProjects.includes(a.project)) throw fail(`No project "${a.project}" on this panel`, 404)
    }
  }

  async function act (a) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw fail('Malformed action')
    // Actions about the activation itself have no project to be in scope of.
    if (a.type !== 'finish' && a.project !== undefined) await known(a)
    switch (a.type) {
      case 'deploy_staging': return ts.tools.deployStaging(a, { signal: ts.controller.signal })
      case 'inspect_environment': return ts.tools.inspectEnvironment(a)
      // The management plane's own reading: every project, its open work and how
      // old it is, and what past runs actually did. One call, so a decision is
      // made against the company rather than against whichever project was asked
      // about first.
      case 'overview': {
        if (!ts.tools.overview) throw fail('Overview is not available in this service')
        return overviewFor(await ts.tools.overview({ focus: ts.state.focus ?? [] }), { stats: a.stats ?? false })
      }
      // Current conditions, read now and taking nothing. Admission checks the
      // budget first and stops there, so a blocked supervisor never re-reads the
      // source; without this the only fault it can describe is the last one it
      // happened to see, however long ago that was.
      case 'readiness': {
        if (!ts.tools.readiness) throw fail('Readiness is not available in this service')
        return ts.tools.readiness({ project: a.project, issueId: a.issueId ?? null, playbook: a.playbook ?? null, runOptions: a.runOptions ?? {}, budget: remainingBudget(ts.state), perIssueLeft: a.issueId ? Math.max(0, (ts.state.limits.maxStartsPerIssue ?? 0) - (ts.state.startsByIssue?.[`${a.project}/${a.issueId}`] ?? 0)) : null })
      }
      case 'set_priority': {
        if (!ts.tools.setPriority) throw fail('Priority is not available in this service')
        return ts.absorb(a.project, ts.tools.setPriority({ ...a, by: 'supervisor' }))
      }
      case 'set_dependencies': {
        if (!ts.tools.setDependencies) throw fail('Dependencies are not available in this service')
        return ts.absorb(a.project, ts.tools.setDependencies(a))
      }
      case 'list_issues': return issuesPage(await ts.tools.listIssues(a.project), { project: a.project, offset: a.offset, limit: a.limit })
      case 'get_result': return readResult({ dir: ts.dir, resultId: a.resultId, offset: a.offset })
      case 'get_issue': return ts.tools.getIssue(a.project, a.issueId)
      case 'get_run': return ts.readRun(a)
      case 'get_check_log': return ts.tools.getCheckLog(a)
      case 'get_step': return ts.tools.getStep(a)
      case 'get_file': return ts.tools.getFile(a)
      // A prompt block in full, read now: what a marker in the prompt stands for. Reads only, starts nothing.
      case 'get_context': {
        if (!CONTEXT_BLOCKS.includes(a.block)) throw fail(`Unknown block "${a.block}": get_context takes one of ${CONTEXT_BLOCKS.join(', ')}`)
        if (a.block === 'infrastructure') {
          if (typeof a.project !== 'string' || !a.project) throw fail('get_context infrastructure needs a project')
          if (!ts.tools.infrastructure) throw fail('Project infrastructure is not available in this service')
          return { block: a.block, project: a.project, content: await ts.tools.infrastructure(a.project) }
        }
        if (a.project !== undefined) throw fail(`get_context ${a.block} takes no project`)
        if (a.block === 'seatModels') {
          if (!ts.tools.seatModels) throw fail('The seat catalogue is not available in this service')
          return { block: a.block, content: await ts.tools.seatModels() }
        }
        if (a.block === 'playbooks') return { block: a.block, content: await ts.tools.playbooks() }
        return { block: a.block, content: remainingBudget(ts.state).history }
      }
      case 'get_verification_file': {
        if (!ts.tools.readVerificationFile) throw fail('Full verification records are not available in this service')
        return ts.tools.readVerificationFile(a)
      }
      case 'preview': {
        if (a.runOptions?.inquiry !== undefined) throw fail('An inquiry is opened with inquire, not by a preview option')
        const result = await ts.tools.preview(a)
        if (!result.ok) return result
        // An engine-only playbook is not started by start_run: no preview is stored and no previewId given, so start_run is
        // refused at its first check, before admission, the start gate, the ledger and every counter. A full verification
        // cycle is a person's to start (owner decision, 2026-12-15): the supervisor has no action for it.
        if (result.kind === 'engine-only') return { ...result, startable: false, notStartable: result.liveEligible ? 'engine-only: start_run does not start engine-only playbooks; only a person starts a full verification cycle, on the Full verification page' : 'engine-only: the engine does not execute these engine steps; this playbook can be previewed, not started' }
        const previewId = crypto.randomUUID()
        // A triage starts the playbook its sizing recommends when it closes
        // autonomous, unless the preview asked otherwise (autoStart: false). It is
        // not part of the configHash, so the preview stays the one just made.
        const runOptions = result.tactic === 'triage' && a.runOptions?.autoStart === undefined ? { ...(a.runOptions ?? {}), autoStart: true } : (a.runOptions ?? {})
        // The explicitly configured cost ceiling for this configuration, carried
        // from the preview to the reservation. Absent, the run is unpriced and
        // draws on that allowance instead — never on an average of past runs.
        ts.state.previews[previewId] = { project: a.project, issueId: a.issueId, playbook: a.playbook, runOptions, configHash: result.configHash, maxCostUsd: result.limits?.budgets?.maxCostUsd ?? null,
          // The modules under check this preview listed, recorded on the run as what the start was shown.
          ...(result.modulesCoverage?.scope ? { modulesScope: result.modulesCoverage.scope } : {}),
          ...(result.releasePlan ? { release: { mode: result.releasePlan.mode, environment: result.releasePlan.environment, releaseId: result.releasePlan.releaseId ?? null, releaseIdSource: result.releasePlan.releaseIdSource ?? null } } : {}) }
        return { ...result, runOptions, previewId }
      }
      case 'start_run': {
        const p = ts.state.previews[a.previewId]
        if (!p || p.project !== a.project || p.issueId !== a.issueId) throw fail('A matching preview is required')
        // Asked for, whatever becomes of it (handoffs.mjs): from here an issue whose automatic start was switched off waits for this.
        const coding = Boolean(await ts.tools.codingPlaybook?.(p.playbook))
        if (ts.tools.handoffs && coding) await ts.tools.handoffs.request({ project: a.project, issueId: a.issueId, by: 'supervisor', playbook: p.playbook })
        const key = `${a.project}/${a.issueId}`
        // A start refused for something temporary says this issue was wanted, whatever its earlier runs: it is offered when that clears.
        // Kept with what was refused, so that playbook's own conditions are read (recommended-starts.mjs). It authorizes nothing.
        const remember = () => {
          (ts.state.capacityRefused ??= {})[key] = rememberStart({ ...ts.state.capacityOffered, ...ts.state.capacityRefused }[key], { at: new Date(ts.clock.now()).toISOString(), playbook: p.playbook, coding, maxCostUsd: p.maxCostUsd ?? null, ...(Object.keys(p.runOptions ?? {}).length ? { runOptions: p.runOptions } : {}) })
        }
        // An open prerequisite, or a reported issue whose trust does not reach this
        // playbook: the same admission an automatic start after a triage passes
        // (start-admission.mjs), asked before any budget or ledger.
        const refused = ts.tools.startAdmission ? await ts.tools.startAdmission({ ...a, playbook: p.playbook }) : null
        if (refused?.code === 'dependencies') remember()
        if (refused) throw fail(refused.message)
        // A production release (or staging-then-production) is the operator's decision:
        // only an Authorize answer to the question bound to this very preview starts it.
        const authorization = releaseAuthorization(ts.state, a.previewId, p)
        if (authorization.refused) throw fail(authorization.refused)
        let r
        try { r = await ts.startGate.start(p) } catch (e) {
          // A spending window rolls on its own; what it refused is tested at this start's own cost.
          if (e.limit || e.retryable) remember()
          throw e
        }
        for (const kept of ['capacityRefused', 'capacityOffered']) if (ts.state[kept]) delete ts.state[kept][key]
        if (authorization.question) authorization.question.authorizes.usedBy = { launchId: r?.launchId ?? null, runId: r?.runId ?? null, at: new Date().toISOString() }
        delete ts.state.previews[a.previewId]
        return r
      }
      case 'stop_run': {
        if (!ts.state.ownedRuns.some(r=>r.runId===a.runId && r.project===a.project && r.issueId===a.issueId)) throw fail('Supervisor can stop only runs it owns')
        return ts.tools.stop(a)
      }
      case 'refresh_checks_run': {
        if (!ts.state.ownedRuns.some(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)) throw fail('Supervisor can refresh only runs it owns')
        return ts.tools.refreshChecks(a)
      }
      case 'accept_check_result_run': {
        if (!ts.state.ownedRuns.some(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)) throw fail('Supervisor can accept a check result only on runs it owns')
        if (!ts.tools.acceptCheckResult) throw fail('Accepting a check result is not available in this service')
        return ts.tools.acceptCheckResult({ project: a.project, issueId: a.issueId, runId: a.runId, revision: a.revision, failures: a.failures, reason: a.reason, actor: 'supervisor', authority: 'supervisor' })
      }
      case 'reconcile_delivery_run': {
        if (!ts.state.ownedRuns.some(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)) throw fail('Supervisor can reconcile only runs it owns')
        const result = await ts.tools.reconcileDelivery({ project: a.project, issueId: a.issueId, runId: a.runId, actor: 'supervisor' })
        await ts.absorbDelivery(a, 'reconcile')
        return result
      }
      case 'continue_run': {
        const owned = ts.state.ownedRuns.find(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)
        if (!owned) throw fail('Supervisor can continue only runs it owns')
        if (owned.continued >= MAX_CONTINUES) throw fail(`Supervisor already continued this run ${owned.continued} time(s); the next round is the operator's call: ask_operator with the open findings and a recommendation`)
        const result = await ts.tools.continueRun({ project: a.project, issueId: a.issueId, runId: a.runId, text: a.instruction, actor: 'supervisor' })
        owned.continued = (owned.continued ?? 0) + 1
        return result
      }
      case 'retry_input_run': {
        if (!ts.state.ownedRuns.some(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)) throw fail('Supervisor can retry only runs it owns')
        return ts.tools.retryInput(a)
      }
      case 'recover_run': {
        if (!ts.state.ownedRuns.some(r => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)) throw fail('Supervisor can recover only runs it owns')
        return ts.tools.recover({ ...a, actor: 'supervisor', origin: 'supervisor' })
      }
      case 'answer_run': {
        if (!ts.state.ownedRuns.some(r=>r.runId===a.runId && r.project===a.project && r.issueId===a.issueId)) throw fail('Supervisor can answer only runs it owns')
        if (typeof a.answer !== 'string' || !a.answer.trim()) throw fail('answer_run needs a non-empty answer')
        return ts.tools.answer({ project: a.project, issueId: a.issueId, runId: a.runId, text: a.answer, pauseId: a.pauseId, actor: `top-level supervisor (${ts.state.model?.id ?? 'model'})` })
      }
      case 'add_note': return ts.absorb(a.project, ts.tools.addNote(a))
      case 'create_issue': return ts.absorb(a.project, ts.tools.createIssue(a))
      // Inquiries (Phase 4): the preview is bound like any other, to the new
      // inquiry and the analysis playbook, with the inquiry flag frozen in.
      case 'inquire': {
        if (!ts.tools.inquire) throw fail('Inquiries are not available in this service')
        const extra = Object.keys(a.runOptions ?? {}).filter((k) => k !== 'participants')
        if (extra.length) throw fail(`An inquiry's runOptions may change seat models and efforts only (participants), not ${extra.join(', ')}`)
        const runOptions = { ...(a.runOptions ?? {}), inquiry: true }
        const result = await ts.absorb(a.project, ts.tools.inquire({ project: a.project, question: a.question, relatedIssue: a.relatedIssue ?? null, runOptions }))
        if (!result.ok) return result
        const previewId = crypto.randomUUID()
        ts.state.previews[previewId] = { project: a.project, issueId: result.inquiryId, playbook: 'analysis', runOptions, configHash: result.configHash, maxCostUsd: result.limits?.budgets?.maxCostUsd ?? null }
        return { ...result, previewId }
      }
      case 'get_inquiry': {
        if (!ts.tools.inquiryStatus) throw fail('Inquiries are not available in this service')
        return ts.tools.inquiryStatus({ project: a.project, inquiryId: a.inquiryId })
      }
      case 'close_inquiry':
      case 'acknowledge_inquiry': {
        if (!ts.tools.closeInquiry) throw fail('Inquiries are not available in this service')
        return ts.absorb(a.project, ts.tools.closeInquiry({ project: a.project, inquiryId: a.inquiryId, runId: a.runId, reason: a.reason ?? null, action: a.type === 'close_inquiry' ? 'close' : 'acknowledge', by: 'supervisor' }))
      }
      case 'reopen_inquiry': {
        if (!ts.tools.reopenInquiry) throw fail('Inquiries are not available in this service')
        return ts.absorb(a.project, ts.tools.reopenInquiry({ project: a.project, inquiryId: a.inquiryId, reason: a.reason, by: 'supervisor' }))
      }
      case 'archive_issue': {
        if (!ts.state.allowArchive) throw fail('Archiving is not enabled for this activation')
        const current = await ts.tools.getIssue(a.project, a.issueId)
        if (!current?.issue?.disposition) throw fail('Set a disposition with evidence (set_disposition) before archiving; archiving is not a statement about the issue')
        return ts.absorb(a.project, ts.tools.archive(a))
      }
      case 'set_disposition': return ts.absorb(a.project, ts.tools.setDisposition(a))
      case 'create_followups': throw fail('Follow-up issues are opened by the operator; record the residual risks in the disposition evidence, and ask_operator for one that is a correctness or security defect')
      case 'mark_landed': {
        if (!ts.tools.markLanded) throw fail('Recording a landing is not available in this service')
        const result = await ts.absorb(a.project, ts.tools.markLanded({ project: a.project, issueId: a.issueId, runId: a.runId, applied: a.applied, handChanges: a.handChanges, commit: a.commit ?? null, checkout: a.checkout ?? null, landedAt: a.landedAt ?? null, by: 'supervisor' }))
        await ts.absorbDelivery(a, 'landing')
        return result
      }
      case 'ask_release_authorization': {
        const p = ts.state.previews[a.previewId]
        if (!p) throw fail('A matching preview is required')
        if (!PRODUCTION_MODES.includes(p.release?.mode)) throw fail('Only a production or staging-then-production release needs the operator\'s authorization; start this preview with start_run')
        ts.state.questions ??= []
        const r = p.release
        const what = r.mode === 'staging-then-production'
          ? `a staging release followed, only if it passes, by a production release ("Staging first, Deployment on success") of ${p.project}/${p.issueId}`
          : `a production release of ${p.project}/${p.issueId}: environment ${r.environment}, release ${r.releaseId}${r.releaseIdSource === 'filled' ? ' (the newest green staging release of this content, filled by the panel)' : ' (named)'}`
        const q = { id: `sq-${crypto.randomUUID()}`, at: new Date().toISOString(), question: `Authorize ${what}, with playbook ${p.playbook}?`, project: p.project, issueId: p.issueId, options: [...AUTHORIZATION_OPTIONS], answer: null,
          authorizes: { previewId: a.previewId, project: p.project, issueId: p.issueId, playbook: p.playbook, environment: r.environment, mode: r.mode, releaseId: r.releaseId ?? null, configHash: p.configHash, usedBy: null } }
        ts.state.questions.push(q)
        ts.emit({ type: 'question', questionId: q.id })
        return { recorded: true, questionId: q.id, detail: 'shown to the operator with Authorize/Decline; the answer arrives as an operator-answer event, and only Authorize lets start_run start this preview' }
      }
      case 'consult': {
        if (!ts.tools.consult) throw fail('The consult panel is not available in this service')
        ts.state.consults ??= []
        if (ts.state.consults.length >= MAX_CONSULTS) throw fail(`This session has used its ${MAX_CONSULTS} consults: decide from what you can read, or ask_operator (kind reserved) for a decision that is the operator's`)
        const c = { id: `sc-${crypto.randomUUID()}`, at: new Date().toISOString(), mode: 'decide', question: a.question.trim(), recommendation: a.recommendation.trim(), reason: a.reason?.trim() ?? null,
          project: a.project, issueId: a.issueId ?? null, runId: a.runId ?? null, seats: a.seats ?? null, status: 'running', outcome: null, questionId: null }
        ts.state.consults.push(c)
        ts.runConsult(c)
        return { started: true, consultId: c.id, detail: 'the panel\'s senior models are reading the project and answering independently; the result arrives as a consult-result event, usually within minutes. Carry on with whatever does not depend on it.' }
      }
      case 'ask_operator': {
        ts.state.questions ??= []
        const q = { id: `sq-${crypto.randomUUID()}`, at: new Date().toISOString(), question: a.question.trim(), project: a.project ?? null, issueId: a.issueId ?? null, options: a.options ?? null, answer: null }
        // With a consult panel the operator is asked only what is theirs by nature (reserved) or what the
        // panel did not settle (undecided), and gets the question as the panel wrote it for a person.
        if (ts.tools.consult) {
          if (!['reserved', 'undecided'].includes(a.kind)) throw fail('ask_operator needs kind: "reserved" (with reservedBy: production, irreversible, rules-or-limits, owner-question or operator-capability) for a decision that is the operator\'s whatever the evidence says, or "undecided" (with the consultId) for a question the consult panel did not settle. For anything else, consult first')
          const c = a.kind === 'undecided' ? (ts.state.consults ?? []).find((x) => x.id === a.consultId) : null
          // The issue's run that is paused on a question, named or not: that question is already the operator's to see.
          const project = a.project ?? c?.project ?? null
          const issueId = a.issueId ?? c?.issueId ?? null
          if (project && issueId) {
            const runIds = a.runId ?? c?.runId ? [a.runId ?? c.runId] : ((await ts.tools.getIssue?.(project, issueId).catch(() => null))?.runs ?? []).filter((r) => r.status === 'paused').map((r) => r.runId)
            for (const runId of runIds) {
              const run = await ts.tools.getRun(project, issueId, runId).catch(() => null)
              if (run?.status === 'paused' && run.pause && !['manual', 'full-verification'].includes(run.pause.kind)) throw fail('That run is paused on a question already: it is in front of the operator on the issue page and in Needs attention, with what the consult panel said. Do not ask it again; answer_run only with what the operator says')
            }
          }
          if (a.kind === 'undecided') {
            if (!c || c.mode !== 'decide') throw fail('kind undecided needs the consultId of your consult on this question: consult first')
            // The brief shown above the question is that consult's: it must be about the same project and issue.
            if ((a.project && a.project !== c.project) || (a.issueId && a.issueId !== c.issueId)) throw fail(`That consult was about ${c.project}${c.issueId ? `/${c.issueId}` : ''}: an undecided question concerns what its consult concerned`)
            q.project = c.project
            q.issueId = c.issueId ?? null
            if (c.status === 'running') throw fail('That consult is still running; its result arrives as a consult-result event')
            if (c.outcome === 'resolved') throw fail('The consult panel settled that question: act on its answer within your authority, or, when acting on it is reserved to the operator, ask with kind reserved')
            q.kind = 'undecided'
            q.consult = { id: c.id, outcome: c.outcome, question: c.question, reason: c.result?.reason ?? null, positions: c.result?.brief?.positions ?? c.result?.positions ?? [] }
            if (c.result?.brief) q.brief = c.result.brief
          } else {
            if (!a.reservedBy) throw fail('kind reserved needs reservedBy: production, irreversible, rules-or-limits, owner-question or operator-capability')
            // Decision: an owner's question and an action only a person can take are voted on first. Reserved at once they
            // reached a person as five of five questions, though the seats could decide most of them; a seat that finds the
            // decision a person's says so and is never outvoted. Without a consult left the question still gets through.
            if (CONSULT_FIRST.includes(a.reservedBy) && a.project && ((ts.state.consults ?? []).length < MAX_CONSULTS || a.consultId)) {
              const asked = (ts.state.consults ?? []).find((x) => x.id === a.consultId && x.mode === 'decide' && x.project === a.project && (x.issueId ?? null) === (a.issueId ?? null))
              if (!asked) throw fail(`reservedBy ${a.reservedBy} goes to the consult panel first: consult on the same project and issue with your recommendation, then act on its answer`)
              if (asked.status === 'running') throw fail('That consult is still running; its result arrives as a consult-result event')
              if (asked.outcome !== 'resolved') throw fail('The consult panel did not settle that question: ask with kind undecided and this consultId')
              if (a.reservedBy === 'owner-question') throw fail('The consult panel settled that question: act on its answer and record it with add_note')
              q.consult = { id: asked.id, outcome: asked.outcome, question: asked.question, reason: asked.result?.answer ?? null, positions: asked.result?.positions ?? [] }
            }
            q.kind = 'reserved'
            q.reservedBy = a.reservedBy
            // The question is open at once; the panel's plain wording is attached when it arrives.
            if (a.project && (ts.state.consults ?? []).length < MAX_CONSULTS) {
              const c = { id: `sc-${crypto.randomUUID()}`, at: q.at, mode: 'brief', question: q.question, recommendation: null, reason: q.consult ? `The panel decided: ${q.consult.reason} Only the operator can carry it out: say what to do.` : `Reserved to the operator: ${a.reservedBy}.`, project: a.project, issueId: a.issueId ?? null, runId: a.runId ?? null, status: 'running', outcome: null, questionId: q.id }
              ts.state.consults ??= []
              ts.state.consults.push(c)
              ts.runConsult(c)
            }
          }
        }
        const about = await ts.runOfQuestion(q.project, q.issueId, a.runId ?? (ts.state.consults ?? []).find((x) => x.id === a.consultId)?.runId)
        if (about) q.run = about
        ts.state.questions.push(q)
        ts.emit({ type: 'question', questionId: q.id })
        return { recorded: true, questionId: q.id, detail: 'shown to the operator; the answer arrives as an operator-answer event' }
      }
      case 'withdraw_question': {
        const q = ts.openQuestions().find((x) => x.id === a.questionId)
        if (!q) throw fail('No open question has that id: it was answered or withdrawn already, or never asked in this session')
        ts.withdrawQuestion(q, { by: 'supervisor', reason: a.reason.trim() })
        ts.emit({ type: 'question', questionId: q.id })
        return { withdrawn: true, questionId: q.id }
      }
      case 'finish': {
        if (ts.state.status === 'finishing') return { finishing: true }
        void ts.finish()
        return { finishing: true, detail: 'no further starts; owned runs may complete; the activation stops when none is live' }
      }
      default: throw fail(`Unknown supervisor action: ${a.type}`)
    }
  }

  return { act }
}
