import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { alertDestination, alertSections } from '@/notifications'
import { rememberedActor } from '@/identity'
import { readFolder, readHidden, revealSectionState, sectionShown, toggleSectionState, writeFolder, writeHidden } from '@/issue-sections'

export function useIssuePage () {
  const route = useRoute()
  const router = useRouter()

  const issue = ref(null)
  const runs = ref([])
  const run = ref(null)
  const selectedRunId = ref(null)
  const selectedTurn = ref(null)
  const loading = ref(true)
  const loadError = ref('')
  const showStart = ref(false)
  /** The playbook the start dialog opens at: a triage's recommendation, or none (the list). */
  const startPlaybook = ref(null)
  function openStart (playbook = null) { startPlaybook.value = playbook; showStart.value = true }
  const PLAYBOOK_TITLES = { prompt: 'Prompt', 'plan-and-implement': 'Plan and implement' }
  const playbookTitle = (id) => PLAYBOOK_TITLES[id] ?? id
  const stopRequested = ref(false)
  const answerText = ref('')
  const answerActor = ref(rememberedActor())
  const answerSending = ref(false)
  const actionError = ref('')
  /* Why an action was not sent: what changed, or that the current state could not be confirmed. */
  const actionNotice = ref('')

  const project = computed(() => route.params.project)
  const issueId = computed(() => route.params.id)
  const projectLabel = computed(() => String(project.value).replace(/-project$/, ''))

  const RUN_COLOUR = {
    preflighting: 'primary', running: 'primary', stopping: 'warning',
    completed: 'success', blocked: 'warning',
    cancelled: undefined, failed: 'error', pending: undefined, paused: undefined
  }

  /* A run is live from the moment it is reserved — preflight probes cost money
     before the first turn, so that window is part of the run, not a gap before it. */
  const LIVE = ['preflighting', 'pending', 'running', 'stopping']

  const now = ref(Date.now())

  /* One run at a time per issue — the server enforces it with a lock, and the UI
     must not offer a button the server would refuse. */
  const liveRun = computed(() => runs.value.find((r) => LIVE.includes(r.status)) ?? null)

  /* What may be started is the server's decision, not the page's: a run that ended
     needing recovery declines even a new run, and a button that ignored that would
     promise something the server refuses. */
  const interruptedRuns = computed(() => runs.value.filter(r => (r.supportedActions ?? []).includes('abandon')))
  const runStatus = r => r.blockedReason === 'recovery-required' || (r.status !== 'paused' && (r.supportedActions ?? []).includes('abandon')) ? 'Interrupted — needs recovery' : r.status

  const latestRun = computed(() => runs.value[0] ?? null)
  const canStart = computed(() => {
    if (issue.value?.archived) return false
    if (liveRun.value) return false
    if (!latestRun.value) return true
    return (latestRun.value.supportedActions ?? []).includes('start-new')
  })

  /* The issue folder, in the issue card: open by itself only when there is no
     run to look at, since then it is all there is. Opening or closing it by hand
     is remembered in this browser and then holds on every issue. */
  const folderChoice = ref(readFolder())
  const showFolder = ref(folderChoice.value ?? false)
  function toggleFolder () {
    showFolder.value = !showFolder.value
    folderChoice.value = showFolder.value
    writeFolder(showFolder.value)
  }
  /* A packed archive's results, newest run first. */
  const packedResults = computed(() => [...(issue.value?.archive?.results ?? [])].sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? ''))))
  watch(() => [issueId.value, runs.value.length, issue.value?.packed], () => { if (folderChoice.value === null && !runs.value.length && !issue.value?.packed) showFolder.value = true })

  /** A run chosen in the picker (or the URL) whose read has not landed yet. */
  const pendingRunId = ref(null)
  const runNotice = ref('')
  /** Counts issue reloads, so panels that read their own endpoints follow the page. */
  const issueVersion = ref(0)
  // Open questions the top-level supervisor asked about this issue (ask_operator), read with the issue.
  const supervisorQuestions = ref([])

  /*
   * The Sections bar: any card or section can be hidden so the rest get the
   * room. One choice for every issue, remembered in this browser
   * (issue-sections.js). A section cannot be toggled while the card it sits in
   * is hidden; the bar itself is outside every card, so nothing is ever lost.
   */
  // The saved choice, and what an alert link shows on top of it for this visit only (issue-sections.js).
  const sections = ref({ hidden: readHidden(), revealed: [] })
  const shown = (id) => sectionShown(sections.value, id)
  function toggleSection (id) {
    const { save, ...next } = toggleSectionState(sections.value, id)
    sections.value = next
    if (save) writeHidden(next.hidden)
  }
  const pageSections = computed(() => {
    const i = issue.value
    if (!i) return []
    const withRun = Boolean(run.value) && !i.packed
    return [
      { id: 'issue', label: 'Issue' },
      { id: 'decision', label: 'Decision', parents: ['issue'] },
      !i.packed && { id: 'assess', label: 'Assess', parents: ['issue'] },
      supervisorQuestions.value.length > 0 && { id: 'questions', label: `Questions (${supervisorQuestions.value.length})` },
      i.archived && { id: 'stats', label: 'Time spent' },
      { id: 'run', label: i.packed ? 'Run results' : 'Run' },
      withRun && { id: 'runbar', label: 'Run picker', parents: ['run'] },
      !i.packed && { id: 'status', label: 'Status', parents: ['run'] },
      withRun && { id: 'timeline', label: 'Steps', parents: ['run'] },
      withRun && { id: 'detail', label: 'Step detail', parents: ['run'] },
      withRun && { id: 'outcome', label: 'Outcome', parents: ['run', 'detail'] },
      withRun && { id: 'tech', label: 'Technical details', parents: ['run', 'detail'] }
    ].filter(Boolean)
  })
  const workspaceColumns = computed(() => Number(shown('timeline')) + Number(shown('detail')))
  /* Read from what the run card actually renders: without a run it holds only
     the status. A card with nothing left in it leaves the page; on wide screens
     it takes the height only while it shows something that can use it (the
     status or the workspace), otherwise the issue card does. */
  const runEmpty = computed(() => !issue.value?.packed && !shown('status') && !(run.value && (shown('runbar') || workspaceColumns.value > 0)))
  const runFills = computed(() => shown('run') && (Boolean(issue.value?.packed) || shown('status') || (Boolean(run.value) && workspaceColumns.value > 0)))

  /*
   * An operator alert opens this page at one waiting event of one run (docs/operator-alerts.md): ?run= picks the run,
   * pause= / recovery= / wait=owner-input say which wait. src/notifications.js alertDestination decides from the run as
   * it is now: still waiting (the page scrolls to that action), needing recovery instead, or already handled.
   * Declared after issue, run and the Sections bar, because a watch reads its source at setup. The sections holding
   * the target are shown for this visit (alertSections), never written to the remembered choice.
   */
  const alertTarget = computed(() => alertDestination(run.value, route.query))
  function revealSections (ids) {
    if (ids.some((id) => !shown(id))) sections.value = revealSectionState(sections.value, ids)
  }
  // An archived issue lists its runs from the archive: an alert's ?run= opens and marks the one it named.
  watch(() => (issue.value?.packed && route.query.run ? `${issue.value.id}:${route.query.run}` : null), async (key) => {
    if (!key) return
    revealSections(alertSections('packed'))
    await nextTick()
    document.querySelector(`[data-packed-run="${CSS.escape(String(route.query.run))}"]`)?.scrollIntoView({ block: 'center' })
  }, { immediate: true })
  // Every alert link shows where it landed: the action while it waits, otherwise the note and the run as it is now.
  watch(() => alertTarget.value ? `${run.value?.runId}:${alertTarget.value.state}:${alertTarget.value.target}` : null, async (key) => {
    if (!key) return
    const action = alertTarget.value.state !== 'handled' ? alertTarget.value.target : null
    revealSections(alertSections(action))
    await nextTick()
    document.querySelector(action ? `[data-alert-action="${action}"]` : '[data-testid="alert-target"]')?.scrollIntoView({ block: 'center' })
  }, { immediate: true })
  return { route, router, issue, runs, run, selectedRunId, selectedTurn, loading, loadError, showStart, startPlaybook, openStart, PLAYBOOK_TITLES, playbookTitle, stopRequested, answerText, answerActor, answerSending, actionError, actionNotice, project, issueId, projectLabel, RUN_COLOUR, LIVE, now, liveRun, interruptedRuns, runStatus, latestRun, canStart, folderChoice, showFolder, toggleFolder, packedResults, pendingRunId, runNotice, issueVersion, supervisorQuestions, sections, shown, toggleSection, pageSections, workspaceColumns, runEmpty, runFills, alertTarget, revealSections }
}
