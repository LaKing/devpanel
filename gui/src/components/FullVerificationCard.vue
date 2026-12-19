<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'

import { formatHms } from '@/format'
import { api } from '@/api'
import { createTracker, guardPass, judgeAction, pageCurrent, runGuard } from '@/freshness'
import { connection, followReads } from '@/socket'

/*
 * The full verification on the dashboard (server/full-verification.mjs):
 * the latest cycle, one line per project, and "Full verification now", which starts a Full
 * verification playbook run (POST /api/verification/start, server/full-verification-run.mjs): every cycle is
 * such a run, and a person starts it. When the next is due the panel says so (full-verification/reminder.mjs).
 * The cycle protects the source and shared staging resources while isolated work continues.
 */

const props = defineProps({
  /** On the Full verification page: the page's snapshot. The card then reads nothing itself. */
  latest: { type: Object, default: undefined },
  /** The page's guard, so "Full verification now" is checked against the page's own refresh. */
  guard: { type: Function, default: null },
  /** Refresh the page after a start. */
  reload: { type: Function, default: null }
})

const own = ref(null)
const state = computed(() => (props.latest !== undefined ? props.latest : own.value))
const error = ref('')
const startError = ref('')
const starting = ref(false)
const confirming = ref(false)
/** The run the last start began ({project, issueId, runId}): linked until its cycle is the one shown. */
const startedRun = ref(null)
const runLink = (r) => `/projects/${encodeURIComponent(r.project)}/${encodeURIComponent(r.issueId)}?run=${encodeURIComponent(r.runId)}`
/** Earlier records may carry `schedule` (the daily time, removed); `supervisor` is the top-level supervisor's start. */
const TRIGGERS = { hand: 'started by hand', schedule: 'scheduled', deliveries: 'after deliveries', playbook: 'started as a playbook run', supervisor: 'started by the top-level supervisor' }

/*
 * On the dashboard the card reads for itself: only its newest read applies, and a
 * verification event, a reconnect or a tab return invalidates a read in flight.
 */
const freshState = reactive({})
const tracker = createTracker(freshState)
async function readLatest () {
  const ticket = tracker.begin()
  try {
    const next = await api.verificationLatest()
    if (!tracker.isLatest(ticket)) return 'superseded'
    own.value = next
    error.value = ''
    tracker.succeed(ticket, { epoch: connection.epoch })
    return 'ok'
  } catch (err) {
    if (tracker.fail(ticket, err)) error.value = err.message
    return 'failed'
  }
}
const load = () => (props.latest === undefined ? readLatest() : null)
defineExpose({ load })
const invalidate = () => { if (props.latest === undefined) { tracker.invalidate(); load() } }

/** The dashboard's own guard: the same rule as the page's, over its own read. */
async function ownGuard (spec, send) {
  const result = await runGuard(() => guardPass({
    refresh: 'always',
    // The dashboard left: nothing more is checked or sent.
    alive: () => !disposed,
    current: () => pageCurrent(freshState, connection),
    load: readLatest,
    seq: () => freshState.seq,
    check () {
      const verdict = judgeAction({ offered: spec.offered(), before: spec.before, after: spec.identity() })
      return verdict.send ? null : { reason: verdict.reason }
    },
    send: () => send()
  }))
  if (result.kind === 'send') return { sent: true, value: await result.value }
  return { sent: false, notice: result.reason === 'unconfirmed' ? `Could not confirm the current state (${freshState.error ?? 'no answer'}); nothing was sent.` : NOT_SENT }
}
const NOT_SENT = 'A cycle is already running (or the cycle changed); nothing was sent.'

/* What the confirmation was opened on: a cycle that started or changed since refuses the start. */
const identityOf = (s) => ({ cycleId: s?.cycle?.id ?? null, active: Boolean(s?.active) })
let shown = null
watch(confirming, (open) => { if (open) { shown = identityOf(state.value); startError.value = '' } })

async function startNow () {
  if (starting.value) return
  startError.value = ''
  starting.value = true
  try {
    const spec = { label: 'Full verification now', before: shown, identity: () => identityOf(state.value), offered: () => !state.value?.active }
    const r = await (props.guard ?? ownGuard)(spec, () => api.startVerification())
    confirming.value = false
    if (!r.sent) { error.value = r.notice; return }
    startedRun.value = r.value?.run ?? null
    await (props.reload ?? load)()
  } catch (err) { startError.value = err.message } finally { starting.value = false }
}

let disposed = false
let stopReads
onUnmounted(() => { disposed = true; stopReads?.(); tracker.reset() })
onMounted(() => { if (props.latest === undefined) stopReads = followReads(load, invalidate) })
watch(() => connection.verification?.seq, invalidate)
watch(() => connection.resumes, invalidate)

const cycle = computed(() => state.value?.cycle ?? null)
const localDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const verdictColor = (v) => (v === 'green' ? 'success' : v === 'red' ? 'error' : undefined)
// Instance drives store a verdict without a status. Older suite records can have both.
function describeProject (p) {
  if (p.verifiedThrough) return 'Verified through its instances'
  if (p.derived) {
    const from = (p.derived.from ?? []).map(f => f.project).join(', ')
    const red = (p.derived.red ?? []).map(f => f.project).join(', ')
    return (from ? 'Derived from ' + from : 'Derived') + (red ? ' (not green: ' + red + ')' : '')
  }
  if (p.refusal) return 'Not started: ' + (p.refusal.message || p.refusal.reason || 'refused')
  const state = p.state === 'settled' ? p.status || (p.verdict ? '' : 'settled') : p.state || 'pending'
  return [state !== p.verdict && state, p.blockedReason].filter(Boolean).join(' · ')
}
const rows = computed(() => (cycle.value?.projects ?? []).map(p => ({
  project: p.project,
  stage: p.stage,
  text: describeProject(p),
  verdict: p.verifiedThrough ? null : p.verdict,
  duration: p.durationMs == null ? '' : formatHms(p.durationMs)
})))

/** What the cycle did about its verdict: the versions it bumped, where the bump stopped, or the issues it opened. */
const outcome = computed(() => {
  const o = cycle.value?.outcome
  if (!o) return null
  if (o.error) return `Outcome failed: ${o.error}`
  if (o.bump?.failed) return `Bump stopped at ${o.bump.failed.project}: ${o.bump.failed.reason}`
  if (o.bump?.chain?.length) return `Bumped: ${o.bump.chain.map((s) => `${s.project} ${s.versionBefore ?? '?'} → ${s.versionAfter ?? '?'}`).join(', ')}`
  if (o.bump) return o.bump.reason ?? 'Nothing to bump'
  return o.reason ?? null
})
const issues = computed(() => cycle.value?.outcome?.issues ?? [])
const opened = computed(() => issues.value.filter(i => i.issueId).length)
</script>

<template>
  <div class="fv">
    <div class="fv__head">
      <div class="fv__summary">
        <template v-if="cycle">
          <strong>{{ cycle.id }}</strong>
          <span v-if="cycle.trigger"> · {{ TRIGGERS[cycle.trigger] ?? cycle.trigger }}</span>
          <!-- A cycle a Full verification playbook run wraps (server/full-verification-run.mjs): its run. -->
          <router-link v-if="cycle.run" data-test="cycle-run-link" :to="runLink(cycle.run)">· View run</router-link>
          <span> · {{ cycle.state }}</span>
          <v-chip v-if="cycle.verdict" size="x-small" :color="verdictColor(cycle.verdict)" variant="tonal" class="ml-1">{{ cycle.verdict }}</v-chip>
        </template>
        <span v-else-if="!state" role="status">{{ error ? 'Cycle unavailable' : 'Loading verification…' }}</span>
        <span v-else>No cycle has run yet.</span>
        <!-- A run just started previews before its cycle begins: linked until its cycle is shown. -->
        <div v-if="startedRun && cycle?.run?.runId !== startedRun.runId" class="fv__started">
          Started a Full verification run <router-link data-test="started-run-link" :to="runLink(startedRun)">{{ startedRun.runId }}</router-link>; its cycle begins after its preview.
        </div>
        <div class="fv__schedule">
          <template v-if="state?.afterDeliveries">Starts after {{ state.afterDeliveries }} {{ state.afterDeliveries === 1 ? 'delivery' : 'deliveries' }} per stage. You can start it at any time.</template>
          <template v-else-if="state">No cycle starts by itself. Start one here.</template>
          <strong v-if="state?.reminder?.due" data-test="cycle-due" class="text-warning"> The next cycle is due since {{ localDate(state.reminder.dueAt) }}.</strong>
          <span v-else-if="state?.reminder && !state.active"> The panel reminds you on {{ localDate(state.reminder.dueAt) }}.</span>
          <template v-if="state?.frozen"> · source protected since {{ new Date(state.frozen.at).toLocaleTimeString() }}</template>
        </div>
        <div v-if="outcome" class="fv__outcome">{{ outcome }}</div>
        <div v-if="issues.length" class="fv__outcome">
          Opened {{ opened }} {{ opened === 1 ? 'issue' : 'issues' }}
          <span v-for="i in issues" :key="i.issueId || i.project">
            <router-link v-if="i.issueId && i.project" :to="`/projects/${encodeURIComponent(i.project)}/${encodeURIComponent(i.issueId)}`" :title="i.issueId">{{ i.project }}</router-link>
            <template v-else>{{ i.issueId || i.project + ' (not opened)' }}</template>
          </span>
        </div>
      </div>
      <div class="fv__actions">
        <v-btn v-if="latest === undefined" variant="text" size="small" to="/verification">Details</v-btn>
        <v-btn variant="tonal" color="primary" size="small" prepend-icon="$play" :disabled="!state || !!state.active" :loading="starting" @click="confirming = true">Full verification now</v-btn>
      </div>
    </div>

    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>

    <ul v-if="rows.length" class="fv__rows">
      <li v-for="row in rows" :key="row.project + '/' + row.stage" class="fv__row">
        <v-icon :icon="row.verdict === 'green' ? '$checkCircle' : row.verdict === 'red' ? '$alertCircle' : '$circleOutline'" size="16" :color="verdictColor(row.verdict)" />
        <span class="fv__project">{{ row.project }}</span>
        <span class="fv__stage">{{ row.stage }}</span>
        <span class="fv__text">
          <strong v-if="row.verdict" :class="verdictColor(row.verdict) && 'text-' + verdictColor(row.verdict)">{{ row.verdict }}</strong>
          {{ row.text }}
        </span>
        <span class="fv__duration">{{ row.duration }}</span>
      </li>
    </ul>

    <PanelDialog v-model="confirming" aria-labelledby="start-verification-title" :persistent="starting" max-width="460">
      <v-card>
        <v-card-title id="start-verification-title" class="pt-4 px-6">Full verification now</v-card-title>
        <v-card-text>
          Checks every configured stage. Isolated runs can continue, and new ones can start if their Git store
          is outside the protected snapshot. Conflicting checks and deliveries wait. Runs that need exclusive
          access pause and resume when the cycle ends.
          <v-alert v-if="startError" class="mt-3" type="error" variant="tonal" density="compact">{{ startError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" :disabled="starting" @click="confirming = false">Cancel</v-btn>
          <v-btn color="primary" variant="flat" :loading="starting" @click="startNow">Start the cycle</v-btn>
        </v-card-actions>
      </v-card>
    </PanelDialog>
  </div>
</template>

<style scoped>
.fv { padding: 8px 16px 16px; }
.fv__head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.fv__summary { flex: 1 1 22rem; min-width: 0; font-size: 0.875rem; overflow-wrap: anywhere; }
.fv__schedule, .fv__started { margin-top: 4px; font-size: 0.8125rem; }
.fv__schedule, .fv__stage, .fv__duration { color: rgb(var(--v-theme-muted)); }
.fv__outcome, .fv__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.fv__outcome { margin-top: 6px; font-size: 0.8125rem; }
.fv__rows { list-style: none; margin: 14px 0 0; padding: 0; }
.fv__row {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) minmax(0, .8fr) minmax(0, 2fr) auto;
  align-items: center;
  gap: 2px 10px;
  padding: 8px 0;
  border-top: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}
.fv__project { font-weight: 600; }
.fv__text strong { margin-right: 4px; }
.fv__duration { min-width: 8ch; text-align: right; font-variant-numeric: tabular-nums; }
@media (max-width: 760px) {
  .fv__row { grid-template-columns: 16px 1fr auto; }
  .fv__stage, .fv__text { grid-column: 2 / -1; }
  .fv__stage:empty { display: none; }
  .fv__duration { grid-column: 3; grid-row: 1; }
}
</style>
