<script setup>
import { inject } from 'vue'

import { api } from '@/api'

const { props, previewData, downloadError } = inject('startRun')
/* Retained work (server/runtime/retained-work.mjs): words for what the preview records. */
const RETAINED_LABELS = { seed: 'automatic seed', 'retained-candidate': 'retained candidate', none: 'no reusable artifact' }
const retainedLabel = (l) => RETAINED_LABELS[l] ?? l
const ACCESS_LABELS = { accumulate: 'included through Accumulate', 'accumulate-if-enabled': 'available if you turn on Accumulate', download: 'available to download as context' }
const accessLabel = (a) => ACCESS_LABELS[a] ?? a
const shortRevision = (r) => r ? String(r).replace('sha256:', '').slice(0, 12) : 'none'
const runLink = (runId) => ({ path: `/projects/${props.project}/${props.issueId}`, query: { run: runId } })
function findingOrigin (p) {
  if (!p) return 'origin unknown'
  if (p.source === 'plan-review') return `against the plan (step ${p.raisedInStep ?? '?'})`
  if (p.source === 'closure-confirmation') return p.confirmationStep ? `closure confirmation (step ${p.confirmationStep}) of revision ${shortRevision(p.revision)}, returned in step ${p.raisedInStep ?? '?'}` : `returned in step ${p.raisedInStep ?? '?'} after a closure confirmation whose step and revision are not recorded`
  return p.revision ? `review of revision ${shortRevision(p.revision)}${p.step ? ` (step ${p.step})` : ''}` : 'review, revision not recorded'
}
async function downloadRetained (runId, link) {
  downloadError.value = ''
  try {
    const blob = await api.downloadRetainedPatch(props.project, props.issueId, runId, { artifact: link.artifact, revision: link.revision })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = `${runId}-${shortRevision(link.revision)}.patch`; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (e) { downloadError.value = `The patch could not be downloaded (${e.message}). Preview again to see the current state.` }
}
</script>

<template>
<template v-if="previewData.retainedWork">
  <h3 class="section">Retained work</h3>
  <p v-if="previewData.retainedWork.state === 'unavailable'" class="dim" data-test="retained-unavailable">Retained work could not be read: {{ previewData.retainedWork.detail }}</p>
  <div v-else data-test="retained-work">
    <div class="row">
      <v-chip v-for="l in previewData.retainedWork.labels" :key="l" size="x-small" variant="tonal" :color="l === 'none' ? undefined : 'primary'">{{ retainedLabel(l) }}</v-chip>
    </div>
    <div v-if="previewData.retainedWork.seed" class="mt-1">
      <p>
        Automatic seed: run <router-link :to="runLink(previewData.retainedWork.seed.runId)">{{ previewData.retainedWork.seed.runId }}</router-link>,
        revision {{ shortRevision(previewData.retainedWork.seed.revision) }}
        <template v-if="!previewData.retainedWork.seed.applies">, not applied by this start ({{ previewData.retainedWork.seed.notApplied }})</template>
        <template v-else>; patch {{ previewData.retainedWork.seed.state }}, {{ previewData.retainedWork.seed.outcome }}</template>
      </p>
      <p class="dim"><a v-if="previewData.retainedWork.seed.link.artifact" href="#" data-test="retained-download" @click.prevent="downloadRetained(previewData.retainedWork.seed.runId, previewData.retainedWork.seed.link)">Download the patch of revision {{ shortRevision(previewData.retainedWork.seed.link.revision) }}</a><template v-else>No patch link: {{ previewData.retainedWork.seed.link.reason }}</template></p>
    </div>
    <div v-for="c in previewData.retainedWork.candidates" :key="c.runId + c.name" class="mt-1">
      <p>
        {{ c.approved ? 'Approved patch' : 'Unapproved candidate' }} of run <router-link :to="runLink(c.runId)">{{ c.runId }}</router-link>,
        revision {{ shortRevision(c.revision) }}: {{ c.access.map(accessLabel).join('; ') }}
        <template v-if="!c.accumulate.included">(Accumulate would omit it: {{ c.accumulate.reason }})</template>
      </p>
      <p class="dim"><a v-if="c.link.artifact" href="#" data-test="retained-download" @click.prevent="downloadRetained(c.runId, c.link)">Download the patch of revision {{ shortRevision(c.link.revision) }}</a><template v-else>No patch link: {{ c.link.reason }}</template></p>
    </div>
    <p v-if="previewData.retainedWork.findings" class="dim" data-test="findings-state">Findings {{ previewData.retainedWork.findings.state }}: {{ previewData.retainedWork.findings.detail }}</p>
    <div v-for="ev in previewData.retainedWork.evidence" :key="ev.runId" class="mt-1">
      <p>Findings recorded on run {{ ev.runId }} ({{ ev.status }}), whose last revision is {{ shortRevision(ev.revision) }}:</p>
      <p v-if="ev.findings.state === 'unknown'" class="dim">Findings unknown: {{ ev.findings.detail }}</p>
      <p v-else-if="!ev.findings.items.length" class="dim">No open findings recorded.</p>
      <p v-for="f in ev.findings.items" :key="f.id" class="dim">
        {{ f.id }} · {{ f.blocking === true ? 'blocking' : f.blocking === false ? 'not blocking' : 'blocking unknown' }}{{ f.severity ? ` · ${f.severity}` : '' }} · {{ findingOrigin(f.provenance) }}: {{ f.description }}
      </p>
      <template v-if="ev.findings.reconciliation">
        <p class="dim">Reconciliation {{ ev.findings.reconciliation.n }} refused merged revision {{ shortRevision(ev.findings.reconciliation.mergedRevision) }} (from approved {{ shortRevision(ev.findings.reconciliation.approvedRevision) }}):</p>
        <p v-for="f in ev.findings.reconciliation.items" :key="'r' + f.id" class="dim">{{ f.id }} · {{ f.blocking === true ? 'blocking' : f.blocking === false ? 'not blocking' : 'blocking unknown' }}: {{ f.description }}</p>
      </template>
      <p v-if="ev.priorCheck" class="dim">Last check of revision {{ shortRevision(ev.priorCheck.revision) }}: {{ ev.priorCheck.result ?? 'none recorded' }}<template v-if="ev.priorCheck.gating && ev.priorCheck.gating !== ev.priorCheck.result"> (gating {{ ev.priorCheck.gating }})</template>; it says nothing about the new candidate.</p>
    </div>
    <p v-for="(d, i) in previewData.retainedWork.diagnostics" :key="'d' + i" class="dim">{{ d.runId ? `${d.runId}${d.name ? ` ${d.name}` : ''}: ` : '' }}{{ d.reason }}</p>
    <p class="dim">{{ previewData.retainedWork.note }}</p>
    <p v-if="downloadError" class="dim">{{ downloadError }}</p>
  </div>
</template>
</template>

<style scoped>
.section { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); margin: 10px 0 4px; }
.row { display: flex; align-items: baseline; gap: 6px 8px; flex-wrap: wrap; font-size: 0.8125rem; padding: 2px 0; }
.dim { color: rgb(var(--v-theme-muted)); font-size: 0.75rem; }
</style>
