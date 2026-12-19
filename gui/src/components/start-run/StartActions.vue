<script setup>
import { inject } from 'vue'

const { step, open, starting, startable, start } = inject('startRun')
</script>

<template>
  <v-card-actions class="actions">
    <span v-if="step === 'settings'" class="warn">
      <v-icon icon="$alertCircle" size="14" />
      Starting invokes real agents and spends money. The preview above invoked nothing.
    </span>
    <span v-else class="warn">Pick a playbook to see what it would do. Nothing starts yet.</span>
    <v-spacer />
    <v-btn variant="text" size="small" :disabled="starting" @click="open = false">Cancel</v-btn>
    <v-btn v-if="step === 'settings'" color="primary" variant="flat" size="small" :loading="starting" :disabled="!startable" @click="start()">
      Start run
    </v-btn>
  </v-card-actions>
</template>

<style scoped>
.actions { padding: 12px 16px; gap: 8px; }
.warn { display: flex; align-items: center; gap: 6px; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); max-width: 26rem; }
</style>
