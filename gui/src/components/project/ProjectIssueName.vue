<script setup>
import { tagsFor } from '@/composables/issue-tags'

// The list's name cell: its place in the provenance tree, the name and the tags.
defineProps({ project: { type: String, required: true }, item: { type: Object, required: true }, collapsed: { type: Set, required: true } })
const emit = defineEmits(['toggle'])
</script>

<template>
  <div class="issues__node" :style="{ '--depth': item.row.depth }">
  <v-btn v-if="item.row.childCount" variant="text" size="x-small" density="compact" icon="$chevronRight"
         class="issues__toggle" :class="{ 'issues__toggle--open': !collapsed.has(item.row.key) }"
         :aria-label="collapsed.has(item.row.key) ? `Show the ${item.row.childCount} issues that came out of this one` : 'Hide the issues that came out of this one'"
         :aria-expanded="!collapsed.has(item.row.key)" @click.stop="emit('toggle', item.row)" />
  <span v-else class="issues__toggle-space" />
  <div class="issues__node-body">
  <router-link class="issues__name" :to="{ name: 'issue', params: { project: item.project ?? project, id: item.id } }" @click.stop>{{ item.name }}</router-link>
  <v-chip
    v-if="!item.hasMetadata && !item.row.ghost"
    size="x-small"
    variant="tonal"
    color="warning"
    class="ml-2"
    title="No issue.json — this folder was created by hand"
  >folder only</v-chip>
  <!-- What the issue's newest run says about it. Derived from persisted
       state on the server, so a run driven elsewhere is tagged too. -->
  <span class="issues__tags">
    <v-chip v-for="tag in tagsFor(item)" :key="tag.key" size="x-small" variant="tonal"
            :color="tag.color" :title="tag.title" :class="{ 'issues__tag--live': tag.live }">
      <v-progress-circular v-if="tag.live" indeterminate size="9" width="1.5" class="mr-1" /><v-icon v-else-if="tag.icon" :icon="tag.icon" size="12" class="mr-1" />{{ tag.text }}
    </v-chip>
  </span>
  </div>
  </div>
</template>

<style scoped>
/* Tags sit on their own wrapping line under the name, so a row never grows
   wider than the table: on a phone they stack, they do not push sideways. */
.issues__tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.issues__tags .v-chip { font-size: 0.6875rem; }
/* Provenance depth as indentation; the toggle column keeps names aligned whether or not a row has children. */
.issues__node { display: flex; align-items: flex-start; gap: 2px; padding-left: min(30%, calc(var(--depth, 0) * 22px)); }
.issues__node-body { min-width: 0; }
.issues__toggle { width: 24px; height: 24px; margin-top: -1px; transition: transform 0.12s; }
.issues__toggle :deep(.v-icon) { font-size: 18px; }
.issues__toggle--open { transform: rotate(90deg); }
.issues__toggle-space { flex: none; width: 24px; }

.issues__name {
  font-weight: 600;
  color: inherit;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.issues__name:hover { color: rgb(var(--v-theme-primary)); text-decoration: underline; }
.issues__tags .v-chip { height: auto; min-height: 20px; white-space: normal; overflow-wrap: anywhere; }
@media (max-width: 599px) {
  .issues__toggle-space { display: none; }
  .issues__node { text-align: left; }
}
</style>
