<script setup>
import { provide } from 'vue'
import StartRunDialog from '@/components/StartRunDialog.vue'
import SupervisorQuestion from '@/components/SupervisorQuestion.vue'
import IssueStats from '@/components/IssueStats.vue'
import FreshnessIndicator from '@/components/FreshnessIndicator.vue'
import IssueHeader from '@/components/issue/IssueHeader.vue'
import IssueAlerts from '@/components/issue/IssueAlerts.vue'
import CloseIssueDialog from '@/components/issue/CloseIssueDialog.vue'
import IntegrityDialog from '@/components/issue/IntegrityDialog.vue'
import AcceptCheckDialog from '@/components/issue/AcceptCheckDialog.vue'
import ResumeDialog from '@/components/issue/ResumeDialog.vue'
import CleanupDialog from '@/components/issue/CleanupDialog.vue'
import ArchivedNotes from '@/components/issue/ArchivedNotes.vue'
import PackedRuns from '@/components/issue/PackedRuns.vue'
import RunCard from '@/components/issue/RunCard.vue'
import { useIssuePage } from '@/composables/issue-page'
import { useIssueRunView } from '@/composables/issue-run-view'
import { useIssueRefresh } from '@/composables/issue-refresh'
import { useIssueClose } from '@/composables/issue-close'
import { useIssueDecision } from '@/composables/issue-decision'
import { useRunActions } from '@/composables/run-actions'
import { useRunDialogs } from '@/composables/run-dialogs'
import { useRunIntegration } from '@/composables/run-integration'

const page = useIssuePage()
Object.assign(page, useIssueRunView(page))
Object.assign(page, useIssueRefresh(page))
Object.assign(page, useIssueClose(page))
Object.assign(page, useIssueDecision(page))
Object.assign(page, useRunActions(page))
Object.assign(page, useRunDialogs(page))
Object.assign(page, useRunIntegration(page))
provide('issuePage', page)
const { issue, runs, showStart, startPlaybook, project, issueId, projectLabel, issueVersion, supervisorQuestions, shown, toggleSection, pageSections, view, load, retry, onStarted } = page
</script>

<template>
  <div class="issue">
    <StartRunDialog
      v-if="issue"
      v-model="showStart"
      :project="project"
      :issue-id="issueId"
      :prior-runs="runs.filter((r) => ['completed', 'blocked', 'failed', 'cancelled'].includes(r.status)).length"
      :initial-playbook="startPlaybook"
      @started="onStarted"
    />

    <!-- What is on the page: each card and section can be hidden, and stays so. -->
    <div v-if="issue" class="issue__sections" role="group" aria-label="Sections">
      <span class="issue__sections-label">Sections</span>
      <button v-for="s in pageSections" :key="s.id" type="button" class="section-toggle" :aria-pressed="shown(s.id)"
              :disabled="(s.parents ?? []).some((p) => !shown(p))" :title="`${shown(s.id) ? 'Hide' : 'Show'} ${s.label.toLowerCase()}`"
              @click="toggleSection(s.id)">{{ s.label }}</button>
      <FreshnessIndicator :view="view" class="issue__fresh" @retry="retry" />
    </div>

    <!-- ============================================== card 1: the issue -->
    <IssueHeader v-if="issue" />
    <div v-else class="issue__crumb">
      <v-btn :to="`/projects/${project}`" variant="text" size="small" prepend-icon="$arrowLeft">{{ projectLabel }}</v-btn>
    </div>

    <div v-if="supervisorQuestions.length" v-show="shown('questions')" class="issue__questions">
      <SupervisorQuestion v-for="q in supervisorQuestions" :key="q.id" :question="q" @answered="load()" />
    </div>

    <IssueAlerts />


    <template v-if="issue">
      <!-- ----------------------------------------------------------- dialogs -->
      <CloseIssueDialog />

      <IntegrityDialog />

      <AcceptCheckDialog />

      <ResumeDialog />

      <CleanupDialog />


      <!-- ================================================ card 2: the run -->
      <!-- An archived issue: where its time went, per seat, model and standing. -->
      <v-card v-if="issue.archived" v-show="shown('stats')" elevation="0" border class="card">
        <IssueStats :project="project" :issue-id="issueId" :version="issueVersion" />
      </v-card>
      <!-- A packed archive: what each run came to, read from its summary. -->
      <ArchivedNotes />

      <PackedRuns v-if="issue.packed" />

      <RunCard v-else />
    </template>
  </div>
</template>

<style scoped>
.issue { padding: 12px 20px 20px; display: flex; flex-direction: column; gap: 12px; }
.card { flex: none; }
/* Clip rounded corners without creating a scroll container around sticky tabs. */
.runcard { overflow: clip; }
.issue :deep(.markdown-raw), .issue :deep(.markdown-content) { max-height: none; overflow: visible; }
.issue__sections { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 2px 10px; font-size: 0.75rem; }
.issue__sections-label { color: rgb(var(--v-theme-muted)); }
.section-toggle { border: 0; background: none; padding: 2px 0; color: rgb(var(--v-theme-primary)); font: inherit; font-weight: 600; cursor: pointer; }
.section-toggle[aria-pressed="false"] { color: inherit; opacity: 0.55; text-decoration: line-through; }
.section-toggle:disabled { cursor: default; opacity: 0.35; }
.issue__questions { display: flex; flex-direction: column; gap: 6px; }
.issue__fresh { margin-left: auto; }
@media (max-width: 700px) {
  .issue { padding: 8px 12px 12px; gap: 8px; }
  .issue__sections { gap: 2px 6px; }
}
.section-toggle { border-radius: 6px; padding: 3px 5px; }
.section-toggle[aria-pressed="true"] { background: rgba(var(--v-theme-primary), .07); }
.section-toggle:enabled:hover { background: rgba(var(--v-theme-primary), .15); }
</style>
