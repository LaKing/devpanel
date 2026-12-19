import { computed, inject, onUnmounted, ref, watch } from 'vue'

import { api } from '@/api'
import { startAdmitted } from '@/action-offers'
import { createPreviewTracker } from '@/preview-request'

export function useStartRun (props, emit) {
  /* On the issue page: revalidate before starting (AC5). Elsewhere a start goes as before. */
  const freshness = inject('issueFreshness', null)
  /** What starting depended on when the dialog opened: the latest run and whether one was live. */
  let startShown = null

  const playbooks = ref([])
  const chosen = ref(null)
  /** 'pick' lists the playbooks; 'settings' is the chosen one's run page. */
  const step = ref('pick')
  const previewData = ref(null)
  /** The playbook the shown preview actually describes. */
  const previewedId = ref(null)
  const previewedOptions = ref(null)
  const runOptions = ref({})
  const parameterData = ref(null)
  const optionsKey = computed(() => JSON.stringify(runOptions.value))
  const loading = ref(false)
  const previewing = ref(false)
  const starting = ref(false)
  const error = ref('')
  /** A Triage start the pre-gate held: its proposals, and the operator's reason if they start anyway. */
  const hold = ref(null)
  const overrideReason = ref('')

  const open = computed({
    get: () => props.modelValue,
    set: (v) => emit('update:modelValue', v)
  })

  const selected = computed(() => playbooks.value.find((p) => p.id === chosen.value) ?? null)
  // An engine-only playbook (server/config/load.mjs resolveEngineOnly): no seats, models or limits to choose,
  // its engine phases instead; its start is refused, so the preview's blocker keeps Start disabled.
  const engineOnly = computed(() => selected.value?.kind === 'engine-only' || previewData.value?.kind === 'engine-only')
  const pickSub = (p) => !p?.ok ? 'does not resolve' : p.kind === 'engine-only' ? `${p.title || p.id} · engine-only, no seats` : (p.title || p.strategy)

  /**
   * The preview on screen has to be the preview of the thing about to start.
   *
   * Two ways it can drift: a slow response for an earlier selection landing after
   * a later one, and a failed or in-flight preview leaving the last good one on
   * screen. Both would put a person's finger on a button whose consequences the
   * page is describing incorrectly, so Start waits for a preview that matches.
   */
  const previewMatches = computed(() =>
    Boolean(previewData.value?.ok) && previewedId.value === chosen.value && previewedOptions.value === optionsKey.value)

  /* A full verification closed admission and this playbook writes the checkout (supervisor.mjs:368): no start. */
  const frozenOut = computed(() => Boolean(freshness) && previewMatches.value && !startAdmitted(freshness.issue(), previewData.value))
  const startable = computed(() =>
    Boolean(selected.value?.ok) && previewMatches.value && previewData.value.configurationReady === true && !frozenOut.value && !previewing.value && !starting.value)

  const blockers = computed(() => (previewData.value?.prerequisites ?? []).filter((p) => p.category === 'blocking'))
  // Catalogue resolution has no project or run settings. Only the matching
  // project preview can say whether this particular run needs attention.
  // A production release no green staging release matches: the page offers the
  // latest green staging release, or says there is none (release-selection.mjs).
  const noGreenStaging = computed(() => (previewMatches.value && blockers.value.find((p) => p.kind === 'no-green-staging')) || null)
  const outcomes = computed(() => (previewData.value?.prerequisites ?? []).filter((p) => p.category === 'outcome'))
  const notices = computed(() => (previewData.value?.prerequisites ?? []).filter((p) => p.category === 'information' && !(p.kind === 'path-overlap' && p.status === 'warning')))
  const overlapWarning = computed(() => (previewData.value?.prerequisites ?? []).find((p) => p.kind === 'path-overlap' && p.status === 'warning') ?? null)

  /* Only the newest preview request may write to the page. An older response is
     an answer to a question nobody is asking any more, and an options change
     supersedes a request for other options at once (src/preview-request.js). */
  const tracker = createPreviewTracker()

  async function loadPreview (id, reset = true) {
    if (reset) { runOptions.value = {}; parameterData.value = null }
    const options = JSON.parse(optionsKey.value)
    const key = optionsKey.value
    const seq = tracker.begin(key)
    error.value = ''
    previewData.value = null
    previewedId.value = null
    if (!id) return
    previewing.value = true
    try {
      const result = await api.previewPlaybook(id, { project: props.project, issue: props.issueId, runOptions: options })
      if (!tracker.isCurrent(seq)) return     // superseded while in flight
      previewData.value = result
      previewedId.value = id
      previewedOptions.value = key
      if (!parameterData.value) {
        parameterData.value = result
        // A triage starts the playbook its sizing recommends when it closes
        // autonomous: on by default here, as the issue says; the box turns it off.
        if (result.tactic === 'triage' && runOptions.value.autoStart === undefined) runOptions.value = { ...runOptions.value, autoStart: true }
      }
    } catch (e) {
      if (!tracker.isCurrent(seq)) return
      error.value = e.message
    } finally {
      if (tracker.isCurrent(seq)) { previewing.value = false; tracker.settle(seq) }
    }
  }

  watch(open, async (isOpen, _previous, onCleanup) => {
    if (!isOpen) {
      // Nothing in flight may land on the next opening.
      tracker.invalidate()
      previewing.value = false
      return
    }
    // Every opening starts at the choice, with nothing previewed: the first step
    // is the operator's, not a default the page made for them.
    let current = true
    onCleanup(() => { current = false })
    playbooks.value = []
    step.value = 'pick'
    startShown = freshness?.startIdentity() ?? null
    chosen.value = null
    hold.value = null
    overrideReason.value = ''
    previewData.value = null
    previewedId.value = null
    runOptions.value = {}
    parameterData.value = null
    error.value = ''
    loading.value = true
    try {
      // Closing and reopening can leave two catalogues in flight. A late
      // reply must not replace the new choice or open an old recommendation.
      const list = await api.listPlaybooks()
      if (!current) return
      playbooks.value = list
    } catch (e) {
      if (current) error.value = e.message
      return
    } finally {
      if (current) loading.value = false
    }
    // Opened from a recommendation: straight to that playbook's settings.
    if (props.initialPlaybook && playbooks.value.some((p) => p.id === props.initialPlaybook)) pick(props.initialPlaybook)
  })

  /** One click: the playbook is chosen and the dialog moves on to its settings. */
  function pick (id) {
    if (starting.value) return
    chosen.value = id
    step.value = 'settings'
    loadPreview(id)
  }

  /** Back to the list. The choice stays marked; picking again previews afresh. */
  function changePlaybook () {
    if (starting.value) return
    tracker.invalidate()         // an in-flight preview has nowhere to land
    previewing.value = false
    step.value = 'pick'
  }

  /*
   * Edited settings are previewed on their own, after a short pause in typing.
   * Start stays disabled until the preview on screen matches the settings, which
   * is still the rule; what changed is that nobody has to remember the button to
   * get there. The button remains for an explicit re-check.
   */
  // A hold answers one start of one playbook; choosing another clears it.
  watch(chosen, () => { hold.value = null })

  // A changed setting supersedes a preview in flight for other settings at once and
  // stops the one on screen matching; the reload follows the pause in typing.
  watch(optionsKey, (key) => {
    if (previewedOptions.value !== key) previewedOptions.value = null
    tracker.optionsChanged(key, chosen.value && parameterData.value ? () => {
      if (open.value && !previewMatches.value) loadPreview(chosen.value, false)
    } : null)
  })
  onUnmounted(() => tracker.dispose())
  const downloadError = ref('')
  const startShownAt = () => startShown

  return { props, emit, freshness, startShownAt, playbooks, chosen, step, previewData, previewedId, previewedOptions, runOptions, parameterData, optionsKey, loading, previewing, starting, error, hold, overrideReason, open, selected, engineOnly, pickSub, previewMatches, frozenOut, startable, blockers, noGreenStaging, outcomes, notices, overlapWarning, tracker, loadPreview, pick, changePlaybook, downloadError }
}
