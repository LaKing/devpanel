<script setup>
import { inject } from 'vue'
import NoRunStatus from '@/components/issue/NoRunStatus.vue'
import RunPicker from '@/components/issue/RunPicker.vue'
import RunControls from '@/components/issue/RunControls.vue'
import RunStatus from '@/components/issue/RunStatus.vue'
import RunWorkspace from '@/components/issue/RunWorkspace.vue'

const { run, RUN_COLOUR, shown, workspaceColumns, runEmpty, alertTarget, elapsed, costText } = inject('issuePage')
</script>

<template>
  <v-card v-show="shown('run') && !runEmpty" elevation="0" border :class="['card', 'runcard', { 'runcard--status-fills': run && !workspaceColumns }]">
    <!-- ------------------------------------------- where this stands -->
    <NoRunStatus />


    <template v-if="run">
      <v-alert v-if="alertTarget" :type="alertTarget.state === 'handled' ? 'success' : alertTarget.state === 'recovery' ? 'warning' : 'info'" variant="tonal" density="compact" class="mb-2" data-testid="alert-target">
        <template v-if="alertTarget.state === 'waiting'">This run is still waiting on the {{ alertTarget.what }} the alert named: its action is highlighted below.</template>
        <template v-else-if="alertTarget.state === 'recovery'">The run now needs recovery, so the {{ alertTarget.what }} the alert named cannot be answered until it is recovered.</template>
        <template v-else>The {{ alertTarget.what }} the alert named was already handled. The run is now {{ alertTarget.status }}<template v-if="alertTarget.blockedReason"> ({{ alertTarget.blockedReason.replace(/-/g, ' ') }})</template>.</template>
      </v-alert>
      <div v-show="shown('runbar')" class="runbar">
        <RunPicker />
        <div class="runbar__meta">
          <v-chip size="small" variant="tonal" :color="RUN_COLOUR[run.status]">{{ run.status }}</v-chip>
          <!-- Ran without the seat fence (macOS under the install's opt-in): always shown for that run. -->
          <v-chip v-if="run.unfenced" size="small" variant="tonal" color="warning" :title="run.unfenced.reason">unfenced</v-chip>
          <span>{{ elapsed ?? '—' }}</span>
          <span v-if="costText">{{ costText }}</span>
          <code class="runbar__id">{{ run.runId }}</code>
        </div>
      <RunControls />
      </div>

    <RunStatus />
      <!-- Steps on the left, the selected one on the right. The summary
           entry holds what the run left behind; an in-flight turn opens
           its live terminal. -->
      <RunWorkspace />
    </template>
  </v-card>
</template>

<style scoped>
@media (min-width: 1100px) {
  /* The steps get the height; a long status scrolls in its own box. */
  .runcard > .status { flex: none; max-height: min(30vh, 240px); overflow-y: auto; }
  /* Hidden sections give their height to what is shown: the status, when the
     steps and the detail are both hidden; the issue card, when the run card
     has nothing left that uses height. */
  .runcard--status-fills > .status { flex: 1; max-height: none; }
}
/* ---- run bar: which run, how it stands, what can be done */
.runbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; padding: 12px 16px 10px; }
.runbar .runs__select { flex: 0 1 26rem; min-width: min(100%, 16rem); }
.runbar__meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; font-size: 0.8125rem; min-width: 0; }
.runbar__meta > span { opacity: 0.7; }
.runbar__id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; opacity: 0.5; overflow-wrap: anywhere; }
</style>
