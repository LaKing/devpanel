<script setup>
import { useRouter } from 'vue-router'
import ProjectActions from '@/components/ProjectActions.vue'

defineProps({ project: { type: String, required: true }, archived: Boolean, loading: Boolean })
const emit = defineEmits(['reload', 'new-issue'])
const router = useRouter()
</script>

<template>
  <div class="issues__navigation">
  <v-tabs :model-value="archived ? 'archived' : 'active'" density="compact" class="issues__tabs"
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
.issues__tabs { min-width: 0; flex: 0 1 auto; }
.issues__tools { display: flex; align-items: center; gap: 8px; margin-left: auto; flex: none; }
</style>
