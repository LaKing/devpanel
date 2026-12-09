<script setup>
import { inject } from 'vue'
import MarkdownText from '@/components/MarkdownText.vue'

const { route, issue, packedResults, shown } = inject('issuePage')
</script>

<template>
  <v-card v-show="shown('run')" elevation="0" border class="card runcard packed">
    <div class="packed__head">
      <h2 class="packed__title">What the runs came to</h2>
      <span class="muted">{{ packedResults.length }} run{{ packedResults.length === 1 ? '' : 's' }}<template v-if="issue.archive?.packedAt"> · packed {{ issue.archive.packedAt.slice(0, 10) }}</template> · restore the issue to see every turn</span>
    </div>
    <div class="packed__list">
      <p v-if="!packedResults.length" class="muted">No run was ever started on this issue.</p>
      <details v-for="(r, i) in packedResults" :key="r.runId" class="packed__run" :open="route.query.run ? r.runId === route.query.run : i === 0" :data-packed-run="r.runId" :class="{ 'alert-focus': route.query.run === r.runId }">
        <summary>
          <span class="packed__headline">{{ r.text.split('\n')[0].replace(/^#\s*/, '') }}</span>
          <span class="muted">{{ r.startedAt ? r.startedAt.slice(0, 16).replace('T', ' ') : '' }} · {{ r.status }}</span>
        </summary>
        <MarkdownText :text="r.text.split('\n').slice(1).join('\n').trim()" compact />
      </details>
      <p v-for="op in issue.archive?.operations ?? []" :key="op.id" class="muted" data-testid="packed-operation">Shared staging deployment {{ op.id }} · {{ op.status }}{{ op.startedAt ? ` · ${op.startedAt.slice(0, 16).replace('T', ' ')}` : '' }}</p>
    </div>
  </v-card>
</template>

<style scoped>
.packed { overflow: hidden; }
.packed__head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 14px; padding: 14px 18px 8px; }
.packed__title { font-size: 1rem; font-weight: 650; }
.packed__list { padding: 4px 18px 18px; overflow-y: auto; min-height: 0; flex: 1; }
.packed__run { border-top: 1px solid rgba(var(--v-theme-on-surface), 0.1); padding: 10px 0; }
.packed__run > summary { cursor: pointer; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.packed__headline { font-weight: 650; }
.packed__run[open] > summary { margin-bottom: 8px; }
.muted { font-size: 0.8125rem; opacity: 0.6; }
.alert-focus { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 4px; border-radius: 6px; }
</style>
