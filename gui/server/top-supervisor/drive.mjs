// Top-level supervisor part: one activation's loop (drive): events to a prompt, the model call, the reply's
// action, and what a failure of its own does.
import { shapeResult } from '../supervisor-payload.mjs'
import { classifyFailure } from '../runtime/failure.mjs'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseSupervisorResponse } from '../supervisor-response.mjs'
import { remainingBudget } from '../supervisor-summary.mjs'
import { leavesCleanBaseline } from '../runtime/call-cost.mjs'
import { admits, describeRefusal } from '../runtime/spending-policy.mjs'
import { runlessFence } from '../../../harness/fence.mjs'
import { countAttempt, recordSent } from '../supervisor-context.mjs'
import { INSTRUCTIONS } from './instructions.mjs'
import { fail, logActionFailure, MAX_OWN_FAILURES, OWN_FAILURE_MAX_MS } from './basics.mjs'

export function drivePart (ts) {
  async function drive () {
    let retryInMs = null
    try {
      // One wake is one durable event-processing chain: it opens when there is
      // something to process and closes when the queue drains. Its identity is on
      // disk and its calls are counted from the ledger, so a restart in the middle
      // resumes the same wake rather than handing out a fresh allowance.
      if (ts.state.queue.length && !ts.state.wake) {
        ts.state.wake = { id: crypto.randomUUID(), openedAt: new Date().toISOString() }
        await ts.ledger.openWake({ id: ts.state.wake.id, reason: ts.state.queue[0]?.type ?? null })
        await ts.save()
      }
      while (!ts.controller.signal.aborted && ts.state.queue.length) {
        if (ts.state.calls >= ts.state.limits.maxCalls) { ts.state.reason = 'Supervisor model-call limit reached'; ts.ownEnding = true; ts.controller.abort(); break }
        if (ts.spending.active && ts.state.wake) {
          const verdict = admits({ policy: ts.spending.policy, usage: ts.ledger.usage(), subject: 'model-call', wakeCalls: ts.ledger.wakeCalls(ts.state.wake.id) })
          if (!verdict.ok) {
            // Not an abort: the chain ends, the supervisor waits for the next
            // event, and the next wake gets its own allowance.
            ts.state.reason = `Refused by ${verdict.limit}: ${describeRefusal(verdict)}`
            ts.message('system', ts.state.reason)
            // An event whose call failed (or came back on another session) is owed its retry: the refusal does
            // not drop it. It is held like a deferred event, so it rides with the next event that wakes, or wakes
            // by itself after maxDeferMs, in a wake with its own allowance.
            // A review-rounds event was admitted once and is never admitted again: it is held the same way.
            for (const owed of ts.state.queue.filter((e) => e?.retryOwed || e?.type === 'review-rounds')) {
              const { retryOwed: _r, deferred: _d, ...rest } = owed
              ;(ts.state.deferred ??= []).push({ at: new Date().toISOString(), event: rest, reason: `refused by ${verdict.limit} before its retry`, retry: true })
            }
            ts.state.queue = []
            await ts.save()
            break
          }
        }
        // Claim the event before any asynchronous preparation can expose an
        // empty queue as idle (including the bounded format-repair turn).
        ts.state.status = 'working'
        const event = ts.state.queue.shift()
        // Owed a retry only while it waits in the queue; the model is sent the event as it was.
        delete event.retryOwed
        // Events the wake filter held ride with the first one that wakes. They stay
        // held until a call has returned with them: every way out before that (a call
        // that never started, a failure, a stop, a crash) must not lose them, and being
        // told twice costs less than never being told.
        const carried = ts.state.deferred?.length ? [...ts.state.deferred] : []
        // A timed wake exists only to carry what was held. Queued while a call already carrying those entries
        // was in flight, it finds them delivered: nothing is left to tell, so no call is made.
        if (event.type === 'deferred-events' && !carried.length) { await ts.save(); continue }
        if (carried.length) event.deferred = carried
        const invocationId = crypto.randomUUID()
        // Claimed by this call before anything is awaited, so no second copy can be admitted meanwhile.
        ts.currentInvocation = invocationId
        ts.markReviewWakes(ts.reviewWakeEvents(event, carried), { state: 'sent', invocationId })
        // A review-rounds event whose run record is gone is dropped (docs/top-level-supervisor.md).
        if (ts.reviewWakeEvents(event, carried).length) {
          const hadCarried = carried.length
          const droppedCarried = []
          for (const d of [...carried]) {
            if (d.event?.type !== 'review-rounds' || !await ts.goneReviewWake(d.event)) continue
            ts.dropReviewWake(d.event)
            droppedCarried.push(d.event)
            carried.splice(carried.indexOf(d), 1)
            ts.state.deferred = (ts.state.deferred ?? []).filter((x) => x !== d)
          }
          if (carried.length) event.deferred = carried
          else delete event.deferred
          const eventGone = event.type === 'review-rounds' && await ts.goneReviewWake(event)
          // A timed wake with nothing left to carry would only spend a call: one warning in all.
          const emptyWake = event.type === 'deferred-events' && hadCarried > 0 && carried.length === 0
          if (eventGone || emptyWake) {
            if (eventGone) ts.dropReviewWake(event)
            const dropped = [...(eventGone ? [event] : []), ...droppedCarried].map((e) => ({ runId: e.runId, phase: e.phase, threshold: e.threshold }))
            console.warn(emptyWake ? 'deferred-events wake skipped: every carried entry was dropped (review-rounds run record gone)' : 'review-rounds event dropped: run record gone', { dropped })
            ts.currentInvocation = null
            await ts.save()
            continue
          }
          for (const e of droppedCarried) console.warn('review-rounds event dropped: run record gone', { runId: e.runId, phase: e.phase, threshold: e.threshold })
        }
        const projects = await ts.tools.projects()
        const queueReading = await ts.queueForPrompt(projects)
        const remaining = remainingBudget(ts.state, { policy: ts.spending, usage: ts.spending.active ? ts.ledger.usage() : null, wakeCalls: ts.state.wake ? ts.ledger.wakeCalls(ts.state.wake.id) : 0 })
        const context = await ts.contextForPrompt(remaining.history, projects)
        const prompt = JSON.stringify({
          // A reply discarded because its call came back on another session was written without this context.
          history: ts.state.session ? undefined : ts.chat.entries.filter((m) => !m.side && !m.discarded).slice(-30).map(({role,text,action})=>({role,text,action})),
          event,
          replyFormat: 'exactly one JSON object {"message": string, "action": object|null}; prose outside it is allowed, a reply without it is rejected and repaired once',
          projects,
          focus: ts.state.focus ?? [], campaign: ts.state.campaign ?? null, limits: ts.state.limits,
          remaining: { ...remaining, history: context.fields.history },
          ...queueReading.field,
          ...ts.questionsForPrompt(),
          // Monitoring's own baselines (observed*) say nothing the model acts on.
          allowArchive: ts.state.allowArchive, playbooks: context.fields.playbooks, ownedRuns: ts.state.ownedRuns.map(({ observedStatus: _s, observedDelivery: _d, observedSubstitutions: _u, observedProgress: _p, reviewWakes: _w, ...owned }) => owned),
          ...(Object.hasOwn(context.fields, 'seatModels') ? { seatModels: context.fields.seatModels } : {}),
          infrastructure: context.fields.infrastructure ?? {}
        })
        if (ts.controller.signal.aborted) break
        // Shutdown began while this call was being prepared: no call. The event goes back to the queue and its
        // review-rounds records to `queued`, so the next Start sends it (at-least-once, like Stop and Start).
        if (ts.closing) { ts.giveBack(event, carried); await ts.save(); break }
        // Accounted for BEFORE it is spent. A call's price is known only after it
        // returns, so it reserves nothing and settles what it cost — but if the
        // reservation itself cannot be written, the call does not happen. Money
        // spent outside the ledger is money no window can ever refuse, and a
        // ledger that cannot be appended to is exactly when that matters.
        if (ts.state.wake) {
          try {
            await ts.ledger.reserve({ id: invocationId, subject: 'model-call', meta: { wake: ts.state.wake.id } })
          } catch (error) {
            ts.state.reason = `The spending ledger could not record this call, so it was not made: ${error.message}`
            ts.message('system', ts.state.reason)
            ts.ownEnding = true
            ts.controller.abort()
            break
          }
        }
        ts.state.status = 'working'; ts.state.calls++
        // Taken down before the call and put back only by a turn that proves it:
        // a failure, a cancel or a crash leaves the next call's delta unproved.
        const priorSessionId = ts.state.session?.id ?? null
        const baselineClean = priorSessionId !== null && ts.state.ownUsageSession === priorSessionId
        const forkFree = !ts.asking, marksAtStart = ts.forkMarks
        ts.state.ownUsageSession = null
        // The record of what was sent is evidence, not a condition: a prompt that cannot be kept does not stop the call.
        await ts.keepPrompt(invocationId, prompt).catch(() => {})
        // What this call carried in full and as markers, and how large it was: GET /api/supervisor reports it.
        ts.state.lastPrompt = { invocationId, at: new Date().toISOString(), chars: prompt.length, full: context.full, unchanged: context.unchanged }
        // Counted toward the resend bound before the call, saved with the pending marker below: a call that fails
        // may still have grown the session, so its prompt is never left out of the bound.
        ts.state.contextSent = countAttempt(ts.state.contextSent ?? null, { sessionId: priorSessionId, chars: prompt.length })
        ts.state.pending = { kind: 'model', invocationId, promptBytes: prompt.length, at: new Date().toISOString() }; await ts.save()
        if (ts.controller.signal.aborted || ts.closing) {
          // Stop or shutdown may arrive while the reservation or pending marker is saved.
          // No adapter call happened, so the reservation goes back: it is no call, on any reading of the ledger.
          ts.state.pending = null; ts.state.calls--
          if (baselineClean) ts.state.ownUsageSession = priorSessionId
          if (!ts.controller.signal.aborted) ts.giveBack(event, carried)
          if (ts.state.wake) await ts.ledger.release({ id: invocationId, reason: 'stopped before the call was made' })
          if (!ts.controller.signal.aborted) await ts.save()
          break
        }
        let response
        const turnAbort = new AbortController()
        const abort = () => turnAbort.abort()
        ts.controller.signal.addEventListener('abort', abort, { once: true })
        if (ts.controller.signal.aborted) abort()
        // Provider latency is not failure. Operator Stop owns cancellation;
        // a fixed two-minute timer killed healthy supervisor reasoning.
        const callStarted = Date.now()
        const turnLive = ts.liveRecorder(invocationId)
        try {
          response = await ts.adapter.invoke({ harness: ts.state.model.harness, session: ts.state.session, model: ts.state.model.model, effort: ts.state.model.defaultEffort,
            profile: ts.state.model.profile ?? 'default', endpointRef: ts.state.model.endpointRef, credentialRef: ts.state.model.credentialRef, account: ts.state.model.account ?? null,
            cwd: path.join(ts.dir, 'workspace'), ledgerDir: path.join(ts.dir, 'adapters'), instructions: INSTRUCTIONS,
            prompt, marker: `supervisor:${invocationId}`, meta: { invocationId }, signal: turnAbort.signal, supervisorOnly: true, hygiene: true, fence: runlessFence({ cwd: path.join(ts.dir, 'workspace') }),
            observe: turnLive.observe })
          if (carried.length) ts.state.deferred = ts.state.deferred.filter((d) => !carried.includes(d))
        } catch (e) {
          const classified = classifyFailure(e)
          // A call that never started cost nothing. Any other reports a cost or is
          // unknown: a failed call hands back no usage to estimate from.
          const spent = e.kind === 'spawn-error' && e.started === false ? null : ts.accountCall({ reported: e.payload?.total_cost_usd })
          if (classified.class === 'quota' && !ts.controller.signal.aborted) {
            await ts.tools.recordExhausted?.({ modelId: ts.state.model.id, harness: ts.state.model.harness, reason: classified.evidence, retryAfterMs: classified.retryAfterMs, role: 'supervisor' })
            ts.state.quotaFailures ??= []
            ts.state.quotaFailures.push({ at: new Date().toISOString(), model: ts.state.model.id, wakeId: ts.state.wake?.id, evidence: classified.evidence })
            await ts.ledger.settle({ id: invocationId, costUsd: spent?.costUsd ?? null })
            ts.state.pending = null
            // No other model is ever put in the supervisor's place automatically: a weaker
            // one misreads the charter and the action format, and its mistakes are made
            // with the supervisor's authority. The activation ends here, on its own
            // account (its runs go on), and Start continues it once the model answers.
            ts.ownEnding = true
            ts.state.queue.unshift(event)
            throw fail(`Provider quota exhausted for ${ts.state.model.id}. No other model is substituted: the activation stops here, its runs go on, and Start continues it once the model is available again.`)
          }
          // The call's outcome is observed here, so its reservation is settled
          // here: a definite non-start is released; anything that ran is settled
          // at what the runtime reported, or as unpriced. Left outstanding it
          // counted in full against the windows forever.
          if (ts.state.wake && !(classified.class === 'quota' && !ts.controller.signal.aborted)) {
            const notStarted = e.kind === 'spawn-error' && e.started === false
            await (notStarted
              ? ts.ledger.release({ id: invocationId, reason: `the supervisor runtime did not start: ${e.message}` })
              : ts.ledger.settle({ id: invocationId, costUsd: spent?.costUsd ?? null })
            ).catch(() => { /* already settled; the ledger refuses a second settlement */ })
          }
          if (e.kind === 'spawn-error' && e.started === false) {
            ts.state.spawnFailures = (ts.state.spawnFailures ?? 0) + 1
            ts.state.failureHistory ??= []
            ts.state.failureHistory.push({ ...ts.state.pending, error: e.message, code: e.code, started: false })
            ts.state.pending = null
          }
          if (e.name === 'AbortError' && e.termination) ts.state.pending = null
          // A call that failed on its own (not stopped by an operator, not out of quota) ended, and
          // no action is taken from a reply that never arrived: the event goes back to the front
          // of the queue and the activation goes on (drive's catch), instead of leaving a marker
          // that only a New session could clear.
          // Not a cancelled call, a runtime that could not start or a refused login: nothing
          // would be different on a second try until a person changes something.
          if (!ts.controller.signal.aborted && !ts.ownEnding && e.name !== 'AbortError' && !(e.kind === 'spawn-error' && e.started === false) && !['auth', 'environment'].includes(classified.class)) {
            ts.state.pending = null
            ts.state.queue.unshift(Object.assign(event, { retryOwed: true }))
            e.carryOn = true
          }
          // A failed/cancelled call may have changed session history. Retain the
          // invocation marker, rather than pretending it can safely be replayed.
          throw e
        } finally { ts.controller.signal.removeEventListener('abort', abort); await turnLive.flush() }
        const sessionId = response.session?.id ?? null
        /*
         * A resume must come back on the session it was invoked with: that is what verification proved for every
         * model the supervisor may run on (live/session-check.mjs passes resume only on the same id). A call that
         * came back on another session, or on none, is a failed resume. Its session is never adopted and its reply
         * is not acted on: that session was given markers for context it never held. The call ran and is
         * accounted; the event goes back to be retried, and the next call opens a new session with every block in
         * full. Nothing here substitutes a model or touches a run.
         */
        if (priorSessionId !== null && sessionId !== priorSessionId) {
          const spent = ts.accountCall({ usage: response.usage, model: ts.state.model, resumed: true })
          try { await ts.ledger.settle({ id: invocationId, costUsd: spent.costUsd, estimate: spent.estimate }) } catch { /* the reservation stays outstanding: the safe direction */ }
          ts.message('assistant', response.response, { usage: response.usage, cost: spent.cost, durationMs: Date.now() - callStarted, invocationId, promptBytes: prompt.length, rawResponse: response.response, discarded: 'session-mismatch' })
          ts.state.sessionHistory ??= []
          ts.state.sessionHistory.push({ model: ts.state.model.id, harness: ts.state.model.harness, account: ts.state.model.account ?? null, session: ts.state.session, replacedBy: sessionId, reason: 'resume-returned-another-session', endedAt: new Date().toISOString() })
          ts.state.session = null; ts.state.contextSent = null; delete ts.state.readyQueueShown
          if (carried.length) ts.state.deferred = [...carried, ...(ts.state.deferred ?? []).filter((d) => !carried.includes(d))]
          ts.state.pending = null
          ts.state.queue.unshift(Object.assign(event, { retryOwed: true }))
          // Its reply is discarded, so its review-rounds events are owed again (at-least-once).
          ts.markReviewWakes(ts.reviewWakeEvents(event, carried), { state: 'queued', invocationId: null })
          throw Object.assign(fail(`The supervisor's runtime answered a resume of session ${priorSessionId} from ${sessionId ? `another session (${sessionId})` : 'no session'}. That reply is not acted on; the next call opens a new session with every block in full.`), { carryOn: true })
        }
        ts.state.session = response.session
        // Only a call that returned has been told: a failure leaves the queue to be shown and its wake to be given.
        if (queueReading.seen) {
          ts.state.queueObserved = queueReading.seen.observed
          ts.state.readyQueueShown = { session: sessionId, fingerprint: queueReading.seen.fingerprint, at: queueReading.seen.at }
        }
        ts.state.contextSent = recordSent(ts.state.contextSent ?? null, { priorSessionId, sessionId, offered: context.offered, full: context.full, invocationId, at: new Date().toISOString(), chars: String(response.response ?? '').length })
        const spent = ts.accountCall({ usage: response.usage, model: ts.state.model, resumed: priorSessionId !== null,
          ownUsage: baselineClean && sessionId === priorSessionId && forkFree && !ts.asking && ts.forkMarks === marksAtStart })
        ts.state.ownUsageSession = !ts.asking && leavesCleanBaseline(response.usage, { priorSessionId, sessionId }) ? sessionId : null
        // The call has already happened; a settlement that fails cannot un-spend
        // it. The reservation stays outstanding, which is the safe direction —
        // it keeps consuming its allowance — and the failure is said out loud
        // rather than swallowed.
        try {
          await ts.ledger.settle({ id: invocationId, costUsd: spent.costUsd, estimate: spent.estimate })
        } catch (error) {
          ts.message('system', `This call's cost could not be recorded (${error.message}); its reservation stays outstanding and keeps counting against the window.`)
        }
        // How long the call took, beside its tokens: what the panel reports a call cost.
        ts.message('assistant', response.response, { usage: response.usage, cost: spent.cost, durationMs: Date.now() - callStarted, invocationId, promptBytes: prompt.length, rawResponse: response.response })
        const assistantMessage = ts.chat.entries.at(-1)
        // Delivered only now that its reply is in the chat: a save flushes the chat before state.json,
        // so no state on disk says delivered without the reply that proves it.
        ts.markReviewWakes(ts.reviewWakeEvents(event, carried), { state: 'delivered', deliveredAt: new Date().toISOString() })
        ts.state.pending = null; await ts.save()
        if (ts.controller.signal.aborted) break
        let answer
        try {
          answer = parseSupervisorResponse(response.response)
          ts.chat.amend(assistantMessage, { protocol: { valid: true, repairAttempt: event.type === 'protocol-repair' ? event.attempt : 0 } })
        } catch (error) {
          ts.chat.amend(assistantMessage, { protocol: { valid: false, error: error.message } })
          if (event.type === 'protocol-repair') throw Object.assign(fail(`Supervisor format repair exhausted: ${error.message}; no action from the invalid replies was executed`), { carryOn: true })
          ts.message('system', `Supervisor reply format needs repair: ${error.message}. No action from that reply was executed.`)
          ts.state.queue.unshift({ type: 'protocol-repair', attempt: 1, error: error.message,
            instruction: 'Reformat your preceding reply as exactly one JSON object with message and action. No action from it has executed. Use the documented action arguments; do not add a second action.' })
          ts.state.status = 'active'; await ts.save()
          continue
        }
        ts.chat.amend(assistantMessage, { text: answer.message })
        if (answer.action) {
          ts.state.pending = { kind: 'action', action: answer.action, at: new Date().toISOString() }; await ts.save()
          let result
          // A refusal that classified itself is passed on whole: the words alone
          // do not say who can act on it, and that is what decides the next move.
          try { if (ts.controller.signal.aborted) throw fail('Supervisor stopping'); result = await ts.act(answer.action) }
          catch (e) { logActionFailure(answer.action, e); result = { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.resolvableBy ? { resolvableBy: e.resolvableBy } : {}), ...(e.retryable === true ? { retryable: true } : {}), ...(e.pregate ? { pregate: e.pregate } : {}) } }
          result = await shapeResult(answer.action, result, { dir: ts.dir }).catch(() => result)
          ts.message('tool', JSON.stringify(result), { action: answer.action })
          // First in line, not last: an operator message or a woken event queued
          // while this call ran would otherwise be delivered in its place, and
          // the model would read every later result one call late.
          ts.state.queue.unshift({ type: 'tool-result', action: answer.action, result })
          ts.state.pending = null
        }
        // A call that was read and acted on ends any streak of the supervisor's own failures.
        ts.state.ownFailures = 0
        ts.state.status = 'active'; await ts.save()
      }
    } catch (e) {
      ts.state.reason = e.message
      ts.message('system', e.message)
      const operatorStop = ts.controller.signal.aborted
      ts.state.ownFailures = operatorStop ? 0 : (ts.state.ownFailures ?? 0) + 1
      // A reply the supervisor could not read, or a call that started and failed, does not end
      // the activation (`carryOn`, set where the error is known for one of these): it stays
      // active, tries what is queued again after a growing wait, and an operator's Stop ends
      // it at any time. Everything else ends it as before, on its own account: an exhausted
      // model (nothing is substituted), a runtime that cannot start, a cancelled call, an
      // error before any call, an action left half done, or MAX_OWN_FAILURES in a row.
      if (!operatorStop && !ts.ownEnding && e.carryOn === true && ts.state.pending?.kind !== 'action' && ts.state.ownFailures < MAX_OWN_FAILURES) {
        retryInMs = Math.min(ts.ownFailureBaseMs * 2 ** (ts.state.ownFailures - 1), OWN_FAILURE_MAX_MS)
        ts.message('system', `The activation goes on (failure ${ts.state.ownFailures} in a row, it stops at ${MAX_OWN_FAILURES})${ts.state.queue.length ? `; what is queued is tried again in ${Math.round(retryInMs / 1000)} s` : ''}. Stop ends it.`)
      } else {
        // Not an operator's Stop (that aborts the controller first): the supervisor's own ending, which leaves its runs alone.
        if (!operatorStop) ts.ownEnding = true
        ts.controller.abort()
      }
    } finally {
      ts.currentInvocation = null
      // The chain is over when there is nothing left to process. Closing the wake
      // here means the next event opens a new one with its own call allowance,
      // and that a restart before this point resumes the old one instead.
      if (!ts.state.queue.length) ts.state.wake = null
      if (ts.controller.signal.aborted) await ts.settleStop()
      else { ts.state.status = 'active'; await ts.save() }
      ts.task = null
      if (retryInMs != null && !ts.controller.signal.aborted) setTimeout(() => { ts.serial(async () => kick()).catch(() => {}) }, retryInMs).unref()
    }
  }

  function kick () {
    // Once shutdown has begun nothing starts a call: what is queued stays in state for the next Start.
    if (!ts.task && !ts.closing && ts.activationReady && ts.state.status === 'active' && ts.state.queue.length) ts.task = drive()
  }

  return { kick }
}
