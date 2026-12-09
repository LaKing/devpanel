import { ref } from 'vue'
import { api } from '@/api'

/* The archived list's delete (moved from ProjectIssuesView.vue). */
export function useIssueDelete (project, load) {
  /* Deleting is permanent. Archiving is the deliberate step that makes it
     reachable at all, so this one acts on the click. */
  const deletingId = ref(null)
  const deleteError = ref('')

  async function remove (issue) {
    if (deletingId.value) return          // one at a time, so a double-click is one delete
    deletingId.value = issue.id
    deleteError.value = ''
    try {
      await api.deleteIssue(project.value, issue.id)
      await load()
    } catch (err) {
      deleteError.value = `${issue.name}: ${err.message}`
    } finally {
      deletingId.value = null
    }
  }

  return { deletingId, deleteError, remove }
}
