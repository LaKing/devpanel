<script setup>
import { inject } from 'vue'

const { blockers, noGreenStaging, useLatestGreen, outcomes, overlapWarning, notices } = inject('startRun')
</script>

<template>
  <v-alert v-if="blockers.length" type="error" variant="tonal" density="compact" class="mt-4" title="Cannot start">
    <p v-for="pre in blockers" :key="pre.kind + pre.detail" class="readiness-note">{{ pre.detail }}</p>
    <p v-if="noGreenStaging && noGreenStaging.latestGreen" class="readiness-note" data-latest-green>
      Latest green staging release: {{ noGreenStaging.latestGreen.runId }}<template v-if="noGreenStaging.latestGreen.issueId"> ({{ noGreenStaging.latestGreen.issueId }})</template>
      <v-btn size="x-small" variant="tonal" class="ml-2" @click="useLatestGreen">Use this release</v-btn>
    </p>
    <p v-else-if="noGreenStaging" class="readiness-note" data-latest-green>There is no green staging release in this project.</p>
    <p v-if="blockers.some(pre => pre.kind === 'release-configuration')" class="readiness-note">Release procedures belong in the project's infrastructure configuration. The runtime executes checkpoint, restore and health checks; the coordinator assesses the results. No manual playbook verification is required.</p>
  </v-alert>
  <v-alert v-if="outcomes.length" type="warning" variant="tonal" density="compact" class="mt-3" title="Will not close automatically">
    <p v-for="pre in outcomes" :key="pre.kind" class="readiness-note">{{ pre.detail }}</p>
  </v-alert>
  <!-- Informs, never disables Start: the operator decides. -->
  <v-alert v-if="overlapWarning" type="warning" variant="tonal" density="compact" class="mt-3" title="Another run touches these files">
    <p class="readiness-note">{{ overlapWarning.detail }}</p>
  </v-alert>
  <!-- Open by default: the third column is the place to read what the
       run will actually do, and the notices are part of that. -->
  <details v-if="notices.length" class="execution-details mt-4" open>
    <summary>Execution details</summary>
    <div v-for="pre in notices" :key="pre.kind" class="row">
      <v-icon :icon="pre.status === 'available' ? '$checkCircle' : '$clock'" size="14"
              :color="pre.status === 'available' ? 'success' : undefined" />
      <span class="row__text">{{ pre.detail }}</span>
    </div>
  </details>
</template>

<style scoped>
.stage__preview .execution-details { margin-top: 8px; }
.row { display: flex; align-items: baseline; gap: 6px 8px; flex-wrap: wrap; font-size: 0.8125rem; padding: 2px 0; }
.execution-details .row { font-size: 0.75rem; }
.row__text { flex: 1; min-width: 12rem; }
.readiness-note { font-size: 0.8125rem; line-height: 1.5; margin: 4px 0; }
.execution-details { font-size: 0.8125rem; }
.execution-details summary { cursor: pointer; padding: 4px 0; }
</style>
