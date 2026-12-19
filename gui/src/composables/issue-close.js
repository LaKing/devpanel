import { computed, ref } from 'vue'
import { api } from '@/api'
import { actorName } from '@/identity'
import { offers } from '@/action-offers'
import { stopsForClose } from '@/freshness'

export function useIssueClose (page) {
  const { router, issue, runs, actionError, LIVE, liveRun, interruptedRuns, stillOnIssue, load, guard, offerOn, goneIn } = page
  const archiving = ref(false)

  /* Closing an issue without a disposition is always allowed: the dialog offers
     to record a reason, and whatever is given lands on the record as an override. */
  const closeDialog = ref(false)
  const closeReason = ref('')
  /* What the Close dialog describes: which variant it offers and what it stops or abandons. */
  const closeIdentity = () => ({
    variant: liveRun.value ? 'live' : interruptedRuns.value.length ? 'interrupted' : issue.value?.disposition ? 'plain' : 'no-disposition',
    hasDisposition: Boolean(issue.value?.disposition),
    liveRunIds: runs.value.filter((r) => LIVE.includes(r.status)).map((r) => r.runId),
    interruptedRunIds: interruptedRuns.value.map((r) => r.runId)
  })
  async function archiveIssue () {
    if (archiving.value) return
    if ((!issue.value?.disposition || liveRun.value || interruptedRuns.value.length) && !closeDialog.value) { closeDialog.value = true; return }
    archiving.value = true
    actionError.value = ''
    // Everything the close sends is fixed at this click; a later page (or issue) changes none of it.
    const before = closeIdentity()
    const overrideReason = closeReason.value
    let op = null
    try {
      const guarded = await guard({ label: 'Close issue', runId: null, before, identity: closeIdentity, offered: () => !issue.value?.archived },
        (t) => ({ project: t.project, id: t.issueId, ...before, overrideReason }))
      if (!guarded.sent) return
      op = guarded.value
      const confirmedAbandonments = new Set(op.interruptedRunIds)
      const initialRuns = await api.listRuns(op.project, op.id)
      // Only the runs the confirmation named are stopped; a run that started since means the close changed.
      const { stop, unexpected } = stopsForClose(op.liveRunIds, initialRuns.filter(r => LIVE.includes(r.status)).map((r) => r.runId))
      if (unexpected.length) {
        if (stillOnIssue(op)) await load()
        throw new Error(`A run started after you confirmed (${unexpected.join(', ')}); nothing was stopped. Review it and press Close issue again.`)
      }
      // Every later write passes the guard again: the terms the operator confirmed must still hold at that moment,
      // and each is sent to the captured location. A refusal stops the close and says what changed.
      const termsHold = () => !issue.value?.archived && Boolean(issue.value?.disposition) === op.hasDisposition
      // Each step names the issue (and run) it writes to: if the page now shows another issue, it refuses.
      // After a write of this close the page is read again before the next step is judged: the reply to a stop or an
      // abandonment can arrive before the event that marks the page stale, and the runs on screen would refuse the step.
      // The write's own events arrive in a burst, each starting a read: one that a newer read overtook is repeated.
      let wrote = false
      const readAgain = async () => { for (let i = 0; i < 5 && stillOnIssue(op); i++) if (await load() !== 'superseded') return }
      const step = async (label, runId, offered, send) => {
        if (wrote) await readAgain()
        const result = await guard({
          label, issue: { project: op.project, issueId: op.id }, runId, retires: runId != null, offered,
          verify: () => termsHold() || 'The issue changed while it was being closed (an outcome was recorded, or it was archived). Nothing more was sent; review it and close again.'
        }, () => send())
        wrote ||= result.sent
        return result
      }
      for (const id of stop) {
        if (!(await step('Stop run', id, offerOn(offers.closeStop), () => api.stopRun(op.project, op.id, id, { wait: true, actor: actorName(page.answerActor?.value) || undefined }))).sent) return
      }
      const deadline = Date.now() + 30000
      let currentRuns = await api.listRuns(op.project, op.id)
      while (currentRuns.some(r => LIVE.includes(r.status))) {
        if (Date.now() >= deadline) throw new Error('The run is still stopping. Wait for it to finish, then try closing again.')
        await new Promise(resolve => setTimeout(resolve, 500))
        currentRuns = await api.listRuns(op.project, op.id)
      }
      const pending = currentRuns.filter(r => (r.supportedActions ?? []).includes('abandon'))
      if (pending.some(r => !confirmedAbandonments.has(r.runId))) {
        if (stillOnIssue(op)) await load()
        throw new Error('The run needs recovery. Review the abandonment confirmation and press Close issue again.')
      }
      for (const item of pending) {
        if (!(await step('Abandon run', item.runId, offerOn(offers.abandon), () => api.abandonRun(op.project, op.id, item.runId))).sent) return
      }
      if (!(await step('Close issue', null, offerOn(offers.archive),
        () => api.archiveIssue(op.project, op.id, op.hasDisposition ? {} : { overrideReason: op.overrideReason }))).sent) return
      if (!stillOnIssue(op)) return
      closeDialog.value = false
      await router.push(`/projects/${op.project}`)
    } catch (error) { if (!op || stillOnIssue(op)) actionError.value = error.message } finally { archiving.value = false }
  }

  async function restoreIssue () {
    archiving.value = true
    actionError.value = ''
    try {
      const r = await guard({ label: 'Restore issue', runId: null, offered: () => Boolean(issue.value?.archived) },
        (t) => api.restoreIssue(t.project, t.issueId))
      if (r.sent) await load()
    } catch (error) { actionError.value = error.message } finally { archiving.value = false }
  }
  const closeTitle = computed(() => liveRun.value ? 'Stop and close this issue?' : interruptedRuns.value.length ? 'Close and abandon interrupted work?' : 'Close without a disposition?')
  const closeGone = goneIn(closeDialog, () => null, (s) => Boolean(s.issue) && !s.issue.archived, 'Close issue')
  return { archiving, closeDialog, closeReason, closeIdentity, archiveIssue, restoreIssue, closeTitle, closeGone }
}
