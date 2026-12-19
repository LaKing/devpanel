import { computed, ref } from 'vue'
import { wallClockAt, wallClockPrefill } from '@/wall-clock'
import { api } from '@/api'
import { actorName } from '@/identity'
import { offers } from '@/action-offers'
import { createSeq } from '@/freshness'

export function useRunDialogs (page) {
  const { issue, run, selectedRunId, answerActor, actionError, project, issueId, runKey, load, guard, ownRead, runOf, offerOn, goneIn, resuming } = page
  /* Named failures of an approved revision's check do not stop its delivery
     (POST …/accept-check-result). On a stop with no coordinator confirmation the
     call only asks: nothing is accepted until the coordinator confirms this revision. */
  const canAcceptCheck = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('accept-check-result') && Boolean(run.value?.acceptCheck))
  const acceptCheckDialog = ref(false)
  const acceptCheckReason = ref('')
  const acceptingCheck = ref(false)
  const acceptCheckIdentity = () => run.value?.acceptCheck ? { revision: run.value.acceptCheck.revision, failures: run.value.acceptCheck.failures.map((f) => f.key).sort() } : null
  let acceptCheckShown = null
  function openAcceptCheck () {
    acceptCheckShown = { runId: run.value?.runId ?? null, ...acceptCheckIdentity(), keys: (run.value?.acceptCheck?.failures ?? []).map((f) => f.key) }
    acceptCheckReason.value = ''
    actionError.value = ''
    acceptCheckDialog.value = true
  }
  async function acceptCheckResult () {
    // A withdrawn offer is the guard's to refuse, and the dialog says why (acceptCheckGone, the guard's notice).
    if (!acceptCheckReason.value.trim()) return
    acceptingCheck.value = true
    actionError.value = ''
    try {
      const shown = acceptCheckShown
      const reason = acceptCheckReason.value.trim()
      const r = await guard({ label: 'Accept check result', runId: shown.runId, before: { revision: shown.revision, failures: shown.failures }, identity: acceptCheckIdentity, offered: (fresh, t) => offerOn(offers.continuation('accept-check-result'))(fresh, t) && Boolean(runOf(t.runId)?.acceptCheck) },
        (t) => api.acceptCheckResult(t.project, t.issueId, t.runId, { revision: shown.revision, failures: shown.keys, reason, actor: actorName(answerActor.value) || undefined }))
      if (!r.sent) { actionError.value = r.notice; return }
      acceptCheckDialog.value = false
      await load()
    } catch (error) { actionError.value = error.message } finally { acceptingCheck.value = false }
  }
  /* Processes a turn started were not proved gone (runtime/cleanup-barrier.mjs).
     A person may record that they are, with what they checked: that lifts the
     run's hold and any barrier it put on the project's checkout. */
  const canAcknowledgeCleanup = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('acknowledge-cleanup'))
  const cleanupDialog = ref(false)
  const cleanupReason = ref('')
  const cleanupBusy = ref(false)
  const cleanupError = ref('')
  let cleanupRunId = null
  /** The unproved cleanup entries the operator is acknowledging: a different set means a different acknowledgement. */
  let cleanupShown = null
  const openCleanupOf = (r) => [...(r?.openCleanup ?? [])].sort()
  function openCleanupDialog () {
    cleanupRunId = run.value?.runId ?? null
    cleanupShown = openCleanupOf(run.value)
    cleanupReason.value = ''
    cleanupError.value = ''
    cleanupDialog.value = true
  }
  async function acknowledgeCleanup () {
    cleanupBusy.value = true
    cleanupError.value = ''
    try {
      const reason = cleanupReason.value
      const r = await guard({
        label: 'Acknowledge cleanup',
        runId: cleanupRunId,
        before: cleanupShown,
        identity: (_, t) => openCleanupOf(runOf(t?.runId ?? cleanupRunId)),
        offered: offerOn(offers.acknowledgeCleanup)
      }, (t) => api.acknowledgeCleanup(t.project, t.issueId, t.runId, reason))
      if (!r.sent) { cleanupError.value = r.notice; return }
      cleanupDialog.value = false
      await load()
    } catch (error) { cleanupError.value = error.message } finally { cleanupBusy.value = false }
  }
  /* A turn left changes the integrity check could not accept — typically an
     author that failed (quota, crash) after editing. The operator inspects what
     changed and chooses: keep the partial work and continue, confirm it was
     restored, or abandon. The choice is pinned to the inspected state. */
  const integrityDialog = ref(false)
  const integrityState = ref(null)
  const integrityReason = ref('')
  const integrityBusy = ref(false)
  const integrityError = ref('')
  const integritySeq = createSeq()
  let integrityRunId = null
  async function openIntegrity () {
    integrityRunId = run.value?.runId ?? null
    integrityDialog.value = true
    integrityState.value = null
    integrityReason.value = ''
    integrityError.value = ''
    integrityBusy.value = true
    const key = runKey(integrityRunId)
    const ticket = integritySeq.next(key)
    const shown = () => integritySeq.isLatest(ticket, key) && runKey(selectedRunId.value) === key
    try {
      const state = await api.inspectIntegrity(project.value, issueId.value, integrityRunId)
      if (shown()) integrityState.value = state
    } catch (error) { if (shown()) integrityError.value = error.message } finally { if (shown()) integrityBusy.value = false }
  }
  async function resolveIntegrity (disposition) {
    integrityBusy.value = true
    integrityError.value = ''
    try {
      const stateHash = integrityState.value.stateHash
      const reason = integrityReason.value
      const r = await guard({
        label: 'Resolve integrity',
        runId: integrityRunId,
        offered: offerOn(offers.continuation('resolve-integrity')),
        // The inspected changes are read again from their source: the state hash must still be the one shown.
        source: () => ownRead(integritySeq, runKey(integrityRunId), () => api.inspectIntegrity(project.value, issueId.value, integrityRunId)),
        verify: (fresh) => {
          if (fresh.stateHash === stateHash && (fresh.dispositions ?? []).includes(disposition)) return true
          integrityState.value = fresh
          return 'The changes moved since you inspected them; review them again. Nothing was sent.'
        }
      }, (t) => api.resolveIntegrity(t.project, t.issueId, t.runId, { disposition, expectedStateHash: stateHash, reason }))
      if (!r.sent) { integrityError.value = r.notice; return }
      integrityDialog.value = false
      await load()
    } catch (error) { integrityError.value = error.message } finally { integrityBusy.value = false }
  }
  const INTEGRITY_ACTIONS = {
    'accept-partial': { label: 'Keep partial work and continue', color: 'primary' },
    restored: { label: 'Restored — continue', color: undefined },
    abandon: { label: 'Abandon run', color: 'warning' }
  }
  const resumeDialog = ref(false)
  const resumeBudgets = ref({})
  const resumeStrategy = ref({ change: '', test: '' })
  const strategyMissing = computed(() => {
    const { change, test } = resumeStrategy.value
    return Boolean(run.value?.resumeRequirement) && (!change.trim() || !test.trim() || change.trim() === test.trim())
  })
  let resumeContext
  const contextOf = () => run.value?.resumeRequirement ?? null
  const acceptShortWallClock = ref(false)
  const resumeClock = computed(() => wallClockAt(run.value?.wallClock, resumeBudgets.value.wallClockMinutes))
  function openResume () {
    const limits = run.value.budgets?.limits ?? {}
    const used = run.value.budgets?.used ?? {}
    acceptShortWallClock.value = false
    resumeStrategy.value = { change: '', test: '' }
    resumeContext = contextOf()
    resumeBudgets.value = limits.wallClockMinutes ? { wallClockMinutes: wallClockPrefill(run.value.wallClock, { resume: true }) } : {}
    for (const key of ['maxSteps', 'maxTokens']) {
      if (limits[key]) resumeBudgets.value[key] = Math.max(limits[key], (used[key === 'maxSteps' ? 'steps' : 'tokens'] ?? 0) + 1)
    }
    if (limits.maxSteps && used.steps >= limits.maxSteps) resumeBudgets.value.maxSteps = used.steps + limits.maxSteps
    if (limits.maxTokens && used.tokens >= limits.maxTokens) resumeBudgets.value.maxTokens = used.tokens + limits.maxTokens
    actionError.value = ''
    resumeRunId = run.value.runId
    resumeDialog.value = true
  }
  let resumeRunId = null
  async function resumeRun () {
    if (strategyMissing.value) return
    resuming.value = true
    actionError.value = ''
    try {
      const budgets = { ...resumeBudgets.value }
      const acceptShort = resumeClock.value?.short === true && acceptShortWallClock.value
      const strategy = resumeContext ? { ...resumeStrategy.value } : undefined
      const r = await guard({ label: 'Resume run', runId: resumeRunId, offered: offerOn(offers.continuation('resume')),
        before: resumeContext, identity: contextOf },
        (t) => api.resumeRun(t.project, t.issueId, t.runId, budgets, actorName(answerActor.value) || undefined, acceptShort, strategy))
      if (!r.sent) { actionError.value = r.notice; return }
      resumeDialog.value = false
      await load()
    } catch (error) { actionError.value = error.message }
    finally { resuming.value = false }
  }
  const acceptCheckGone = goneIn(acceptCheckDialog, () => acceptCheckShown?.runId, (s) => offers.continuation('accept-check-result')(s) && Boolean(s.run?.acceptCheck), 'Accept check result')
  const resumeGone = goneIn(resumeDialog, () => resumeRunId, offers.continuation('resume'), 'Resume run')
  const cleanupGone = goneIn(cleanupDialog, () => cleanupRunId, offers.acknowledgeCleanup, 'Acknowledge cleanup')
  const integrityGone = goneIn(integrityDialog, () => integrityRunId, offers.continuation('resolve-integrity'), 'Resolve integrity')
  return { canAcceptCheck, acceptCheckDialog, acceptCheckReason, acceptingCheck, acceptCheckIdentity, openAcceptCheck, acceptCheckResult, canAcknowledgeCleanup, cleanupDialog, cleanupReason, cleanupBusy, cleanupError, openCleanupOf, openCleanupDialog, acknowledgeCleanup, integrityDialog, integrityState, integrityReason, integrityBusy, integrityError, integritySeq, openIntegrity, resolveIntegrity, INTEGRITY_ACTIONS, resumeDialog, resumeBudgets, resumeStrategy, strategyMissing, acceptShortWallClock, resumeClock, openResume, resumeRun, acceptCheckGone, resumeGone, cleanupGone, integrityGone }
}
