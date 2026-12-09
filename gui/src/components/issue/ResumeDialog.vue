<script setup>
import { inject } from 'vue'

const { run, actionError, resuming, resumeDialog, resumeBudgets, acceptShortWallClock, resumeClock, resumeRun, resumeGone } = inject('issuePage')
</script>

<template>
  <v-dialog v-model="resumeDialog" max-width="520">
    <v-card title="Resume this run">
      <v-card-text>
        <p class="mb-4">Continue with the saved workspace, sessions and completed steps. Time spent paused, or waiting for checks with no seat working, is excluded; previous usage remains recorded.</p>
        <p v-if="run?.blockedReason === 'rounds-exhausted'" class="mb-4">Resume grants one more review round.</p>
        <p v-if="run?.blockedReason === 'protocol-repair-exhausted'" class="mb-4">Resume grants one more response repair attempt.</p>
        <v-text-field type="number" v-for="(_, key) in resumeBudgets" :key="key" v-model.number="resumeBudgets[key]"
          :label="key === 'wallClockMinutes' ? 'Total active time limit (minutes)' : key === 'maxSteps' ? 'Total step limit' : 'Total token limit'"
          :min="run?.budgets?.limits?.[key] ?? 1" density="compact" variant="outlined" />
        <p v-if="resumeClock" class="mb-2">{{ resumeClock.text }}</p>
        <v-alert v-if="resumeClock?.exhausted" type="warning" variant="tonal" class="mb-2">No time is left under this limit: raise it to resume.</v-alert>
        <v-checkbox v-if="resumeClock?.short" v-model="acceptShortWallClock" density="compact" hide-details label="Less than a mean round is left: resume anyway. A turn may be cut at the deadline." />
        <v-alert v-if="resumeGone" type="warning" variant="tonal" class="mb-2">{{ resumeGone }}</v-alert>
        <v-alert v-if="actionError" type="error" variant="tonal">{{ actionError }}</v-alert>
      </v-card-text>
      <v-card-actions><v-spacer /><v-btn :disabled="resuming" @click="resumeDialog = false">Cancel</v-btn><v-btn color="primary" :loading="resuming" :disabled="Boolean(resumeGone)" @click="resumeRun">Resume saved run</v-btn></v-card-actions>
    </v-card>
  </v-dialog>
</template>
