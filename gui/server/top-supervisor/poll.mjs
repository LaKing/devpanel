// Top-level supervisor part: the poll that turns run changes into events, the end of an activation, and what a
// stop settles.
import { issuesChanged } from '../supervisor-payload.mjs'
import { monitoredRuns } from '../settled-run-cache.mjs'
import { deliveryReading, progressReading, runDelta } from '../supervisor-summary.mjs'
import { alwaysWakes, holdOutside, holdProgress, splitByCampaign, summariseEvent } from '../decisions/wake-filter.mjs'
import { fail, live } from './basics.mjs'

export function pollPart (ts) {
  /**
   * Finish: the opposite of Stop. Nothing new is started, owned runs are left
   * to complete on their own budgets, and the activation stops on its own
   * once none is live. What the model says ("I'm done") and what the
   * activation does then agree.
   */
  let finishWaiter = null

  async function finish () {
    if (!['active', 'working'].includes(ts.state.status) || ts.state.finishing) return ts.view()
    ts.state.finishing = true
    ts.message('system', 'Finishing: no further starts; owned runs may complete; the activation stops when none is live.')
    await ts.save()
    if (!finishWaiter) {
      finishWaiter = (async () => {
        for (;;) {
          if (ts.controller?.signal.aborted || !ts.state.finishing) return
          let live = 0
          for (const r of ts.state.ownedRuns) {
            try { const run = await ts.tools.getRun(r.project, r.issueId, r.runId); if (LIVE.includes(run.status)) live++ } catch { /* unreadable: treat as not live */ }
          }
          if (!live && !ts.task && !ts.state.queue.length) {
            ts.state.reason = 'finished'
            ts.controller.abort()
            await ts.serial(async () => { if (ts.state.status !== 'stopped') await settleStop() })
            return
          }
          await new Promise((resolve) => setTimeout(resolve, ts.pollMs))
        }
      })().finally(() => { finishWaiter = null })
    }
    return ts.view()
  }

  const LIVE = live

  async function settleStop () {
    ts.clock.clearInterval(ts.timer)
    // An activation that ended on the supervisor's own account (its model failed or ran
    // out, its replies could not be read, a limit of its own was reached) leaves its runs
    // alone: they are healthy work under the run supervisor, and stopping them here once
    // cancelled a run that was about to close. Only an operator's Stop stops runs.
    // Nor does a service shutdown: the run supervisor stops them next, to be resumed.
    if (ts.ownEnding || ts.serviceEnding) {
      ts.state.status = ts.state.pending ? 'recovery-required' : 'stopped'
      ts.state.finishing = false
      ts.message('system', ts.serviceEnding
        ? 'The service is shutting down; the activation\'s runs are left to the service, which resumes them at its next start. Start continues this session.'
        : 'The activation ended on the supervisor\'s own account; its runs were left as they are. Start continues it.')
      await ts.save()
      return
    }
    ts.state.status = 'stopping'; await ts.save()
    const errors = []
    for (const r of ts.state.ownedRuns) {
      try {
        const run = await ts.tools.getRun(r.project, r.issueId, r.runId)
        if (live.includes(run.status)) await ts.tools.stop(r)
      } catch (e) { if (e.status !== 404) errors.push(e.message) }
    }
    for (const r of ts.state.ownedRuns) {
      // Gone (packed or deleted) is terminal whatever was last observed: nothing is left to stop or wait for.
      if (!await ts.tools.getRun(r.project, r.issueId, r.runId).then(() => true, (e) => e.status !== 404)) continue
      try {
        let run
        const deadline = Date.now() + 60_000
        do {
          run = await ts.tools.getRun(r.project, r.issueId, r.runId); r.status = run.status
          if (live.includes(run.status)) {
            if (Date.now() >= deadline) { errors.push(`Run ${r.runId} did not settle within 60s`); break }
            await new Promise(resolve => setTimeout(resolve, 100))
          }
        } while (live.includes(run.status))
        if (run.recovery?.required || run.blockedReason === 'recovery-required') errors.push(`Run ${r.runId} requires recovery`)
      } catch (e) { if (e.status !== 404) errors.push(e.message) }
    }
    ts.state.status = errors.length || ts.state.pending ? 'recovery-required' : 'stopped'
    ts.state.finishing = false
    if (errors.length) ts.state.reason = errors.join('; ')
    await ts.save()
  }

  /**
   * Queue a monitoring event, unless the wake filter confidently calls it
   * routine: then it is held, summarised, and handed over with the next wake.
   * A filter that errs wakes, never drops.
   */
  const deltaEvent = (e) => ({ type: 'run-changed', changed: e.changed, run: runDelta(e.run, { from: e.from }) })

  async function enqueue (event) {
    const { outside, rest } = splitByCampaign(event, { campaign: ts.state.campaign, ownedIssues: ts.openOwnedIssues() })
    ts.state.deferred ??= []
    if (outside) holdOutside(ts.state.deferred, { at: new Date().toISOString(), summary: summariseEvent(outside), reason: 'outside the declared campaign' })
    if (!rest) return
    let verdict = { wake: true }
    if (ts.wakeFilter) {
      try { verdict = await ts.wakeFilter.route(rest, { mission: missionText(), focus: ts.state.focus ?? [] }) } catch (error) { verdict = { wake: true, reason: error.message } }
    }
    if (verdict.wake) {
      if (rest.type !== 'run-changed') { ts.state.queue.push(rest); return }
      // The filter read the whole run; the session keeps its delta, which outdates any progress held for it.
      ts.state.deferred = ts.state.deferred.filter((d) => !(d.progress && d.event.run.runId === rest.run.runId))
      ts.state.queue.push(deltaEvent(rest))
      return
    }
    if (verdict.outside) { holdOutside(ts.state.deferred, { at: new Date().toISOString(), summary: verdict.summary, decision: verdict.key, reason: verdict.reason }); return }
    // The provider was asked about the summary; what is held for the session is what a wake would have said.
    ts.state.deferred.push({ at: new Date().toISOString(), event: rest.type === 'run-changed' ? deltaEvent(rest) : verdict.summary, decision: verdict.key, reason: verdict.reason })
  }

  // What the operator asked for, verbatim, for the provider to read: the mission and
  // the latest instructions, never a side question or the answer to one.
  function missionText () {
    const said = ts.chat.entries.filter((m) => m.role === 'user' && !m.side && !m.questionId).slice(-3).map((m) => m.text)
    const parts = [...new Set([ts.state.mission, ...said].filter(Boolean))].map((text) => String(text).slice(0, 2000))
    return parts.length ? parts.join('\n\n') : null
  }

  // The last monitoring failure said, by key, so a fault that persists across polls is one chat message, not
  // one every pollMs (a stuck run once filled the chat with thousands of copies).
  const monitoringFaults = new Map()

  function monitoringFault (key, text) {
    if (monitoringFaults.get(key) === text) return
    monitoringFaults.set(key, text)
    ts.message('system', `Monitoring: ${text}`)
  }

  async function poll () {
    if (ts.task || ts.state.status !== 'active') return
    try {
      ts.resolveReviewWakes()
      for await (const { record: r, run: current, error: e } of monitoredRuns(ts.tools, [...ts.state.ownedRuns])) {
        if (e) {
          // A run that is gone is terminal whatever it was last seen doing: its issue was packed (an answered
          // inquiry packs itself; an issue can be archived between two polls) or the run was deleted. It
          // can report nothing more, so it leaves monitoring. Seen live last, its ending was never observed,
          // so the supervisor is woken to read the issue instead of waiting for an event that cannot come.
          if (e.status === 404) {
            const last = r.observedStatus ?? r.status
            ts.state.ownedRuns = ts.state.ownedRuns.filter((o) => o !== r)
            monitoringFaults.delete(`run:${r.runId}`)
            ts.message('system', `Monitoring: run ${r.runId} (last seen ${last}) is no longer readable (its issue was packed or the run deleted); it is no longer monitored`)
            if (live.includes(last)) ts.state.queue.push({ type: 'run-unreadable', project: r.project, issueId: r.issueId, runId: r.runId, lastObservedStatus: last, reason: 'the run record is gone (issue packed or run deleted) before its ending was observed; read the issue to learn how it ended' })
            continue
          }
          // Any other failure is this run's alone: the others are still observed, and it is tried again next poll.
          monitoringFault(`run:${r.runId}`, `run ${r.runId}: ${e.message}`)
          continue
        }
        monitoringFaults.delete(`run:${r.runId}`)
        const substitutions = current.modelSubstitutions?.length ?? 0
        if (substitutions !== (r.observedSubstitutions ?? 0)) {
          r.observedSubstitutions = substitutions
          ts.state.queue.push({ type: 'model-substituted', run: runDelta(current) })
        }
        // Review-rounds events: an owed one back in the queue, a new crossing admitted (admitReviewRounds is the prompt path).
        ts.restoreReviewWakes(r, current)
        ts.noticeReviewRounds(r, current)
        // An automatic reconcile is undecided: the block is not its ending yet, and the decision arrives as the ordinary change.
        if (current.reconcilePending) continue
        // Without a stored reading (a run not yet observed, or owned before this was recorded) the present
        // delivery is the baseline, not news.
        const delivery = deliveryReading(current)
        const moved = r.observedDelivery ? Object.keys(delivery).filter((k) => delivery[k] !== r.observedDelivery[k]) : []
        const progress = progressReading(current), before = r.observedProgress
        const progressed = before ? Object.keys(progress).filter((k) => JSON.stringify(progress[k]) !== JSON.stringify(before[k] ?? null)) : []
        const wasStatus = r.observedStatus ?? r.status, statusMoved = current.status !== wasStatus
        const changed = [...(statusMoved ? ['status'] : []), ...moved, ...progressed]
        if (changed.length) {
          r.status = current.status
          const from = { ...(statusMoved ? { status: wasStatus } : {}), ...Object.fromEntries(progressed.map((k) => [k, before[k] ?? null])) }
          const event = { type: 'run-changed', changed, run: current, from }
          // A live run moving on decides nothing: it rides with the next wake, unasked and with no timer.
          if (live.includes(current.status) && (!statusMoved || live.includes(wasStatus)) && !alwaysWakes(event)) holdProgress(ts.state.deferred ??= [], { at: new Date().toISOString(), run: runDelta(current, { from }), changed })
          else await enqueue(event)
        }
        r.observedStatus = current.status
        r.observedDelivery = delivery
        r.observedProgress = progress
      }
      // A start gate that cannot read one launch keeps that slot occupied; it must not stop issue observation.
      try { await ts.startGate.refresh(); monitoringFaults.delete('start-gate') } catch (e) { monitoringFault('start-gate', e.message) }
      const listed = {}
      // Only the ids: listing the projects counts every issue in them, which the listings below read anyway.
      for (const project of ts.tools.projectIds ? await ts.tools.projectIds() : (await ts.tools.projects()).map((p) => p.id)) {
        const issues = await ts.tools.listIssues(project)
        listed[project] = issues
        const fingerprint = JSON.stringify(issues.map(i=>({id:i.id,status:i.status,name:i.name})))
        if (ts.state.observedIssues[project] !== fingerprint) {
          const previous = ts.state.observedIssues[project]
          ts.state.observedIssues[project] = fingerprint
          await enqueue(issuesChanged(project, previous, issues))
        }
      }
      // Nothing routine is held for ever: past the limit, what was deferred wakes on
      // its own. What is outside the campaign, or a live run's progress, starts no timer; it rides with the next wake.
      const timed = ts.state.deferred?.find((d) => !d.outside && !d.progress)
      if (timed && !ts.state.queue.some((e) => e.type === 'deferred-events') && ts.clock.now() - Date.parse(timed.at) >= ts.maxDeferMs) {
        ts.state.queue.push({ type: 'deferred-events', reason: `held for ${Math.round(ts.maxDeferMs / 60000)} minutes without a waking event` })
      }
      await ts.noticeFreedCapacity(listed)
      monitoringFaults.delete('poll')
      await ts.save(); ts.kick()
    } catch (e) { monitoringFault('poll', e.message); await ts.save() }
  }

  /*
   * A triage this supervisor started closed autonomous with autoStart on
   * (auto-start.mjs, after the shared start admission): its recommended playbook
   * starts through the same gate as start_run — session limits, spending windows,
   * concurrency, the ledger reservation and ownership — and only while the
   * activation is running. A refusal is returned, never retried here.
   */
  async function autoStart ({ project, issueId, playbook, triageRunId }) {
    if (!['active', 'working'].includes(ts.state.status) || ts.state.finishing || ts.closing) throw Object.assign(fail(`The supervisor is ${ts.state.finishing ? 'finishing' : ts.state.status}; it starts nothing automatically`, 409), { code: 'supervisor-inactive', retryable: true })
    const request = { project, issueId, playbook, runOptions: {} }
    const activation = ts.state.activationId
    let maxCostUsd
    const inputs = async () => {
      const result = ts.tools.autoStartPreview ? await ts.tools.autoStartPreview(request) : await ts.tools.preview(request)
      if (ts.state.activationId !== activation || !['active', 'working'].includes(ts.state.status) || ts.state.finishing || ts.closing) {
        throw Object.assign(fail('The supervisor activation changed while resolving the automatic start', 409), { code: 'supervisor-inactive', retryable: true })
      }
      if (!result?.ok) throw fail(`The recommended playbook ${playbook} does not resolve: ${(result?.errors ?? []).map((e) => e.message).join('; ') || 'unknown error'}`, 422)
      maxCostUsd = result.limits?.budgets?.maxCostUsd ?? null
      return { ...request, configHash: result.configHash, maxCostUsd }
    }
    // A spending window's refusal depends on what the start would have reserved: kept with it.
    const started = await ts.startGate.start(inputs).catch((error) => { throw error.limit ? Object.assign(error, { maxCostUsd }) : error })
    ts.message('system', `Started ${playbook} on ${project}/${issueId} (run ${started.runId}), recommended by triage run ${triageRunId}.`)
    await ts.save()
    return started
  }

  return { finish, settleStop, monitoringFaults, monitoringFault, poll, autoStart }
}
