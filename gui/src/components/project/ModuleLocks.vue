<script setup>
import { computed } from 'vue'

const props = defineProps({ moduleLocks: { type: Object, default: null }, project: { type: String, required: true } })

// One line on the page however many modules are held: the modules are grouped by the run that holds them and
// shown only when the line is opened (a run of nine modules used to take half the screen).
const lockRuns = computed(() => {
  const runs = new Map()
  for (const l of props.moduleLocks?.held ?? []) {
    if (l.state === 'unreadable') continue
    if (!runs.has(l.runId)) runs.set(l.runId, { runId: l.runId, project: l.project, issueId: l.issueId, owner: l.owner ?? null, state: l.state, waiting: false, unreadable: null, modules: [] })
    const run = runs.get(l.runId)
    run.modules.push(l.module)
    if (l.waiting) run.waiting = true
    if (l.unreadable) run.unreadable = l.unreadable
    if (l.state !== 'held') run.state = l.state
  }
  return [...runs.values()]
})
// A lock whose file cannot be read (module-locks/unreadable.mjs): its module stays locked until an operator clears it, and
// the run it is of may not be known.
const broken = computed(() => (props.moduleLocks?.held ?? []).filter((l) => l.state === 'unreadable'))
const lockCount = computed(() => (props.moduleLocks?.held?.length ?? 0) - broken.value.length)
// Runs whose recorded decision waits for modules (module-locks.mjs reservations): a start needing one is refused until they have it.
const waiters = computed(() => props.moduleLocks?.reservations ?? [])
// Every file of these an operator has to clear, a holder's or waiter's run record included.
const unreadableFiles = computed(() => new Set([...(props.moduleLocks?.held ?? []), ...waiters.value].map((l) => l.unreadable?.file).filter(Boolean)).size)
const behindOf = (r) => [...new Set((r.behind ?? []).flatMap((b) => b.runIds ?? []))]
</script>

<template>
  <v-alert v-if="lockCount || waiters.length || broken.length" :type="unreadableFiles ? 'warning' : 'info'" variant="tonal" density="compact" class="mb-3"
           data-test="module-locks">
    <details class="issues__locks">
      <summary :title="`Pool of ${moduleLocks.pool}: ${moduleLocks.members.join(', ')}`">
        Module locks: {{ lockCount }} {{ lockCount === 1 ? 'module' : 'modules' }} held by
        {{ lockRuns.length }} {{ lockRuns.length === 1 ? 'run' : 'runs' }}<span v-if="waiters.length">, {{ waiters.length }} {{ waiters.length === 1 ? 'run waits' : 'runs wait' }} for modules</span><span v-if="unreadableFiles">, {{ unreadableFiles }} {{ unreadableFiles === 1 ? 'record' : 'records' }} cannot be read</span> in the pool of {{ moduleLocks.pool }}; a start that needs one of them waits.
      </summary>
      <div v-for="w in waiters" :key="`wait-${w.runId}`" class="mt-1" data-test="module-locks-waiter">
        <router-link v-if="w.issueId" :to="`/projects/${encodeURIComponent(w.project)}/${encodeURIComponent(w.issueId)}`">{{ w.issueId }}</router-link>
        <span :title="w.runId"> (run {{ w.runId.slice(-8) }}<span v-if="w.project && w.project !== String(project)"> of {{ w.project }}</span>)</span>
        <span v-if="w.state === 'unreadable'"> cannot be told to have ended its wait</span>
        <span v-else-if="w.state === 'interrupted'"> was interrupted by a service shutdown and keeps its modules reserved</span>
        <span v-else> waits since {{ w.since }}<span v-if="behindOf(w).length"> behind run {{ behindOf(w).map((id) => id.slice(-8)).join(', ') }}</span></span><span v-if="w.unreadable">; {{ w.unreadable.file }} cannot be read ({{ w.unreadable.error }}), and an operator has to restore or remove that file</span>:
        <span v-for="(m, i) in w.modules" :key="m"><code>{{ m }}</code><span v-if="i < w.modules.length - 1">, </span></span>
      </div>
      <div v-for="l in broken" :key="`broken-${l.key}`" class="mt-1" data-test="module-locks-unreadable">
        <code>{{ l.module ?? 'a module not identified' }}</code>: {{ l.unreadable.file }} cannot be read ({{ l.unreadable.error }}).
        <span v-if="l.runId">{{ l.basis === 'possible' ? 'Possibly locked by' : 'Locked by' }} <router-link v-if="l.issueId" :to="`/projects/${encodeURIComponent(l.project)}/${encodeURIComponent(l.issueId)}`">{{ l.issueId }}</router-link> <span :title="l.runId">(run {{ l.runId.slice(-8) }})</span>.</span>
        <span v-else>The run that locked it is not identified.</span>
        An operator has to restore or remove that file; until then no start takes the module.
      </div>
      <div v-for="r in lockRuns" :key="r.runId" class="mt-1" data-test="module-locks-run">
        <router-link v-if="r.issueId" :to="`/projects/${encodeURIComponent(r.project)}/${encodeURIComponent(r.issueId)}`">{{ r.issueId }}</router-link>
        <span :title="r.runId"> (run {{ r.runId?.slice(-8) ?? 'not identified' }}<span v-if="r.project && r.project !== String(project)"> of {{ r.project }}</span><span v-if="r.state !== 'held'">, {{ r.state }}</span><span v-if="r.waiting">, waiting for another module</span>)</span><span v-if="r.unreadable">, not known to have ended: {{ r.unreadable.file }} cannot be read ({{ r.unreadable.error }}), and an operator has to restore or remove that file</span>:
        <span v-for="(m, i) in r.modules" :key="m"><code>{{ m }}</code><span v-if="i < r.modules.length - 1">, </span></span>
      </div>
    </details>
  </v-alert>
</template>

<style scoped>
.issues__locks summary { cursor: pointer; }
</style>
