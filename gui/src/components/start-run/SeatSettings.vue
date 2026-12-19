<script setup>
import { inject } from 'vue'

const { engineOnly, parameterData, starting, seats, models, runOptions, chosenModel, participantEffort, setParticipant, previewing, previewMatches, loadPreview, chosen } = inject('startRun')
</script>

<template>
  <div v-if="engineOnly" class="run-settings stage__settings" data-test="engine-only-settings">
    <h3 class="section">No seats</h3>
    <p class="dim">An engine-only playbook: its phases are engine steps. There are no seats, models or limits to choose, and nothing is spent on models.</p>
  </div>
  <div v-else-if="parameterData?.parameterDefinitions" class="run-settings stage__settings">
    <fieldset :disabled="starting" class="settings-fields">
      <!-- Who does the work comes first: it is the choice most runs are
           about. One block per seat, model and effort side by side. -->
      <h3 class="section">Models and effort</h3>
      <div class="seats">
        <div v-for="p in seats" :key="p.role" class="seat">
          <span class="seat__role">{{ p.role }}</span>
          <div class="seat__fields">
            <label class="setting">
              <span>Model</span>
              <select :aria-label="`${p.role} model`" :value="runOptions.participants?.[p.role] === null ? '' : chosenModel(p)?.id ?? ''"
                @change="$event.target.value ? setParticipant(p.role, { model: $event.target.value, effort: null }) : (runOptions = { ...runOptions, participants: { ...runOptions.participants, [p.role]: null } })">
                <option v-if="p.optional" value="">Unoccupied (optional seat)</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.title || m.id }} · {{ m.harness }}{{ m.verification === 'verified' ? '' : ' · unverified' }}</option>
              </select>
            </label>
            <label class="setting">
              <span>Effort</span>
              <select :aria-label="`${p.role} effort`" :value="participantEffort(p)"
                :disabled="!chosenModel(p)?.efforts?.length"
                @change="setParticipant(p.role, { effort: $event.target.value || null })">
                <option value="">Model default</option>
                <option v-for="effort in chosenModel(p)?.efforts ?? []" :key="effort" :value="effort">{{ effort }}</option>
              </select>
            </label>
          </div>
          <small v-if="chosenModel(p)?.efforts === null" class="seat__note">Effort levels have not been verified.</small>
          <small v-else-if="chosenModel(p) && !chosenModel(p).efforts?.length" class="seat__note">This model has no effort setting.</small>
        </div>
      </div>
      <div class="settings-actions">
        <v-btn size="small" variant="tonal" :disabled="previewing" @click="loadPreview(chosen, false)">Preview settings</v-btn>
        <v-btn size="small" variant="text" :disabled="previewing" @click="loadPreview(chosen)">Reset to defaults</v-btn>
        <span class="dim">Changes apply to this run only. Saved playbook defaults stay unchanged.</span>
      </div>
    </fieldset>
    <p v-if="!previewMatches && !previewing" class="muted">These settings are previewed before Start is enabled.</p>
  </div>
</template>

<style scoped>
.settings-fields { border: 0; min-width: 0; padding: 8px 0 0; }
.seats { display: grid; gap: 10px 16px; }
.seat { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.seat__role { font-size: 0.8125rem; font-weight: 550; }
.seat__fields { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 8px; }
.seat__note { color: rgb(var(--v-theme-muted)); font-size: 0.6875rem; }
/* Inside a column: seats stack, intent and base stack, limits go three across. */
.seats { grid-template-columns: minmax(0, 1fr); }
.setting { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 0.8125rem; }
.setting input, .setting select { box-sizing: border-box; width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid rgba(var(--v-theme-on-surface), 0.25); border-radius: 6px; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface)); }
.settings-actions { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; margin: 16px 0 0; }
.settings-actions .dim { flex-basis: 100%; }
@media (max-width: 480px) { .seat__fields { grid-template-columns: minmax(0, 1fr); } }
.section { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); margin: 10px 0 4px; }
.settings-fields > .section:first-child { margin-top: 0; }
.dim { color: rgb(var(--v-theme-muted)); font-size: 0.75rem; }
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
</style>
