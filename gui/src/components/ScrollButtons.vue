<script setup>
import { ref, watch } from 'vue'

const props = defineProps({
  viewport: { type: Object, default: null },
  label: { type: String, required: true },
  // A list's buttons take space inside it. Check the original available
  // height so they can disappear again when the list gets shorter.
  inline: Boolean
})
const more = ref(false)
const above = ref(false)
const below = ref(false)

watch(() => props.viewport, (box, _, cleanup) => {
  more.value = false
  if (!box || typeof ResizeObserver === 'undefined') return
  function measure () {
    if (!box.isConnected) return
    const height = props.inline ? box.parentElement.clientHeight : box.clientHeight
    more.value = height > 0 && box.scrollHeight > height + 1
    above.value = box.scrollTop > 1
    below.value = box.scrollTop + box.clientHeight < box.scrollHeight - 1
  }
  const sizes = new ResizeObserver(measure)
  function observe () {
    sizes.disconnect()
    sizes.observe(box)
    for (const child of box.children) sizes.observe(child)
    if (props.inline) sizes.observe(box.parentElement)
    measure()
  }
  const children = new MutationObserver(observe)
  children.observe(box, { childList: true })
  box.addEventListener('scroll', measure, { passive: true })
  observe()
  cleanup(() => {
    children.disconnect()
    sizes.disconnect()
    box.removeEventListener('scroll', measure)
  })
}, { immediate: true, flush: 'post' })

function move (direction) {
  const box = props.viewport
  box?.scrollBy({ top: direction * Math.max(1, box.clientHeight * 0.85) })
}
</script>

<template>
  <div v-if="more" class="scroll-buttons" :class="{ 'scroll-buttons--inline': inline }">
    <span v-if="inline">{{ label }}</span>
    <button v-for="direction in [-1, 1]" :key="direction" type="button"
            :aria-label="`Scroll ${label} ${direction < 0 ? 'up' : 'down'}`"
            :title="`${label} · ${direction < 0 ? 'Page up' : 'Page down'}`"
            :disabled="direction < 0 ? !above : !below" @click="move(direction)">
      <v-icon :icon="direction < 0 ? '$chevronUp' : '$chevronDown'" size="18" />
    </button>
  </div>
</template>

<style scoped>
.scroll-buttons { flex: none; display: flex; align-items: center; gap: 4px; }
.scroll-buttons--inline {
  padding: 2px 6px 2px 12px; border-top: 1px solid rgba(var(--v-theme-on-surface), .1);
  color: rgb(var(--v-theme-muted)); font-size: .75rem; font-weight: 550;
}
.scroll-buttons span { margin-right: auto; }
.scroll-buttons button {
  display: grid; place-items: center; width: 26px; height: 24px; border: 0; border-radius: 6px;
  color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .07); cursor: pointer;
}
.scroll-buttons button:disabled { opacity: .35; cursor: default; }
.scroll-buttons button:enabled:hover { background: rgba(var(--v-theme-primary), .15); }
</style>
