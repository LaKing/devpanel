import { computed, ref, watch } from 'vue'
import { waitingNotice } from '../action-outcome.js'
import { api } from '@/api'
import { offers } from '@/action-offers'
import { createSeq } from '@/freshness'

export function useRunIntegration (page) {
  const { run, selectedRunId, actionError, actionNotice, project, issueId, short, runKey, load, guard, ownRead, runOf, offerOn, integritySeq } = page
  const canIntegrate = computed(() => (run.value?.supportedActions ?? []).includes('integrate'))
  const applyingArtifact = ref(false)
  async function applyArtifact () {
    applyingArtifact.value = true
    actionError.value = ''
    try {
      const revision = run.value.delivery.revision
      const r = await guard({
        label: 'Apply patch to project',
        before: { revision },
        identity: () => ({ revision: run.value?.delivery?.revision }),
        offered: offerOn(offers.applyArtifact)
      }, (t) => api.applyArtifact(t.project, t.issueId, t.runId, revision))
      const waiting = r.sent ? waitingNotice(r.value) : null
      if (waiting) actionNotice.value = waiting
      if (r.sent) await load()
    } catch (error) { actionError.value = error.message } finally { applyingArtifact.value = false }
  }
  async function downloadPatch () {
    try {
      const blob = await api.downloadRunPatch(project.value, issueId.value, run.value.runId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `${run.value.runId}.patch`; a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { actionError.value = error.message }
  }
  const integrationTargetInfo = ref(null)
  const loadingTarget = ref(false)
  const integrating = ref(false)
  const integrationError = ref('')
  const integrationSeq = createSeq()
  async function loadIntegrationTarget () {
    const runId = run.value.runId
    const key = runKey(runId)
    const ticket = integrationSeq.next(key)
    const shown = () => integrationSeq.isLatest(ticket, key) && runKey(selectedRunId.value) === key
    loadingTarget.value = true
    integrationError.value = ''
    try {
      const info = await api.integrationTarget(project.value, issueId.value, runId)
      if (shown()) integrationTargetInfo.value = info
    } catch (e) { if (shown()) integrationError.value = e.message } finally { if (shown()) loadingTarget.value = false }
  }
  // Leaving the run (or the issue) invalidates every inspection read in flight, so none lands after a return to it.
  watch([() => run.value?.runId, project, issueId], () => {
    integrationSeq.next(null)
    integritySeq.next(null)
    integrationTargetInfo.value = null
    loadingTarget.value = false
  })
  const integrationPhase = (_, t) => runOf(t?.runId ?? run.value?.runId)?.integration?.phase ?? null
  async function reconcileIntegration () {
    try {
      const r = await guard({ label: 'Finish it now', identity: integrationPhase, offered: offerOn(offers.reconcileIntegration) },
        (t) => api.reconcileIntegration(t.project, t.issueId, t.runId))
      // Accepted and waiting for a full verification (202 waiting): a notice, never an error.
      const waiting = r.sent ? waitingNotice(r.value) : null
      if (waiting) actionNotice.value = waiting
      if (r.sent) await load()
    } catch (e) { integrationError.value = e.message }
  }
  async function integrate () {
    const target = integrationTargetInfo.value
    if (!target?.branch || !target.head) return
    const revision = run.value.closure?.revision
    const runId = run.value.runId
    if (!window.confirm(`Integrate revision ${revision?.slice(0, 23)}… into ${target.branch} at ${target.head.slice(0, 12)}? This merges the candidate's commit.`)) return
    integrating.value = true
    integrationError.value = ''
    try {
      const r = await guard({
        label: 'Merge the change',
        runId,
        before: { revision },
        identity: () => ({ revision: run.value?.closure?.revision }),
        offered: offerOn(offers.integrate),
        // The target branch is read again: the merge goes only onto the head that was shown.
        source: () => ownRead(integrationSeq, runKey(runId), () => api.integrationTarget(project.value, issueId.value, runId)),
        verify: (fresh) => {
          const sameTarget = offers.mergeTarget(fresh) &&
            fresh.repository === target.repository && fresh.branch === target.branch && fresh.head === target.head
          if (sameTarget) return true
          integrationTargetInfo.value = fresh
          if (!offers.mergeTarget(fresh) || fresh.repository !== target.repository) return 'The merge target is no longer confirmed as the candidate\'s repository (it changed, or could not be read). Review it again; nothing was sent.'
          return `The target branch moved (${short(target.head)} → ${short(fresh.head)}) since you prepared the merge. Review it again; nothing was sent.`
        }
      }, (t) => api.integrateRun(t.project, t.issueId, t.runId, { expectedRevision: revision, targetBranch: target.branch, expectedTargetHead: target.head }))
      if (!r.sent) { integrationError.value = r.notice; return }
      const result = r.value
      const waiting = waitingNotice(result)
      if (waiting) actionNotice.value = waiting
      else if (result.error) integrationError.value = result.error
      integrationTargetInfo.value = null
      await load()
    } catch (e) { integrationError.value = e.message } finally { integrating.value = false }
  }
  return { canIntegrate, applyingArtifact, applyArtifact, downloadPatch, integrationTargetInfo, loadingTarget, integrating, integrationError, integrationSeq, loadIntegrationTarget, integrationPhase, reconcileIntegration, integrate }
}
