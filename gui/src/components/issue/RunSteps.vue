<script setup>
import { inject } from 'vue'
import RunTimeline from '@/components/RunTimeline.vue'
import CycleRunPanel from '@/components/CycleRunPanel.vue'

const { run, selectedTurn, shown } = inject('issuePage')
</script>

<template>
  <div v-show="shown('timeline')" class="workspace__timeline">
    <button type="button" class="summary-entry" :class="{ 'summary-entry--on': selectedTurn === 'summary' }"
            :aria-pressed="selectedTurn === 'summary'" @click="selectedTurn = 'summary'">
      <v-icon icon="$issues" size="16" />
      <span>Run summary</span>
      <span class="summary-entry__hint">outcome · left open · technical details</span>
    </button>
    <button v-if="run.participants?.coordinator" type="button" class="summary-entry" :class="{ 'summary-entry--on': selectedTurn === 'chat' }"
            :aria-pressed="selectedTurn === 'chat'" @click="selectedTurn = 'chat'">
      <v-icon icon="$chat" size="16" />
      <span>Coordinator chat</span>
      <span class="summary-entry__hint">reasoning · ask · instruct</span>
    </button>
    <!-- A Full verification run has no turns: the cycle's phases instead (server/full-verification-run.mjs). -->
    <CycleRunPanel v-if="run.cycleRun" :run="run" />
    <RunTimeline
      v-else
      :timeline="run.timeline"
      :active="run.active"
      :selected="selectedTurn"
      @select="selectedTurn = $event"
    />
  </div>
</template>

<style scoped>
.summary-entry {
  display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; width: 100%; padding: 9px 10px; margin-bottom: 4px;
  border: 1px solid transparent; border-radius: 8px; background: none; color: inherit; font: inherit; font-weight: 600; font-size: 0.875rem; text-align: left; cursor: pointer;
}
.summary-entry:hover { border-color: rgba(var(--v-theme-on-surface), 0.15); }
.summary-entry--on { background: rgb(var(--v-theme-surface-variant)); border-color: rgb(var(--v-theme-primary)); }
.summary-entry__hint { flex-basis: 100%; padding-left: 24px; font-weight: 400; font-size: 0.75rem; opacity: 0.55; }
</style>
