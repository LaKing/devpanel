// Top-level supervisor part: what it reads for a prompt: its runs, the ready queue, the context blocks, and the
// capacity that became free.
import { deliveryReading, runReading } from '../supervisor-summary.mjs'
import { buildReadyQueue, freedSince, queueFingerprint, queueObservation, shownQueue } from '../ready-queue.mjs'
import { composeContext } from '../supervisor-context.mjs'
import { live, OPEN_RUN } from './basics.mjs'

export function readingPart (ts) {
  /*
   * The model's get_run, and only that: monitoring and the start gate call tools.getRun directly. A session
   * once re-read the same run 92 times in a wake, each call at 280-500k input tokens, because every record entered
   * the session and stayed. The last read is kept on the wake, so it closes with the wake and survives a restart
   * with it, and only the session that was given a record is told it still stands: a substitute model's new
   * session in the same wake reads in full. An action between two reads changes nothing here, since it cannot
   * make an unchanged run news; a read of another run does, and the next read of this one is full again.
   */
  async function readRun (a) {
    const run = await ts.tools.getRun(a.project, a.issueId, a.runId)
    if (!ts.state.wake) return run
    const key = `${a.project}/${a.issueId}/${a.runId}`, reading = runReading(run), session = ts.state.session?.id ?? null
    const last = ts.state.wake.lastRead
    if (last?.key !== key || last.reading !== reading || last.session !== session) {
      ts.state.wake.lastRead = { key, reading, session, at: new Date().toISOString() }
      return run
    }
    // Only an owned run is monitored: of any other, the promise of a wake would be false.
    const owned = ts.state.ownedRuns.some((r) => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)
    return { unchanged: true, project: a.project, issueId: a.issueId, runId: a.runId, status: run.status, since: last.at,
      detail: owned ? `unchanged since ${last.at}; you will be woken on change` : `unchanged since ${last.at}; you do not own this run, so no event will announce a change: read it later, not now` }
  }

  /**
   * A change the supervisor itself just made is not news. The poller compares
   * each project's issue list against what was last observed; recording the
   * post-action state here means the next poll sees nothing new from this
   * action, while a change made by anyone else still wakes the supervisor.
   */
  async function absorb (project, pending) {
    const result = await pending
    try {
      const issues = await ts.tools.listIssues(project)
      ts.state.observedIssues[project] = JSON.stringify(issues.map(i=>({id:i.id,status:i.status,name:i.name})))
    } catch { /* the next poll will report it as a change; only noise, never loss */ }
    return result
  }

  // The same for a delivery decision the supervisor made itself: its action result says so, so only that
  // key is taken as seen and a change by anyone else still wakes it. A failed read only risks one more wake.
  async function absorbDelivery (a, key) {
    const owned = ts.state.ownedRuns.find((r) => r.runId === a.runId && r.project === a.project && r.issueId === a.issueId)
    if (!owned?.observedDelivery) return
    try { owned.observedDelivery[key] = deliveryReading(await ts.tools.getRun(a.project, a.issueId, a.runId))[key] } catch { /* the next poll reports it */ }
  }

  /** project/id of the issues with an open owned run: the campaign never places those outside. */
  const openOwnedIssues = () => ts.state.ownedRuns.filter((r) => { const s = r.observedStatus ?? r.status; return !s || OPEN_RUN.includes(s) }).map((r) => `${r.project}/${r.issueId}`)

  /** The ready queue now (ready-queue.mjs), from a listing the caller already has, or read here. */
  async function readQueue (listed = null) {
    const issuesByProject = listed ?? Object.fromEntries(await Promise.all((await ts.tools.projects()).map(async ({ id }) => [id, await ts.tools.listIssues(id)])))
    const { holders, reportLevels, moduleConflicts = {}, moduleWaits = {} } = await ts.tools.readyQueueFacts(issuesByProject)
    return buildReadyQueue({ issuesByProject, holders, reportLevels, moduleConflicts, moduleWaits, state: ts.state, spending: ts.spending, usage: ts.spending.active ? ts.ledger.usage() : null, ownedIssues: openOwnedIssues(), refused: ts.state.capacityRefused ?? {} })
  }

  /*
   * The queue as this call's prompt carries it. Every prompt stays in the native session and is re-read on
   * every later call, so a session is given the queue only when it says something new, and a session that was
   * never given it (a new one, a substitute model's) gets it whole. A queue that cannot be read costs the
   * model that knowledge, never the call.
   */
  async function queueForPrompt () {
    if (!ts.tools.readyQueueFacts) return { field: {}, seen: null }
    try {
      const queue = await readQueue()
      const shown = shownQueue(queue), fingerprint = queueFingerprint(shown)
      const last = ts.state.readyQueueShown, session = ts.state.session?.id ?? null
      const same = Boolean(last) && session !== null && last.session === session && last.fingerprint === fingerprint
      return {
        field: { readyQueue: same ? { unchanged: true, since: last.at } : shown },
        seen: { observed: queueObservation(queue), fingerprint, at: same ? last.at : queue.generatedAt }
      }
    } catch (e) { return { field: { readyQueue: { unavailable: e.message } }, seen: null } }
  }

  /*
   * The unchanging blocks as this call's prompt carries them (supervisor-context.mjs): in full where the
   * session has not been sent those bytes, a marker naming get_context where it has. Read exactly as the
   * prompt always read them; what was sent is recorded only once the call has returned on this session.
   */
  async function readContext (history) {
    const projects = await ts.tools.projects()
    return {
      infrastructure: ts.tools.infrastructure ? Object.fromEntries(await Promise.all(projects.map(async ({ id }) => [id, await ts.tools.infrastructure(id).catch(() => null)]))) : null,
      playbooks: await ts.tools.playbooks(),
      ...(ts.tools.seatModels ? { seatModels: await ts.tools.seatModels() } : {}),
      history
    }
  }

  async function contextForPrompt (history) {
    return composeContext(await readContext(history), ts.state.contextSent ?? null, { sessionId: ts.state.session?.id ?? null, resendAfterChars: ts.resendAfterChars })
  }

  /*
   * Capacity freed since the last observation (a run settled, an in-place run's checkout released, an issue's prerequisite
   * settled), for an issue that waited: the supervisor is told and offered the next one. Never through enqueue:
   * the wake filter can hold a resolved ending for 15 minutes and never sees a run it does not own. What it does
   * hold rides along, and an event already queued by this poll carries it rather than costing a second call.
   *
   * This reads later than the poll read the runs, so a run can settle in between: capacity shows free while the
   * run's ending has not been observed. Told now, the ending would be a second call and the filter's hold would
   * miss this one, so the news waits one poll, once: a run whose record never catches up cannot hold it longer.
   */
  let capacityHeldBack = false

  /*
   * Reading the queue reads the whole configuration, every pool's checkouts and its locks, and a poll comes every
   * pollMs: on an idle panel that was a third of a processor for an answer that could not differ. So a poll reads
   * it only when what it already holds of the queue's inputs moved (the listings with each issue's latest run, the
   * owned runs, the session's counters: what buildReadyQueue takes from the state), and otherwise once per
   * queueIdleMs, for what no poll holds: a lock or a wait changing under a live run with no step recorded, a
   * spending window rolling over, a reporter's level, a project file. Those are told that much later, once.
   */
  let queueRead = { at: 0, inputs: null }

  const queueInputs = (listed) => JSON.stringify([listed, ts.state.ownedRuns.map((r) => [r.runId, r.status, r.observedStatus ?? null]), ts.state.limits, ts.state.starts ?? 0,
    ts.state.startsByIssue ?? null, ts.state.launches ?? null, ts.state.failedLaunches ?? null, ts.state.campaign ?? null, ts.state.focus ?? null, Boolean(ts.state.finishing), ts.state.capacityRefused ?? null])

  async function noticeFreedCapacity (listed) {
    if (!ts.tools.readyQueueFacts) return
    try {
      const inputs = queueInputs(listed)
      if (!capacityHeldBack && inputs === queueRead.inputs && Date.now() - queueRead.at < ts.queueIdleMs) return
      const queue = await readQueue(listed)
      queueRead = { at: Date.now(), inputs }
      const found = freedSince(ts.state.queueObserved ?? null, queue, { refused: ts.state.capacityRefused ?? {} })
      const endingUnseen = found && ts.state.ownedRuns.some((r) => {
        const seen = r.observedStatus ?? r.status
        return live.includes(seen) && (r.status !== seen || (ts.state.queueObserved.holders?.[r.project]?.runId === r.runId && !queue.holders[r.project]))
      })
      if (endingUnseen && !capacityHeldBack) { capacityHeldBack = true; return }
      capacityHeldBack = false
      ts.state.queueObserved = queueObservation(queue)
      ts.monitoringFaults.delete('ready-queue')
      if (!found) return
      if (ts.state.capacityRefused) delete ts.state.capacityRefused[`${found.next.project}/${found.next.id}`]
      if (ts.state.queue.length) ts.state.queue.at(-1).capacityFreed = found
      else ts.state.queue.push({ type: 'capacity-freed', ...found })
    } catch (e) { ts.monitoringFault('ready-queue', e.message) }
  }

  return { readRun, absorb, absorbDelivery, openOwnedIssues, queueForPrompt, contextForPrompt, noticeFreedCapacity }
}
