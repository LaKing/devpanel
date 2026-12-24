<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api } from '@/api'
import { formatBytes, formatHms } from '@/format'
import { followReads } from '@/socket'

const state = ref(null)
const error = ref('')
const project = ref('')
const data = computed(() => project.value ? state.value?.projects.find(p => p.project === project.value) : state.value?.total)
const blockers = computed(() => (project.value ? data.value?.recurring : state.value?.recurring) ?? [])
const percent = (n, total) => {
  if (!total) return '—'
  const p = Math.round(100 * n / total)
  return p === 0 && n > 0 ? '<1%' : p === 100 && n < total ? '>99%' : p + '%'
}
const tested = computed(() => data.value ? data.value.tested + data.value.reused : 0)
const number = n => n.toLocaleString()
let pending, timer, stop
function load () {
  pending ??= api.deliveryHealth().then(report => {
    state.value = report
    if (!report.projects.some(p => p.project === project.value)) project.value = ''
    error.value = ''
  }).catch(err => { error.value = err.message }).finally(() => { pending = null })
  return pending
}
onMounted(() => {
  stop = followReads(load)
  timer = setInterval(() => { if (!document.hidden) load() }, 120_000)
})
onUnmounted(() => { clearInterval(timer); stop?.() })
defineExpose({ load })
</script>

<template>
  <section class="health" aria-labelledby="delivery-title">
    <header>
      <h2 id="delivery-title">Code delivery <small>Last 7 days</small></h2>
      <select v-if="state?.projects.length" v-model="project" aria-label="Delivery project">
        <option value="">All projects</option>
        <option v-for="p in state.projects" :key="p.project" :value="p.project">{{ p.project }}</option>
      </select>
    </header>
    <p v-if="error" role="status">Could not refresh delivery figures. {{ error }}</p>
    <p v-else-if="!state">Reading run records…</p>
    <p v-if="state?.incompleteFiles" class="warning">Partial figures. {{ state.incompleteFiles }} record files or indexes missing or incomplete.</p>
    <p v-if="data && !data.runs">No finished coding runs started in this window.</p>
    <template v-if="data?.runs">
      <dl>
        <div>
          <dt>Delivered</dt>
          <dd>{{ percent(data.delivered, data.runs) }}</dd>
          <dd class="caption"><progress :value="data.delivered" :max="data.runs" aria-label="Share delivered" />
            {{ data.delivered }} of {{ data.runs }} runs · {{ data.manual }} manual</dd>
        </div>
        <div>
          <dt>Checks without delivery</dt>
          <dd>{{ formatHms(data.undeliveredChecksMs) }}</dd>
          <dd class="caption"><progress v-if="data.checksMs" class="wait" :value="data.undeliveredChecksMs" :max="data.checksMs" aria-label="Share of checks without delivery" />
            Of {{ formatHms(data.checksMs) }} total · {{ formatHms(data.undeliveredAloneMs) }} outside agent work and pauses</dd>
        </div>
        <div>
          <dt>Tests reused</dt>
          <dd>{{ percent(data.reused, tested) }}</dd>
          <dd v-if="data.measuredDrives" class="caption"><progress v-if="tested" :value="data.reused" :max="tested" aria-label="Share of tests reused" />
            {{ number(data.reused) }} of {{ number(tested) }} tests · {{ data.measuredDrives }} measured drives in {{ data.measuredRuns }} runs</dd>
          <dd v-else class="caption">No recorded reuse figures</dd>
        </div>
      </dl>
      <div v-if="blockers.length" class="blockers">
        <h3>Tests blocking multiple runs</h3>
        <div v-for="b in blockers" :key="JSON.stringify([b.project, b.module, b.test])" class="row">
          <RouterLink :to="{ name: 'issue', params: { project: b.project, id: b.last.issue }, query: { run: b.last.runId } }"
                      :title="b.module || b.test">{{ b.test }}</RouterLink>
          <small v-if="!project">{{ b.project }}</small>
          <span>{{ b.runs }} runs · {{ b.issues }} {{ b.issues === 1 ? 'issue' : 'issues' }}</span>
        </div>
      </div>
      <p v-if="data.sampledDrives" class="peaks">
        Peaks across {{ data.sampledDrives }} sampled drives
        <template v-if="data.peakPSI != null"> · Host memory PSI {{ data.peakPSI }}% (some, 10s)</template>
        <template v-if="data.peakSwapKiB != null"> · Host swap {{ formatBytes(data.peakSwapKiB * 1024) }}</template>
        <template v-if="data.peakInPagesPerSec != null"> · Swap-in {{ number(data.peakInPagesPerSec) }} pages/s</template>
        <template v-if="data.instancePeak != null"> · Instance memory {{ formatBytes(data.instancePeak) }}</template>
        <template v-if="data.instanceSwapPeak != null"> · Instance swap {{ formatBytes(data.instanceSwapPeak) }}</template>
        <template v-if="data.panelMaxGcMs != null"> · Panel GC {{ data.panelMaxGcMs }} ms</template>
        <template v-if="data.gcProfileMaxMs != null"> · GC in one test profile {{ data.gcProfileMaxMs }} ms</template>
      </p>
      <details>
        <summary>How these figures are counted</summary>
        <p>Finished coding runs started from {{ new Date(state.from).toLocaleString() }} through {{ new Date(state.at).toLocaleString() }}. Delivery includes a patch, source update, commit or recorded manual landing.</p>
        <p>Check time includes recorded waits. Overlapping checks count once per run. A run without delivery can still have produced useful evidence.</p>
        <p>Reuse covers drives with recorded test counts. Skips are excluded. Results from older revisions can be missing. A repeated failure links to its latest run.</p>
        <p v-if="data.sampledDrives">Host measurements include other workloads. Memory and swap peaks for each instance cover its lifetime. GC in a test profile is sampled CPU time.</p>
        <p v-if="data.reused">Recorded test duration avoided {{ formatHms(data.savedMs) }}{{ data.unknownSavings ? ' (partial)' : '' }}. Parallel tests can overlap.</p>
      </details>
    </template>
  </section>
</template>

<style scoped>
.health { padding: 16px 18px; font-size: .8125rem; }
header, .row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; }
header { justify-content: space-between; align-items: center; }
h2 { font-size: 1rem; }
small, p, dt, summary { color: rgb(var(--v-theme-muted)); font-size: .8125rem; }
h2 small { margin-left: 6px; font-weight: 400; white-space: nowrap; }
h3 { font-size: .875rem; margin-bottom: 5px; }
select { background: rgb(var(--v-theme-surface)); color: inherit; max-width: 100%; padding: 5px 10px; border-radius: 6px; appearance: auto; border: 1px solid rgba(var(--v-border-color), .26); }
dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; margin: 14px 0; }
dd { margin: 0; font-size: 1.4rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.caption { font-size: .8125rem; font-weight: 400; color: rgb(var(--v-theme-muted)); }
progress { display: block; width: 100%; height: 5px; margin: 6px 0 8px; border: 0; border-radius: 3px; overflow: hidden; background: rgba(var(--v-theme-on-surface), .1); color: rgb(var(--v-theme-primary)); }
progress.wait { color: rgb(var(--v-theme-warning)); }
progress::-webkit-progress-bar { background: transparent; }
progress::-webkit-progress-value { background: currentColor; }
progress::-moz-progress-bar { background: currentColor; }
.row { padding: 4px 0; }
.row a { overflow-wrap: anywhere; color: rgb(var(--v-theme-primary)); }
.row span { margin-left: auto; white-space: nowrap; }
.peaks, details, details p, header + p { margin-top: 10px; }
.warning { color: rgb(var(--v-theme-warning)); }
summary { cursor: pointer; }
@media (max-width: 660px) {
  dl { grid-template-columns: 1fr; gap: 12px; }
  dl div { display: grid; grid-template-columns: 1fr auto; align-items: baseline; column-gap: 6px; }
  dd { font-size: 1.1rem; }
  .caption { grid-column: 1 / -1; }
  .row a { width: 100%; }
  .row + .row { margin-top: 4px; }
}
</style>
