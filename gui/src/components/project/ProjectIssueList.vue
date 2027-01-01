<script setup>
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import ProjectIssueName from '@/components/project/ProjectIssueName.vue'
import { opener, openerTitle } from '@/composables/issue-tags'
import { treeRows } from '@/issue-tree'
import { finderTags } from '@/report-tags'
import { connection } from '@/socket'

const props = defineProps({
  filter: { type: String, default: '' },
  issues: { type: Array, required: true },
  loading: Boolean,
  loadError: { type: String, default: '' },
  archived: Boolean,
  project: { type: String, required: true },
  projectLabel: { type: String, required: true },
  deletingId: { type: String, default: null }
})
const emit = defineEmits(['remove'])
const router = useRouter()
const project = computed(() => props.project)
const issues = computed(() => props.issues)
const archived = computed(() => props.archived)

// The install's configured directories (home as ~); the issues directory is its own setting.
const issuesPath = computed(() => `${connection.host?.directories?.issues ?? 'issues'}/${project.value}`)

const BASE_HEADERS = [
  { title: 'Opened', key: 'openedOn', width: 130 },
  { title: 'Name', key: 'name' },
  { title: 'Opened by', key: 'openedBy', width: 200, sort: (a, b) => opener(a).localeCompare(opener(b)) },
  { title: 'Steps', key: 'stepCount', width: 90, align: 'end' }
]

// Delete belongs to the archived list alone — an active issue has no way to
// reach it, which is what "gated behind archive" means in the interface too.
const HEADERS = computed(() => archived.value
  ? [...BASE_HEADERS, { title: '', key: 'actions', width: 60, align: 'end', sortable: false }]
  : BASE_HEADERS)

/* Unsorted, the list is the provenance tree (issue-tree.js); a column sort shows it flat, sorted, and
   clearing the sort brings the tree back. Collapsed parents are this view's state, not the issue's. */
const sortBy = ref([])
const collapsed = ref(new Set())
// Each row is the issue itself plus `row` (its place in the tree), so column sorts read the issue's fields.
// Filtering uses a flat list, including matches under collapsed parents.
const query = computed(() => props.filter?.trim().toLowerCase())
const matches = computed(() => query.value
  ? issues.value.filter(item => [item.name, item.id, item.openedOn, opener(item.openedBy), ...finderTags(item.foundBy).map(tag => tag.text)]
    .some(field => field?.toLowerCase().includes(query.value)))
  : issues.value)
const rows = computed(() => sortBy.value.length || query.value
  ? matches.value.map((item) => ({ ...item, row: { depth: 0, childCount: 0, ghost: false, key: `${project.value}/${item.id}` } }))
  : treeRows(issues.value, project.value, collapsed.value).map(({ item, ...row }) => ({ ...item, row })))
function toggle (row) {
  const next = new Set(collapsed.value)
  if (next.has(row.key)) next.delete(row.key)
  else next.add(row.key)
  collapsed.value = next
}

const countLabel = computed(() => {
  const n = issues.value.length
  if (query.value) return `${matches.value.length} of ${n} issues`
  return n === 1 ? '1 issue' : `${n} issues`
})

function rowProps ({ item }) {
  return {
    onClick: () => router.push({ name: 'issue', params: { project: item.project ?? project.value, id: item.id } }),
    style: 'cursor: pointer',
    class: item.row.ghost ? 'issues__row--ghost' : undefined
  }
}
</script>

<template>
  <v-card elevation="0" border class="issues__card">
    <v-alert v-if="loadError" type="error" variant="tonal" density="compact" class="ma-3">
      {{ loadError }}
    </v-alert>
    <!-- Below Vuetify's sm (600px) a row stacks its cells, so a phone reads
         the list without scrolling it sideways. -->
    <v-data-table
      v-if="!loadError && (issues.length || loading)"
      :headers="HEADERS"
      v-model:sort-by="sortBy"
      :items="rows"
      :loading="loading"
      :item-value="(item) => item.row.key"
      density="comfortable"
      hover
      fixed-header
      no-data-text="No matching issues."
      hide-default-footer
      :items-per-page="-1"
      mobile-breakpoint="sm"
      class="issues__table"
      :row-props="rowProps"
    >
      <template #item.openedOn="{ item }">
        <span class="issues__date">{{ item.openedOn }}</span>
      </template>

      <template #item.name="{ item }">
        <ProjectIssueName :project="project" :item="item" :collapsed="collapsed" @toggle="toggle" />
      </template>

      <template #item.openedBy="{ item }">
        <span class="issues__opener" :title="openerTitle(item.openedBy)">{{ opener(item.openedBy) || '—' }}</span>
      </template>

      <template #item.stepCount="{ item }">
        <span class="issues__steps">{{ item.stepCount }}</span>
      </template>

      <template #item.actions="{ item }">
        <v-btn
          v-if="!item.row.ghost"
          icon="$delete"
          variant="text"
          size="x-small"
          :aria-label="`Delete ${item.name}`"
          title="Delete permanently — this cannot be undone"
          :loading="deletingId === item.id"
          :disabled="Boolean(deletingId)"
          @click.stop="emit('remove', item)"
        />
      </template>
    </v-data-table>

    <div v-else-if="!loadError" class="empty">
      <div class="empty__mark">
        <v-icon icon="$issues" size="26" />
      </div>
      <h2 class="empty__title">No {{ archived ? 'archived ' : '' }}issues in {{ projectLabel }}</h2>
      <p v-if="archived" class="empty__body">Archived issues keep all their files and can be restored.</p>
      <p v-else class="empty__body">
        Opening one creates a dated folder under this project, which you then
        work through in numbered steps.
      </p>
    </div>

    <v-divider />

    <footer v-if="!loadError" class="issues__foot">
      <span role="status">{{ countLabel }}</span>
      <code class="issues__path">{{ issuesPath }}</code>
    </footer>
  </v-card>
</template>

<style scoped>
.issues__table :deep(td) { white-space: normal; }
.issues__table :deep(.issues__row--ghost) { opacity: 0.55; font-style: italic; }

.issues__card {
  flex: 1;
  min-height: 16rem;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.issues__table {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.issues__table :deep(.v-table__wrapper) {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.issues__date {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.issues__opener {
  display: inline-block;
  max-width: min(200px, 100%);
  overflow-wrap: anywhere;
  vertical-align: bottom;
  opacity: 0.75;
}

.issues__steps {
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}

.issues__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 8px 16px;
  font-size: 0.75rem;
  color: rgb(var(--v-theme-muted));
  flex: none;
}

.issues__foot > span { flex: none; }
.issues__path {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  overflow-wrap: anywhere;
}

.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px 32px;
  text-align: center;
}

.empty__mark {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  margin-bottom: 18px;
  border-radius: 14px;
  background: rgb(var(--v-theme-surface-variant));
  color: rgb(var(--v-theme-on-surface-variant));
}

.empty__title {
  font-size: 1rem;
  font-weight: 600;
  margin-bottom: 8px;
}

.empty__body {
  font-size: 0.875rem;
  line-height: 1.65;
  max-width: 30rem;
  color: rgb(var(--v-theme-on-surface));
  opacity: 0.62;
}
@media (max-width: 599px) {
  .issues__foot { gap: 8px; padding: 8px 10px; }
  .issues__table :deep(.v-data-table__tr--mobile > td) { height: auto; min-height: 32px; grid-template-columns: auto minmax(0, 1fr); gap: 12px; }
  .issues__table :deep(.v-data-table__tr--mobile > td:has(.issues__node)) { display: block; height: auto; padding-block: 4px; text-align: left; }
  .issues__table :deep(.v-data-table__tr--mobile > td:has(.issues__node) .v-data-table__td-title) { position: absolute; clip-path: inset(50%); }
}
</style>
