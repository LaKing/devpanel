<script setup>
import ProjectInfrastructure from '@/components/ProjectInfrastructure.vue'

defineProps({ project: { type: String, required: true }, projectLabel: { type: String, required: true } })
</script>

<template>
  <header class="issues__head">
    <v-icon icon="$projects" size="17" class="issues__head-icon" />
    <h1 class="issues__project">{{ projectLabel }}</h1>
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

.issues__head-icon {
  opacity: 0.45;
}

.issues__project {
  font-weight: 650;
  font-size: 1.0625rem;
  letter-spacing: -0.01em;
  line-height: 1.2;
}
</style>
