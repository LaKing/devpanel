import { computed, ref, watch } from 'vue'
import { waitingNotice } from '../action-outcome.js'
import { api } from '@/api'
import { actorName } from '@/identity'
import { offers, selectionAfterDelete } from '@/action-offers'

export function useRunActions (page) {
  const { issue, run, selectedRunId, stopRequested, answerText, answerActor, answerSending, actionError, actionNotice, openRisks, followUpFor, load, guard, runOf, offerState, offerOn } = page
  // The trash icon deletes on the click, without asking: the operator asked for exactly that.
  // The same rule the guard applies before sending (action-offers.js): offered only where the server would delete.
  const canDeleteRun = computed(() => offers.delete(offerState({ runId: run.value?.runId })))
  const deletingRun = ref(false)
  async function deleteRun () {
    if (!run.value) return
    const deleted = run.value.runId
    deletingRun.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Delete run', runId: deleted, retires: true, offered: offerOn(offers.delete) },
        (t) => api.deleteRun(t.project, t.issueId, t.runId))
      if (!r.sent) return
      // Only if the deleted run is still the one shown: a run chosen meanwhile stays chosen.
      selectedRunId.value = selectionAfterDelete(selectedRunId.value, deleted)
      await load()
    } catch (error) { actionError.value = error.message } finally { deletingRun.value = false }
  }
  const abandoning = ref(false)
  async function abandonRun () {
    if (!window.confirm('Abandon this run? Existing work and logs will be kept. The issue will stay open.')) return
    abandoning.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Abandon run', retires: true, offered: offerOn(offers.abandon) },
        (t) => api.abandonRun(t.project, t.issueId, t.runId))
      if (r.sent) await load()
    } catch (error) { actionError.value = error.message } finally { abandoning.value = false }
  }
  const creatingFollowUps = ref(false)
  async function createFollowUps () {
    creatingFollowUps.value = true
    const missing = () => openRisks.value.filter((r) => !followUpFor(r)).map((r) => r.index)
    try {
      const r = await guard({ label: 'Create follow-up issues', identity: missing, offered: (fresh, t) => offers.followUps(offerState(t), missing().length) },
        (t) => api.createFollowUps(t.project, t.issueId, t.runId, actorName(answerActor.value) || undefined))
      if (r.sent) await load()
    } catch (e) { actionError.value = e.message } finally { creatingFollowUps.value = false }
  }
  const canFinalize = computed(() => (run.value?.supportedActions ?? []).includes('finalize'))
  const finalizing = ref(false)
  async function finalizeRun () {
    if (!run.value) return
    finalizing.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Finalize run', offered: offerOn(offers.finalize('finalize')) }, (t) => api.finalizeRun(t.project, t.issueId, t.runId))
      if (!r.sent) return
      const result = r.value
      const waiting = waitingNotice(result)
      if (waiting) actionNotice.value = waiting
      else if (result.status !== 'completed') actionError.value = `Closure was evaluated again and is still blocked: ${result.blockedReason}`
      await load()
    } catch (error) { actionError.value = error.message } finally { finalizing.value = false }
  }
  /* Delivery was refused because the source changed the approved patch's own
     paths: merge the patch onto it, revalidate, deliver (POST …/reconcile-delivery). */
  const canReconcile = computed(() => (run.value?.supportedActions ?? []).includes('reconcile-delivery'))
  const reconciling = ref(false)
  async function reconcileDelivery () {
    if (!run.value) return
    reconciling.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Reconcile with source', offered: offerOn(offers.finalize('reconcile-delivery')) }, (t) => api.reconcileDelivery(t.project, t.issueId, t.runId))
      if (!r.sent) return
      const result = r.value
      const attempt = result.reconciliation
      const waiting = waitingNotice(result)
      if (waiting) actionNotice.value = waiting
      else if (result.status !== 'completed') actionError.value = attempt && attempt.state !== 'accepted'
        ? `Not reconciled (${attempt.state}): ${attempt.error ?? ''}${attempt.conflicts?.length ? ` Paths: ${attempt.conflicts.join(', ')}` : ''}`
        : `Reconciled, but delivery is still blocked: ${result.blockedReason}`
      await load()
    } catch (error) { actionError.value = error.message } finally { reconciling.value = false }
  }
  /* Reruns the installed checks on the retained candidate (POST …/refresh-checks):
     for a run stopped at closure, or only by failed checks on an approved revision,
     once a flaky or environmental failure is fixed. */
  const canRefreshChecks = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('refresh-checks'))
  const refreshingChecks = ref(false)
  async function refreshChecks () {
    if (!run.value) return
    refreshingChecks.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Refresh checks', offered: offerOn(offers.continuation('refresh-checks')) }, (t) => api.refreshChecks(t.project, t.issueId, t.runId))
      if (r.sent) await load()
    }
    catch (error) { actionError.value = error.message } finally { refreshingChecks.value = false }
  }
  /* A restart left the run without an owner. Recovery reconciles what was in
     flight from the runtimes' own records and continues only when nothing is
     uncertain; otherwise it says what still needs a person. */
  const recovering = ref(false)
  async function recoverRun () {
    if (!run.value) return
    recovering.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Recover run', offered: offerOn(offers.continuation('recover')) }, (t) => api.recoverRun(t.project, t.issueId, t.runId, actorName(answerActor.value) || undefined))
      if (!r.sent) return
      const result = r.value
      if (result.recovered === false) actionError.value = `Recovery could not continue the run: ${result.reason}`
      await load()
    } catch (error) { actionError.value = error.message } finally { recovering.value = false }
  }
  const canPause = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('pause'))
  const canResume = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('resume'))
  const canContinue = computed(() => !issue.value?.archived && (run.value?.supportedActions ?? []).includes('continue'))
  const pausing = ref(false)
  const resuming = ref(false)
  async function requestPause () {
    pausing.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Pause run', offered: offerOn(offers.pause) }, (t) => api.pauseRun(t.project, t.issueId, t.runId))
      if (r.sent) await load()
    }
    catch (error) { actionError.value = error.message }
    finally { pausing.value = false }
  }

  /**
   * Ask the run to stop. The answer is `stopping`, not `stopped`: the run settles
   * only once termination is confirmed. Repeated requests are harmless, so the
   * only reason the button disables is to stop the operator wondering.
   */
  /**
   * Answer the question a paused run asked. The engine records the answer as an
   * operator step and the run continues; a structured question accepts only one
   * of its options, which the buttons below reflect.
   */
  watch(() => run.value?.pause?.id, () => { answerText.value = '' })

  async function sendAnswer (choice = null) {
    if (!run.value?.pause) return
    const answer = (choice ?? answerText.value).trim()
    if (!answer || !actorName(answerActor.value)) { actionError.value = 'An answer and your name are both required.'; return }
    answerSending.value = true
    actionError.value = ''
    const shown = { pauseId: run.value.pause.id, question: run.value.pause.question ?? null }
    const actor = actorName(answerActor.value)
    try {
      const r = await guard({
        label: 'Answer',
        before: shown,
        identity: () => ({ pauseId: run.value?.pause?.id ?? null, question: run.value?.pause?.question ?? null }),
        offered: (fresh, t) => { const r = runOf(t.runId); return offerOn(offers.continuation('answer'))(fresh, t) && Boolean(r?.pause) && !['manual', 'full-verification'].includes(r.pause.kind) }
      }, (t) => api.answerRun(t.project, t.issueId, t.runId, answer, actor, shown.pauseId))
      if (r.sent) answerText.value = ''
    } catch (err) {
      actionError.value = err.message
    } finally {
      answerSending.value = false
      await load()
    }
  }

  async function requestStop () {
    if (!run.value) return
    stopRequested.value = true
    actionError.value = ''
    try {
      await guard({ label: 'Stop run', offered: offerOn(offers.stop) }, (t) => api.stopRun(t.project, t.issueId, t.runId, { actor: actorName(answerActor.value) || undefined }))
    } catch (err) {
      actionError.value = err.message
    } finally {
      stopRequested.value = false
      await load()
    }
  }

  return { canDeleteRun, deletingRun, deleteRun, abandoning, abandonRun, creatingFollowUps, createFollowUps, canFinalize, finalizing, finalizeRun, canReconcile, reconciling, reconcileDelivery, canRefreshChecks, refreshingChecks, refreshChecks, recovering, recoverRun, canPause, canResume, canContinue, pausing, resuming, requestPause, sendAnswer, requestStop }
}
