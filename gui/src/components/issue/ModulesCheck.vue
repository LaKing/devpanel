<script setup>
import { computed } from 'vue'

// A modules drive's scope and what became of it (server/runtime/stored-results.mjs, modules-tier.mjs moduleScope):
// the modules with their reasons, the wider scope, the counts. Tests and thread runs are different units and stand apart.
const props = defineProps({ check: { type: Object, required: true } })

const modules = computed(() => props.check.modules ?? {})
const scope = computed(() => modules.value.scope ?? null)
const extra = computed(() => modules.value.extra ?? null)
const subscribers = computed(() => props.check.subscribers ?? [])
const since = computed(() => modules.value.sincePreview ?? null)
const drives = computed(() => [['Main drive', props.check.stored], ...subscribers.value.map((s) => [`Drive of ${s.project}`, s.stored]), ['Other modules', extra.value?.stored]].filter(([, s]) => s?.tested))

const EXTRA = { passed: 'passed', caused: 'broken by this revision', 'failed-before': 'failed before this revision too', incomplete: 'incomplete coverage, not a pass' }
const VERDICTS = { caused: 'caused by this revision', 'failed-before': 'failed before too', 'not-proved': 'not shown to be caused by this revision' }
const FILES = { removed: 'stored result removed', kept: 'stored result kept, not used again', 'other-content': 'stored result is of other content, kept', none: 'no stored result', unusable: 'stored result unreadable, not used', source: 'kept: git does not say it is an untracked file', unproven: 'stored result kept, not used by devpanel; a person\'s own command still could' }
const ANSWERS = { mismatch: 'the results refer to different test inputs', missing: 'no results were returned', unreadable: 'the results could not be read', null: 'the framework returned no results' }
const GATES = { passed: 'passed', failed: 'failed' }
const READ = { read: 'read', unavailable: 'could not be read', 'not-read': 'not read' }
const count = (n) => n ?? 'not stated'
const time = ({ ms, unknown }) => `${Math.round(ms / 1000)} s${unknown ? ` (not stated for ${unknown})` : ''}`
const named = ({ added = [], removed = [] }) => [added.length && `added ${added.join(', ')}`, removed.length && `no longer ${removed.join(', ')}`].filter(Boolean).join(', ')
const changes = computed(() => {
  const s = since.value
  if (!s) return ''
  return [s.added.length && `added ${s.added.join(', ')}`, s.removed.length && `no longer ${s.removed.join(', ')}`, s.extra && `other modules ${s.extra.before} → ${s.extra.after} ${named(s.extra)}`.trim(),
    s.subscribers && `subscribers in other projects ${s.subscribers.state ? `${READ[s.subscribers.state.before]} → ${READ[s.subscribers.state.after]} ` : ''}${named(s.subscribers)}`.trim(),
    s.revision && 'another revision', s.deployment && 'another deployment', s.options && 'other options'].filter(Boolean).join(' · ')
})
</script>

<template>
  <div v-if="scope" class="modules" data-test="modules-check">
    <p v-if="modules.proof" class="kv" data-test="module-proof">
      <span>Failure comparison with {{ modules.proof.baseCommit?.slice(0, 12) }}</span>
      <template v-if="modules.proof.state === 'inherited'">Same failures reproduced on both revisions</template>
      <template v-else-if="modules.proof.reason || modules.proof.base?.result === 'unavailable' || modules.proof.candidate?.result === 'unavailable'">
        Comparison interrupted ({{ (modules.proof.reason ?? 'unavailable').replaceAll('-', ' ') }}). Delivery blocked pending fresh checks.
      </template>
      <template v-else>Inheritance unproven</template>
    </p>
    <p v-for="f in modules.inheritedFailures" :key="f.test" class="kv kv--indent"><code>{{ f.test }}</code> inherited · {{ f.module }}</p>
    <p v-if="modules.saved?.written?.length" class="kv">Saved after this drive · {{ modules.saved.written.join(', ') }}</p>
    <p v-for="m in scope.modules" :key="m.module" class="kv"><code>{{ m.module }}</code> {{ m.reasons.join('; ') }}</p>
    <p v-for="d in scope.core" :key="`core:${d}`" class="kv"><code>{{ d }}</code> core directory changed by the revision</p>
    <p class="kv" data-test="subscribers-elsewhere"><span>Subscribers in other projects</span>
      <template v-if="scope.subscribersElsewhere.state !== 'read'">not read<template v-if="scope.subscribersElsewhere.reason"> ({{ scope.subscribersElsewhere.reason }})</template>, there may be some</template>
      <template v-else-if="!scope.subscribersElsewhere.modules.length">none</template>
      <code v-for="m in scope.subscribersElsewhere.modules" :key="m.module">{{ m.module }} ({{ m.project }})</code>
    </p>
    <p v-if="changes" class="kv" data-test="since-preview"><span>Since the {{ since.of === 'shown' ? 'preview' : 'start' }}</span>{{ changes }}</p>
    <p v-if="!check.stored && scope.options.storedResults === 'not supported'" class="kv"><span>Stored results</span>not used: {{ scope.options.reason }}</p>

    <div v-for="s in subscribers" :key="`s:${s.project}`" data-test="subscriber-drive">
      <p class="kv"><span>Subscriber drive</span>{{ s.project }} <code v-for="m in s.modules" :key="m">{{ m }}</code> · {{ GATES[s.gating] ?? 'did not complete' }}<template v-if="s.durationMs"> · {{ Math.round(s.durationMs / 1000) }} s</template><template v-if="s.dir"> · <code>{{ s.dir }}</code></template><template v-if="s.error"> · {{ s.error }}</template></p>
      <p v-for="f in s.selftestFailures ?? []" :key="f.test" class="kv kv--indent"><code>{{ f.test }}</code> failed<template v-if="f.module"> · <code>{{ f.module }}</code></template></p>
    </div>

    <div v-if="extra" data-test="extra-modules">
      <p class="kv"><span>Other modules</span>{{ extra.modules }}, because {{ extra.reason }} · {{ EXTRA[extra.state] }}<template v-if="extra.detail"> · {{ extra.detail }}</template></p>
      <p v-for="f in extra.failures" :key="f.test" class="kv kv--indent"><code>{{ f.test }}</code> {{ VERDICTS[f.verdict] }} · {{ f.detail }}</p>
    </div>

    <div v-for="[label, s] in drives" :key="label" data-test="stored-results">
      <p class="kv"><span>{{ label }}</span>{{ s.mode === 'results' ? `stored results used, ${s.supplied} given` : `without stored results: ${s.reason ?? 'every module tested'}` }}<template v-if="s.since"> (since {{ s.since }})</template><template v-if="ANSWERS[s.answer?.state] && s.mode === 'results'"> · {{ ANSWERS[s.answer.state] }}</template></p>
      <p v-if="s.fallback" class="kv kv--indent">Driven again without stored results: {{ s.fallback.reason }} · <code>{{ s.fallback.dir }}</code></p>
      <p class="kv kv--indent"><span>Tests</span>{{ count(s.tests.fresh) }} fresh · {{ count(s.tests.reused) }} reused · {{ count(s.tests.skipped) }} skipped · {{ count(s.tests.failed) }} failed</p>
      <p class="kv kv--indent"><span>Thread runs</span>{{ count(s.threadRuns.ran) }} ran · {{ count(s.threadRuns.reused) }} reused</p>
      <p class="kv kv--indent"><span>Test time</span>{{ time(s.expected) }} expected · {{ time(s.saved) }} saved</p>
      <p v-if="s.reused.length" class="kv kv--indent"><span>Reused</span><code v-for="m in s.reused" :key="m">{{ m }}</code></p>
      <p v-if="s.incomplete.length" class="kv kv--indent"><span>Incomplete</span><code v-for="m in s.incomplete" :key="m">{{ m }}</code> nothing says these were tested</p>
      <p v-if="s.waited?.ms" class="kv kv--indent"><span>Waited</span>{{ Math.round(s.waited.ms / 1000) }} s for {{ s.waited.for.map((h) => `run ${h.runId} (${h.kind} drive)`).join(', ') }}, which tested the same module content</p>
      <p v-for="w in s.withheld" :key="`w:${w.module}`" class="kv kv--indent"><code>{{ w.module }}</code> result not given: {{ w.reason }}</p>
      <p v-for="v in s.voided" :key="`v:${v.module}`" class="kv kv--indent"><code>{{ v.module }}</code> {{ v.reason }} · {{ FILES[v.file] }}<template v-if="v.path"> · <code>{{ v.path }}</code></template></p>
    </div>
  </div>
</template>

<style scoped>
.modules { margin: 2px 0 4px; }
.kv { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-size: 0.75rem; line-height: 1.5; overflow-wrap: anywhere; }
.kv > span:first-child { min-width: 6.5rem; opacity: 0.55; }
.kv--indent { padding-left: 12px; }
.kv code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; overflow-wrap: anywhere; }
</style>
