<script setup>
import { inject } from 'vue'

const { parameterData, runOptions, limitsChanged, budgetFields, argument, setNumber } = inject('startRun')
</script>

<template>
  <!-- Per-run limits: the playbook's defaults suit most starts, so they
       stay folded unless one has been changed. -->
  <details class="advanced" :open="limitsChanged">
  <summary class="advanced__summary">Limits: budgets, review rounds, repair attempts{{ limitsChanged ? ' (changed)' : '' }}</summary>
  <div class="settings-grid settings-grid--numbers">
    <label v-for="field in budgetFields" :key="field.key" class="setting">
      <span>{{ field.label }}</span>
      <input type="number" :aria-label="field.label" :data-setting="field.key" min="1" step="1"
        :max="parameterData.parameterDefinitions.budgetCaps[field.key]"
        :value="argument('budgets', field.key, parameterData.limits.budgets[field.key] ?? '')"
        :placeholder="field.key === 'maxTokens' ? 'No token limit' : 'Playbook default'"
        @input="setNumber('budgets', field.key, $event.target.value)" />
      <small v-if="field.key === 'maxTokens'">Checked between turns; a turn may exceed this limit.</small>
      <small v-if="parameterData.parameterDefinitions.budgetCaps[field.key]">Strategy maximum: {{ parameterData.parameterDefinitions.budgetCaps[field.key] }}</small>
    </label>
    <label v-for="round in parameterData.limits.rounds" :key="round.phase" class="setting">
      <span>{{ round.phase }} rounds</span>
      <input type="number" :aria-label="`${round.phase} rounds`" :data-setting="round.phase" min="1" step="1"
        :value="argument('rounds', round.phase, round.maxRounds)"
        @input="setNumber('rounds', round.phase, $event.target.value)" />
    </label>
    <label class="setting">
      <span>Protocol repair attempts</span>
      <input type="number" aria-label="Protocol repair attempts" data-setting="repairAttempts" min="0" step="1"
        :max="parameterData.parameterDefinitions.repairCap"
        :value="runOptions.repairAttempts ?? parameterData.reviewPolicy.protocolRepair.maxAttempts"
        @input="runOptions = { ...runOptions, repairAttempts: $event.target.value === '' ? null : Number($event.target.value) }" />
      <small>Strategy maximum: {{ parameterData.parameterDefinitions.repairCap }}</small>
    </label>
  </div>
  </details>
</template>

<style scoped>
.settings-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
.settings-grid--numbers { gap: 12px 10px; margin-top: 12px; }
.settings-grid--numbers .setting > span { overflow-wrap: break-word; }
/* Labels wrap to different line counts, which would stagger the inputs. Each
   field spans the same three tracks (label, input, note) so a row's inputs
   share a baseline whatever the labels do. */
@supports (grid-template-rows: subgrid) {
  .settings-grid--numbers { grid-auto-rows: auto; }
  .settings-grid--numbers .setting { display: grid; grid-row: span 3; grid-template-rows: subgrid; align-items: end; }
  .settings-grid--numbers .setting > input { align-self: start; }
  .settings-grid--numbers .setting > small { align-self: start; }
}
@supports not (grid-template-rows: subgrid) {
  .settings-grid--numbers .setting > span { min-height: 2.6em; display: flex; align-items: flex-end; }
}
.settings-grid--numbers { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.setting { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 0.8125rem; }
.setting input, .setting select { box-sizing: border-box; width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid rgba(var(--v-theme-on-surface), 0.25); border-radius: 6px; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface)); }
.setting small { color: rgb(var(--v-theme-muted)); font-size: 0.6875rem; }
@media (max-width: 480px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } .settings-grid--numbers { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.advanced { margin-top: 10px; }
.advanced__summary { cursor: pointer; font-size: 0.8125rem; opacity: 0.8; padding: 4px 0; }
</style>
