<script setup>
import { nextTick, watch } from 'vue'

const open = defineModel({ type: Boolean })

// These dialogs open from actions outside Vuetify's activator slot. Keep
// the opener for keyboard users, but leave a new view or dialog in control.
let opener
watch(open, visible => {
  if (visible) opener = document.activeElement
})

async function restoreFocus () {
  await nextTick()
  if (open.value) return
  const target = opener
  opener = null
  if (document.activeElement === document.body && target?.isConnected) {
    target.focus({ preventScroll: true })
  }
}
</script>

<template>
  <v-dialog v-model="open" @after-leave="restoreFocus">
    <slot />
  </v-dialog>
</template>
