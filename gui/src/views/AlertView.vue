<script setup>
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'

/*
 * An operator alert, opened from its notification (docs/operator-alerts.md): each item it grouped, with where it
 * stands now. A single item that still waits opens its action directly; anything handled meanwhile says by whom.
 */
const route = useRoute()
const router = useRouter()
const alert = ref(null)
const error = ref('')

const KIND = { question: 'question', 'supervisor-question': 'supervisor question', recovery: 'run to recover', 'verification-due': 'due' }

// A slow alert may finish after a different alert or another page has opened.
// Only the current request may show links or send the operator to a question.
const retry = ref(0)
watch([() => route.params.alertId, retry], async ([id], _, onCleanup) => {
  if (!id) return
  let current = true
  onCleanup(() => { current = false })
  alert.value = null
  error.value = ''
  try {
    const data = await api.alert(id)
    if (!current || route.params.alertId !== id) return
    alert.value = data
    const { items } = data
    if (items.length === 1 && items[0].state === 'waiting') await router.replace(items[0].link)
  } catch (e) {
    if (current && route.params.alertId === id) error.value = e.message
  }
}, { immediate: true })

const localTime = value => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const title = (item) => item.kind === 'supervisor-question' ? 'The supervisor' : item.kind === 'verification-due' ? 'Full verification' : `${(item.project ?? '').replace(/-project$/, '')} · ${item.issueId} · run ${item.runId}`
const stateText = (item) => {
  const now = item.current ? ` · the run is ${item.current.packed ? 'archived; it ended ' : 'now '}${item.current.status ?? 'unknown'}${item.current.recoveryRequired ? ' (needs recovery)' : ''}` : ''
  if (item.state === 'waiting') return `still waiting${now}`
  if (item.state === 'retired') return 'no longer open (its supervisor session ended)'
  if (item.state === 'unknown') return 'not known right now: the panel could not read where it stands'
  if (item.state === 'unreadable') return 'unreadable: its run record cannot be read; its link opens the run'
  if (item.handled?.how === 'withdrawn') return `no longer needs an answer (withdrawn at ${localTime(item.handled.at)})`
  return `${item.handled?.at ? `handled${item.handled.by ? ` by ${item.handled.by}` : ''} at ${localTime(item.handled.at)}` : 'handled'}${now}`
}
const waitingCount = computed(() => (alert.value?.items ?? []).filter((i) => i.state === 'waiting').length)
</script>

<template>
  <div class="alert-view">
    <h1 class="alert-view__head">Alert</h1>
    <div v-if="error" class="alert-view__error" role="alert">
      <span>{{ error }}</span>
      <v-btn variant="tonal" size="small" color="primary" @click="retry++">Retry</v-btn>
    </div>
    <template v-else-if="alert">
      <p class="alert-view__muted">Sent <time :datetime="alert.createdAt">{{ localTime(alert.createdAt) }}</time> · {{ alert.items.length }} item{{ alert.items.length === 1 ? '' : 's' }}, {{ waitingCount }} still waiting</p>
      <article v-for="item in alert.items" :key="item.key" class="alert-view__item" data-testid="alert-item">
        <RouterLink :to="item.link" class="alert-view__link">{{ title(item) }}</RouterLink>
        <v-chip size="x-small" variant="tonal">{{ KIND[item.kind] ?? item.kind }}</v-chip>
        <span :class="['alert-view__state', { 'alert-view__state--done': item.state !== 'waiting' }]">{{ stateText(item) }}</span>
      </article>
    </template>
    <p v-else class="alert-view__muted" role="status">Loading alert…</p>
  </div>
</template>

<style scoped>
.alert-view { padding: clamp(12px, 2vw, 24px); max-width: 820px; }
.alert-view__head { font-size: 1.375rem; font-weight: 650; margin-bottom: 6px; }
.alert-view__muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); margin-bottom: 16px; }
.alert-view__error { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; color: rgb(var(--v-theme-error)); }
.alert-view__item {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 10px; padding: 14px;
  background: rgb(var(--v-theme-surface)); border: thin solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 10px;
}
.alert-view__link { flex: 1 1 15rem; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
.alert-view__state { width: 100%; font-size: .875rem; }
.alert-view__state--done { color: rgb(var(--v-theme-muted)); }
</style>
