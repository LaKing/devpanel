<script setup>
import { ref } from 'vue'

import ProjectHeader from '@/components/project/ProjectHeader.vue'
import ProjectNavigation from '@/components/project/ProjectNavigation.vue'
import ProjectVerificationRuns from '@/components/project/ProjectVerificationRuns.vue'
import CheckoutOverlap from '@/components/project/CheckoutOverlap.vue'
import ModuleLocks from '@/components/project/ModuleLocks.vue'
import ProjectIssueList from '@/components/project/ProjectIssueList.vue'
import NewIssueDialog from '@/components/project/NewIssueDialog.vue'
import { useProjectIssues } from '@/composables/project-issues'
import { useIssueDelete } from '@/composables/issue-delete'

const { archived, issues, loading, loadError, project, projectLabel, checkoutOverlap, moduleLocks, verificationRuns, load } = useProjectIssues()
const { deletingId, deleteError, remove } = useIssueDelete(project, load)
const newIssue = ref(null)
</script>

<template>
  <div class="issues">
    <ProjectHeader :project="project" :project-label="projectLabel" />

    <ProjectNavigation :project="project" :archived="archived" :loading="loading"
                       @reload="load" @new-issue="newIssue.openDialog()" />

    <ProjectVerificationRuns :verification-runs="verificationRuns" />

    <CheckoutOverlap :checkout-overlap="checkoutOverlap" :project="project" />

    <ModuleLocks :module-locks="moduleLocks" :project="project" />

    <v-alert v-if="deleteError" type="error" variant="tonal" density="compact" closable
             class="mb-3" @click:close="deleteError = ''">
      {{ deleteError }}
    </v-alert>

    <ProjectIssueList :issues="issues" :loading="loading" :load-error="loadError" :archived="archived" :project="project"
                      :project-label="projectLabel" :deleting-id="deletingId" @remove="remove" />

    <NewIssueDialog ref="newIssue" :project="project" :project-label="projectLabel" />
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

</style>
