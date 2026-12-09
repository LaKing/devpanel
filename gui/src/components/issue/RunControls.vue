<script setup>
import { inject } from 'vue'
import ContinueRun from '@/components/ContinueRun.vue'

const { issue, run, stopRequested, project, issueId, alertTarget, canRecover, canResolveIntegrity, canStop, isStopping, load, canDeleteRun, deletingRun, deleteRun, abandoning, abandonRun, canFinalize, finalizing, finalizeRun, canReconcile, reconciling, reconcileDelivery, canRefreshChecks, refreshingChecks, refreshChecks, recovering, recoverRun, canPause, canResume, canContinue, pausing, resuming, requestPause, requestStop, canAcceptCheck, openAcceptCheck, canAcknowledgeCleanup, openCleanupDialog, openIntegrity, openResume } = inject('issuePage')
</script>

<template>
  <div v-if="!issue.archived" class="runbar__actions">
    <v-btn v-if="canAcknowledgeCleanup" size="small" variant="tonal" color="warning" @click="openCleanupDialog">Acknowledge cleanup…</v-btn>
    <v-btn v-if="canResume" size="small" variant="flat" color="primary" :loading="resuming" @click="openResume">Resume run</v-btn>
    <ContinueRun v-if="canContinue" :project="project" :issue-id="issueId" :run="run" @continued="load()" />
    <v-btn v-if="canRefreshChecks" size="small" variant="tonal" color="primary" :loading="refreshingChecks" @click="refreshChecks">Refresh checks</v-btn>
    <v-btn v-if="canAcceptCheck" size="small" variant="tonal" color="warning" @click="openAcceptCheck">Accept check result…</v-btn>
    <v-btn v-if="canReconcile" size="small" variant="flat" color="primary" :loading="reconciling" @click="reconcileDelivery">Reconcile with source</v-btn>
    <v-btn v-if="canFinalize" size="small" variant="flat" color="primary" :loading="finalizing" @click="finalizeRun">Finalize run</v-btn>
    <v-btn v-if="canRecover" size="small" variant="flat" color="primary" :loading="recovering" data-alert-action="recover" :class="{ 'alert-focus': alertTarget?.target === 'recover' }" @click="recoverRun">Recover run</v-btn>
    <v-btn v-if="canResolveIntegrity" size="small" variant="flat" color="primary" data-alert-action="resolve-integrity" :class="{ 'alert-focus': alertTarget?.target === 'resolve-integrity' }" @click="openIntegrity">Inspect changes</v-btn>
    <v-btn v-if="canPause" size="small" variant="tonal" :loading="pausing" @click="requestPause">Pause run</v-btn>
    <!-- Stopping is a state, not an instant. It ends when the runtime
         confirms termination, so the button stays spent until then. -->
    <v-btn v-if="isStopping" size="small" variant="tonal" color="warning" disabled prepend-icon="$stop">Stopping…</v-btn>
    <v-btn v-else-if="canStop" size="small" variant="tonal" color="warning"
           prepend-icon="$stop" :loading="stopRequested" data-alert-action="stop" :class="{ 'alert-focus': alertTarget?.target === 'stop' }" @click="requestStop">Stop run</v-btn>
    <v-btn v-if="(run.supportedActions ?? []).includes('abandon')" size="small" variant="text" color="warning" :loading="abandoning" data-alert-action="abandon" :class="{ 'alert-focus': alertTarget?.target === 'abandon' }" @click="abandonRun">Abandon run</v-btn>
    <v-btn v-if="canDeleteRun" icon="$delete" size="small" variant="text" color="error" title="Delete this run (workspace, record and its steps)" aria-label="Delete this run" :loading="deletingRun" @click="deleteRun" />
  </div>
</template>

<style scoped>
.runbar__actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.runbar__actions:empty { display: none; }
.alert-focus { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 4px; border-radius: 6px; }
</style>
