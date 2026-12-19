<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { inject } from 'vue'

const { run, actionError, resuming, resumeDialog, resumeBudgets, resumeStrategy, strategyMissing, acceptShortWallClock, resumeClock, resumeRun, resumeGone } = inject('issuePage')
</script>

<template>
  <PanelDialog aria-label="Resume this run" v-model="resumeDialog" max-width="520">
    <v-card title="Resume this run">
      <v-card-text>
        <p class="mb-4">Continue with the saved workspace, sessions and completed steps. Time spent paused, or waiting for checks with no seat working, is excluded; previous usage remains recorded.</p>
        <p v-if="run?.blockedReason === 'rounds-exhausted'" class="mb-4">Resume grants one more review round.</p>
        <template v-if="run?.resumeRequirement">
          <v-alert type="warning" variant="tonal" class="mb-3">
            <p v-if="run.resumeRequirement.reopened.length">Reopened findings · {{ run.resumeRequirement.reopened.join(', ') }}</p>
            <p v-else>Review progress stalled. Scores by round · {{ run.resumeRequirement.weights.join(' → ') }}. Lower is better.</p>
            <p class="mt-1">Both answers will be saved and shared with the next review round.</p>
          </v-alert>
          <v-textarea v-model="resumeStrategy.change" label="What will change this round?" rows="2" auto-grow
                      maxlength="2000" counter required variant="outlined" />
          <v-textarea v-model="resumeStrategy.test" label="Which test will show progress?" rows="2" auto-grow
                      maxlength="2000" counter required variant="outlined" />
          <p v-if="resumeStrategy.change.trim() && resumeStrategy.change.trim() === resumeStrategy.test.trim()" class="error-text mb-3">Describe the change and its test separately.</p>
        </template>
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
      <v-card-actions><v-spacer /><v-btn :disabled="resuming" @click="resumeDialog = false">Cancel</v-btn><v-btn color="primary" :loading="resuming" :disabled="Boolean(resumeGone) || strategyMissing" @click="resumeRun">Resume saved run</v-btn></v-card-actions>
    </v-card>
  </PanelDialog>
</template>
