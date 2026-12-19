<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { provide, ref, watch } from 'vue'

import DialogHeader from './DialogHeader.vue'
import PlaybookPicker from './start-run/PlaybookPicker.vue'
import ChosenPlaybook from './start-run/ChosenPlaybook.vue'
import SeatSettings from './start-run/SeatSettings.vue'
import RunOptions from './start-run/RunOptions.vue'
import RunPreview from './start-run/RunPreview.vue'
import StartHold from './start-run/StartHold.vue'
import StartActions from './start-run/StartActions.vue'
import { useStartRun } from '@/composables/start-run'
import { useStartRunOptions } from '@/composables/start-run-options'
import { useStartRunLaunch } from '@/composables/start-run-launch'

/*
 * Two steps: pick a playbook with one click, then settle the settings for this
 * run, read what it would do, and start it.
 *
 * The preview invokes nothing — it is the same offline resolution the CLI
 * performs. Starting is the first thing here that costs anything, and says so.
 */

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  project: { type: String, required: true },
  issueId: { type: String, required: true },
  /** Ended runs of the issue: what "Accumulate results" would carry. */
  priorRuns: { type: Number, default: 0 },
  /** A playbook to open at its settings, e.g. the one a triage recommended. */
  initialPlaybook: { type: String, default: null }
})
const emit = defineEmits(['update:modelValue', 'started'])

const dialog = useStartRun(props, emit)
Object.assign(dialog, useStartRunOptions(dialog))
Object.assign(dialog, useStartRunLaunch(dialog))
provide('startRun', dialog)
const { open, step, starting, frozenOut, freshness, error } = dialog
const stepTitle = ref(null)

// Each step replaces the button that opened it. Keep keyboard navigation
// inside the dialog and bring the top of the settings back into view.
watch(step, value => {
  const title = stepTitle.value
  if (!open.value || !title) return
  const body = title.parentElement
  if (value === 'settings') {
    body.scrollTop = 0
    title.focus({ preventScroll: true })
  } else {
    body.querySelector('.pick--on')?.focus()
  }
}, { flush: 'post' })
</script>

<template>
  <PanelDialog aria-label="Run a playbook" v-model="open" :max-width="step === 'pick' ? 888 : 1880" :persistent="starting" scrollable>
    <v-card elevation="0">
      <DialogHeader title="Run a playbook" :busy="starting" @close="open = false" />
      <v-divider />

      <v-card-text class="body">
        <h3 ref="stepTitle" class="stepline" tabindex="-1">
          <span class="stepline__n">Step {{ step === 'pick' ? 1 : 2 }} of 2</span>
          <span>{{ step === 'pick' ? 'Choose a playbook' : 'Settings for this run' }}</span>
        </h3>

        <!-- Step 1: a list rather than a dropdown — each option carries a title,
             a strategy and a resolution state, and one click on it is the
             choice. -->
        <template v-if="step === 'pick'">
          <PlaybookPicker />
        </template>

        <!-- Step 2: the chosen playbook, its settings, and the preview. -->
        <template v-else>
          <ChosenPlaybook />

        <!-- Desktop: three columns — who does the work, how the run is bounded,
             and what that resolves to — so the whole step is in view at once.
             Narrow screens stack them. -->
        <div class="stage mt-3">
        <SeatSettings />

        <RunOptions />

        <RunPreview />
        </div>
        </template>

        <v-alert v-if="frozenOut" type="warning" variant="tonal" density="compact" class="mt-4" data-test="start-frozen">
          Full verification {{ freshness.issue()?.admissionFrozen?.cycleId ?? 'unknown' }} protects this checkout.
          This playbook needs exclusive access or cannot run in isolation. Wait for the cycle to finish.
        </v-alert>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-4">{{ error }}</v-alert>
        <StartHold />
      </v-card-text>

      <v-divider />
      <StartActions />
    </v-card>
  </PanelDialog>
</template>

<style scoped>
.stage { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr) minmax(0, 7fr); gap: 0 24px; align-items: start; }
/* On a mid-size desktop the limits column needs the room more than the seats. */
@media (max-width: 1500px) { .stage { grid-template-columns: minmax(0, 4fr) minmax(0, 7fr) minmax(0, 7fr); } }
@media (max-width: 1100px) {
  .stage { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .stage { grid-template-columns: minmax(0, 1fr); }
}
.body { padding: 16px 20px; }
.stepline { display: flex; flex-wrap: wrap; font-weight: 600; align-items: baseline; gap: 10px; margin: 0 0 8px; font-size: 0.8125rem; }
.stepline__n { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); }
</style>
