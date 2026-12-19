<script setup>
import { computed, inject } from 'vue'
import { formatHms } from '@/format'
import RunTimeline from '@/components/RunTimeline.vue'
import CycleRunPanel from '@/components/CycleRunPanel.vue'

defineEmits(['inspect'])
const { run, selectedTurn, shown } = inject('issuePage')

const followUp = computed(() => (run.value?.metrics?.rounds?.followUp ?? []).map(row => ({
  ...row,
  label: row.phase === 'plan-review' ? 'Planning' : 'Coding',
  failed: (run.value.reviewRounds ?? []).filter(r => r.phase === row.phase && r.checksFailed && !r.approved)
    .map(r => r.ordinal ?? r.round + 1)
})))
</script>

<template>
  <section v-show="shown('timeline')" class="workspace__timeline" aria-label="Steps">
    <button type="button" class="summary-entry" :class="{ 'summary-entry--on': selectedTurn === 'summary' }"
            :aria-pressed="selectedTurn === 'summary'" @click="$emit('inspect', 'summary')">
      <v-icon icon="$issues" size="16" />
      <span>Run summary</span>
      <span class="summary-entry__hint">outcome · left open · technical details</span>
    </button>
    <button v-if="run.participants?.coordinator" type="button" class="summary-entry" :class="{ 'summary-entry--on': selectedTurn === 'chat' }"
            :aria-pressed="selectedTurn === 'chat'" @click="$emit('inspect', 'chat')">
      <v-icon icon="$chat" size="16" />
      <span>Coordinator chat</span>
      <span class="summary-entry__hint">reasoning · ask · instruct</span>
    </button>
    <aside v-if="followUp.length" class="follow-up" aria-label="Review follow-up">
      <strong>Author time in extra rounds</strong>
      <div v-for="row in followUp" :key="row.phase" class="follow-up__phase">
        <span>{{ row.label }} · {{ row.rounds }} extra {{ row.rounds === 1 ? 'round' : 'rounds' }}</span>
        <span class="follow-up__time">{{ row.untimed ? '≥ ' : '' }}{{ formatHms(row.authorMs) }}</span>
        <span v-if="row.untimed" class="follow-up__note">{{ row.untimed }} {{ row.untimed === 1 ? 'turn' : 'turns' }} without timing</span>
        <span v-if="row.failed.length" class="follow-up__note">Failed checks in {{ row.label.toLowerCase() }} {{ row.failed.length === 1 ? 'review' : 'reviews' }} {{ row.failed.join(', ') }}</span>
      </div>
    </aside>
    <!-- A Full verification run has no turns: the cycle's phases instead (server/full-verification-run.mjs). -->
    <CycleRunPanel v-if="run.cycleRun" :run="run" />
    <RunTimeline
      v-else
      :timeline="run.timeline"
      :active="run.active"
      :selected="selectedTurn"
      @select="$emit('inspect', $event)"
    />
  </section>
</template>

<style scoped>
.follow-up {
  margin: 8px 0 12px; padding: 10px 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), 0.05);
  font-size: 0.8rem; line-height: 1.5;
}
.follow-up__phase { display: flex; flex-wrap: wrap; gap: 2px 8px; margin-top: 4px; justify-content: space-between; }
.follow-up__time { font-variant-numeric: tabular-nums; white-space: nowrap; }
.follow-up__note { flex-basis: 100%; font-size: 0.75rem; opacity: 0.8; }
.summary-entry {
  display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; width: 100%; padding: 9px 10px; margin-bottom: 4px;
  border: 1px solid transparent; border-radius: 8px; background: none; color: inherit; font: inherit; font-weight: 600; font-size: 0.875rem; text-align: left; cursor: pointer;
}
.summary-entry:hover { border-color: rgba(var(--v-theme-on-surface), 0.15); }
.summary-entry--on { background: rgb(var(--v-theme-surface-variant)); border-color: rgb(var(--v-theme-primary)); }
.summary-entry__hint { flex-basis: 100%; padding-left: 24px; font-weight: 400; font-size: 0.75rem; opacity: 0.55; }
</style>
