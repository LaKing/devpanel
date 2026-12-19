<script setup>
// The Full verification runs that verified (or verify) this project, each linked to its run.
defineProps({ verificationRuns: { type: Array, required: true } })
const tone = v => v.verdict === 'green' ? 'text-success' : v.verdict === 'red' ? 'text-error' : ''
</script>

<template>
  <details v-if="verificationRuns.length" class="cycles" data-test="verification-runs">
    <summary>
      Full verification runs ({{ verificationRuns.length }}) · {{ verificationRuns[0].cycleId }}
      <strong :class="tone(verificationRuns[0])">{{ verificationRuns[0].verdict ?? verificationRuns[0].state }}</strong>
    </summary>
    <div class="cycles__links">
      <router-link v-for="v in verificationRuns" :key="v.cycleId"
                 :to="`/projects/${encodeURIComponent(v.run.project)}/${encodeURIComponent(v.run.issueId)}?run=${encodeURIComponent(v.run.runId)}`">
        {{ v.cycleId }} <strong :class="tone(v)">{{ v.verdict ?? v.state }}</strong>
      </router-link>
    </div>
  </details>
</template>

<style scoped>
.cycles { flex: none; font-size: .8125rem; margin-bottom: 8px; overflow-wrap: anywhere; }
.cycles summary { padding: 4px; color: rgb(var(--v-theme-muted)); }
.cycles strong { margin-inline-start: 4px; }
.cycles__links { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 8px; }
.cycles__links a { display: inline-flex; align-items: center; padding: 4px 10px; background: rgb(var(--v-theme-surface)); border: thin solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; text-decoration: none; }
.cycles__links a:hover { border-color: currentColor; }
</style>
