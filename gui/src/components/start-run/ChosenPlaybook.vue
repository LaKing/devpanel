<script setup>
import { inject } from 'vue'

const { chosen, selected, pickSub, previewMatches, blockers, noGreenStaging, starting, changePlaybook } = inject('startRun')
</script>

<template>
  <div class="chosen">
    <span class="chosen__body">
      <span class="chosen__id">{{ chosen }}</span>
      <span class="chosen__sub">{{ pickSub(selected) }}</span>
    </span>
    <v-chip v-if="previewMatches && blockers.length" size="x-small" variant="tonal" color="warning">
      {{ noGreenStaging ? 'no green staging release' : 'cannot start' }}
    </v-chip>
    <v-btn size="small" variant="text" prepend-icon="$chevronLeft" :disabled="starting" @click="changePlaybook">Change playbook</v-btn>
  </div>

  <v-alert v-if="selected && !selected.ok" type="error" variant="tonal" density="compact" class="mt-4">
    This playbook does not resolve and cannot be started.
    <ul class="errs">
      <li v-for="(e, i) in selected.errors" :key="i"><code>{{ e.field || '/' }}</code> {{ e.message }}</li>
    </ul>
  </v-alert>
</template>

<style scoped>
.chosen { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 4px 12px; border: 1px solid rgb(var(--v-theme-primary)); border-radius: 9px; background: rgb(var(--v-theme-surface-variant)); }
.chosen__body { flex: 1 1 11rem; min-width: 0; }
.chosen__id { display: block; font-size: 0.875rem; font-weight: 550; }
.chosen__sub { display: block; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.errs { margin: 6px 0 0 1rem; font-size: 0.75rem; }
</style>
