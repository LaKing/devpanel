<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { inject } from 'vue'

const { integrityDialog, integrityState, integrityReason, integrityBusy, integrityError, resolveIntegrity, INTEGRITY_ACTIONS, integrityGone } = inject('issuePage')
</script>

<template>
  <PanelDialog aria-label="Changes the integrity check held back" v-model="integrityDialog" max-width="720" scrollable>
    <v-card>
      <v-card-title>Changes the integrity check held back</v-card-title>
      <v-card-text>
        <div v-if="integrityBusy && !integrityState" class="muted">Comparing the workspace with the state the turn received…</div>
        <v-alert v-if="integrityGone" type="warning" variant="tonal" density="compact" class="mb-3">{{ integrityGone }}</v-alert>
        <v-alert v-if="integrityError" type="error" variant="tonal" density="compact" class="mb-3">{{ integrityError }}</v-alert>
        <template v-if="integrityState">
          <p><strong>{{ integrityState.role }}</strong> — {{ integrityState.reason }}<template v-if="integrityState.cause"> ({{ integrityState.cause.class }}: {{ integrityState.cause.message }})</template></p>
          <p class="muted">Workspace: <code>{{ integrityState.workspace }}</code></p>
          <p v-if="integrityState.restored" class="muted">The workspace matches the state the turn received.</p>
          <template v-if="integrityState.changes">
            <p class="muted">{{ integrityState.changes.pathCount }} changed path(s)<template v-if="integrityState.changes.head">, Git history changed</template><template v-if="integrityState.changes.index">, index changed</template>:</p>
            <pre class="integrity__paths">{{ integrityState.changes.paths.join('\n') }}<template v-if="integrityState.changes.pathCount > integrityState.changes.paths.length">\n…</template></pre>
          </template>
          <v-text-field v-model="integrityReason" label="Reason (recorded with the decision)" density="compact" class="mt-3" />
        </template>
      </v-card-text>
      <v-card-actions class="integrity__actions">
        <v-btn :disabled="integrityBusy" @click="integrityDialog = false">Cancel</v-btn>
        <v-spacer />
        <template v-if="integrityState">
          <v-btn v-for="d in integrityState.dispositions" :key="d" :color="INTEGRITY_ACTIONS[d].color" :loading="integrityBusy" :disabled="!integrityReason.trim() || Boolean(integrityGone)" @click="resolveIntegrity(d)">{{ INTEGRITY_ACTIONS[d].label }}</v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </PanelDialog>
</template>

<style scoped>
.muted { font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); }
/* Up to three long dispositions beside Cancel: on a phone they wrap rather than run off the card. */
.integrity__actions { flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.integrity__paths { max-height: 240px; overflow: auto; font-size: 0.75rem; padding: 8px; background: rgb(var(--v-theme-surface-variant)); border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
