import { computed } from 'vue'

export function useStartRunOptions (dialog) {
  const { runOptions, parameterData, previewMatches, previewData, noGreenStaging } = dialog
  // The environment the run would release to: the chosen one, else the default (staging, never production).
  const releaseEnvironment = computed(() => runOptions.value.environment ?? parameterData.value?.parameterDefinitions?.release?.default ?? '')
  const productionChosen = computed(() => parameterData.value?.parameterDefinitions?.release?.tactic === 'deployment' &&
    Boolean(releaseEnvironment.value) && !['staging', 'staging-then-production'].includes(releaseEnvironment.value))
  const filledRelease = computed(() => (previewMatches.value && previewData.value?.release?.releaseIdSource === 'filled') ? previewData.value.release.filledFrom : null)
  function setEnvironment (value) {
    const { releaseId: _releaseId, ...rest } = runOptions.value
    // A named releaseId belongs to production only; another environment drops it.
    runOptions.value = { ...(value === 'production' || !['staging', 'staging-then-production'].includes(value) ? runOptions.value : rest), environment: value }
  }
  function useLatestGreen () {
    if (noGreenStaging.value?.latestGreen) runOptions.value = { ...runOptions.value, releaseId: noGreenStaging.value.latestGreen.runId }
  }

  const budgetFields = [
    { key: 'maxSteps', label: 'Maximum turns' },
    { key: 'wallClockMinutes', label: 'Time limit (min)' },
    { key: 'maxTokens', label: 'Token limit' }
  ]
  const seats = computed(() => (parameterData.value?.parameterDefinitions?.seats ?? parameterData.value?.participants ?? []).map(s => ({...s, ...parameterData.value?.participants?.find(p => p.role === s.role)})))
  const models = computed(() => parameterData.value?.parameterDefinitions?.models ?? [])
  /* The playbook's own default, as first previewed — parameterData is the
     untouched preview, so it reports the default even after an override. */
  const playbookIntent = computed(() => parameterData.value?.intent ?? null)
  const NONE = '__none__'
  /* What the selector shows: '' when the option is omitted, NONE when it is
     explicitly null, else the chosen id. */
  const intentChoice = computed(() => {
    if (!Object.hasOwn(runOptions.value, 'intent')) return ''
    return runOptions.value.intent === null ? NONE : runOptions.value.intent
  })
  function setIntent (value) {
    const next = { ...runOptions.value }
    if (value === '') delete next.intent            // omitted: the playbook default applies
    else next.intent = value === NONE ? null : value  // null: no overlay; id: that overlay
    runOptions.value = next
  }
  const baseChoice = computed(() => {
    const b = runOptions.value.base
    if (b === undefined) return ''
    return typeof b === 'object' ? 'commit' : b
  })
  /* The box shows the mode that will actually run: the per-run choice when one
     was made, else the configured default. A choice equal to the default is
     omitted from the wire; one that differs is sent explicitly either way, so
     unchecking a playbook that defaults to in-place really does isolate. */
  const configuredIsolation = computed(() => parameterData.value?.workspace?.isolation ?? 'git-worktree')
  const inPlace = computed(() => (runOptions.value.isolation ?? configuredIsolation.value) === 'in-place')
  function setIsolation (checked) {
    const next = { ...runOptions.value }
    const mode = checked ? 'in-place' : 'git-worktree'
    if (mode === configuredIsolation.value) delete next.isolation
    else next.isolation = mode
    runOptions.value = next
  }
  /* The escaping-symlink refusal names this choice; without a control here the
     only way to take its advice was a project file. Omitted: the configured policy. */
  function setAccumulate (on) {
    const next = { ...runOptions.value }
    if (on) next.accumulate = true
    else delete next.accumulate
    runOptions.value = next
  }
  function setAutoStart (on) {
    runOptions.value = { ...runOptions.value, autoStart: on }
  }
  const isTriage = computed(() => parameterData.value?.tactic === 'triage')
  const limitsChanged = computed(() => Boolean(Object.keys(runOptions.value.budgets ?? {}).length || Object.keys(runOptions.value.rounds ?? {}).length || runOptions.value.repairAttempts != null))
  const symlinksChoice = computed(() => runOptions.value.symlinks ?? '')
  function setSymlinks (value) {
    const next = { ...runOptions.value }
    if (value === '') delete next.symlinks
    else next.symlinks = value
    runOptions.value = next
  }
  function setBase (value) {
    const next = { ...runOptions.value }
    if (value === '') delete next.base
    else next.base = value
    runOptions.value = next
  }
  const chosenIntent = computed(() => {
    const id = Object.hasOwn(runOptions.value, 'intent') ? runOptions.value.intent : playbookIntent.value?.id ?? null
    return id === null ? null : parameterData.value?.parameterDefinitions?.intents?.find((i) => i.id === id) ?? null
  })
  function argument (group, key, fallback) { return runOptions.value[group]?.[key] ?? fallback }
  function setNumber (group, key, value) {
    const values = { ...runOptions.value[group] }
    if (value === '') delete values[key]
    else values[key] = Number(value)
    runOptions.value = { ...runOptions.value, [group]: values }
  }
  function chosenModel (participant) {
    const id = runOptions.value.participants?.[participant.role]?.model ?? participant.model
    return models.value.find((m) => m.id === id)
  }
  function participantEffort (participant) {
    const edited = runOptions.value.participants?.[participant.role]
    if (edited && Object.hasOwn(edited, 'effort')) return edited.effort ?? ''
    return participant.effort ?? ''
  }
  function setParticipant (role, values) {
    runOptions.value = { ...runOptions.value, participants: {
      ...runOptions.value.participants,
      [role]: { ...runOptions.value.participants?.[role], ...values }
    } }
  }

  return { releaseEnvironment, productionChosen, filledRelease, setEnvironment, useLatestGreen, budgetFields, seats, models, playbookIntent, NONE, intentChoice, setIntent, baseChoice, configuredIsolation, inPlace, setIsolation, setAccumulate, setAutoStart, isTriage, limitsChanged, symlinksChoice, setSymlinks, setBase, chosenIntent, argument, setNumber, chosenModel, participantEffort, setParticipant }
}
