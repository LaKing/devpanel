<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { inject } from 'vue'

const { run, cleanupDialog, cleanupReason, cleanupBusy, cleanupError, acknowledgeCleanup, cleanupGone } = inject('issuePage')
</script>

<template>
  <PanelDialog aria-label="Acknowledge cleanup" v-model="cleanupDialog" max-width="560">
    <v-card title="Acknowledge cleanup">
      <v-card-text>
        <p class="mb-2">{{ run?.explanation?.detail }}</p>
        <p v-if="run?.explanation?.cause" class="muted mb-2"><code>{{ run.explanation.cause }}</code></p>
        <p class="mb-4">You are recording that no process a turn started is still running. Your name and reason are kept on the run and on the project.</p>
        <v-textarea v-model="cleanupReason" label="What you checked (required)" rows="3" auto-grow counter="2000" density="compact" variant="outlined" />
        <v-alert v-if="cleanupGone" type="warning" variant="tonal" class="mb-2">{{ cleanupGone }}</v-alert>
        <v-alert v-if="cleanupError" type="error" variant="tonal">{{ cleanupError }}</v-alert>
      </v-card-text>
      <v-card-actions><v-spacer /><v-btn :disabled="cleanupBusy" @click="cleanupDialog = false">Cancel</v-btn><v-btn color="primary" :loading="cleanupBusy" :disabled="!cleanupReason.trim() || Boolean(cleanupGone)" @click="acknowledgeCleanup">Acknowledge</v-btn></v-card-actions>
    </v-card>
  </PanelDialog>
</template>

<style scoped>
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
</style>
