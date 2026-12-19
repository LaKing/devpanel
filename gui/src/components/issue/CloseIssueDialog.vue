<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { inject } from 'vue'

const { issue, actionError, actionNotice, liveRun, interruptedRuns, archiving, closeDialog, closeReason, archiveIssue, closeTitle, closeGone } = inject('issuePage')
</script>

<template>
  <PanelDialog :aria-label="closeTitle" v-model="closeDialog" max-width="520">
    <v-card class="pa-4">
      <h2 class="issue__dialog-title">{{ closeTitle }}</h2>
      <p v-if="liveRun" class="muted">Stop the active run and close this issue after execution finishes. Existing work and logs will be kept.</p>
      <p v-else-if="interruptedRuns.length" class="muted">Close this issue and abandon its interrupted or paused runs? Existing work and logs will be kept. Their outcomes remain unverified.</p>
      <p v-if="!issue.disposition" class="muted">No outcome is recorded for this issue. You can record one under "Your decision", or close it now. A reason is optional and is kept on the issue.</p>
      <v-text-field v-model="closeReason" label="Reason for closing without a disposition (optional)" aria-label="Reason for closing without a disposition" autofocus />
      <v-alert v-if="closeGone" type="warning" variant="tonal" class="mb-3">{{ closeGone }}</v-alert>
      <v-alert v-if="actionError" type="error" variant="tonal" class="mb-3">{{ actionError }}</v-alert>
      <v-alert v-if="actionNotice" type="info" variant="tonal" class="mb-3">{{ actionNotice }}</v-alert>
      <div class="issue__dialog-actions">
        <v-btn variant="text" size="small" @click="closeDialog = false">Cancel</v-btn>
        <v-btn color="warning" variant="tonal" size="small" :disabled="archiving || Boolean(closeGone)" :loading="archiving" @click="archiveIssue">Close issue</v-btn>
      </div>
    </v-card>
  </PanelDialog>
</template>

<style scoped>
.issue__dialog-title { font-size: 1rem; font-weight: 650; margin-bottom: 6px; }
.issue__dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
</style>
