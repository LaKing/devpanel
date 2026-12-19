<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { formatHms, formatMTokens, usageTokens } from '@/format'
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { api } from '@/api'
import { actorName, proxyUser, rememberedActor } from '@/identity'

/*
 * Model availability: every roster model and the cooldown this host has
 * recorded for it. A model shown as exhausted is refused by every start that
 * names it until the recorded instant passes or an operator clears it here.
 * The page polls: exhaustion is written by running engines, not by this view.
 */
const report = ref(null)
const error = ref('')
const readError = ref('')
const reading = ref(false)
const filter = ref('')
const refreshing = ref(false)
const measuring = computed(() => refreshing.value || report.value?.performance?.refresh?.status === 'running')
let lastRead = 0
let requestId = 0
const busy = ref('')
const now = ref(Date.now())
const actor = ref(rememberedActor())
const hold = ref({ model: null })
const holdError = ref('')

async function load () {
  const id = ++requestId
  reading.value = true
  lastRead = Date.now()
  try {
    const data = await api.availability()
    if (id !== requestId) return
    report.value = data
    readError.value = ''
  } catch (err) {
    if (id === requestId) readError.value = err.message
  } finally {
    if (id === requestId) reading.value = false
  }
}

async function refresh () {
  if (measuring.value || busy.value || reading.value) return
  refreshing.value = true
  error.value = ''
  try {
    report.value = await api.refreshAvailability()
    readError.value = ''
  } catch (err) { error.value = err.message }
  finally { refreshing.value = false }
}
const duration = ms => typeof ms === 'number' ? `${(ms / 1000).toFixed(2)} s` : '—'
const tokenRate = rate => Number.isFinite(rate) && rate >= 0 ? `${rate.toFixed(2)} tok/s` : '—'
const measuredTime = iso => iso ? new Date(iso).toLocaleString() : 'Never measured'

const remaining = (iso) => {
  const ms = Date.parse(iso) - now.value
  if (!(ms > 0)) return 'expired'
  const m = Math.ceil(ms / 60000)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.round(h / 24)} d`
}

const rows = computed(() => (report.value?.models ?? []).filter(m => {
  const query = filter.value?.trim().toLowerCase()
  return !query || [m.id, m.title, m.wire, m.harness, m.profile, m.state, m.verification]
    .some(field => field?.toLowerCase().includes(query))
}).map(m => ({
  ...m,
  remaining: m.record ? remaining(m.record.exhaustedUntil) : null
})))

async function clear (model) {
  if (busy.value) return
  error.value = ''
  busy.value = model.id
  try {
    await api.clearAvailability(model.id)
    await load()
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = ''
  }
}

// datetime-local has no offset. Use the offset at the chosen instant (which
// can differ from today's), and keep the exact default across a repeated hour.
function localMinute (date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function openHold (model) {
  const suggested = new Date(Math.ceil(Date.now() / 60000) * 60000 + 3600000)
  holdError.value = ''
  hold.value = { model, suggested, until: localMinute(suggested), reason: '' }
}

async function submitHold () {
  const { model, suggested, until, reason } = hold.value
  if (!model || busy.value) return
  const end = until === localMinute(suggested) ? suggested : new Date(until)
  if (!Number.isFinite(end.getTime()) || localMinute(end) !== until || end.getTime() <= Date.now()) {
    holdError.value = 'Choose a valid local time in the future.'
    return
  }
  const name = actorName(actor.value)
  if (!name) { holdError.value = 'Your name is required to record a hold.'; return }
  holdError.value = ''
  error.value = ''
  busy.value = model.id
  try {
    await api.holdAvailability(model.id, end.toISOString(), reason, name)
    hold.value = { model: null }
    await load()
  } catch (err) {
    holdError.value = err.message
  } finally {
    busy.value = ''
  }
}

/* The active decision provider (TypeSafe Jev by default, or the OpenAI Decisions API
   as decisions/active.yaml selects): not a roster model and never a seat, but
   it is held, cleared and tested from here like one. A hold makes every caller
   fall back to what it did before decisions existed. */
const providers = computed(() => (report.value?.decisionProviders ?? []).map((p) => ({
  ...p,
  remaining: p.record ? remaining(p.record.exhaustedUntil) : null
})))
const probing = ref(false)
const probeResult = ref(null)
async function probe () {
  if (probing.value) return
  error.value = ''
  probing.value = true
  probeResult.value = null
  try {
    const result = await api.probeDecisions()
    probeResult.value = result.record
    await load()
  } catch (err) { error.value = err.message } finally { probing.value = false }
}

let poll = null
let tick = null
onMounted(() => {
  load()
  poll = setInterval(() => {
    if (reading.value || refreshing.value || busy.value || probing.value || document.hidden) return
    if (measuring.value || Date.now() - lastRead >= 30000) load()
  }, 2000)
  tick = setInterval(() => { now.value = Date.now() }, 15000)
})
onUnmounted(() => { requestId++; clearInterval(poll); clearInterval(tick) })
</script>

<template>
  <v-container fluid class="models">
    <header class="models__head">
      <div>
        <h1 class="models__title">Model availability</h1>
        <p class="models__subtitle">
          <span v-if="report">{{ report.models.length }} models · {{ report.exhausted }} exhausted · checked {{ measuredTime(report.checkedAt) }}</span>
          <span v-else-if="reading" role="status">Loading model availability…</span>
        </p>
      </div>
      <div class="models__tools">
        <v-btn prepend-icon="$refresh" size="small" variant="text" :loading="reading" :disabled="refreshing || !!busy" @click="load">Reload</v-btn>
        <v-btn prepend-icon="$clock" size="small" color="primary" variant="tonal" aria-label="Refresh and measure models" title="Measure available verified models using normal quota or API billing" :loading="measuring" :disabled="!report || measuring || reading || !!busy" @click="refresh">Measure models</v-btn>
      </div>
    </header>

    <v-alert v-if="readError" type="error" variant="tonal" density="compact" class="mb-4">{{ readError }}</v-alert>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="report?.errors?.length" type="warning" variant="tonal" density="compact" class="mb-4">
      The configuration has {{ report.errors.length }} problem{{ report.errors.length === 1 ? '' : 's' }}; models it could not load are not listed.
    </v-alert>

    <v-alert v-if="measuring" type="info" variant="tonal" density="compact" class="mb-4" role="status">
      Measuring {{ report?.performance?.refresh?.currentModel ?? 'models' }}…
      {{ report?.performance?.refresh?.completed ?? 0 }} / {{ report?.performance?.refresh?.total ?? 0 }} complete.
    </v-alert>
    <p v-else-if="report?.performance?.refresh" class="models__note" role="status">
      Last refresh: {{ report.performance.refresh.status }} · {{ report.performance.refresh.completed }} measured ·
      {{ report.performance.refresh.failed }} unsuccessful · {{ report.performance.refresh.skipped }} skipped.
      {{ report.performance.refresh.error ?? '' }}
    </p>
    <p class="models__note">Measure models uses normal quota or API billing for one roughly 200-word request per available, verified model. Reload only reads saved results.</p>
    <details class="models__help">
      <summary>How measurements and holds work</summary>
      <p>Startup measures time to CLI ready, response measures time from there to the first visible answer, and total covers the entire request. Tokens/s uses reported output tokens from CLI ready to completion, including thinking and cleanup. Each result is one sample. A dash means the event was missing.</p>
      <p>Exhausted models block starts. A hold can come from an operator or a quota failure, with an assumed reset time if none was provided. Clearing the record lets the next start try again. It cannot reset a provider quota.</p>
    </details>

    <div v-if="report" class="models__filter">
      <v-text-field v-model="filter" clearable density="compact" hide-details label="Filter models" placeholder="Name, harness or state" />
      <span class="models__muted" role="status">{{ rows.length }} of {{ report.models.length }}</span>
    </div>
    <v-table v-if="report" density="comfortable" class="models__table">
      <thead>
        <tr>
          <th>Model</th>
          <th>State</th>
          <th title="Invocation start to CLI ready">Startup</th>
          <th title="CLI ready to first visible answer; not necessarily first token">Response</th>
          <th title="Invocation start to completion">Total</th>
          <th title="Reported output tokens per second from CLI ready to completion, including thinking and cleanup">Tokens/s</th>
          <th title="Actual response length from the roughly 200-word prompt">Response length</th>
          <th>Measurement</th>
          <th class="models__actions-head">Actions</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="m in rows" :key="m.id">
          <tr :class="{ 'models__row--exhausted': m.state === 'exhausted' }">
            <td data-label="Model" class="models__identity">
              <div class="models__id">{{ m.id }}</div>
              <div class="models__wire">{{ m.harness }}<span v-if="m.wire && m.wire !== m.id"> · {{ m.wire }}</span><span v-if="m.profile && m.profile !== 'default'"> · {{ m.profile }}</span></div>
            </td>
            <td data-label="State">
              <v-chip size="x-small" :color="m.state === 'exhausted' ? 'error' : 'success'" variant="tonal">{{ m.state }}</v-chip>
              <div class="models__muted">{{ m.verification }}</div>
            </td>
            <td data-label="Startup" class="models__timing">{{ duration(m.performance?.startupMs) }}</td>
            <td data-label="Response" class="models__timing">{{ duration(m.performance?.responseMs) }}</td>
            <td data-label="Total" class="models__timing">{{ duration(m.performance?.totalMs) }}</td>
            <td data-label="Tokens/s" class="models__timing">{{ tokenRate(m.performance?.tokensPerSecond) }}</td>
            <td data-label="Response length" class="models__timing">
              <template v-if="Number.isFinite(m.performance?.responseWords)">{{ m.performance.responseWords }} words</template>
              <span v-else>—</span>
              <div v-if="Number.isFinite(m.performance?.outputTokens)" class="models__muted">{{ m.performance.outputTokens }} output tokens</div>
            </td>
            <td data-label="Measurement" class="models__measurement">
              <template v-if="m.performance">
                <v-chip size="x-small" variant="tonal" :color="m.performance.stale ? 'warning' : m.performance.status === 'ok' ? 'success' : 'warning'">
                  {{ m.performance.stale ? 'Stale configuration' : m.performance.status }}
                </v-chip>
                <div class="models__muted">{{ measuredTime(m.performance.measuredAt) }}</div>
                <div v-if="m.performance.error" class="models__muted">{{ m.performance.error }}</div>
              </template>
              <span v-else class="models__muted">Not measured</span>
            </td>
            <td data-label="Actions" class="models__actions">
              <v-btn v-if="m.record" size="small" variant="tonal" :loading="busy === m.id" :disabled="!!busy || refreshing" @click="clear(m)">Clear</v-btn>
              <v-btn v-if="m.state === 'available' && m.verification !== 'not-in-roster'" size="small" color="primary" variant="text" :disabled="!!busy || refreshing" @click="openHold(m)">Hold…</v-btn>
            </td>
          </tr>
          <tr v-if="m.record" class="models__record" :class="{ 'models__row--exhausted': m.record.active }">
            <td colspan="9">
              <template v-if="m.record.active">
                <strong>Held until {{ measuredTime(m.record.exhaustedUntil) }}</strong>
                {{ m.record.assumed ? '(assumed)' : '' }} · {{ m.remaining === 'expired' ? 'awaiting update' : m.remaining + ' left' }} · {{ m.record.reason }}
              </template>
              <span v-else class="models__muted" :title="m.record.reason">No current hold · expired {{ measuredTime(m.record.exhaustedUntil) }} · observed {{ measuredTime(m.record.observedAt) }}</span>
              <span v-if="m.record.runId"> · run {{ m.record.runId }}<span v-if="m.record.role"> · {{ m.record.role }}</span></span>
              <span v-else-if="m.record.actor"> · hold by {{ m.record.actor }}</span>
            </td>
          </tr>
        </template>
        <tr v-if="!rows.length">
          <td colspan="9" class="models__muted">{{ report.models.length ? 'No matching models.' : 'No models in the roster.' }}</td>
        </tr>
      </tbody>
    </v-table>

    <h2 class="models__section">Decision provider</h2>
    <p class="models__note">
      The advisory classifier behind the Triage pre-gate, the supervisor's wake filter and the second opinion on
      unrecognised run failures. It is never a seat and never decides approvals or closure. While it is held,
      unconfigured or failing, every caller does what it did without it. A rejected key holds it automatically;
      a rate limit holds it for the provider's retry-after. Test makes one short real request (a fraction of a cent).
    </p>
    <v-table v-if="report" density="comfortable" class="models__table models__table--provider">
      <thead>
        <tr>
          <th>Provider</th>
          <th>Model</th>
          <th>Key</th>
          <th>State</th>
          <th>Threshold</th>
          <th>Last call</th>
          <th>Calls today · month</th>
          <th>Until</th>
          <th>Reason</th>
          <th class="models__actions-head">Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="p in providers" :key="p.id" :class="{ 'models__row--exhausted': p.state === 'exhausted' }">
          <td data-label="Provider">
            <div class="models__id">{{ p.title ?? p.id }}</div>
            <div class="models__wire">{{ p.endpoint }}</div>
          </td>
          <td data-label="Model">
            <div>{{ p.model ?? '—' }}</div>
            <div v-if="p.lastOutcome?.model" class="models__muted">last answered as {{ p.lastOutcome.model }}</div>
          </td>
          <td data-label="Key">
            <v-chip size="x-small" variant="tonal" :color="p.credential?.ok ? 'success' : 'error'">{{ p.credential?.ok ? 'readable' : 'unusable' }}</v-chip>
            <div class="models__muted">{{ p.credential?.ref }}</div>
            <div v-if="p.credential && !p.credential.ok" class="models__muted">{{ p.credential.error }}</div>
          </td>
          <td data-label="State">
            <v-chip size="small" variant="tonal" :color="p.state === 'available' ? 'success' : p.state === 'exhausted' ? 'error' : 'warning'">
              {{ p.state === 'exhausted' ? 'held' : p.state }}<span v-if="p.record?.active && p.record.assumed"> (assumed)</span>
            </v-chip>
            <div v-if="p.error" class="models__muted">{{ p.error }}</div>
          </td>
          <td data-label="Threshold">{{ p.threshold ?? '—' }}</td>
          <td data-label="Last call" class="models__measurement">
            <template v-if="p.lastOutcome">
              <v-chip size="x-small" variant="tonal" :color="p.lastOutcome.status === 'answered' ? 'success' : 'warning'">{{ p.lastOutcome.status === 'answered' ? 'answered' : p.lastOutcome.failure?.class ?? p.lastOutcome.status }}</v-chip>
              <div class="models__muted">{{ measuredTime(p.lastOutcome.at) }} · {{ p.lastOutcome.purpose }}</div>
              <div class="models__muted">{{ formatHms(p.lastOutcome.latencyMs) }} · {{ formatMTokens(p.lastOutcome.tokens) }}</div>
              <div v-if="p.lastOutcome.failure" class="models__muted">{{ p.lastOutcome.failure.message }}</div>
            </template>
            <span v-else class="models__muted">None since the service started</span>
          </td>
          <td data-label="Calls today · month" class="models__timing">{{ p.usage ? `${p.usage.today} · ${p.usage.month}` : '—' }}</td>
          <td data-label="Until">
            <template v-if="p.record">
              <div>{{ measuredTime(p.record.exhaustedUntil) }}</div>
              <div class="models__muted">{{ p.record.active ? (p.remaining === 'expired' ? 'awaiting update' : p.remaining + ' left') : `expired · observed ${measuredTime(p.record.observedAt)}` }}</div>
            </template>
            <span v-else class="models__muted">—</span>
          </td>
          <td data-label="Reason" class="models__reason">
            <template v-if="p.record">
              <div v-if="p.record.active">{{ p.record.reason }}</div>
              <div v-else class="models__muted" :title="p.record.reason">no current hold · last one expired</div>
              <div v-if="p.record.actor" class="models__muted">hold by {{ p.record.actor }}</div>
            </template>
            <span v-else class="models__muted">no record</span>
          </td>
          <td data-label="Actions" class="models__actions">
            <v-btn v-if="p.configured && p.state !== 'exhausted'" size="x-small" variant="tonal" :loading="probing" @click="probe">Test</v-btn>
            <v-btn v-if="p.record" size="x-small" variant="tonal" :loading="busy === p.id" :disabled="!!busy || refreshing" @click="clear(p)">Clear</v-btn>
            <v-btn v-if="p.configured && p.state !== 'exhausted'" size="x-small" variant="text" :disabled="!!busy || refreshing" @click="openHold(p)">Hold…</v-btn>
          </td>
        </tr>
        <tr v-if="!providers.length">
          <td colspan="10" class="models__muted">No decision provider is configured (decisions/&lt;id&gt;.yaml, selected by decisions/active.yaml; jev by default).</td>
        </tr>
      </tbody>
    </v-table>
    <p v-if="probeResult" class="models__note mt-2" role="status">
      Test: <strong>{{ probeResult.status ?? probeResult.skipped }}</strong>
      <template v-if="probeResult.status === 'answered'"> by {{ probeResult.model }} in {{ formatHms(probeResult.latencyMs) }}, {{ formatMTokens(usageTokens(probeResult.usage)) }}</template>
      <template v-else-if="probeResult.failure"> — {{ probeResult.failure.class }}: {{ probeResult.failure.message }}</template>
      <template v-else-if="probeResult.skipped === 'held'"> — on hold until {{ probeResult.hold?.exhaustedUntil }}</template>
    </p>

    <PanelDialog aria-labelledby="hold-title" :persistent="!!busy" :model-value="Boolean(hold.model)" max-width="520" @update:model-value="(v) => { if (!v) hold.model = null }">
      <v-card v-if="hold.model">
        <v-card-title id="hold-title" class="pt-4 px-6">Hold {{ hold.model.id }}</v-card-title>
        <v-card-text>
          <p v-if="hold.model.id.startsWith('decision:')" class="models__note">No decision is asked until the instant below; every caller does what it did without the provider.</p>
          <p v-else class="models__note">Runs that need this model cannot start until the selected local time.</p>
          <v-alert v-if="holdError" type="error" variant="tonal" density="compact" class="mb-4">{{ holdError }}</v-alert>
          <v-text-field v-model="hold.until" :disabled="!!busy" type="datetime-local" label="Until (local time)" density="compact" variant="outlined" />
          <v-text-field v-model="hold.reason" :disabled="!!busy" label="Reason" density="compact" variant="outlined" />
          <v-text-field v-if="!proxyUser" v-model="actor" :disabled="!!busy" label="Your name" hint="Recorded with this hold" persistent-hint density="compact" variant="outlined" />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" :disabled="!!busy" @click="hold.model = null">Cancel</v-btn>
          <v-btn color="primary" variant="tonal" :loading="busy === hold.model.id" @click="submitHold">Record hold</v-btn>
        </v-card-actions>
      </v-card>
    </PanelDialog>
  </v-container>
</template>

<style scoped>
.models { max-width: 1540px; padding: 24px; container-type: inline-size; }
.models__head, .models__tools, .models__filter { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.models__head { justify-content: space-between; margin-bottom: 12px; }
.models__title { font-size: 1.5rem; letter-spacing: -0.02em; line-height: 1.25; }
.models__subtitle { margin-top: 5px; font-size: 0.875rem; }
.models__section { font-size: 1.125rem; margin: 28px 0 8px; }
.models__note, .models__help { font-size: 0.875rem; margin-bottom: 12px; }
.models__help summary { color: rgb(var(--v-theme-primary)); font-weight: 600; }
.models__help p { margin: 8px 0; max-width: 85ch; }
.models__filter { gap: 16px; margin: 18px 0 12px; }
.models__filter .v-input { flex: 1 1 10rem; max-width: 24rem; }
.models__table { border: thin solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 12px; }
.models__table :is(th, td) { padding: 10px 8px; overflow-wrap: anywhere; font-size: .8125rem; }
.models__table th { background: rgb(var(--v-theme-surface-variant)); }
.models__identity { max-width: 17rem; }
.models__timing { font-variant-numeric: tabular-nums; }
.models__measurement { max-width: 14rem; }
.models__id { font-weight: 650; font-size: .875rem; }
.models__wire, .models__muted, .models__record { font-size: .8rem; }
.models__wire, .models__muted, .models__subtitle { color: rgb(var(--v-theme-muted)); }
.models__actions, .models__actions-head { text-align: right; }
.models__row--exhausted td { background: rgba(var(--v-theme-error), .055); }
.models__record td { height: auto; }
@container (max-width: 980px) {
  .models__table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .models__table :deep(table), .models__table tbody { display: block; }
  .models__table tr {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
    border-top: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
    padding: 8px;
  }
  .models__table tr:first-child, .models__table tr.models__record { border-top: 0; }
  .models__table tr.models__row--exhausted { background: rgba(var(--v-theme-error), .055); }
  .models__table tr td {
    min-width: 0;
    height: auto;
    border: 0;
    max-width: none;
    padding: 6px 8px;
    background: transparent;
  }
  .models__table td[data-label]::before { content: attr(data-label); display: block; color: rgb(var(--v-theme-muted)); font-size: .75rem; }
  .models__table td[colspan], .models__identity, .models__actions { grid-column: 1 / -1; }
  .models__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
  .models__table td.models__actions::before, .models__table td.models__identity::before { display: none; }
  .models__table--provider tr { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
  .models__record { padding-top: 0; }
}
@container (min-width: 500px) and (max-width: 980px) {
  .models__table:not(.models__table--provider) tr { grid-template-columns: repeat(5, minmax(0, 1fr)); }
  .models__table td.models__identity { grid-column: span 2; }
  .models__table:not(.models__table--provider) .models__actions { grid-row: 1; grid-column: 4 / -1; align-items: center; }
  .models__table:not(.models__table--provider) .models__measurement { grid-column: 1 / -1; display: flex; gap: 8px; flex-wrap: wrap; }
}
@media (max-width: 700px) {
  .models { padding: 16px 12px; }
}
</style>
