<script setup>
import { computed, onUnmounted, ref } from 'vue'

import ActiveAgents from '@/components/ActiveAgents.vue'
import DeliveryHealth from '@/components/DeliveryHealth.vue'
import FullVerificationCard from '@/components/FullVerificationCard.vue'
import NeedsAttention from '@/components/NeedsAttention.vue'
import SupervisorOverview from '@/components/SupervisorOverview.vue'
import StatTile from '@/components/StatTile.vue'
import { refreshPanel } from '@/panel-status'
import { connection } from '@/socket'
import { formatBytes, formatDuration, formatRelative } from '@/format'

// Ticks once a second purely so the "updated Ns ago" line stays honest.
const now = ref(Date.now())
const clock = setInterval(() => { now.value = Date.now() }, 1000)
onUnmounted(() => clearInterval(clock))

const supervisor = ref(null)
const attention = ref(null)
const verification = ref(null)
const delivery = ref(null)
const refreshing = ref(false)
async function refreshOverview () {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await Promise.all([refreshPanel(), supervisor.value?.load(), verification.value?.load(), delivery.value?.load()])
  } finally { refreshing.value = false }
}

const metrics = computed(() => connection.metrics)
const host = computed(() => connection.host)
const waiting = computed(() => metrics.value === null)

const freshness = computed(() => {
  now.value // re-evaluate on every tick
  return formatRelative(connection.updatedAt)
})

const tiles = computed(() => {
  const m = metrics.value
  return [
    {
      key: 'cpu',
      label: 'CPU',
      icon: '$chip',
      value: m ? m.cpu.usage.toFixed(1) : '—',
      unit: m ? '%' : '',
      percent: m ? m.cpu.usage : null,
      caption: m ? `Load ${m.cpu.load.join('  ·  ')}` : ''
    },
    {
      key: 'memory',
      label: 'Memory',
      icon: '$memory',
      value: m ? m.memory.usedPercent.toFixed(1) : '—',
      unit: m ? '%' : '',
      percent: m ? m.memory.usedPercent : null,
      caption: m ? `${formatBytes(m.memory.used)} of ${formatBytes(m.memory.total)}` : ''
    },
    {
      key: 'disk',
      label: 'Disk',
      icon: '$disk',
      value: m?.disk ? m.disk.usedPercent.toFixed(1) : '—',
      unit: m?.disk ? '%' : '',
      percent: m?.disk ? m.disk.usedPercent : null,
      caption: m?.disk ? `${formatBytes(m.disk.free)} free of ${formatBytes(m.disk.total)}` : ''
    },
    {
      key: 'uptime',
      label: 'Uptime',
      icon: '$clock',
      value: m ? formatDuration(m.uptime.system) : '—',
      caption: m ? `Panel up ${formatDuration(m.uptime.process)}` : ''
    },
    {
      key: 'clients',
      label: 'Connected',
      icon: '$lan',
      value: m?.clients ?? '—',
      caption: m ? (m.clients === 1 ? 'this browser' : 'live sessions') : ''
    }
  ]
})

const facts = computed(() => {
  const h = host.value
  const m = metrics.value
  return [
    { label: 'Host', value: h?.hostname ?? '—' },
    { label: 'Platform', value: h?.platform ?? '—' },
    { label: 'Architecture', value: h?.arch ?? '—' },
    { label: 'Node', value: h?.node ?? '—' },
    { label: 'CPU cores', value: h?.cpus ?? '—' },
    { label: 'Total memory', value: h ? formatBytes(h.totalMemory) : '—' },
    { label: 'Panel RSS', value: m ? formatBytes(m.memory.rss) : '—' }
  ]
})
</script>

<template>
  <v-container fluid class="dash">
    <header class="dash__head">
      <div>
        <h1 class="dash__title">Dashboard</h1>
        <p class="dash__subtitle">
          <template v-if="waiting">Waiting for the first reading…</template>
          <template v-else>Updated {{ freshness }}</template>
        </p>
      </div>

      <div class="dash__tools">
      <!-- Static host facts: available on demand, not worth permanent space. -->
      <v-menu location="bottom end" :close-on-content-click="false">
        <template #activator="{ props: menu }">
          <v-btn v-bind="menu" variant="text" size="small" prepend-icon="$info">System</v-btn>
        </template>
        <v-card elevation="4" border min-width="280" class="facts">
          <dl class="facts__grid">
            <template v-for="fact in facts" :key="fact.label">
              <dt class="facts__label">{{ fact.label }}</dt>
              <dd class="facts__value">{{ fact.value }}</dd>
            </template>
          </dl>
        </v-card>
      </v-menu>
      <v-btn variant="tonal" color="primary" size="small" prepend-icon="$refresh"
             aria-label="Reload overview" title="Reload overview" :loading="refreshing" @click="refreshOverview">Refresh</v-btn>
      </div>
    </header>

    <div class="dash__tiles">
      <StatTile v-for="tile in tiles" :key="tile.key" :label="tile.label" :value="tile.value" :unit="tile.unit"
                :caption="tile.caption" :icon="tile.icon" :percent="tile.percent ?? null" :loading="waiting" />
    </div>

    <v-card elevation="0" border class="panel">
      <h2 class="panel__section">
        <v-icon icon="$chat" size="19" color="primary" /> Needs attention
        <v-chip v-if="attention?.count != null" size="small" :color="attention.count ? 'primary' : undefined">{{ attention.count }}</v-chip>
      </h2>
      <NeedsAttention ref="attention" />
    </v-card>

    <div class="dash__activity">
      <v-card elevation="0" border class="panel">
        <h2 class="panel__section"><v-icon icon="$supervisor" size="19" color="primary" /> Supervisor</h2>
        <SupervisorOverview ref="supervisor" />
      </v-card>
      <v-card elevation="0" border class="panel">
        <h2 class="panel__section"><v-icon icon="$robot" size="19" color="primary" /> Running agents</h2>
        <ActiveAgents />
      </v-card>
    </div>

    <v-card elevation="0" border class="panel">
      <DeliveryHealth ref="delivery" />
    </v-card>

    <v-card elevation="0" border class="panel">
      <h2 class="panel__section"><v-icon icon="$verification" size="19" color="primary" /> Full verification</h2>
      <FullVerificationCard ref="verification" />
    </v-card>
  </v-container>
</template>

<style scoped>
.dash { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; max-width: 1540px; padding: 24px; }
.dash__head, .dash__tools, .panel__section { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dash__head { justify-content: space-between; }
.dash__title { font-size: 1.5rem; letter-spacing: -.02em; line-height: 1.25; }
.dash__subtitle { margin-top: 4px; font-size: .8125rem; color: rgb(var(--v-theme-muted)); }
.dash__tiles { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; }
.dash__activity { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.panel__section { font-size: 1rem; line-height: 1.5; padding: 16px 18px 4px; }
@media (max-width: 940px) {
  .dash__tiles { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .dash__tiles > * { grid-column: span 2; }
  .dash__tiles > :nth-child(n+4) { grid-column: span 3; }
  .dash__activity { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 700px) {
  .dash { padding: 16px 12px; gap: 12px; }
  .dash__title { font-size: 1.25rem; }
  .dash__tiles { gap: 6px; }
  .dash__tools { gap: 2px; margin-left: auto; }
  .dash__tools .v-btn { padding-inline: 8px; }
  .panel__section { padding: 12px 12px 4px; }
}

.facts {
  padding: 14px 18px;
}

.facts__grid {
  display: grid;
  grid-template-columns: auto 1fr;
  column-gap: 24px;
  row-gap: 8px;
  margin: 0;
}

.facts__label {
  font-size: 0.8125rem;
  color: rgb(var(--v-theme-on-surface));
  opacity: 0.62;
}

.facts__value {
  font-size: 0.8125rem;
  font-weight: 500;
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
}
</style>
