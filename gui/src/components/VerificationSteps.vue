<script setup>
import { computed, nextTick, ref } from 'vue'
import { selectedStep } from '@/run-step'
import RunTimeline from './RunTimeline.vue'
import TurnDetail from './TurnDetail.vue'

const props = defineProps({
  entry: { type: Object, required: true },
  run: { type: Object, required: true }
})

const selected = ref(null)
const detail = ref(null)
const step = computed(() => selectedStep(props.run, selected.value))

async function revealStep () {
  await nextTick()
  detail.value?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
}

function inspect (pick) {
  selected.value = pick
  revealStep()
}
</script>

<template>
  <RunTimeline :timeline="run.timeline" :active="run.active ?? []"
               :selected="step?.number ?? selected" @select="inspect" />
  <div v-if="step" ref="detail">
    <TurnDetail :turn="step" :project="entry.project" :issue-id="entry.issueId" :run-id="entry.runId"
                @reveal="revealStep" />
  </div>
</template>
