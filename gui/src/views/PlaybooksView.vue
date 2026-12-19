<script setup>
import { ref, computed, onMounted } from 'vue'
import { api } from '@/api'
import { actorName, proxyUser, rememberedActor } from '@/identity'

/*
 * Playbooks: the seats every playbook starts a run with, editable. A seat is a role of the playbook's strategy
 * bound to a roster model at an effort; the start dialog can still seat a run differently.
 * Mechanism: the server validates an edit with the resolver a run start uses and writes it as the installation's
 * own copy of the playbook (server/playbook-seats.mjs); this view only edits a draft and sends the seats that differ.
 * Decision: one Save per playbook, not per field: seats are judged together (one writer, every required role bound),
 * and each save starts a new configuration group in the run statistics.
 */
const report = ref(null)
const error = ref('')
const refusal = ref(null)
const notice = ref('')
const saved = ref('')
const loading = ref(false)
const filter = ref('')
const busy = ref('')
const actor = ref(rememberedActor())
const draft = ref({})

const models = computed(() => report.value?.models ?? [])
const model = (id) => models.value.find((m) => m.id === id) ?? null
const fresh = (playbooks) => Object.fromEntries(playbooks.map((p) => [p.id, Object.fromEntries(p.seats.map((s) => [s.role, { model: s.model, effort: s.effort }]))]))

// Reloading returns the entire catalogue, as does a single save. Rebase
// only locally edited roles, and accept the saved card from the server.
function take (data, savedId) {
  const next = fresh(data.playbooks)
  for (const p of report.value?.playbooks ?? []) {
    if (p.id === savedId) continue
    for (const seat of p.seats) {
      if (next[p.id]?.[seat.role] && changedSeat(p, seat)) next[p.id][seat.role] = draft.value[p.id][seat.role]
    }
  }
  report.value = data
  draft.value = next
}
async function load () {
  if (loading.value || busy.value) return
  loading.value = true
  notice.value = ''
  try { take(await api.playbookSeats()); error.value = '' } catch (err) { error.value = err.message }
  finally { loading.value = false }
}

const visible = computed(() => {
  const query = filter.value?.trim().toLowerCase()
  return (report.value?.playbooks ?? []).filter(p => !query ||
    [p.id, p.title, ...p.seats.flatMap(s => [s.model, s.role])].some(field => field?.toLowerCase().includes(query)))
})

const changedSeat = (playbook, seat) => {
  const d = draft.value[playbook.id]?.[seat.role]
  return Boolean(d) && (d.model !== seat.model || (d.effort ?? null) !== (seat.effort ?? null))
}
const dirty = (playbook) => playbook.seats.some((seat) => changedSeat(playbook, seat))

// What a seat can take: verified models, and whatever it holds now, so a seat on an entry that lost its
// verification still shows what it is.
function modelItems (seat) {
  const items = models.value.map((m) => ({
    value: m.id,
    title: `${m.title}${m.verified ? '' : ' (unverified)'}${m.heldUntil ? ` · on hold until ${m.heldUntil}` : ''}`,
    props: { subtitle: m.harness, disabled: !m.verified && m.id !== seat.model }
  }))
  return seat.optional ? [{ value: null, title: 'Empty seat' }, ...items] : items
}
function effortItems (id) {
  const m = model(id)
  if (!m || !m.efforts.length) return [{ value: null, title: m ? 'none (the model takes no effort)' : '—' }]
  return [{ value: null, title: m.defaultEffort ? `model default (${m.defaultEffort})` : 'model default' }, ...m.efforts.map((e) => ({ value: e, title: e }))]
}
// A model change keeps the effort when the new model takes it; otherwise the nearest sensible one, never an invalid pair.
function modelChanged (playbook, seat) {
  const d = draft.value[playbook.id][seat.role]
  const m = model(d.model)
  if (!m || !m.efforts.length) d.effort = null
  else if (!m.efforts.includes(d.effort)) d.effort = m.defaultEffort ?? (m.efforts.includes('medium') ? 'medium' : m.efforts[0])
}

function reset (playbook) {
  draft.value[playbook.id] = fresh([playbook])[playbook.id]
  refusal.value = null
}

const said = (seat) => seat ? `${seat.model}${seat.effort ? ` at ${seat.effort}` : ''}` : 'empty'
async function save (playbook) {
  if (busy.value || loading.value || !dirty(playbook)) return
  const name = actorName(actor.value)
  if (!name) {
    refusal.value = { id: playbook.id, message: 'Your name is required. Enter it above the playbooks.', detail: [] }
    return
  }
  const seats = {}
  for (const seat of playbook.seats) {
    if (!changedSeat(playbook, seat)) continue
    const d = draft.value[playbook.id][seat.role]
    seats[seat.role] = d.model ? { model: d.model, ...(d.effort ? { effort: d.effort } : {}) } : null
  }
  busy.value = playbook.id
  refusal.value = null
  notice.value = ''
  try {
    const result = await api.savePlaybookSeats(playbook.id, seats, name)
    take(result, playbook.id)
    saved.value = playbook.id
    error.value = ''
    notice.value = `${playbook.title}: ${(result.changes ?? []).map((c) => `${c.role} ${said(c.from)} → ${said(c.to)}`).join('; ')}. ` +
      (result.removed ? 'These are the tracked defaults again, so the host copy was removed.' : `Saved to ${result.written}. ${playbook.kind === 'consultation' ? 'Questions put to the panel from now on get these seats.' : 'Runs started from now on get these seats.'}`)
  } catch (err) {
    refusal.value = { id: playbook.id, message: err.message, detail: err.body?.detail ?? [] }
  } finally { busy.value = '' }
}

onMounted(load)
</script>

<template>
  <v-container fluid class="playbooks">
    <header class="playbooks__head">
      <div>
        <h1 class="playbooks__title">Playbooks</h1>
        <p class="playbooks__subtitle">The seats each playbook starts a run with: the model and effort of every role.</p>
      </div>
      <v-btn icon="$refresh" variant="text" density="comfortable" aria-label="Read the playbooks again" title="Reload playbooks and keep draft seats" :disabled="!!busy" :loading="loading" @click="load" />
    </header>

    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="report?.errors?.length" type="warning" variant="tonal" density="compact" class="mb-4">
      The configuration has {{ report.errors.length }} problem{{ report.errors.length === 1 ? '' : 's' }}: {{ report.errors.slice(0, 3).join(' · ') }}
    </v-alert>

    <p class="playbooks__note">
      Changes apply to future runs. Each save writes a local copy and starts a new group in run statistics.
      You can still override the seats for a single run.
    </p>
    <div class="playbooks__fields">
      <v-text-field v-model="filter" clearable density="compact" hide-details label="Filter playbooks" placeholder="Playbook, role or model" />
      <v-text-field v-if="!proxyUser" v-model="actor" label="Your name (recorded with a change)" density="compact" class="playbooks__actor" hide-details />
    </div>

    <p v-if="report?.playbooks.length && !visible.length" class="playbooks__muted" role="status">No matching playbooks.</p>
    <v-card v-for="p in visible" :key="p.id" border elevation="0" class="playbooks__card">
      <div class="playbooks__card-head">
        <div>
          <h2 class="playbooks__name">{{ p.title }} <span class="playbooks__muted">{{ p.id }}</span></h2>
          <p v-if="p.description" class="playbooks__muted">{{ p.description }}</p>
        </div>
        <div class="playbooks__chips">
          <v-chip v-if="dirty(p)" size="x-small" variant="tonal" color="warning">Unsaved</v-chip>
          <v-chip v-if="p.deprecated" size="x-small" variant="tonal" color="warning">deprecated</v-chip>
          <v-chip size="x-small" variant="tonal" :color="p.source === 'host' ? 'primary' : undefined" :title="p.source === 'host' ? 'This installation\'s own copy shadows the tracked playbook' : 'The tracked catalogue entry'">
            {{ p.source === 'host' ? 'host copy' : 'tracked default' }}
          </v-chip>
          <v-chip v-if="p.drift" size="x-small" variant="tonal" color="warning" title="The host copy differs from the tracked playbook outside its seats: the tracked file changed since, or the copy was edited by hand">differs from tracked</v-chip>
          <v-chip v-if="!p.resolves" size="x-small" variant="tonal" color="error">does not resolve</v-chip>
        </div>
      </div>
      <v-alert v-if="p.errors.length" :type="p.resolves ? 'info' : 'error'" variant="tonal" density="compact" class="mx-4 mb-2">
        {{ p.kind === 'consultation' ? (p.resolves ? 'The panel' : 'As it stands the panel cannot be asked') : p.kind === 'engine-only' && p.resolves ? 'It cannot be started yet' : p.resolves ? 'As it stands a run of this playbook needs more than its seats' : 'This playbook does not resolve' }}: {{ p.errors.join(' · ') }}
      </v-alert>
      <!-- An engine-only playbook (server/config/load.mjs) has no seats to edit: its engine phases, read-only. -->
      <div v-if="p.kind === 'engine-only'" class="mx-4 mb-2" data-test="engine-only-phases">
        <p class="playbooks__muted">Engine-only: no seats and no models. Its phases are engine steps:</p>
        <p v-for="ph in p.phases" :key="ph.id">{{ ph.id }} <span class="playbooks__muted">· engine {{ ph.engine }}{{ ph.title ? ` · ${ph.title}` : '' }}</span></p>
      </div>
      <v-table v-else density="comfortable" class="playbooks__table">
        <thead>
          <tr><th>Seat</th><th>Model</th><th>Effort</th></tr>
        </thead>
        <tbody>
          <tr v-for="seat in p.seats" :key="seat.role" :class="{ 'playbooks__row--changed': changedSeat(p, seat) }">
            <td class="playbooks__seat">
              <div class="playbooks__role">
                {{ seat.role }}
                <v-chip v-if="seat.writesCode" size="x-small" variant="tonal" color="primary">writes code</v-chip>
                <v-chip v-if="seat.optional" size="x-small" variant="tonal">optional</v-chip>
              </div>
              <div class="playbooks__muted">{{ seat.description }}</div>
            </td>
            <td class="playbooks__field" data-label="Model">
              <v-select v-model="draft[p.id][seat.role].model" :items="modelItems(seat)" :disabled="busy === p.id" :aria-label="`Model of ${seat.role} in ${p.title}`" density="compact" variant="outlined" hide-details @update:model-value="modelChanged(p, seat)" />
            </td>
            <td class="playbooks__field playbooks__field--effort" data-label="Effort">
              <v-select v-model="draft[p.id][seat.role].effort" :items="effortItems(draft[p.id][seat.role].model)" :aria-label="`Effort of ${seat.role} in ${p.title}`" :disabled="busy === p.id || !model(draft[p.id][seat.role].model)?.efforts.length" density="compact" variant="outlined" hide-details />
            </td>
          </tr>
        </tbody>
      </v-table>

      <v-alert v-if="refusal?.id === p.id" type="error" variant="tonal" density="compact" class="mx-4 mt-2">
        Not saved: {{ refusal.message }}<span v-if="refusal.detail.length"> · {{ refusal.detail.join(' · ') }}</span>
      </v-alert>
      <v-alert v-if="notice && saved === p.id && !dirty(p)" type="success" variant="tonal" density="compact" class="mx-4 mt-2" closable @click:close="notice = ''">{{ notice }}</v-alert>
      <div class="playbooks__actions">
        <span class="playbooks__muted playbooks__hash" :title="p.configHash ?? ''">configuration {{ p.configHash ? p.configHash.replace('sha256:', '').slice(0, 12) : 'unresolved' }}</span>
        <template v-if="p.kind !== 'engine-only'">
        <v-btn size="small" variant="text" :disabled="!dirty(p) || busy === p.id" @click="reset(p)">Discard changes</v-btn>
        <v-btn size="small" color="primary" variant="flat" :disabled="!dirty(p) || !!busy || loading" :loading="busy === p.id" @click="save(p)">Save seats</v-btn>
        </template>
      </div>
    </v-card>
    <p v-if="report && !report.playbooks.length" class="playbooks__muted">No playbooks in the catalogue.</p>
  </v-container>
</template>

<style scoped>
.playbooks { max-width: 1260px; padding: 24px; }
.playbooks__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
.playbooks__title { font-size: 1.5rem; font-weight: 650; letter-spacing: -0.02em; line-height: 1.2; }
.playbooks__subtitle { margin-top: 5px; font-size: 0.875rem; color: rgb(var(--v-theme-muted)); }
.playbooks__note { font-size: 0.875rem; opacity: 0.8; margin-bottom: 16px; max-width: 80ch; }
.playbooks__fields { display: flex; flex-wrap: wrap; gap: 12px; margin: 20px 0; }
.playbooks__fields .v-input { flex: 1 1 18rem; min-width: 0; max-width: 24rem; }
.playbooks__card { margin-bottom: 20px; container-type: inline-size; }
.playbooks__card p { margin: 4px 0; }
.playbooks__table :deep(.v-select__selection-text) { white-space: normal; overflow-wrap: anywhere; }
.playbooks__table :deep(.v-field) { font-size: .875rem; }
.playbooks__card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 14px 16px 8px; }
.playbooks__name { font-size: 1.125rem; font-weight: 600; }
.playbooks__chips { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
.playbooks__muted { font-size: 0.8rem; font-weight: 400; color: rgb(var(--v-theme-muted)); }
.playbooks__table { overflow-x: auto; }
.playbooks__seat { min-width: 220px; max-width: 46ch; padding-top: 8px !important; padding-bottom: 8px !important; }
.playbooks__role { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-weight: 600; }
.playbooks__field { min-width: 260px; }
.playbooks__field--effort { min-width: 200px; width: 240px; }
.playbooks__row--changed td { background: rgba(var(--v-theme-primary), 0.07); }
.playbooks__actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 16px 14px; }
.playbooks__hash { margin-right: auto; font-variant-numeric: tabular-nums; }
@container (max-width: 800px) {
  .playbooks__table thead { display: none; }
  .playbooks__table :deep(table), .playbooks__table tbody { display: block; }
  .playbooks__table tr {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
    gap: 10px 12px;
    padding: 14px 16px 16px;
    border-top: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
  }
  .playbooks__table tr td { padding: 0 !important; height: auto; min-width: 0; max-width: none; width: auto; border: 0; background: none; }
  .playbooks__seat { grid-column: 1 / -1; }
  .playbooks__table .playbooks__row--changed { background: rgba(var(--v-theme-primary), .07); }
  .playbooks__field::before { content: attr(data-label); display: block; margin-bottom: 4px; font-size: .75rem; color: rgb(var(--v-theme-muted)); }
}
@media (max-width: 700px) {
  .playbooks { padding: 16px 12px; }
  .playbooks__fields .v-input { max-width: none; }
  .playbooks__card-head { flex-direction: column; }
}
</style>
