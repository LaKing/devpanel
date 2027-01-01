import { ref, watch } from 'vue'

import { api } from '@/api'
import { isAuthenticated } from '@/auth'
import { connection, followReads, socket } from '@/socket'

/**
 * One shared project list, taken from the <projects-root>/*-project directories. Reloading
 * re-scans that directory, so a project added on disk shows up on refresh.
 */
const projects = ref([])
const loading = ref(true)
const error = ref('')

let subscribed = false
let latest = 0

export async function loadProjects () {
  if (!isAuthenticated.value) return
  const ticket = ++latest
  loading.value = true
  try {
    const next = await api.listProjects()
    if (ticket !== latest) return
    projects.value = next
    error.value = ''
  } catch (err) {
    if (ticket === latest) error.value = err.message
  } finally {
    if (ticket === latest) loading.value = false
  }
}

export function useProjects () {
  // Load once, on whichever component asks first, and keep it current.
  if (!subscribed) {
    subscribed = true
    socket.on('issues:changed', loadProjects)
    // Issues written by another process send no event: a tab coming back reads again.
    watch(() => connection.resumes, loadProjects)
    // Load once the browser is admitted: by a token, or by a verified proxy login,
    // which has no token at all (src/identity.js), so authToken alone would never fire there.
    watch(isAuthenticated, (ok, _previous, onCleanup) => {
      if (ok) {
        // The drawer can miss a change on any page while disconnected.
        loading.value = true
        onCleanup(followReads(loadProjects))
      } else {
        latest++
        projects.value = []
        error.value = ''
        loading.value = false
      }
    }, { immediate: true })
  }

  return { projects, loading, error, reload: loadProjects }
}
