import { computed, ref, watch } from 'vue'
import { api } from '@/api'

export function useIssueDecision (page) {
  const { issue, runs, run, load, guard } = page
  /* Decision forms stay folded until asked for, except the one a finished run is waiting on. */
  const showDisposition = ref(false)
  const showPriority = ref(false)
  /* Where this issue sits in the execution order. Not severity, and not a guess
     from the text: someone decides it, says why, and that is recorded. */
  const priorityValue = ref('normal')
  const priorityReason = ref('')
  const priorityError = ref('')
  const savingPriority = ref(false)
  async function savePriority () {
    savingPriority.value = true
    priorityError.value = ''
    try {
      const body = { value: priorityValue.value, reason: priorityReason.value }
      const r = await guard({ label: 'Set priority', runId: null, before: priorityShown, identity: () => issue.value?.priority?.value ?? null, offered: () => !issue.value?.archived },
        (t) => api.setPriority(t.project, t.issueId, body))
      if (!r.sent) { priorityError.value = r.notice; return }
      priorityReason.value = ''
      showPriority.value = false
      await load()
    } catch (e) { priorityError.value = e.message } finally { savingPriority.value = false }
  }
  let priorityShown = null
  watch(showPriority, (open) => { if (open) priorityShown = issue.value?.priority?.value ?? null })
  const priorityColour = (value) => ({ urgent: 'error', high: 'warning', normal: 'primary', low: 'surface-variant' })[value] ?? undefined

  const DISPOSITION_OPTIONS = [
    { value: 'resolved', hint: 'The defect is gone' },
    { value: 'partially-resolved', hint: 'Some of it is fixed; follow-ups track the rest' },
    { value: 'split', hint: 'Broken down into the named issues' },
    { value: 'duplicate', hint: 'Already tracked by the named issue' },
    { value: 'declined', hint: 'Will not be fixed; say why' },
    { value: 'not-reproducible', hint: 'Could not be confirmed; say what was tried' },
    { value: 'superseded', hint: 'Made irrelevant by other work' },
    { value: 'not-resolved', hint: 'Closed without a fix for another reason' }
  ]
  const dispositionValue = ref('partially-resolved')
  const dispositionEvidence = ref('')
  const dispositionRelated = ref('')
  const dispositionNeedsRelated = computed(() => ['split', 'duplicate'].includes(dispositionValue.value))
  const dispositionColour = (value) => value === 'resolved' ? 'success' : ['not-resolved', 'declined'].includes(value) ? 'error' : ['split', 'duplicate'].includes(value) ? 'info' : 'warning'
  let dispositionShown = { runId: null, disposition: null }
  watch(showDisposition, (open) => { if (open) dispositionShown = { runId: run.value?.runId ?? null, disposition: issue.value?.disposition?.value ?? null } })
  const dispositionError = ref('')
  const savingDisposition = ref(false)
  async function saveDisposition () {
    savingDisposition.value = true
    dispositionError.value = ''
    try {
      const related = dispositionNeedsRelated.value ? dispositionRelated.value.split(/[\s,]+/).filter(Boolean) : null
      const shown = dispositionShown
      const body = { value: dispositionValue.value, evidence: dispositionEvidence.value, related }
      // The decision cites the run whose findings the form showed: it must still be the one on screen.
      const r = await guard({ label: 'Record the outcome', runId: shown.runId, before: shown.disposition, identity: () => issue.value?.disposition?.value ?? null, offered: () => !issue.value?.archived },
        (t) => api.setDisposition(t.project, t.issueId, { ...body, runId: t.runId }))
      if (!r.sent) { dispositionError.value = shown.runId && !runs.value.some((x) => x.runId === shown.runId) ? `The run this decision cites (${shown.runId}) no longer exists; review it again. Nothing was sent.` : r.notice; return }
      dispositionEvidence.value = ''
      dispositionRelated.value = ''
      showDisposition.value = false
      await load()
    } catch (e) { dispositionError.value = e.message } finally { savingDisposition.value = false }
  }
  return { showDisposition, showPriority, priorityValue, priorityReason, priorityError, savingPriority, savePriority, priorityColour, DISPOSITION_OPTIONS, dispositionValue, dispositionEvidence, dispositionRelated, dispositionNeedsRelated, dispositionColour, dispositionError, savingDisposition, saveDisposition }
}
