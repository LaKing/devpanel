<script setup>
import { useRouter } from 'vue-router'
import ProjectActions from '@/components/ProjectActions.vue'

defineProps({ project: { type: String, required: true }, archived: Boolean, loading: Boolean })
const emit = defineEmits(['reload', 'new-issue'])
const router = useRouter()
</script>

<template>
  <div class="issues__navigation">
  <v-tabs :model-value="archived ? 'archived' : 'active'" density="compact" class="issues__tabs" color="primary"
          @update:model-value="router.replace({ query: $event === 'archived' ? { archived: 'true' } : {} })">
    <v-tab value="active">Active issues</v-tab>
    <v-tab value="archived">Archived issues</v-tab>
  </v-tabs>
    <div class="issues__tools" role="group" aria-label="Issue list actions">
      <ProjectActions :project="String(project)" />
      <v-btn variant="text" size="small" icon="$refresh" aria-label="Reload issues"
             title="Reload issues" :loading="loading" @click="emit('reload')" />
      <v-btn color="primary" size="small" variant="flat" prepend-icon="$plus" @click="emit('new-issue')">
        New issue
      </v-btn>
    </div>
  </div>
</template>

<style scoped>
.issues__navigation { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 12px; flex: none; }
.issues__tabs { max-width: 100%; min-width: 0; flex: 0 1 auto; }
.issues__tools { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; justify-content: flex-end; max-width: 100%; margin-left: auto; }
@media (max-width: 600px) {
  .issues__tabs { flex: 1 1 100%; }
  .issues__tabs .v-tab { padding-inline: 8px; flex-grow: 1; }
  .issues__tools { width: 100%; }
  .issues__tools :deep(.actions) { flex: 1 1 100%; }
  .issues__tools :deep(.actions:empty) { display: none; }
  .issues__tools :deep(.actions > .v-btn) { flex-grow: 1; }
}
</style>
