<script setup>
// The Full verification runs that verified (or verify) this project, each linked to its run.
defineProps({ verificationRuns: { type: Array, required: true } })
</script>

<template>
  <div v-if="verificationRuns.length" class="mb-3 text-body-2" data-test="verification-runs">
    <span class="text-medium-emphasis">Full verification runs:</span>
    <router-link v-for="v in verificationRuns" :key="v.cycleId" class="ml-2"
                 :to="`/projects/${encodeURIComponent(v.run.project)}/${encodeURIComponent(v.run.issueId)}?run=${encodeURIComponent(v.run.runId)}`">
      {{ v.cycleId }} · {{ v.verdict ?? v.state }}
    </router-link>
  </div>
</template>
