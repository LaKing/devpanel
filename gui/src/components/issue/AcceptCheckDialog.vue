<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { inject } from 'vue'

const { run, actionError, acceptCheckDialog, acceptCheckReason, acceptingCheck, acceptCheckResult, acceptCheckGone } = inject('issuePage')
</script>

<template>
  <PanelDialog aria-label="Accept check result and deliver" v-model="acceptCheckDialog" max-width="560" scrollable>
    <v-card title="Accept check result and deliver">
      <v-card-text>
        <p class="mb-2">Every reviewer approved this version. These failures would no longer stop its delivery; the run will read as not verified, and normal delivery still applies.</p>
        <ul class="mb-2"><li v-for="f in run?.acceptCheck?.failures ?? []" :key="f.key"><code>{{ f.key }}</code><template v-if="f.message"> — {{ f.message }}</template></li></ul>
        <p v-if="run?.acceptCheck?.notRun?.length" class="mb-2">Required commands that did not run because of them: <code>{{ run.acceptCheck.notRun.join(', ') }}</code></p>
        <p class="mb-4">If the coordinator has not confirmed this version, it is asked first, and nothing is accepted or delivered unless it confirms. The run page then says which happened.</p>
        <v-textarea v-model="acceptCheckReason" label="Why these failures are unrelated to this change" rows="3" density="compact" variant="outlined" />
        <v-alert v-if="acceptCheckGone" type="warning" variant="tonal" class="mb-2">{{ acceptCheckGone }}</v-alert>
        <v-alert v-if="actionError" type="error" variant="tonal">{{ actionError }}</v-alert>
      </v-card-text>
      <v-card-actions><v-spacer /><v-btn :disabled="acceptingCheck" @click="acceptCheckDialog = false">Cancel</v-btn><v-btn color="primary" :loading="acceptingCheck" :disabled="!acceptCheckReason.trim() || Boolean(acceptCheckGone)" @click="acceptCheckResult">Accept and deliver</v-btn></v-card-actions>
    </v-card>
  </PanelDialog>
</template>
