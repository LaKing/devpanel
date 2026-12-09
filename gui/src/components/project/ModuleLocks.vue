<script setup>
import { computed } from 'vue'

const props = defineProps({ moduleLocks: { type: Object, default: null }, project: { type: String, required: true } })

// One line on the page however many modules are held: the modules are grouped by the run that holds them and
// shown only when the line is opened (a run of nine modules used to take half the screen).
const lockRuns = computed(() => {
  const runs = new Map()
  for (const l of props.moduleLocks?.held ?? []) {
    if (!runs.has(l.runId)) runs.set(l.runId, { runId: l.runId, project: l.project, issueId: l.issueId, owner: l.owner ?? null, state: l.state, waiting: false, modules: [] })
    const run = runs.get(l.runId)
    run.modules.push(l.module)
    if (l.waiting) run.waiting = true
    if (l.state !== 'held') run.state = l.state
  }
  return [...runs.values()]
})
const lockCount = computed(() => props.moduleLocks?.held?.length ?? 0)
// Runs whose recorded decision waits for modules (module-locks.mjs reservations): a start needing one is refused until they have it.
const waiters = computed(() => props.moduleLocks?.reservations ?? [])
const behindOf = (r) => [...new Set((r.behind ?? []).flatMap((b) => b.runIds ?? []))]
</script>

<template>
  <v-alert v-if="lockCount || waiters.length" type="info" variant="tonal" density="compact" class="mb-3"
           data-test="module-locks">
    <details class="issues__locks">
      <summary :title="`Pool of ${moduleLocks.pool}: ${moduleLocks.members.join(', ')}`">
        Module locks: {{ lockCount }} {{ lockCount === 1 ? 'module' : 'modules' }} held by
        {{ lockRuns.length }} {{ lockRuns.length === 1 ? 'run' : 'runs' }}<span v-if="waiters.length">, {{ waiters.length }} {{ waiters.length === 1 ? 'run waits' : 'runs wait' }} for modules</span> in the pool of {{ moduleLocks.pool }}; a start that needs one of them waits.
      </summary>
      <div v-for="w in waiters" :key="`wait-${w.runId}`" class="mt-1" data-test="module-locks-waiter">
        <router-link :to="`/projects/${encodeURIComponent(w.project)}/${encodeURIComponent(w.issueId)}`">{{ w.issueId }}</router-link>
        <span :title="w.runId"> (run {{ w.runId.slice(-8) }}<span v-if="w.project !== String(project)"> of {{ w.project }}</span>)</span>
        <span v-if="w.state === 'interrupted'"> was interrupted by a service shutdown and keeps its modules reserved</span>
        <span v-else> waits since {{ w.since }}<span v-if="behindOf(w).length"> behind run {{ behindOf(w).map((id) => id.slice(-8)).join(', ') }}</span></span>:
        <span v-for="(m, i) in w.modules" :key="m"><code>{{ m }}</code><span v-if="i < w.modules.length - 1">, </span></span>
      </div>
      <div v-for="r in lockRuns" :key="r.runId" class="mt-1" data-test="module-locks-run">
        <router-link :to="`/projects/${encodeURIComponent(r.project)}/${encodeURIComponent(r.issueId)}`">{{ r.issueId }}</router-link>
        <span :title="r.runId"> (run {{ r.runId.slice(-8) }}<span v-if="r.project !== String(project)"> of {{ r.project }}</span><span v-if="r.state !== 'held'">, {{ r.state }}</span><span v-if="r.waiting">, waiting for another module</span>)</span>:
        <span v-for="(m, i) in r.modules" :key="m"><code>{{ m }}</code><span v-if="i < r.modules.length - 1">, </span></span>
      </div>
    </details>
  </v-alert>
</template>

<style scoped>
.issues__locks summary { cursor: pointer; }
</style>
