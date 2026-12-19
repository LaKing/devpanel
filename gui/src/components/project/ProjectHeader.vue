<script setup>
import ProjectInfrastructure from '@/components/ProjectInfrastructure.vue'

const filter = defineModel('filter', { type: String })
defineProps({ project: { type: String, required: true }, projectLabel: { type: String, required: true } })
</script>

<template>
  <header class="issues__head">
    <v-icon icon="$projects" size="17" class="issues__head-icon" />
    <h1 class="issues__project">{{ projectLabel }}</h1>
    <v-text-field v-model="filter" class="issues__filter" label="Filter issues" density="compact" clearable hide-details />
    <ProjectInfrastructure :project="String(project)" />
  </header>
</template>

<style scoped>
.issues__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 2px 10px;
  flex: none;
}

.issues__filter { max-width: 18rem; flex: 1 1 10rem; margin-left: auto; }
.issues__head-icon {
  color: rgb(var(--v-theme-primary));
}

.issues__project {
  font-weight: 650;
  font-size: 1.25rem;
  overflow-wrap: anywhere;
  letter-spacing: -0.01em;
  line-height: 1.2;
}
</style>
