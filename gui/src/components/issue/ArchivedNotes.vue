<script setup>
import { inject } from 'vue'
import MarkdownText from '@/components/MarkdownText.vue'

const { issue } = inject('issuePage')
</script>

<template>
  <v-card v-if="issue.archivedNotes?.length" elevation="0" border class="card" data-testid="archived-notes">
    <h2 class="packed__title">Notes since this issue was archived</h2>
    <p class="muted">Restoring the issue makes each a step.</p>
    <MarkdownText v-for="note in issue.archivedNotes" :key="note.invocationId" :text="note.text" compact />
  </v-card>
</template>

<style scoped>
.packed__title { font-size: 1rem; font-weight: 650; }
.muted { font-size: 0.8125rem; opacity: 0.6; }
</style>
