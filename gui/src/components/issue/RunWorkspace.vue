<script setup>
import { inject } from 'vue'
import TurnDetail from '@/components/TurnDetail.vue'
import RunTerminal from '@/components/RunTerminal.vue'
import CoordinatorChat from '@/components/CoordinatorChat.vue'
import RunSteps from '@/components/issue/RunSteps.vue'
import RunOutcome from '@/components/issue/RunOutcome.vue'
import RunTechDetails from '@/components/issue/RunTechDetails.vue'

const { run, selectedTurn, project, issueId, shown, workspaceColumns, ended, liveTurn, selectedTurnData } = inject('issuePage')
</script>

<template>
  <div v-show="workspaceColumns" :class="['workspace', { 'workspace--one': workspaceColumns === 1 }]">
    <RunSteps />
    <div v-show="shown('detail')" class="workspace__detail">
      <CoordinatorChat v-if="selectedTurn === 'chat'" :project="project" :issue-id="issueId" :run="run"
                       class="chat-detail" @open-turn="selectedTurn = $event" />
      <div v-else-if="selectedTurn === 'summary'" class="summary">
  <!-- --------------------------------------------------------- outcome -->
  <!-- Only once a run has ended: a finished run is not a resolved issue.
       What was delivered, and what it left open. -->
  <RunOutcome />

        <p v-if="!ended" class="muted">The run is still going; its outcome is written here when it ends.</p>
  <!-- ----------------------------------------------- technical details -->
  <!-- Everything the record holds, unchanged, for whoever needs to dig. -->
  <RunTechDetails />
      </div>
      <div v-else-if="liveTurn" class="live-detail">
        <RunTerminal
          :key="liveTurn.invocationId"
          :project="project" :issue-id="issueId" :run-id="run.runId"
          :invocation-id="liveTurn.invocationId" :role="liveTurn.role" :step-id="liveTurn.stepId" :live="true"
          :model="run.participants?.[liveTurn.role]?.model ?? null"
        />
      </div>
      <TurnDetail
        v-else
        fill
        :turn="selectedTurnData"
        :project="project"
        :issue-id="issueId"
        :run-id="run.runId"
        :current-revision="run.currentRevision"
      />
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 1100px) {
  .workspace { flex: 1; min-height: 0; }
  .workspace__timeline, .workspace__detail { min-height: 0; overflow-y: auto; }
}
@media (max-width: 1099px) {
  .workspace__timeline { max-height: 50vh; overflow-y: auto; }
}
/* ---- steps and the selected step */
.workspace { display: grid; grid-template-columns: minmax(280px, 360px) minmax(0, 1fr); border-top: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
.workspace__timeline { padding: 8px 8px 12px; border-right: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
.workspace__detail { min-width: 0; }
/* One of the two columns hidden: the other takes the width. */
.workspace--one { grid-template-columns: minmax(0, 1fr); }
.workspace--one .workspace__timeline { border-right: 0; }
@media (max-width: 800px) {
  .workspace { grid-template-columns: minmax(0, 1fr); }
  .workspace__timeline { border-right: 0; border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
}
.summary { padding: 14px 18px 18px; display: flex; flex-direction: column; gap: 14px; }
.live-detail { height: 100%; min-height: 360px; padding: 12px; }
.chat-detail { height: 100%; min-height: 420px; padding: 12px; }
.muted { font-size: 0.8125rem; opacity: 0.6; }
</style>
