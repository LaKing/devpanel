<script setup>
import { computed, inject } from 'vue'

import RunLimits from './RunLimits.vue'

const { props, parameterData, engineOnly, inPlace, runOptions, starting, intentChoice, setIntent, playbookIntent, NONE, chosenIntent, releaseEnvironment, setEnvironment, productionChosen, filledRelease, setIsolation, configuredIsolation, isTriage, setAutoStart, setAccumulate, baseChoice, setBase, symlinksChoice, setSymlinks } = inject('startRun')
const priorRuns = computed(() => props.priorRuns)
</script>

<template>
  <div v-if="parameterData?.parameterDefinitions && !engineOnly" class="run-settings stage__limits">
    <label v-if="parameterData.parameterDefinitions.delivery?.length && !inPlace" class="setting setting--wide">
      <span>Delivery</span>
      <select aria-label="Delivery" :value="runOptions.delivery ?? parameterData.delivery.action" @change="runOptions = { ...runOptions, delivery: $event.target.value }">
        <option value="apply-to-source">Apply approved changes to project source</option>
        <option value="worktree-diff">Save patch for manual review and application</option>
      </select>
      <small>Applying updates the development checkout after review. A saved patch leaves source unchanged.</small>
    </label>
    <fieldset :disabled="starting" class="settings-fields">
      <h3 class="section">Work, base and limits</h3>
      <div class="settings-grid settings-grid--options">
        <label v-if="parameterData.parameterDefinitions.intents?.length" class="setting setting--wide">
          <span>Intent</span>
          <!-- Three distinct choices, kept distinct on the wire: omitted
               (the playbook's default applies), null (no overlay at all),
               or a specific id. -->
          <select aria-label="Intent" data-setting="intent" :value="intentChoice" @change="setIntent($event.target.value)">
            <option value="">Playbook default{{ playbookIntent ? ` (${playbookIntent.id})` : ' (none)' }}</option>
            <option value="__none__">No intent</option>
            <option v-for="i in parameterData.parameterDefinitions.intents" :key="i.id" :value="i.id">{{ i.title }} · {{ i.id }}</option>
          </select>
          <small>{{ chosenIntent ? chosenIntent.description : (intentChoice === NONE ? 'No overlay: participants get the strategy prompts alone.' : 'What kind of work this is. Briefs every participant for it; the phase shape and review rules stay the playbook\'s.') }}</small>
        </label>
        <label v-if="parameterData.parameterDefinitions.release" class="setting"><span>Release environment</span>
          <select aria-label="Release environment" data-setting="environment" :value="releaseEnvironment" @change="setEnvironment($event.target.value)">
            <option v-for="e in parameterData.parameterDefinitions.release.environments" :key="e.id" :value="e.id">{{ e.title ?? e.id }}</option>
          </select>
          <small>{{ parameterData.parameterDefinitions.release.environments.find((e) => e.id === releaseEnvironment)?.description ?? '' }}</small>
        </label>
        <label v-if="productionChosen" class="setting"><span>Staged release ID (optional)</span>
          <input aria-label="Staged release ID" :value="runOptions.releaseId ?? ''" @input="runOptions = { ...runOptions, releaseId: $event.target.value || undefined }" />
          <small v-if="filledRelease">Filled automatically: {{ filledRelease.runId }}<template v-if="filledRelease.issueId"> ({{ filledRelease.issueId }}{{ filledRelease.packed ? ', archived issue' : '' }})</template>, the newest green staging release of this content. Name another to use it instead.</small>
          <small v-else>Left empty, the panel fills it with the newest green staging release whose content matches this project's checkout. Production promotes that exact archive.</small>
        </label>
        <label class="setting setting--wide">
          <span>Workspace</span>
          <span class="check-row">
            <input type="checkbox" aria-label="Work directly in the project checkout" data-setting="isolation" :checked="inPlace" @change="setIsolation($event.target.checked)" />
            Work directly in the project checkout
          </span>
          <small>{{ inPlace ? 'No isolated worktree and no patch: edits land in the live tree as they are made, and a failed turn can leave partial edits there. The base setting below does not apply. A project that declares tooling mounts is refused in place (nothing binds them there): run it isolated.' : 'An isolated git worktree cut from the base below. The result is a verified patch; the repository changes only when you integrate it.' }}{{ configuredIsolation === 'in-place' ? ' This playbook defaults to working in place.' : '' }}</small>
        </label>
        <label v-if="isTriage" class="setting setting--wide">
          <span>Next playbook</span>
          <span class="check-row">
            <input type="checkbox" aria-label="Start the recommended playbook when triage finishes" data-setting="autoStart" :checked="runOptions.autoStart === true" @change="setAutoStart($event.target.checked)" />
            Start the recommended playbook when triage finishes
          </span>
          <small>{{ runOptions.autoStart === true ? 'When triage closes autonomous, Prompt starts for a Minor issue and Plan and implement for a Major one, under the ordinary admission and budgets. Any other verdict starts nothing.' : 'Triage only recommends the next playbook; the issue page offers it.' }}</small>
        </label>
        <label class="setting setting--wide" :class="{ 'setting--inactive': !priorRuns }">
          <span>Earlier runs</span>
          <span class="check-row">
            <input type="checkbox" aria-label="Accumulate results from previous runs" data-setting="accumulate" :disabled="!priorRuns" :checked="runOptions.accumulate === true" @change="setAccumulate($event.target.checked)" />
            Accumulate results from previous runs
          </span>
          <small>{{ !priorRuns ? 'This issue has no earlier run to build on.' : runOptions.accumulate ? `This run is given everything the ${priorRuns} earlier run(s) of this issue did: every turn in order, the result account and the patch. Use it to build on substantial earlier work, e.g. implement an analysis\'s findings.` : `This run sees only the report and the notes; the ${priorRuns} earlier run(s)\' turns and results are left out.` }}</small>
        </label>
        <label class="setting setting--wide" :class="{ 'setting--inactive': inPlace }">
          <span>Base</span>
          <!-- Omitted uses the resolved project/playbook policy. -->
          <select aria-label="Base" data-setting="base" :value="baseChoice" @change="setBase($event.target.value)">
            <option value="">Configured default ({{ parameterData.workspace?.base && typeof parameterData.workspace.base === 'object' ? 'commit ' + parameterData.workspace.base.commit : parameterData.workspace?.base ?? 'head' }})</option>
            <option value="head">HEAD — refuses a checkout with tracked modifications</option>
            <option value="working-tree">Working tree — snapshot the checkout as it is</option>
          </select>
          <small>{{ baseChoice === 'working-tree' || (baseChoice === '' && parameterData.workspace?.base === 'working-tree') ? 'The candidate and its patch are relative to the checkout\'s current state, symlinks and uncommitted files included.' : 'The candidate is relative to the checked-out commit; a checkout that has moved away from it is refused at start.' }}</small>
        </label>
        <label class="setting setting--wide" :class="{ 'setting--inactive': inPlace }">
          <span>Symlinks leaving the checkout</span>
          <select aria-label="Symlinks" data-setting="symlinks" :value="symlinksChoice" @change="setSymlinks($event.target.value)">
            <option value="">Configured default ({{ parameterData.workspace?.symlinks ?? 'reject' }})</option>
            <option value="reject">Reject — refuse to start</option>
            <option value="materialize">Materialize — copy their targets into the worktree</option>
            <option value="allow">Allow — keep the links (writes through them reach live files)</option>
          </select>
        </label>
      </div>
      <RunLimits />
    </fieldset>
  </div>
</template>

<style scoped>
.setting--wide { grid-column: 1 / -1; }
.settings-fields { border: 0; min-width: 0; padding: 8px 0 0; }
.settings-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
.stage__limits { padding-left: 24px; border-left: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 12%, transparent); }
/* Inside a column: seats stack, intent and base stack, limits go three across. */
.settings-grid--options { grid-template-columns: minmax(0, 1fr); }
.settings-grid--options .setting--wide { grid-column: auto; }
@media (max-width: 720px) {
  .stage__limits { padding-left: 0; border-left: 0; margin-top: 16px; }
}
.setting { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 0.8125rem; }
.setting input, .setting select { box-sizing: border-box; width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid rgba(var(--v-theme-on-surface), 0.25); border-radius: 6px; color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface)); }
.setting small { color: rgb(var(--v-theme-muted)); font-size: 0.6875rem; }
.check-row { display: flex; align-items: center; gap: 8px; font-size: 0.95rem; }
.check-row input { width: 16px; height: 16px; margin: 0; }
/* A finger needs the box itself at 44px; flex: none keeps a long label from squeezing it. */
@media (pointer: coarse) { .check-row input { flex: none; width: 44px; height: 44px; } }
.setting--inactive { color: rgb(var(--v-theme-muted)); }
@media (max-width: 480px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } }
.section { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); margin: 10px 0 4px; }
.settings-fields > .section:first-child { margin-top: 0; }
</style>
