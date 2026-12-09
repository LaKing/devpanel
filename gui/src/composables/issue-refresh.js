import { computed, onMounted, onUnmounted, provide, reactive, ref, watch } from 'vue'
import { api } from '@/api'
import { connection, socket } from '@/socket'
import { checkTarget, createChildRegistry, createTracker, describe, guardPass, judgeAction, pageCurrent, pickRun, readOwn, runGuard } from '@/freshness'

export function useIssueRefresh (page) {
  const { route, issue, runs, run, selectedRunId, selectedTurn, loading, loadError, actionError, actionNotice, project, issueId, now, liveRun, latestRun, canStart, pendingRunId, runNotice, issueVersion, supervisorQuestions, explanation, pickTurn, runTitle } = page
  let clock = null
  let disposed = false
  /*
   * How current this page is (freshness.js). One refresh at a time: the issue, its
   * runs, the supervisor's questions and the selected run are read together and
   * shown together, only by the latest refresh and only on the issue still open.
   * Panels that read their own endpoints report into `children`.
   */
  const freshState = reactive({})
  const tracker = createTracker(freshState)
  const children = createChildRegistry(reactive({}))
  const freshRetry = ref(0)
  const freshSynced = ref(0)
  const view = computed(() => describe(freshState, connection, children.summary()))
  /* The issue this page was mounted for (App.vue keys the page by issue): once the route names another,
     this page reads nothing more and every guard refuses, whatever form or dialog it still holds. */
  const mountedOn = { project: route.params.project, id: route.params.id }
  function currentIssue () {
    if (disposed || route.name !== 'issue' || !project.value || !issueId.value) return null
    if (project.value !== mountedOn.project || issueId.value !== mountedOn.id) return null
    return { project: project.value, id: issueId.value }
  }
  function stillOnIssue (location) {
    const current = currentIssue()
    return current && current.project === location.project && current.id === location.id
  }

  /* Reads scoped to an issue and run: a reply is shown only if it is the newest for the run still selected. */
  const runKey = (runId) => `${project.value}/${issueId.value}/${runId}`

  /**
   * Read the issue, its runs, the supervisor's questions and the run to show, and
   * show them all at once. Nothing is replaced unless every read succeeded for the
   * latest refresh of the issue still open; a failure keeps the last complete view
   * and the indicator offers Retry. Resolves 'ok' when it published, 'superseded' when a newer
   * refresh (or the issue left) took over, 'failed' when a read failed.
   */
  async function load ({ runId = null } = {}) {
    const location = currentIssue()
    if (!location) return 'superseded'
    const ticket = tracker.begin()
    const current = () => tracker.isLatest(ticket) && stillOnIssue(location)
    try {
      const [nextIssue, nextRuns, questions] = await Promise.all([
        api.getIssue(location.project, location.id),
        api.listRuns(location.project, location.id),
        api.supervisorQuestions()
      ])
      if (!current()) return 'superseded'
      const pick = pickRun({ list: nextRuns, explicit: runId ?? pendingRunId.value, query: route.query.run ?? null, current: selectedRunId.value })
      const nextRun = pick.runId ? await api.getRun(location.project, location.id, pick.runId) : null
      if (!current()) return 'superseded'
      issue.value = nextIssue
      runs.value = nextRuns
      supervisorQuestions.value = questions.filter((q) => q.project === location.project && q.issueId === location.id)
      if (selectedRunId.value !== pick.runId) selectedTurn.value = null
      selectedRunId.value = pick.runId
      run.value = nextRun
      if (nextRun) selectedTurn.value = pickTurn(nextRun, selectedTurn.value)
      pendingRunId.value = null
      runNotice.value = pick.missing ? `The run you chose (${pick.missing}) no longer exists; showing ${nextRun ? runTitle(nextRun) : 'no run'}.` : ''
      loadError.value = ''
      issueVersion.value++
      tracker.succeed(ticket, { epoch: connection.epoch })
      freshSynced.value++
      return 'ok'
    } catch (err) {
      if (!current()) return 'superseded'
      tracker.fail(ticket, err)
      loadError.value = err.message
      return 'failed'
    } finally {
      if (stillOnIssue(location)) loading.value = false
    }
  }

  /** Retry: the page and every panel that reports into it read again. */
  function retry () {
    freshRetry.value++
    return load()
  }

  /** Pick another run: the old one stays on screen until the new one has been read. */
  function chooseRun (runId) {
    if (!runId || (runId === selectedRunId.value && pendingRunId.value == null)) return
    pendingRunId.value = runId
    load({ runId })
  }

  /** Adopt the new run immediately: it has an id before it has any turns. */
  function onStarted (started) {
    actionError.value = ''
    pendingRunId.value = started.runId
    load({ runId: started.runId })
  }

  /*
   * Before anything is sent: is what the person acted on still true? (AC5.)
   * When the page's own refresh is not current it refreshes first; the action's own
   * source (a pre-gate, a merge target, the chat) is read again; then, with nothing
   * awaited before the send, the refresh must not have been overtaken, the issue and
   * run must still be the ones acted on, and the action still offered and unchanged.
   * An overtaken check runs once more; anything else refuses and says why.
   */
  const REFUSAL = {
    gone: (label) => `"${label}" is no longer offered${explanation.value?.headline ? `: ${explanation.value.headline}` : ''}. Nothing was sent.`,
    changed: (label) => `${label}: what you were shown changed. Review it again; nothing was sent.`,
    unconfirmed: () => `Could not confirm the current state (${freshState.error ?? 'the refresh did not finish'}); nothing was sent. Retry when the view is up to date.`,
    superseded: () => 'The view changed while this was being checked; review it again. Nothing was sent.',
    disposed: () => 'The page was left before this could be checked; nothing was sent.'
  }
  async function guard (spec, send) {
    // The issue an action names (a later Close step names the one it was confirmed on); the current one otherwise.
    const target = { project: spec.issue?.project ?? project.value, issueId: spec.issue?.issueId ?? issueId.value, runId: 'runId' in spec ? spec.runId : (run.value?.runId ?? null) }
    const before = 'before' in spec ? spec.before : (spec.identity ? spec.identity() : null)
    actionNotice.value = ''
    const result = await runGuard(() => guardPass({
      refresh: spec.refresh ?? 'if-stale',
      alive: () => !disposed,
      current: () => pageCurrent(freshState, connection),
      load: () => load(),
      seq: () => freshState.seq,
      source: spec.source ?? null,
      check (fresh) {
        const where = checkTarget({ target, retires: spec.retires, current: currentIssue() && { project: project.value, issueId: issueId.value, selectedRunId: selectedRunId.value, listedRunIds: runs.value.map((r) => r.runId) } })
        if (!where.ok) return { reason: where.reason }
        // Offered is judged on the run the action was taken on, never on whichever run is selected now.
        const verdict = judgeAction({ offered: spec.offered(fresh, target), before, after: spec.identity ? spec.identity(fresh, target) : before })
        if (!verdict.send) return { reason: verdict.reason }
        const verified = spec.verify ? spec.verify(fresh) : true
        return verified === true ? null : { reason: 'changed', message: verified }
      },
      send: (fresh) => send(target, fresh)
    }))
    if (result.kind === 'send') return { sent: true, value: await result.value }
    const notice = result.message ?? REFUSAL[result.reason](spec.label)
    if (stillOnIssue({ project: target.project, id: target.issueId })) actionNotice.value = notice
    return { sent: false, notice }
  }
  /**
   * A read of an action's own source under its panel's latest-only sequence. A panel passes its
   * reporter: this read supersedes the panel's display read, so it settles the panel's state too.
   */
  const ownRead = readOwn
  /** A run as the page knows it: the selected one in full, any other from the run list. */
  const runOf = (runId) => (run.value?.runId === runId ? run.value : runs.value.find((r) => r.runId === runId)) ?? null
  /** The page's fresh state for an action's rule (action-offers.js): the issue, its runs, and the run acted on. */
  const offerState = (t) => ({ issue: issue.value, runs: runs.value, run: runOf(t?.runId) })
  const offerOn = (rule) => (_, t) => rule(offerState(t))
  /*
   * An open confirmation whose offer a refresh withdrew says so inside the dialog and cannot be submitted
   * (AC5): judged by the same rule as its guard, on the run the dialog was opened for.
   */
  const goneIn = (open, runIdOf, rule, label) => computed(() => (open.value && !rule(offerState({ runId: runIdOf() })) ? REFUSAL.gone(label) : ''))
  provide('issueFreshness', {
    guard, ownRead, registry: children, retry: freshRetry, synced: freshSynced,
    // What starting a run depends on, for the start dialog's guard.
    startable: () => canStart.value,
    // The run as the page last published it: props reach children only at the next render.
    run: () => run.value,
    runOf,
    offerOn,
    issue: () => issue.value,
    startIdentity: () => ({ latestRunId: latestRun.value?.runId ?? null, live: Boolean(liveRun.value) })
  })


  /* Socket events refresh the display, but the display is always rebuilt from
     persisted state — a refresh or a lost connection reconstructs the same view. */
  function onChanged (payload) {
    if (!payload?.id || (payload.id === issueId.value && payload.project === project.value)) { tracker.invalidate(); load() }
  }
  /* A run event can be about a run this browser has never seen — a start from
     another tab, or one that outlived a reload — so the list is refreshed too. */
  let pending = null
  function onRunEvent (payload) {
    if (payload?.project !== project.value || payload?.issueId !== issueId.value) return
    // Output chunks arrive many times a second during a turn and change nothing
    // persisted here; LiveOutput reads them itself. Reloading the issue, its runs
    // and the whole run (megabytes) for each one was the cost. Activity only
    // refreshes the timeline's "last seen" line, so it reloads at most every 15 s.
    if (payload?.type === 'live') return
    if (payload?.type === 'activity') {
      if (Date.now() - activityLoadAt < 15_000) return
      activityLoadAt = Date.now()
    }
    // The server moved on: a refresh already in flight may no longer settle as current.
    tracker.invalidate()
    clearTimeout(pending)
    pending = setTimeout(() => load(), 120)
  }
  let activityLoadAt = 0

  /* Reconnecting, or coming back to a hidden or sleeping tab, re-reads persisted
     state. Nothing is replayed from a buffer: the view a reconnecting browser builds
     is the same one a fresh browser builds. */
  watch(() => connection.epoch, () => { tracker.invalidate(); load() })
  watch(() => connection.resumes, () => { tracker.invalidate(); load() })
  // A full verification freezes and thaws admission (the issue read's admissionFrozen) with no event of this issue.
  watch(() => connection.verification?.seq, () => { tracker.invalidate(); load() })

  onMounted(() => {
    children.setKey(`${project.value}/${issueId.value}`)
    load()
    clock = setInterval(() => { now.value = Date.now() }, 1000)
    socket.on('issues:changed', onChanged)
    socket.on('run:event', onRunEvent)
  })

  onUnmounted(() => {
    disposed = true
    tracker.reset()
    clearInterval(clock)
    clearTimeout(pending)
    socket.off('issues:changed', onChanged)
    socket.off('run:event', onRunEvent)
  })

  watch(() => route.query.run, (runId) => {
    if (runId && runId !== selectedRunId.value && currentIssue()) chooseRun(runId)
  })
  return { freshState, tracker, children, freshRetry, freshSynced, view, mountedOn, currentIssue, stillOnIssue, runKey, load, retry, chooseRun, onStarted, REFUSAL, guard, ownRead, runOf, offerState, offerOn, goneIn, onChanged, onRunEvent }
}
