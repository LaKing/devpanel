<script setup>
import { inject, nextTick, ref, watch } from 'vue'
import TurnDetail from '@/components/TurnDetail.vue'
import CoordinatorChat from '@/components/CoordinatorChat.vue'
import RunSteps from '@/components/issue/RunSteps.vue'
import RunOutcome from '@/components/issue/RunOutcome.vue'
import RunTechDetails from '@/components/issue/RunTechDetails.vue'

const { run, selectedTurn, project, issueId, shown, workspaceColumns, ended, selectedTurnData, inspectingStep, revealSections } = inject('issuePage')
const detail = ref(null)
const reader = ref(null)
const expandButton = ref(null)
const expanded = ref(false)
let inlineTop = 0
let expandedTop = 0

// On wide screens a short log should stay next to the steps as the page
// moves. A taller log must scroll past the header before its last lines
// can stick. Measure its natural height without ever sizing the panel.
watch(detail, (panel, _, cleanup) => {
  if (!panel || typeof ResizeObserver === 'undefined') return
  const size = new ResizeObserver(() => {
    panel.style.setProperty('--step-height', `${panel.offsetHeight}px`)
  })
  size.observe(panel)
  cleanup(() => size.disconnect())
})

// A sticky panel may currently sit far below its start in the grid.
// Align to the row itself on desktop and the second row on a phone.
async function revealStep () {
  // The new content must contribute its height before scrollIntoView,
  // especially at the very bottom of a stacked mobile page.
  await nextTick()
  const panel = detail.value
  if (!panel) return
  const anchor = getComputedStyle(panel).position === 'sticky' ? panel.parentElement : panel
  anchor?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
}

function inspect (selection) {
  // Respect the saved layout on the next visit, even if details were hidden.
  revealSections(['detail'])
  selectedTurn.value = selection
  revealStep()
}

// Only the optional full-screen dialog scrolls separately. Keep the page in
// place behind it and carry the reading position across a change of width.
async function toggleReader () {
  const dialog = reader.value
  const panel = detail.value
  if (expanded.value) {
    const moved = dialog.scrollTop !== expandedTop
    const progress = dialog.scrollTop / Math.max(1, dialog.scrollHeight - dialog.clientHeight)
    expanded.value = false
    await nextTick()
    dialog.close()
    if (moved) {
      const bounds = panel.getBoundingClientRect()
      const start = window.scrollY + bounds.top - 68
      inlineTop = start + progress * Math.max(0, bounds.height - window.innerHeight + 68)
    }
    window.scrollTo(0, inlineTop)
  } else {
    inlineTop = window.scrollY
    const bounds = panel.getBoundingClientRect()
    const progress = Math.max(0, 68 - bounds.top) / Math.max(1, bounds.height - window.innerHeight + 68)
    dialog.showModal()
    expanded.value = true
    await nextTick()
    dialog.scrollTop = progress * (dialog.scrollHeight - dialog.clientHeight)
    expandedTop = dialog.scrollTop
  }
  expandButton.value?.focus({ preventScroll: true })
}
watch([inspectingStep, () => run.value?.runId], () => {
  expanded.value = false
  if (reader.value?.open) reader.value.close()
})
</script>

<template>
  <div v-show="workspaceColumns" :class="['workspace', { 'workspace--one': workspaceColumns === 1 }]">
    <RunSteps @inspect="inspect" />
    <dialog ref="reader" class="workspace__reader" aria-label="Expanded step detail" @cancel.prevent="toggleReader" />
    <Teleport :to="reader" :disabled="!expanded">
      <div ref="detail" v-show="shown('detail')" class="workspace__detail" :class="{ 'workspace__detail--step': inspectingStep }">
        <button v-if="inspectingStep" ref="expandButton" type="button" class="workspace__expand"
                :aria-label="expanded ? 'Restore step view' : 'Expand step view'"
                :title="expanded ? 'Restore step view (Esc)' : 'Expand step view'" @click="toggleReader">
          <v-icon :icon="expanded ? '$fullscreenExit' : '$fullscreen'" size="21" />
        </button>
        <CoordinatorChat v-if="selectedTurn === 'chat'" :project="project" :issue-id="issueId" :run="run"
                         class="chat-detail" @open-turn="inspect" />
        <div v-else-if="selectedTurn === 'summary'" class="summary">
          <RunOutcome />
          <p v-if="!ended" class="muted">The run is still going. Its outcome will appear here when it ends.</p>
          <RunTechDetails />
        </div>
        <TurnDetail
          v-else
          :turn="selectedTurnData"
          @reveal="revealStep"
          :project="project"
          :issue-id="issueId"
          :run-id="run.runId"
        />
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
/* Both columns contribute their full natural height to the document. */
.workspace {
  display: grid; grid-template-columns: minmax(280px, 360px) minmax(0, 1fr);
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.1);
}
.workspace__timeline { min-width: 0; padding: 8px 8px 12px; border-right: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
.workspace__detail { min-width: 0; align-self: start; }
.workspace__detail--step { position: relative; }
@media (min-width: 801px) {
  .workspace:not(.workspace--one) > .workspace__detail--step {
    position: sticky;
    top: min(68px, 100dvh - var(--step-height, 100dvh) - 12px);
  }
}
/* On a stacked layout the last step can be at the foot of the page.
   Reserve room to align its heading until the first log page or reply arrives. */
.workspace__detail--step:has(.term[aria-busy="true"], .v-window-item--active[aria-busy="true"]) {
  min-height: calc(100dvh - 68px);
}
.workspace :deep(.live__box), .workspace :deep(.cycle-output__pane) {
  height: auto; max-height: none; overflow: visible;
}
.workspace__expand {
  position: absolute; top: 6px; right: 8px; z-index: 1;
  display: grid; place-items: center; width: 34px; height: 34px; border: 0; cursor: pointer;
  color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .07); border-radius: 7px;
}
.workspace__expand:hover { background: rgba(var(--v-theme-primary), .12); }
.workspace__reader {
  margin: auto; padding: 0; border: 0; border-radius: 12px;
  color: rgb(var(--v-theme-on-surface)); background: rgb(var(--v-theme-surface));
  width: calc(100vw - 32px); height: calc(100dvh - 32px);
  --step-top: 0px;
  max-width: none; max-height: none; overflow-y: auto; overscroll-behavior: contain;
}
.workspace__reader::backdrop { background: rgba(8, 15, 30, .65); }
:global(html:has(.workspace__reader:modal)) { overflow-y: hidden; }
@media (max-width: 600px) {
  .workspace__reader { width: 100%; height: 100dvh; border-radius: 0; }
}
/* One of the two columns hidden: the other takes the width. */
.workspace--one { grid-template-columns: minmax(0, 1fr); }
.workspace--one .workspace__timeline { border-right: 0; }
@media (max-width: 800px) {
  .workspace { grid-template-columns: minmax(0, 1fr); }
  .workspace__timeline { border-right: 0; border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.1); }
}
.summary { padding: 14px 18px 18px; display: flex; flex-direction: column; gap: 14px; }
.chat-detail { padding: 12px; }
.muted { font-size: 0.8125rem; opacity: 0.6; }
</style>
