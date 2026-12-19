<script setup>
import { ref, watch } from 'vue'

import ProjectHeader from '@/components/project/ProjectHeader.vue'
import ProjectNavigation from '@/components/project/ProjectNavigation.vue'
import ProjectVerificationRuns from '@/components/project/ProjectVerificationRuns.vue'
import CheckoutOverlap from '@/components/project/CheckoutOverlap.vue'
import ModuleLocks from '@/components/project/ModuleLocks.vue'
import ProjectIssueList from '@/components/project/ProjectIssueList.vue'
import NewIssueDialog from '@/components/project/NewIssueDialog.vue'
import { useProjectIssues } from '@/composables/project-issues'
import { useIssueDelete } from '@/composables/issue-delete'

const { archived, issues, loading, loadError, project, projectLabel, checkoutOverlap, moduleLocks, verificationRuns, load, reload } = useProjectIssues()
const { deletingId, deleteError, remove } = useIssueDelete(project, load)
const newIssue = ref(null)
const filter = ref('')
watch([project, archived], () => { filter.value = ''; deleteError.value = '' })
</script>

<template>
  <div class="issues">
    <ProjectHeader v-model:filter="filter" :project="project" :project-label="projectLabel" />

    <ProjectNavigation :project="project" :archived="archived" :loading="loading"
                       @reload="reload" @new-issue="newIssue.openDialog()" />

    <ProjectVerificationRuns :key="`cycles-${project}`" :verification-runs="verificationRuns" />

    <CheckoutOverlap :checkout-overlap="checkoutOverlap" :project="project" />

    <ModuleLocks :module-locks="moduleLocks" :project="project" />

    <v-alert v-if="deleteError" type="error" variant="tonal" density="compact" closable
             class="mb-3" @click:close="deleteError = ''">
      {{ deleteError }}
    </v-alert>

    <ProjectIssueList :key="project" :filter="filter" :issues="issues" :loading="loading" :load-error="loadError" :archived="archived" :project="project"
                      :project-label="projectLabel" :deleting-id="deletingId" @remove="remove" />

    <NewIssueDialog :key="`create-${project}`" ref="newIssue" :project="project" :project-label="projectLabel" />
  </div>
</template>

<style scoped>
.issues {
  height: calc(100dvh - var(--v-layout-top, 60px) - var(--v-layout-bottom, 0px));
  padding: 10px 20px 20px;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* Pitfall: Vuetify's alert carries `flex: 1 1`. In this column it grew like the issue list beside it, so a one-line
   notice took half of the page's height. A notice is as tall as its text. */
.issues > .v-alert { flex: none; }
@media (max-width: 700px) {
  .issues { padding: 8px 12px 12px; }
}

</style>
