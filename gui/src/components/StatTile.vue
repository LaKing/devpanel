<script setup>
import { computed } from 'vue'

const props = defineProps({
  label: { type: String, required: true },
  value: { type: [String, Number], default: '—' },
  unit: { type: String, default: '' },
  caption: { type: String, default: '' },
  icon: { type: String, default: '' },
  // Optional 0–100 meter drawn under the value.
  percent: { type: Number, default: null },
  loading: { type: Boolean, default: false }
})

// The number is always on screen, so the meter's color is reinforcement,
// never the only thing carrying the reading.
const meterColor = computed(() => {
  if (props.percent === null) return 'primary'
  if (props.percent >= 90) return 'error'
  if (props.percent >= 75) return 'warning'
  return 'primary'
})
</script>

<template>
  <v-card class="stat-tile" elevation="0" border>
    <div class="stat-tile__head">
      <span class="stat-tile__label">{{ label }}</span>
      <v-icon v-if="icon" :icon="icon" size="18" class="stat-tile__icon" />
    </div>

    <v-skeleton-loader v-if="loading" type="heading" class="stat-tile__skeleton" />
    <div v-else class="stat-tile__value">
      {{ value }}<span v-if="unit" class="stat-tile__unit">{{ unit }}</span>
    </div>

    <v-progress-linear
      v-if="percent !== null"
      :model-value="percent"
      :aria-label="label"
      :color="meterColor"
      height="4"
      rounded
      class="stat-tile__meter"
      bg-opacity="0.12"
    />

    <div v-if="caption" class="stat-tile__caption">{{ caption }}</div>
  </v-card>
</template>

<style scoped>
.stat-tile {
  padding: 16px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-variant-numeric: tabular-nums;
}
.stat-tile__head { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
.stat-tile__label { font-size: .75rem; font-weight: 650; letter-spacing: .045em; text-transform: uppercase; }
.stat-tile__icon { color: rgb(var(--v-theme-primary)); }
.stat-tile__value { font-size: 1.625rem; line-height: 1.2; font-weight: 650; letter-spacing: -.025em; }
.stat-tile__unit { font-size: .875rem; font-weight: 500; margin-left: 2px; }
.stat-tile__skeleton { background: transparent; }
.stat-tile__label, .stat-tile__unit, .stat-tile__caption { color: rgb(var(--v-theme-muted)); }
.stat-tile__caption { margin-top: auto; font-size: .8125rem; line-height: 1.4; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .stat-tile { padding: 10px; gap: 6px; }
  .stat-tile__value { font-size: 1.25rem; }
  .stat-tile__label { font-size: .6875rem; }
  .stat-tile__caption { font-size: .75rem; }
}
@media (max-width: 479px) {
  .stat-tile { padding: 9px 8px; }
  .stat-tile__icon { display: none; }
}
</style>
