<script setup>
import { inject } from 'vue'

const { issue, run, shown } = inject('issuePage')
</script>

<template>
  <div v-if="!run" v-show="shown('status')" class="status status--neutral">
    <div class="status__headline">No runs yet</div>
    <p class="status__detail">
      <template v-if="issue.archived">Restore the issue to start a playbook.</template>
      <template v-else>Run a playbook to have agents work on this issue. The issue's description and files are in the issue folder above.</template>
    </p>
  </div>
</template>

<style scoped>
.status { margin: 0 16px 12px; padding: 10px 14px; border-left: 4px solid rgba(var(--v-theme-on-surface), 0.2); border-radius: 4px; background: rgba(var(--v-theme-on-surface), 0.025); }
.status--neutral { margin-top: 14px; }
.status__headline { font-size: 1.0625rem; font-weight: 650; line-height: 1.35; }
.status__detail { margin-top: 8px; font-size: 0.875rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
