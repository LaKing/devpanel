<script setup>
import { inject } from 'vue'
import { connection } from '@/socket'

const { issue, loading, loadError, actionError, actionNotice, liveRun, runNotice, retry, archiving, restoreIssue } = inject('issuePage')
</script>

<template>
  <div class="issue__alerts">
    <!-- Before the first successful read there is no page to mark stale: say what failed. -->
    <v-alert v-if="loadError && !issue" type="error" variant="tonal" density="compact">
      {{ loadError }}
      <v-btn variant="text" size="small" :loading="loading" @click="retry()">Reload issue</v-btn>
    </v-alert>
    <v-alert v-if="actionNotice" type="info" variant="tonal" density="compact" closable data-test="action-notice" @click:close="actionNotice = ''">
      {{ actionNotice }}
    </v-alert>
    <v-alert v-if="runNotice" type="info" variant="tonal" density="compact" closable @click:close="runNotice = ''">{{ runNotice }}</v-alert>
    <v-alert v-if="actionError" type="error" variant="tonal" density="compact" closable @click:close="actionError = ''">
      {{ actionError }}
    </v-alert>
    <!-- The run keeps going without this browser; only the view goes stale. -->
    <v-alert v-if="connection.status !== 'online' && liveRun" type="warning" variant="tonal" density="compact">
      Connection lost. The run continues on the server; this page shows the last state it read and refreshes when the connection returns.
    </v-alert>
    <v-alert v-if="issue?.archived" type="info" variant="tonal" density="compact">
      Archived issue. All files have been preserved.
      <v-btn variant="text" size="small" :loading="archiving" @click="restoreIssue">Restore issue</v-btn>
    </v-alert>
  </div>
</template>

<style scoped>
.issue__alerts { display: flex; flex-direction: column; gap: 6px; }
.issue__alerts:empty { display: none; }
</style>
