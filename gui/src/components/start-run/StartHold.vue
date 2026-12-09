<script setup>
import { inject } from 'vue'

const { hold, overrideReason, starting, startable, start } = inject('startRun')
</script>

<template>
  <v-alert v-if="hold" type="warning" variant="tonal" density="compact" class="mt-4" title="Held by the pre-gate">
    <p>{{ hold.message }}</p>
    <ul v-if="hold.proposals?.length" class="mt-2">
      <li v-for="p in hold.proposals" :key="p.id">{{ p.title }}</li>
    </ul>
    <p class="mt-2">Confirm a proposal in the issue's pre-gate panel, or start anyway and say why.</p>
    <div class="hold-override mt-2">
      <v-text-field v-model="overrideReason" density="compact" hide-details variant="outlined" maxlength="500"
        label="Reason for starting Triage anyway" />
      <v-btn color="warning" variant="flat" size="small" :loading="starting" :disabled="!overrideReason.trim() || !startable" @click="start(true)">
        Start anyway
      </v-btn>
    </div>
  </v-alert>
</template>

<style scoped>
.hold-override { display: flex; gap: 8px; align-items: center; }
</style>
