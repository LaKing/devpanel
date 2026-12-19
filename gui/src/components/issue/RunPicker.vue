<script setup>
import { computed, inject } from 'vue'

const { runs, selectedRunId, runStatus, pendingRunId, runTitle, chooseRun } = inject('issuePage')
const position = computed(() => {
  const index = runs.value.findIndex(r => r.runId === (pendingRunId.value ?? selectedRunId.value))
  return index < 0 ? 'Select run' : `Run ${runs.value.length - index} of ${runs.value.length}`
})
</script>

<template>
  <v-select
    :model-value="pendingRunId ?? selectedRunId"
    :loading="pendingRunId != null"
    :items="runs"
    :item-title="runTitle"
    item-value="runId"
    class="runs__select"
    :label="position"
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

<style scoped>
.runs__select :deep(.v-select__selection-text) { white-space: normal; overflow-wrap: anywhere; }
</style>
