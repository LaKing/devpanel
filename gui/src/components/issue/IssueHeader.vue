<script setup>
import { inject } from 'vue'
import AddToIssue from '@/components/AddToIssue.vue'
import IssueMaterial from '@/components/IssueMaterial.vue'
import AssessBar from '@/components/AssessBar.vue'
import CopyPath from '@/components/CopyPath.vue'
import IssueFamily from '@/components/IssueFamily.vue'
import IssueOccurrences from '@/components/IssueOccurrences.vue'
import IssueDecision from '@/components/issue/IssueDecision.vue'
import { finderTags, reportTags } from '@/report-tags'
import { formatBytes } from '@/format'

const { issue, loading, openStart, project, issueId, projectLabel, liveRun, canStart, showFolder, toggleFolder, issueVersion, shown, load, archiving, archiveIssue } = inject('issuePage')
</script>

<template>
  <v-card v-show="shown('issue')" elevation="0" border class="card head">
    <div class="head__top issue__head">
      <div class="head__titles">
        <div class="issue__crumb">
          <v-btn :to="`/projects/${project}`" variant="text" size="small" prepend-icon="$arrowLeft" class="issue__back">{{ projectLabel }}</v-btn>
        </div>
        <h1 class="issue__title">{{ issue.name }}</h1>
        <!-- Where it is on disk: its folder, or its bundle once packed. -->
        <CopyPath v-if="issue.location ?? issue.path" class="issue__location" :path="issue.location ?? issue.path"
                  :label="issue.packed ? 'Copy the archive bundle path' : 'Copy the issue folder path'" />
        <div class="issue__meta">
          <v-chip v-if="issue.kind" size="x-small" variant="tonal">{{ issue.kind === 'bug' ? 'Bug' : 'Feature' }}</v-chip>
          <v-chip v-if="issue.archived" size="x-small" variant="tonal">closed</v-chip>
          <v-chip v-for="tag in reportTags(issue.report, issue.openedBy?.host ? `${issue.openedBy.user}@${issue.openedBy.host}` : issue.openedBy?.user)" :key="tag.key"
                  size="x-small" variant="tonal" :color="tag.color" :title="tag.title"><v-icon :icon="tag.icon" size="12" class="mr-1" />{{ tag.text }}</v-chip>
          <v-chip v-for="tag in finderTags(issue.foundBy)" :key="tag.key" size="x-small" variant="tonal" :title="tag.title">{{ tag.text }}</v-chip>
          <span>opened {{ issue.openedOn }}<template v-if="issue.openedBy?.user"> by <strong :title="issue.openedBy.derived ? 'read from the issue\'s own record; it was opened before openers were recorded' : ''">{{ issue.openedBy.host ? `${issue.openedBy.user}@${issue.openedBy.host}` : issue.openedBy.user }}</strong></template></span>
          <span v-if="issue.packed" class="head__packed">
            <v-icon icon="$archive" size="15" /> Archived and packed<template v-if="issue.archive?.bundle"> · {{ formatBytes(issue.archive.bundle.bytes) }} ({{ formatBytes(issue.archive.bundle.unpackedBytes) }} unpacked)</template>
          </span>
          <button v-else type="button" class="head__folder-toggle" :aria-expanded="showFolder" @click="toggleFolder">
            <v-icon icon="$folder" size="15" /> Issue folder · {{ issue.steps.length }} {{ issue.steps.length === 1 ? 'entry' : 'entries' }}
            <span class="head__caret" :class="{ 'head__caret--open': showFolder }">▸</span>
          </button>
        </div>
        <IssueFamily :project="String(project)" :issue-id="issue.id" />
        <IssueOccurrences v-if="issue.occurrences?.count" :occurrences="issue.occurrences" :packed="Boolean(issue.packed)" />
        <!-- An older issue archived under this id: restoring it is refused while this folder stands. -->
        <section v-if="issue.archivedTwin" class="head__twin" aria-label="An archived issue with this id">
          <p class="head__twin-title">
            <v-icon icon="$archive" size="15" /> An older archived issue has this same id: <strong>{{ issue.archivedTwin.name }}</strong>
            <template v-if="issue.archivedTwin.disposition"> · {{ issue.archivedTwin.disposition.value.replace(/-/g, ' ') }}</template>
            <template v-if="issue.archivedTwin.packedAt"> · packed {{ issue.archivedTwin.packedAt }}</template>
          </p>
          <p class="head__twin-note">This page is the newer issue. Neither can replace the other, so this one cannot be archived and the older one cannot be restored while both hold the id.</p>
          <CopyPath class="issue__location" :path="issue.archivedTwin.location" label="Copy the archive bundle path" />
          <details v-for="result in issue.archivedTwin.results" :key="result.runId" class="head__twin-result">
            <summary>Result of run {{ result.runId }}</summary>
            <pre>{{ result.text }}</pre>
          </details>
        </section>
      </div>

      <!-- The issue's own facts, which no run sets. -->
      <div v-show="shown('decision')" class="head__decide">
  <!-- ---------------------------------------------------- your decision -->
  <!-- The issue's own facts, which no run sets: whether it is dealt with,
       and where it sits in the order. -->
  <IssueDecision />

      </div>

      <div class="issue__actions" role="group" aria-label="Issue actions">
        <v-btn v-if="canStart" variant="flat" color="primary" size="small" prepend-icon="$play"
               aria-label="Run a playbook" @click="openStart()">Run a playbook</v-btn>
        <v-btn v-if="!issue.archived" variant="text" size="small"
               aria-label="Close issue" :title="liveRun ? 'Stop and close issue' : 'Close and archive issue'"
               :disabled="archiving" :loading="archiving" @click="archiveIssue">Close</v-btn>
        <v-btn variant="text" size="small" icon="$refresh" :loading="loading"
               aria-label="Reload" title="Reload issue" @click="load()" />
      </div>
    </div>

    <!-- Assess: what should happen to this issue next, asked of the decision
         provider or any roster model; on screen unless hidden from the Sections bar. -->
    <AssessBar v-if="!issue.packed" v-show="shown('assess')" :project="project" :issue-id="issueId" :archived="issue.archived" :version="issueVersion" @changed="load()" />

    <!-- The issue folder: what a person put there and what the agents wrote. -->
    <div v-if="showFolder" class="head__folder folder">
      <IssueMaterial :project="project" :issue-id="issueId" :steps="issue.steps" />
      <AddToIssue
        v-if="!issue.archived"
        class="mt-3"
        :project="project"
        :issue-id="issueId"
        @added="load()"
      />
    </div>
  </v-card>
</template>

<style scoped>
/* ---- header */
.head { padding: 10px 16px 12px; }
.head__top { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 10px 20px; }
.head__titles { flex: 1 1 18rem; min-width: 0; }
.head__decide { flex: 0 1 17rem; min-width: min(100%, 14rem); padding-top: 4px; }
.head .issue__actions { flex: none; }
.head__folder-toggle { display: inline-flex; align-items: center; gap: 5px; border: 0; background: none; color: rgb(var(--v-theme-primary)); font: inherit; font-weight: 600; cursor: pointer; padding: 0; }
.head__caret { display: inline-block; transition: transform 0.12s; }
.head__caret--open { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .head__caret { transition: none; } }
.head__packed { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; opacity: 0.8; }
.head__twin { margin-top: 8px; font-size: 0.8125rem; }
.head__twin-title, .head__twin-note { margin: 0 0 4px; overflow-wrap: anywhere; }
.head__twin-note { opacity: 0.7; }
.head__twin-result pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 0.75rem; }
.head__folder { margin-top: 12px; padding-top: 12px; border-top: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
.issue__back { margin-left: -8px; }
.issue__titles { flex: 1 1 20rem; min-width: 0; }
.issue__title { font-size: 1.1875rem; font-weight: 650; letter-spacing: -0.02em; line-height: 1.25; overflow-wrap: anywhere; }
.issue__meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-top: 4px; font-size: 0.8125rem; }
.issue__meta > span { color: rgb(var(--v-theme-muted)); }
.issue__actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.issue__location { margin: 2px 0 4px; }
</style>
