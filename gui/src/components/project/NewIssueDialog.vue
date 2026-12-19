<script setup>
import PanelDialog from '@/components/PanelDialog.vue'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import DialogHeader from '@/components/DialogHeader.vue'
import { api } from '@/api'
import { actorName, proxyUser, rememberedActor } from '@/identity'
import { connection } from '@/socket'

const props = defineProps({ project: { type: String, required: true }, projectLabel: { type: String, required: true } })
const router = useRouter()
const project = computed(() => props.project)

const dialog = ref(false)
const saving = ref(false)
const formError = ref('')
const name = ref('')
// Recorded on the issue as who opened it (name@the machine this browser is on).
const actor = ref(rememberedActor())

const projectPath = computed(() => connection.host?.directories?.projects ? `${connection.host.directories.projects}/${project.value}` : '/path/to/project')

function openDialog () {
  name.value = ''
  formError.value = ''
  dialog.value = true
}

async function submit () {
  if (saving.value || !name.value.trim()) return
  saving.value = true
  formError.value = ''
  try {
    // The project is already known here, so it is not asked for again.
    const issue = await api.createIssue(project.value, { input: name.value, actor: actorName(actor.value) || undefined })
    dialog.value = false
    router.push(`/projects/${issue.project}/${issue.id}`)
  } catch (err) {
    formError.value = err.message
  } finally {
    saving.value = false
  }
}

defineExpose({ openDialog })
</script>

<template>
  <PanelDialog :aria-label="`New issue in ${projectLabel}`" v-model="dialog" max-width="720" :persistent="saving">
    <v-card elevation="0">
      <DialogHeader :title="`New issue in ${projectLabel}`" :busy="saving" @close="dialog = false" />

      <v-divider />

      <v-card-text class="dialog__body">
        <v-textarea
          v-model="name"
          label="Title, report, or local Markdown path"
          :placeholder="`Describe the issue, paste a report, or enter ${projectPath}/audit.md`"
          persistent-placeholder
          hint="One line is a title. A report uses its heading or first line as the title. Paths refer to this server; relative paths start in the project folder."
          persistent-hint
          rows="8"
          auto-grow
          autofocus
          @keydown.ctrl.enter.prevent="submit"
        />
        <v-text-field v-if="!proxyUser" v-model="actor" label="Your name" density="compact" variant="outlined" class="mt-4"
                      hint="Recorded as who opened the issue, with the machine you are connecting from." persistent-hint />

        <v-alert v-if="formError" type="error" variant="tonal" density="compact" class="mt-4">
          {{ formError }}
        </v-alert>
      </v-card-text>

      <v-divider />

      <v-card-actions class="dialog__actions">
        <v-spacer />
        <v-btn variant="text" size="small" :disabled="saving" @click="dialog = false">Cancel</v-btn>
        <v-btn
          color="primary"
          variant="flat"
          size="small"
          :loading="saving"
          :disabled="!name.trim()"
          @click="submit"
        >Open issue</v-btn>
      </v-card-actions>
    </v-card>
  </PanelDialog>
</template>

<style scoped>
.dialog__body { padding: 20px; }
.dialog__actions { padding: 12px 16px; }
</style>
