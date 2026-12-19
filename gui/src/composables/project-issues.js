import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '@/api'
import { loadProjects } from '@/projects'
import { followReads, socket } from '@/socket'

/* The project page's list and the readings beside it: what is loaded, when it reloads, and the
   socket events that make it reload (moved from ProjectIssuesView.vue). */
export function useProjectIssues () {
  const route = useRoute()
  const archived = computed(() => route.query.archived === 'true')

  const issues = ref([])
  const loading = ref(true)
  const loadError = ref('')

  const project = computed(() => route.params.project)
  const projectLabel = computed(() => String(project.value).replace(/-project$/, ''))

  /*
   * Only the newest load may write to the table.
   *
   * Archiving emits a change event, which triggers a load, while switching tabs
   * triggers another — and the two ask different questions. Without this the
   * slower answer wins and the archived tab can end up showing the active list.
   */
  let loadSeq = 0
  // Uncommitted changes in the checkout that a live run is also touching (path-overlap.mjs): a warning, never a block.
  const checkoutOverlap = ref(null)
  // The project's module pool and the locks live runs hold in it (module-locks.mjs); null without a pool.
  const moduleLocks = ref(null)
  // The Full verification runs whose cycle verifies this project (server/full-verification-run.mjs forProject).
  const verificationRuns = ref([])

  let disposed = false
  async function load () {
    if (disposed || !project.value) return
    const seq = ++loadSeq
    const wanted = archived.value
    loadError.value = ''
    try {
      // The drawer subscribes to changes independently. Never block this list
      // or duplicate its rescan when both receive the same event.
      const next = await api.listIssues(project.value, { archived: wanted })
      if (seq !== loadSeq) return                    // superseded while in flight
      issues.value = next
      // Only a warning: a failed reading shows nothing and blocks nothing.
      api.checkoutOverlap(project.value).then((reading) => { if (seq === loadSeq) checkoutOverlap.value = reading }, () => { if (seq === loadSeq) checkoutOverlap.value = null })
      api.moduleLocks(project.value).then((reading) => { if (seq === loadSeq) moduleLocks.value = reading }, () => { if (seq === loadSeq) moduleLocks.value = null })
      api.verificationRuns(project.value).then((list) => { if (seq === loadSeq) verificationRuns.value = list }, () => { if (seq === loadSeq) verificationRuns.value = [] })
    } catch (err) {
      if (seq !== loadSeq) return
      loadError.value = err.message
      issues.value = []
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  function reload () {
    loading.value = true
    loadProjects()
    return load()
  }

  function onChanged (payload) {
    if (!payload?.project || payload.project === project.value) load()
  }

  /* Run transitions change the tags. Output chunks and liveness ticks do not, and
     arrive far too often to reload a list for; everything else is debounced into
     one reload. */
  let runPending = null
  function onRunEvent (payload) {
    // A module lock or wait of another member of the pool changes this page's alert too.
    const poolEvent = String(payload?.type ?? '').startsWith('module-lock') && (moduleLocks.value?.members ?? []).includes(payload?.project)
    if (payload?.project !== project.value && !poolEvent) return
    if (payload.type === 'live' || payload.type === 'activity') return
    clearTimeout(runPending)
    runPending = setTimeout(load, 200)
  }

  let stopReads
  onMounted(() => {
    stopReads = followReads(load)
    socket.on('issues:changed', onChanged)
    socket.on('run:event', onRunEvent)
  })

  onUnmounted(() => {
    disposed = true
    loadSeq++
    clearTimeout(runPending)
    socket.off('issues:changed', onChanged)
    socket.off('run:event', onRunEvent)
    stopReads?.()
  })

  watch([project, archived], ([next], [previous]) => {
    // Archived rows alone offer delete. Never render an earlier list with
    // the new tab's actions or links, even for one frame during a slow read.
    issues.value = []
    clearTimeout(runPending)
    if (next !== previous) {
      checkoutOverlap.value = null
      moduleLocks.value = null
      verificationRuns.value = []
    }
    loading.value = true
    load()
  })

  return { archived, issues, loading, loadError, project, projectLabel, checkoutOverlap, moduleLocks, verificationRuns, load, reload }
}
