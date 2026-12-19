<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'

import { panel, refreshPanel } from '@/panel-status'
import { formatDuration } from '@/format'
import SupervisorQuestion from './SupervisorQuestion.vue'
import AlertSettings from './AlertSettings.vue'

/*
 * Runs that only a person can move on, newest run of each open issue, and a full verification that is due.
 *
 * The slowest part of resolving an issue was not agents working but runs parked
 * — blocked on a budget, stranded by a restart, waiting on a question — with
 * nothing pointing at them. Each row says why it is waiting and for how long;
 * the issue page holds the actions.
 */

const items = computed(() => panel.attention)
const loading = computed(() => !panel.read.attention)
const error = computed(() => panel.errors.attention)
const now = ref(Date.now())
let ticker
onMounted(() => { ticker = setInterval(() => { now.value = Date.now() }, 30_000) })
onUnmounted(() => clearInterval(ticker))

const LABEL = {
  question: 'waiting for an answer',
  recovery: 'needs recovery',
  blocked: 'blocked',
  paused: 'paused',
  failed: 'failed',
  disposition: 'resolved run — record a disposition',
  'supervisor-question': 'the supervisor asks',
  'verification-due': 'due'
}
const COLOUR = { 'supervisor-question': 'primary', 'verification-due': 'warning', question: 'primary', recovery: 'warning', blocked: 'warning', paused: undefined, failed: 'error', disposition: 'success' }

const projectName = (project) => (project ? project.replace(/-project$/, '') : 'Supervisor')

/* One block per project, in the order the server ranked their first item; a due full verification belongs to none. */
const groupOf = (item) => item.kind === 'verification-due'
  ? { key: 'verification', name: 'Full verification', to: '/verification' }
  : { key: `project:${item.project}`, name: projectName(item.project), to: item.project ? `/projects/${item.project}` : '/supervisor' }
const groups = computed(() => {
  const byKey = new Map()
  for (const item of items.value) {
    const group = groupOf(item)
    if (!byKey.has(group.key)) byKey.set(group.key, { ...group, items: [] })
    byKey.get(group.key).items.push(item)
  }
  return [...byKey.values()]
})

const waited = (item) => {
  now.value // re-evaluate on tick
  return item.since ? formatDuration(Math.max(0, Math.round((now.value - Date.parse(item.since)) / 1000))) : '—'
}
const reason = (item) => (item.blockedReason && item.kind === 'blocked' ? item.blockedReason.replace(/-/g, ' ') : null)

defineExpose({ count: computed(() => loading.value || error.value ? null : items.value.length) })
</script>

<template>
  <div class="attention">
    <AlertSettings />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="attention__notice">{{ error }}</v-alert>
    <div v-if="loading && !items.length" class="attention__muted">Looking…</div>
    <p v-else-if="!items.length && !error" class="attention__muted">Nothing is waiting on a person.</p>

    <section v-for="group in groups" :key="group.key" class="group">
      <h3 class="group__head">
        <v-icon icon="$folder" size="18" class="group__icon" />
        <RouterLink class="group__name" :to="group.to">{{ group.name }}</RouterLink>
        <span class="group__count">{{ group.items.length }}</span>
      </h3>
      <article v-for="item in group.items" :key="item.questionId ?? item.key ?? `${item.project}/${item.issueId}/${item.runId}`" class="item">
        <!-- The supervisor's own question: answered here, it reaches the supervisor as an event. -->
        <details v-if="item.kind === 'supervisor-question'" class="item__question">
          <summary>
            <span class="item__ask">Supervisor · {{ waited(item) }} ago</span>
            {{ item.brief?.question || item.question || item.headline }}
          </summary>
          <SupervisorQuestion :question="item" compact @answered="refreshPanel" />
        </details>
        <header v-else class="item__head">
          <RouterLink v-if="item.kind === 'verification-due'" class="item__issue" to="/verification" data-testid="verification-due">{{ item.headline }}</RouterLink>
          <RouterLink v-else class="item__issue" :to="{ path: `/projects/${item.project}/${item.issueId}`, query: { run: item.runId } }">{{ item.issueName }}</RouterLink>
          <v-chip size="x-small" variant="tonal" :color="COLOUR[item.kind]">{{ LABEL[item.kind] }}</v-chip>
          <span v-if="item.headline && item.kind !== 'verification-due'" class="item__headline">{{ item.headline }}</span>
          <span v-else-if="reason(item)" class="item__meta">{{ reason(item) }}</span>
          <span v-if="item.playbook" class="item__meta">{{ item.playbook }}</span>
          <span class="item__meta item__meta--right" :title="item.since">for {{ waited(item) }}</span>
        </header>
        <details v-if="item.detail && item.kind !== 'supervisor-question' && item.detail.length > 200" class="item__detail">
          <summary>Details</summary>
          {{ item.detail }}
        </details>
        <p v-else-if="item.detail && item.kind !== 'supervisor-question'" class="item__detail">{{ item.detail }}</p>
      </article>
    </section>
  </div>
</template>

<style scoped>
.attention { padding: 6px 0 10px; }
.attention__notice { margin: 10px 16px; }
.attention__muted { padding: 14px 20px; font-size: 0.8125rem; opacity: 0.6; }
.group + .group { margin-top: 10px; }
.group__head {
  display: flex; align-items: center; gap: 8px;
  margin: 6px 12px 2px; padding: 8px 10px; border-radius: 8px;
  font-size: 1rem; font-weight: 650; letter-spacing: -0.01em;
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 5%, transparent);
}
.group__icon { opacity: 0.55; }
.group__name { overflow-wrap: anywhere; color: inherit; text-decoration: none; }
.group__name:hover { text-decoration: underline; }
.group__count {
  font-size: 0.6875rem; font-weight: 600; min-width: 20px; padding: 1px 7px; border-radius: 10px; text-align: center;
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 10%, transparent);
}
.item { margin: 0 16px; padding: 10px 6px; overflow-wrap: anywhere; border-bottom: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 8%, transparent); }
.item:last-child { border-bottom: none; }
.item__head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.item__issue { font-size: 0.875rem; font-weight: 500; color: inherit; text-decoration: none; overflow-wrap: anywhere; }
.item__issue:hover { text-decoration: underline; }
.item__meta { font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.item__headline { font-size: 0.8125rem; opacity: 0.85; }
.item__meta--right { margin-left: auto; font-variant-numeric: tabular-nums; }
.item__question, .item__detail { font-size: .875rem; line-height: 1.55; }
.item__question summary { font-weight: 550; }
.item__question summary::marker { color: rgb(var(--v-theme-primary)); }
.item__question[open] summary { margin-bottom: 10px; }
.item__ask { color: rgb(var(--v-theme-primary)); font-size: .8125rem; margin-right: 8px; }
.item__detail { margin-top: 4px; font-size: .8125rem; color: rgb(var(--v-theme-muted)); }
@media (max-width: 700px) {
  .item { margin: 0 10px; padding: 10px 2px; }
  .group__head { margin-inline: 8px; padding: 0 8px; }
  .group__name { display: flex; align-items: center; }
}
</style>
