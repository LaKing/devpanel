<script setup>
import { computed, nextTick, ref, shallowRef, watch } from 'vue'

import { formatStep } from '@/format'
import { useLiveStream } from '@/live-stream'
import { createTranscript } from '@/terminal-format'
import LiveChunkPager from './LiveChunkPager.vue'

/*
 * One invocation, as a terminal. Read-only: the runtime runs headless and is
 * never typed into; this redraws its event stream as the CLI would have shown
 * it (terminal-format.js), opening with the exact command line.
 *
 * The bytes come the same way as everywhere else (live-stream.js): bounded
 * pages of the persisted log, then socket chunks while this viewer is shown and
 * subscribed. Entries are committed in file order; when the window changes at
 * its start (earlier output loaded, or a jump back to the latest) the terminal
 * is drawn again from the window, so the screen is always a function of it.
 */

const props = defineProps({
  project: { type: String, required: true },
  issueId: { type: String, required: true },
  runId: { type: String, required: true },
  invocationId: { type: String, required: true },
  live: { type: Boolean, default: false },
  role: { type: String, default: null },
  stepId: { type: String, default: null },
  model: { type: String, default: null }
})

const root = ref(null)
const screen = ref(null)
const raw = ref(false)
const blocks = shallowRef([])
let render = createTranscript()
let first = null
let count = 0

const { view, loadEarlier, jumpToLatest, fetchSlice } = useLiveStream({
  target: () => ({ supervisor: false, project: props.project, issueId: props.issueId, runId: props.runId, invocationId: props.invocationId }),
  live: () => props.live,
  root,
  onUpdate: (state) => draw(state.entries, props.live && !state.detached)
})
const error = computed(() => view.value.error)
const sliced = computed(() => view.value.entries.filter((e) => e.sliced))

// Append only new chunks. Rebuild when paging, trimming the bounded live
// window, or changing the format. No second, unbounded scrollback buffer.
function draw (entries, live = false) {
  if (entries[0] !== first || entries.length < count) {
    first = entries[0]
    render = createTranscript({ raw: raw.value })
    count = 0
    blocks.value = []
  }
  if (entries.length === count) return
  const parts = render(entries.slice(count))
  const el = screen.value
  const dialog = el?.closest('dialog')
  const bottom = dialog?.getBoundingClientRect().bottom ?? window.innerHeight
  const end = el?.getBoundingClientRect().bottom
  // Follow a running command only when the reader is already at its tail.
  const follow = live && count > 0 && end <= bottom + 24 && end >= bottom - 64
  count = entries.length
  if (!parts.length) return
  blocks.value = [...blocks.value, parts]
  if (follow) nextTick(() => {
    if (el.isConnected && el.getBoundingClientRect().bottom > bottom) el.scrollIntoView({ block: 'end', inline: 'nearest' })
  })
}

watch(() => props.invocationId, () => draw([]))
watch(raw, () => {
  first = null
  draw(view.value.entries)
})
</script>

<template>
  <div ref="root" class="term" :aria-busy="view.loading">
    <header class="term__bar">
      <span class="term__dots" aria-hidden="true"><i /><i /><i /></span>
      <span class="term__title">
        <strong>{{ role ?? 'runtime' }}</strong>
        <span v-if="stepId"> · {{ formatStep(stepId, role) }}</span>
        <span v-if="model" class="term__dim"> · {{ model }}</span>
      </span>
      <span v-if="live" class="term__live"><i />live</span>
      <span v-else class="term__dim">finished</span>
      <button v-if="view.earlier" type="button" class="term__toggle" @click="loadEarlier">Load earlier</button>
      <button v-if="view.detached" type="button" class="term__toggle" @click="jumpToLatest">Jump to latest</button>
      <button type="button" class="term__toggle" :aria-pressed="raw" @click="raw = !raw">{{ raw ? 'Formatted' : 'Raw' }}</button>
    </header>
    <div v-if="error" class="term__error">{{ error }}</div>
    <pre ref="screen" class="term__screen"><span v-for="(parts, i) in blocks" :key="i" v-memo="[parts]"><span v-for="(part, j) in parts" :key="j" :class="part.classes">{{ part.text }}</span></span></pre>
    <LiveChunkPager class="term__pager" :entries="sliced" :fetch-slice="fetchSlice" :invocation-id="invocationId" />
  </div>
</template>

<style scoped>
/* A terminal is dark in either theme, as an editor's terminal is. */
.term {
  background: #16181d; color: #d7dae0; border-radius: 10px; overflow: clip;
  border: 1px solid #2a2f3a;
}
.term__bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 7px 12px; background: #1d2027; border-bottom: 1px solid #2a2f3a;
  font-size: 0.75rem;
}
.term__dots { display: inline-flex; gap: 6px; }
.term__dots i { width: 10px; height: 10px; border-radius: 50%; background: #3a3f4b; }
.term__title { flex: 1 1 110px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.term__dim { opacity: 0.55; }
.term__live { display: inline-flex; align-items: center; gap: 5px; color: #8bd49c; font-weight: 600; }
.term__live i { width: 7px; height: 7px; border-radius: 50%; background: #8bd49c; animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: 0.3; } }
@media (prefers-reduced-motion: reduce) { .term__live i { animation: none; } }
.term__toggle {
  font: inherit; color: inherit; background: #2a2f3a; border: 0; border-radius: 5px; padding: 2px 8px; cursor: pointer;
}
.term__toggle:hover { background: #353b48; }
.term__error { padding: 6px 12px; color: #f07178; font-size: 0.75rem; }
.term__screen {
  margin: 0; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere;
  font: 12.5px/1.4 'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace;
}
.term__pager { padding: 0 10px 8px; }
.term__pager :deep(.pager__text) { max-height: none; overflow: visible; }
.term__pager :deep(.pager__nav) { flex-wrap: wrap; }
.bold { font-weight: 700; }
.dim { opacity: .7; }
.italic { font-style: italic; }
.underline { text-decoration: underline; }
.strike { text-decoration: line-through; }
.red { color: #f07178; }
.green { color: #8bd49c; }
.yellow { color: #e6c07b; }
.blue { color: #82aaff; }
.magenta { color: #c792ea; }
.cyan { color: #89ddff; }
.grey, .black { color: #9da5b4; }
.white { color: #d7dae0; }
</style>
