<script setup>
import { inject } from 'vue'
import PatchCheck from '@/components/PatchCheck.vue'

const { issue, run, project, issueId, shown, ended, deliveryLine, verificationText, orderedRisks, openRisks, followUpFor, reportFindings, short, creatingFollowUps, createFollowUps, canIntegrate, applyingArtifact, applyArtifact, downloadPatch, integrationTargetInfo, loadingTarget, integrating, integrationError, loadIntegrationTarget, reconcileIntegration, integrate } = inject('issuePage')
</script>

<template>
  <section v-if="ended" v-show="shown('outcome')" class="block">
    <h2 class="block__title">Outcome</h2>

    <div class="line">
      <v-icon :icon="deliveryLine.ok ? '$checkCircle' : '$alertCircle'" size="16" :color="deliveryLine.ok ? 'success' : undefined" />
      <span>{{ deliveryLine.text }}{{ deliveryLine.where ? ' ' : '' }}<code v-if="deliveryLine.where">{{ deliveryLine.where }}</code></span>
    </div>
    <div class="line">
      <v-icon :icon="run.closure?.verificationLevel === 'verified' ? '$checkCircle' : '$circleOutline'" size="16" :color="run.closure?.verificationLevel === 'verified' ? 'success' : undefined" />
      <span>{{ verificationText }}</span>
    </div>

    <PatchCheck v-if="run.delivery?.artifactRef && !issue.packed" :project="project" :issue-id="issueId" :run="run" />
    <div v-if="run.delivery?.artifactRef" class="block__actions">
      <v-btn size="small" variant="tonal" @click="downloadPatch">Download patch</v-btn>
      <v-btn v-if="run.status === 'completed' && ['worktree-diff', 'commit'].includes(run.delivery.action) && !run.artifactApplication?.verified && !run.integration?.mergeCommit" size="small" variant="tonal" :loading="applyingArtifact" @click="applyArtifact">Apply patch to project</v-btn>
    </div>
    <p v-if="run.artifactApplication?.error" class="error-text">{{ run.artifactApplication.error }}</p>

    <!-- Commit delivery: merging into the integration branch is an operator's call. -->
    <p v-if="run.integration?.error" class="error-text">Merge refused: {{ run.integration.error }}</p>
    <div v-if="run.integration?.warning" class="warning-text">
      <strong>Merged; a checkout needs attention.</strong> {{ run.integration.warning }}
      <ul><li v-for="w in run.integration.worktrees?.stale ?? []" :key="w.worktree"><code>{{ w.worktree }}</code>: {{ w.error }}<template v-if="w.remedy"> — {{ w.remedy }}</template></li></ul>
    </div>
    <div v-if="run.integration && ['publishing', 'published'].includes(run.integration.phase)" class="warning-text">
      <strong>Merge unfinished</strong> (interrupted at "{{ run.integration.phase }}").
      <v-btn size="x-small" variant="tonal" @click="reconcileIntegration">Finish it now</v-btn>
    </div>
    <div v-if="canIntegrate" class="block__actions">
      <template v-if="integrationTargetInfo">
        <span v-if="!integrationTargetInfo.declared" class="muted">No source repository is declared for this project (projects/{{ project }}.yaml), so merging is refused.</span>
        <span v-else-if="integrationTargetInfo.sameRepository === false" class="muted">The change was committed in a different repository than the project's; merging is refused.</span>
        <template v-else>
          <span class="muted">into <code>{{ integrationTargetInfo.branch }}</code> at <code>{{ short(integrationTargetInfo.head) }}</code></span>
          <v-btn size="small" variant="tonal" color="primary" :loading="integrating" @click="integrate">Merge the change</v-btn>
        </template>
      </template>
      <v-btn v-else size="small" variant="tonal" :loading="loadingTarget" @click="loadIntegrationTarget">Prepare merge</v-btn>
    </div>
    <p v-if="integrationError" class="error-text">{{ integrationError }}</p>

    <!-- A report's findings, each filed as its own issue. -->
    <template v-if="reportFindings.length">
      <h3 class="block__sub">Findings</h3>
      <ol class="findings">
        <li v-for="finding in reportFindings" :key="finding.key">
          {{ finding.title ?? finding.key }}
          <router-link v-if="finding.issueId && finding.issueId !== issueId" :to="`/projects/${project}/${finding.issueId}`" class="muted">open issue</router-link>
        </li>
      </ol>
    </template>

    <template v-if="run.release">
      <h3 class="block__sub">Release to {{ run.release.environment }}: {{ run.release.status }}</h3>
      <details v-for="command in run.release.commands" :key="command.startedAt + command.id" class="more">
        <summary>{{ command.id }}: {{ command.status }}</summary>
        <p v-if="command.error" class="error-text">{{ command.error }}</p>
        <pre class="mono-block">{{ command.stdout }}{{ command.stderr }}</pre>
      </details>
    </template>
    <!-- The production half of "Staging first, Deployment on success", after staging passed. -->
    <template v-if="run.productionRelease">
      <h3 class="block__sub">Then production release to {{ run.productionRelease.environment }}: {{ run.productionRelease.status }}</h3>
      <details v-for="command in run.productionRelease.commands" :key="'production' + command.startedAt + command.id" class="more">
        <summary>{{ command.id }}: {{ command.status }}</summary>
        <p v-if="command.error" class="error-text">{{ command.error }}</p>
        <pre class="mono-block">{{ command.stdout }}{{ command.stderr }}</pre>
      </details>
    </template>

    <!-- What the coordinator said remains. Never summarised away. -->
    <template v-if="orderedRisks.length">
      <h3 class="block__sub">Left open</h3>
      <div v-for="risk in orderedRisks" :key="risk.index" class="line line--top">
        <v-icon :icon="risk.accepted === false ? '$alertCircle' : '$checkCircle'" size="16" :color="risk.accepted === false ? 'warning' : undefined" />
        <span>
          {{ risk.description }}
          <span class="muted">{{ risk.accepted === false ? '· needs follow-up' : '· accepted' }}</span>
          <RouterLink v-if="followUpFor(risk)" :to="`/projects/${project}/${followUpFor(risk)}`"> · follow-up issue</RouterLink>
        </span>
      </div>
      <v-btn v-if="openRisks.length && !issue.archived && openRisks.some((r) => !followUpFor(r))" size="small" variant="tonal" class="mt-2" :loading="creatingFollowUps" @click="createFollowUps">
        Open follow-up issues ({{ openRisks.filter((r) => !followUpFor(r)).length }})
      </v-btn>
    </template>
  </section>
</template>

<style scoped>
/* ---- blocks in the side column */
.block { padding: 2px 2px 0; }
.block__title { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; opacity: 0.55; margin-bottom: 8px; }
.block__sub { font-size: 0.8125rem; font-weight: 600; margin: 12px 0 4px; }
.block__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.line { display: flex; align-items: center; gap: 8px; font-size: 0.8125rem; line-height: 1.5; padding: 2px 0; overflow-wrap: anywhere; }
.line--top { align-items: flex-start; }
.line--top .v-icon { margin-top: 2px; }
.findings { margin: 4px 0 0 1.2rem; font-size: 0.8125rem; line-height: 1.5; }
.findings a { margin-left: 6px; }
.tech > summary, .more > summary { cursor: pointer; font-size: 0.8125rem; font-weight: 550; opacity: 0.75; }
.mono-block {
  margin: 4px 0; padding: 8px 10px; border-radius: 6px; max-height: 14rem; overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere;
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 5%, transparent);
}
.muted { font-size: 0.8125rem; opacity: 0.6; }
.error-text { color: rgb(var(--v-theme-error)); font-size: 0.8125rem; margin-top: 6px; }
.warning-text { color: rgb(var(--v-theme-warning)); font-size: 0.8125rem; margin-top: 8px; }
.warning-text ul { margin: 4px 0 0 18px; }
</style>
