<script setup>
import { inject } from 'vue'

const { runs, selectedRunId, runStatus, pendingRunId, runTitle, chooseRun } = inject('issuePage')
</script>

<template>
  <v-select
    :model-value="pendingRunId ?? selectedRunId"
    :loading="pendingRunId != null"
    :items="runs"
    :item-title="runTitle"
    item-value="runId"
    class="runs__select"
    :label="`Run ${runs.length - runs.findIndex((r) => r.runId === selectedRunId)} of ${runs.length}`"
    density="compact"
    variant="outlined"
    hide-details
    @update:model-value="chooseRun"
  >
    <template #item="{ props: itemProps, item }">
      <v-list-item v-bind="itemProps" role="option" :title="runTitle(item)">
        <template #subtitle>{{ item.explanation?.headline ?? runStatus(item) }}</template>
      </v-list-item>
    </template>
  </v-select>
</template>
