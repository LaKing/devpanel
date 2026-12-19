<script setup>
import { ref } from 'vue'
import ScrollButtons from './ScrollButtons.vue'

defineProps({ label: { type: String, required: true } })
const viewport = ref(null)
</script>

<template>
  <div class="scroll-list">
    <div ref="viewport" class="scroll-list__viewport paged-viewport" role="region" :aria-label="label" tabindex="0">
      <div class="scroll-list__content"><slot /></div>
    </div>
    <ScrollButtons :viewport="viewport" :label="label" inline />
  </div>
</template>

<style scoped>
/* Lists beside the reader keep native keyboard, wheel and touch scrolling.
   The page buttons give mouse users direct access without a second track. */
.scroll-list { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
.scroll-list__viewport { min-height: 0; overflow-y: auto; }
.scroll-list__viewport:focus-visible { outline-offset: -2px; }
.scroll-list__content { display: flow-root; }
</style>
