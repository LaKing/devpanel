<script setup>
import { computed, inject } from 'vue'

import EnginePhases from './EnginePhases.vue'
import RetainedWork from './RetainedWork.vue'
import StartPrerequisites from './StartPrerequisites.vue'

const { previewing, previewMatches, engineOnly, previewData } = inject('startRun')
const scope = computed(() => previewData.value?.modulesCoverage?.scope ?? null)
const SCHEDULE_LABELS = { 'when-recorded': 'checked when recorded', 'beside-reviews': 'checked beside the reviews', 'before-reviews': 'checked before the reviews go on', 'after-approval': 'checked after approval', 'smoke-beside-reviews-full-after-approval': 'smoke tier beside the reviews on each revision, the full drive after approval', 'smoke-before-reviews-full-after-approval': 'smoke tier before the reviews on each revision, the full drive after approval' }
const scheduleLabel = (d) => SCHEDULE_LABELS[d] ?? d
</script>

<template>
  <aside class="stage__preview">
  <div v-if="previewing" class="muted">Resolving…</div>

  <template v-else-if="previewMatches">
    <template v-if="engineOnly">
    <EnginePhases />
    </template>
    <template v-else>
    <h3 class="section">Participants</h3>
    <div v-for="p in previewData.participants" :key="p.role" class="row">
      <span class="row__role">{{ p.role }}</span>
      <span>{{ p.model }}</span>
      <span class="dim">{{ p.wireModel }}</span>
      <span class="dim">via {{ p.connection.label }}</span>
      <span class="dim">{{ p.effort || 'no effort' }}</span>
      <v-chip size="x-small" variant="tonal" :color="p.verification === 'verified' ? 'success' : 'warning'">
        {{ p.verification }}
      </v-chip>
    </div>

    <h3 class="section">Limits</h3>
    <div class="row">
      <span v-for="(v, k) in previewData.limits.budgets" :key="k" class="dim">{{ k }}={{ v }}</span>
      <span v-for="r in previewData.limits.rounds" :key="r.phase" class="dim">{{ r.phase }}≤{{ r.maxRounds }}</span>
    </div>

    <h3 class="section">Completion policy</h3>
    <div class="row">
      <span class="dim">checks {{ previewData.checks.requirement }}</span>
      <span class="dim">target {{ previewData.checks.target ? previewData.checks.target.kind : 'none' }}</span>
      <span v-if="previewData.modulesTiming && previewData.checksOutlook?.state === 'configured'" class="dim" data-test="modules-timing">modules timing: {{ previewData.modulesTiming }} (configured)</span>
      <span class="dim">delivery {{ previewData.delivery.action }}</span>
      <span class="dim">autoClose {{ previewData.autoClose.minimumVerification }}</span>
    </div>
    <!-- When checks run, as the engine decides it; no timing for checks that will not run (server/runtime/retained-work.mjs checksOutlook). -->
    <div v-if="previewData.checksOutlook" class="mt-1" data-test="checks-outlook">
      <p class="dim">checks {{ previewData.checksOutlook.state }}: {{ previewData.checksOutlook.detail }}</p>
      <template v-if="previewData.checksOutlook.state === 'configured'">
        <p v-for="cmd in previewData.checksOutlook.commands ?? []" :key="'cmd-' + cmd.tier" class="dim" data-test="check-commands">{{ cmd.tier }} commands: {{ cmd.ids.join(', ') || 'none declared' }}</p>
        <p v-for="ph in previewData.checksOutlook.schedule" :key="ph.phase" class="dim">
          {{ ph.phase }}: by default {{ scheduleLabel(ph.default) }}<template v-for="ex in ph.exceptions" :key="ex.id">. {{ ex.sentence }}</template>
        </p>
      </template>
    </div>

    <!-- The modules under check as the drive itself names them (server/runtime/modules-tier.mjs moduleScope); sent back with the start. -->
    <div v-if="scope" class="mt-1" data-test="modules-scope">
      <h3 class="section">Modules under check</h3>
      <p v-for="m in scope.modules" :key="m.module" class="dim"><code>{{ m.module }}</code> {{ m.reasons.join('; ') }}</p>
      <p v-for="d in scope.core" :key="'core-' + d" class="dim"><code>{{ d }}</code> core directory</p>
      <p v-if="!scope.modules.length && !scope.core.length" class="dim">none named yet: each revision names its own</p>
      <p v-if="scope.extra" class="dim" data-test="modules-scope-extra">and the other {{ scope.extra.count }} modules of the tree, because {{ scope.extra.reason }}; they block only what the revision is shown to have broken</p>
      <p v-if="scope.dependents?.state === 'not-read'" class="dim">direct dependents: not read yet ({{ scope.dependents.reason }})</p>
      <p v-if="scope.subscribersElsewhere.state !== 'read'" class="dim">hook subscribers: not read yet<template v-if="scope.subscribersElsewhere.reason"> ({{ scope.subscribersElsewhere.reason }})</template></p>
      <p class="dim">stored results: {{ scope.options.storedResults === 'results' ? 'supported' : scope.options.storedResults }}<template v-if="scope.options.reason"> ({{ scope.options.reason }})</template></p>
    </div>

    <RetainedWork />
    <p class="dim mt-1">requires {{ previewData.completion.requires.join(', ') }}</p>
    </template>

    <StartPrerequisites />
  </template>
  </aside>
</template>

<style scoped>
.stage__preview { padding-left: 24px; border-left: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 12%, transparent); }
.stage__preview .section:first-child { margin-top: 0; }
@media (max-width: 1100px) {
  .stage__preview { grid-column: 1 / -1; padding-left: 0; border-left: 0; margin-top: 16px; }
}
.section { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); margin: 10px 0 4px; }
.row { display: flex; align-items: baseline; gap: 6px 8px; flex-wrap: wrap; font-size: 0.8125rem; padding: 2px 0; }
.row__role { min-width: 5.5rem; font-weight: 550; }
.dim { color: rgb(var(--v-theme-muted)); font-size: 0.75rem; }
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
</style>
