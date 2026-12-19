<script setup>
import { inject } from 'vue'

const { loading, playbooks, chosen, pick, pickSub } = inject('startRun')

function summary (playbook) {
  const title = pickSub(playbook)
  const count = Object.values(playbook.participants ?? {}).filter(seat => seat?.model).length
  if (!playbook.ok || !count || playbook.kind === 'engine-only') return title
  return `${title} · ${count} default ${count === 1 ? 'seat' : 'seats'}`
}
</script>

<template>
  <div v-if="loading" class="muted">Loading playbooks…</div>
  <div v-else class="picker" role="group" aria-label="Playbook">
    <button
      v-for="p in playbooks"
      :key="p.id"
      type="button"
      class="pick"
      :title="p.description || undefined"
      :class="{ 'pick--on': chosen === p.id, 'pick--broken': !p.ok }"
      :aria-current="chosen === p.id ? 'true' : undefined"
      @click="pick(p.id)"
    >
      <span class="pick__body">
        <span class="pick__id">{{ p.id }}</span>
        <span class="pick__sub">{{ summary(p) }}</span>
      </span>
      <v-icon icon="$chevronRight" size="16" class="pick__go" />
    </button>
    <p v-if="!playbooks.length" class="muted">No playbooks are configured.</p>
  </div>
</template>

<style scoped>
.picker { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
@media (min-width: 760px) {
  .picker { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
}
.pick {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 14%, transparent);
  border-radius: 9px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  font: inherit;
  color: inherit;
}

.pick:hover { background: rgb(var(--v-theme-surface-variant)); }
.pick--on { border-color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-surface-variant)); }
.pick--broken { border-style: dashed; }
.pick--broken .pick__sub { color: rgb(var(--v-theme-error)); }
.pick__go { opacity: 0.5; flex: none; }
.pick:hover .pick__go { opacity: 1; }
.pick__body { flex: 1; min-width: 0; }
.pick__id { display: block; font-size: 0.875rem; font-weight: 600; }
.pick__sub { display: block; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
</style>
