<script setup>
import { inject } from 'vue'

const { issue, openStart, playbookTitle, project, canStart, nextStepForIssue, showDisposition, showPriority, priorityValue, priorityReason, priorityError, savingPriority, savePriority, priorityColour, DISPOSITION_OPTIONS, dispositionValue, dispositionEvidence, dispositionRelated, dispositionNeedsRelated, dispositionColour, dispositionError, savingDisposition, saveDisposition } = inject('issuePage')
</script>

<template>
  <section class="decision">

    <div class="decide">
      <span class="decide__label">Outcome</span>
      <div class="decide__value">
        <template v-if="issue.disposition">
          <v-chip size="x-small" variant="tonal" :color="dispositionColour(issue.disposition.value)">{{ issue.disposition.value.replace(/-/g, ' ') }}</v-chip>
          <span class="muted"> by {{ issue.disposition.by }}</span>
          <span v-if="issue.disposition.related?.length" class="muted"> →
            <template v-for="(r, i) in issue.disposition.related" :key="`${r.project}/${r.id}`">{{ i ? ', ' : '' }}<router-link :to="`/projects/${r.project}/${r.id}`">{{ r.project === project ? r.id : `${r.project}/${r.id}` }}</router-link></template>
          </span>
          <details v-if="issue.disposition.evidence" class="decide__why">
            <summary>Evidence</summary>{{ issue.disposition.evidence }}
          </details>
        </template>
        <span v-else class="muted">Not decided yet</span>
      </div>
      <v-btn v-if="!issue.archived && !showDisposition" size="x-small" :variant="nextStepForIssue ? 'flat' : 'text'" :color="nextStepForIssue ? 'primary' : undefined" @click="showDisposition = true">{{ issue.disposition ? 'Change' : 'Record' }}</v-btn>
    </div>
    <form v-if="showDisposition && !issue.archived" class="form" @submit.prevent="saveDisposition">
      <select v-model="dispositionValue" aria-label="Disposition">
        <option v-for="d in DISPOSITION_OPTIONS" :key="d.value" :value="d.value">{{ d.value.replace(/-/g, ' ') }} — {{ d.hint }}</option>
      </select>
      <input v-if="dispositionNeedsRelated" v-model="dispositionRelated" aria-label="Related issues" :placeholder="dispositionValue === 'duplicate' ? 'Original issue id' : 'Issue ids, comma separated'" />
      <input v-model="dispositionEvidence" aria-label="Disposition evidence" placeholder="What was checked, and where" />
      <div class="form__buttons">
        <v-btn size="small" variant="text" @click="showDisposition = false">Cancel</v-btn>
        <v-btn type="submit" size="small" variant="flat" color="primary" :loading="savingDisposition" :disabled="!dispositionEvidence.trim() || (dispositionNeedsRelated && !dispositionRelated.trim())">Save</v-btn>
      </div>
    </form>
    <p v-if="dispositionError" class="error-text">{{ dispositionError }}</p>

    <div class="decide">
      <span class="decide__label">Priority</span>
      <div class="decide__value">
        <template v-if="issue.priority">
          <v-chip size="x-small" variant="tonal" :color="priorityColour(issue.priority.value)">{{ issue.priority.value }}</v-chip>
          <span class="muted"> by {{ issue.priority.by }}</span>
          <details v-if="issue.priority.reason" class="decide__why">
            <summary>Reason</summary>{{ issue.priority.reason }}
          </details>
        </template>
        <span v-else class="muted">Not set</span>
      </div>
      <v-btn v-if="!issue.archived && !showPriority" size="x-small" variant="text" @click="showPriority = true">{{ issue.priority ? 'Change' : 'Set' }}</v-btn>
    </div>
    <form v-if="showPriority && !issue.archived" class="form" @submit.prevent="savePriority">
      <select v-model="priorityValue" aria-label="Priority">
        <option value="urgent">urgent</option>
        <option value="high">high</option>
        <option value="normal">normal</option>
        <option value="low">low</option>
      </select>
      <input v-model="priorityReason" aria-label="Priority reason" placeholder="Why this order" />
      <div class="form__buttons">
        <v-btn size="small" variant="text" @click="showPriority = false">Cancel</v-btn>
        <v-btn type="submit" size="small" variant="flat" color="primary" :loading="savingPriority" :disabled="!priorityReason.trim()">Save</v-btn>
      </div>
    </form>
    <p v-if="priorityError" class="error-text">{{ priorityError }}</p>
    <!-- The latest triage's two-seat sizing (issue.json sizing): the size, each
         seat's sentence, the affected modules and the playbook it recommends. -->
    <div class="decide decide--sizing" data-testid="issue-sizing">
      <span class="decide__label">Size</span>
      <div class="decide__value">
        <template v-if="issue.sizing">
          <v-chip size="x-small" variant="tonal" :color="issue.sizing.size === 'minor' ? 'success' : 'warning'">{{ issue.sizing.size === 'minor' ? 'Minor issue' : 'Major issue' }}</v-chip>
          <span v-if="issue.sizing.recommendedPlaybook && !canStart" class="muted"> recommends {{ playbookTitle(issue.sizing.recommendedPlaybook) }}</span>
        </template>
        <span v-else class="muted">Not sized yet: a Triage sizes it</span>
      </div>
      <details v-if="issue.sizing?.seats?.length || issue.sizing?.affectedModules?.length" class="decide__why sizing__detail">
        <summary>Sizing details</summary>
        <p v-for="seat in issue.sizing.seats ?? []" :key="seat.role" class="sizing__seat">
          <strong>{{ seat.size }}</strong> — {{ seat.reason }} <span class="muted">({{ seat.role }}{{ seat.model ? `, ${seat.model}` : '' }})</span>
        </p>
        <div v-if="issue.sizing.affectedModules?.length" class="sizing__modules">
          <code v-for="m in issue.sizing.affectedModules" :key="m">{{ m }}</code>
        </div>
      </details>
      <v-btn v-if="issue.sizing?.recommendedPlaybook && canStart" size="x-small" variant="text"
             :aria-label="`Start ${playbookTitle(issue.sizing.recommendedPlaybook)}`"
             @click="openStart(issue.sizing.recommendedPlaybook)">Start {{ playbookTitle(issue.sizing.recommendedPlaybook) }}</v-btn>
    </div>
    <details v-if="(issue.priorityHistory?.length ?? 0) > 1" class="more">
      <summary>Priority history ({{ issue.priorityHistory.length }})</summary>
      <p v-for="(entry, i) in issue.priorityHistory" :key="i" class="muted">
        <strong>{{ entry.value }}</strong> — {{ entry.reason }} ({{ entry.by }}, {{ entry.at }})
      </p>
    </details>
  </section>
</template>

<style scoped>
.decision .decide:first-child { padding-top: 0; }
.decide { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr) auto; align-items: baseline; gap: 8px; font-size: 0.8125rem; padding: 4px 0; }
/* The recommended action can be wider than the whole value column. */
.decide--sizing { grid-template-columns: 4.5rem minmax(0, 1fr); row-gap: 3px; }
.decide--sizing > .v-btn { grid-column: 2; justify-self: start; max-width: 100%; }
.decide__label { color: rgb(var(--v-theme-muted)); }
.decide__value { min-width: 0; overflow-wrap: anywhere; }
.sizing__detail { grid-column: 1 / -1; }
.sizing__detail summary { padding-inline-start: 5rem; }
.sizing__seat { margin: 6px 0; }
.sizing__modules { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.sizing__modules code { font-size: 0.75rem; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.decide__why { margin-top: 3px; line-height: 1.45; color: rgb(var(--v-theme-muted)); overflow-wrap: anywhere; }
.decide__why summary { cursor: pointer; color: rgb(var(--v-theme-primary)); }
.form { display: flex; flex-direction: column; gap: 8px; margin: 6px 0 10px; }
.form select, .form input {
  font: inherit; font-size: 0.8125rem; padding: 7px 9px; border-radius: 6px; background: transparent; color: inherit;
  border: 1px solid color-mix(in srgb, rgb(var(--v-theme-on-surface)) 25%, transparent);
}
.form select option { background: rgb(var(--v-theme-surface)); }
.form__buttons { display: flex; justify-content: flex-end; gap: 6px; }
.tech > summary, .more > summary { cursor: pointer; font-size: 0.8125rem; font-weight: 550; opacity: 0.75; }
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
.error-text { color: rgb(var(--v-theme-error)); font-size: 0.8125rem; margin-top: 6px; }
</style>
