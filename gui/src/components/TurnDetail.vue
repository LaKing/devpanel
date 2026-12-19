<script setup>
import { computed, ref, watch } from 'vue'

import { api } from '@/api'
import MarkdownText from './MarkdownText.vue'
import RunTerminal from './RunTerminal.vue'
import { formatHms, formatMTokens, formatStep, usageTokens } from '@/format'

/*
 * One turn, in full: what was asked, what came back, and what the engine made of it.
 *
 * Markdown uses a restricted set of Vue nodes. Embedded HTML remains text,
 * and raw mode preserves the original response and prompt for inspection.
 */

const props = defineProps({
  turn: { type: Object, default: null },
  project: { type: String, required: true },
  issueId: { type: String, required: true },
  runId: { type: String, default: null }
})

const emit = defineEmits(['reveal'])
const live = computed(() => Boolean(props.turn?.live))
const response = ref('')
const loading = ref(false)
const error = ref('')
// The runtime log first: what the agent did, as it did it.
const tab = ref('log')
const content = ref(null)

// When the tabs are pinned above a long reply, start the next tab at its
// beginning. Leave the issue in place when the header is already in view.
watch(tab, () => {
  const body = content.value
  if (body && body.getBoundingClientRect().top < body.firstElementChild.getBoundingClientRect().top - 1) {
    body.scrollIntoView({ block: 'start', inline: 'nearest' })
  }
})

// If the reader is looking at a pending tab when its result arrives,
// keep the result's beginning in view. Background updates while reading
// the log or another part of the issue must not move the document.
watch([live, () => props.turn?.invocationId], ([pending, id], [wasPending, previous]) => {
  if (!wasPending || pending || id !== previous) return
  const message = content.value?.querySelector('.v-window-item--active .waiting')
  const box = message?.getBoundingClientRect()
  if (box && box.height && box.top >= 60 && box.top < window.innerHeight) emit('reveal')
}, { flush: 'pre' })

// A slow request for the previous step must never replace the selected reply.
watch([() => props.project, () => props.issueId, () => props.runId, () => live.value ? null : props.turn?.number], async ([project, issueId, , number], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  response.value = ''
  error.value = ''
  loading.value = Boolean(number)
  if (!number) return
  try {
    const text = await api.stepResponse(project, issueId, number)
    if (current) response.value = text
  } catch (e) {
    if (current) error.value = e.message
  } finally {
    if (current) loading.value = false
  }
}, { immediate: true })

const prompt = computed(() => props.turn?.prompt ?? null)

/** The handoff a coordinator wrote, as distinct from the bytes actually sent. */
const authored = computed(() =>
  prompt.value?.source?.kind === 'authored' ? prompt.value.source : null)

const severityColour = (f) =>
  f.severity === 'critical' ? 'error' : f.severity === 'major' ? 'warning' : undefined

const short = (fingerprint) => (fingerprint ? `${fingerprint.slice(0, 19)}…` : '—')

/** Asked → answered. The persistence that follows is not the agent's time. */
const timing = computed(() => props.turn?.timing ?? null)
const clockTime = (iso) => (iso ? iso.slice(11, 23).replace('Z', '') : '—')
</script>

<template>
  <div v-if="turn" class="detail" :class="{ 'live-detail': live }">
    <header class="detail__head">
      <div class="detail__heading">
        <h2 class="detail__title" :title="formatStep(turn.stepId, turn.role)">{{ formatStep(turn.stepId, turn.role) }}</h2>
        <p class="detail__sub">
          <template v-if="live">{{ turn.role }} · in progress</template>
          <template v-else>step {{ turn.number }} · {{ turn.phase }}</template>
          <template v-if="turn.round > 0"> · round {{ turn.round + 1 }}</template>
          <template v-if="turn.attempt > 1"> · attempt {{ turn.attempt }} (restatement)</template>
        </p>
      </div>
      <v-chip v-if="turn.verdict" size="small" variant="tonal"
              :color="turn.verdict === 'approved' ? 'success' : 'warning'">{{ turn.verdict }}</v-chip>
    </header>

    <details :key="turn.invocationId ?? turn.number" class="step-info">
      <summary>
        <span>Step details</span>
        <span v-if="turn.findings?.length" class="step-info__findings">{{ turn.findings.length }} {{ turn.findings.length === 1 ? 'finding' : 'findings' }}</span>
        <span v-if="turn.output?.valid === false" class="step-info__findings">Invalid output</span>
        <span class="step-info__model">{{ turn.participant?.model }}</span>
        <span v-if="timing?.durationMs != null">{{ formatHms(timing.durationMs) }}</span>
      </summary>
      <dl class="facts">
        <div class="facts__row"><dt>Role</dt><dd>{{ turn.role }}</dd></div>
        <div class="facts__row"><dt>Model</dt>
          <dd>
            {{ turn.participant?.model ?? '—' }}
            <span v-if="turn.participant?.wireModel && turn.participant.wireModel !== turn.participant.model" class="facts__dim">{{ turn.participant.wireModel }}</span>
          </dd>
        </div>
        <div class="facts__row"><dt>Runtime</dt>
          <dd>
            {{ turn.participant?.harness ?? '—' }}
            <span v-if="turn.participant?.profile && turn.participant.profile !== 'default'"
                  class="facts__dim">profile {{ turn.participant.profile }}</span>
            · effort {{ turn.participant?.effort ?? 'none' }}
          </dd>
        </div>
        <div v-if="live" class="facts__row"><dt>Started</dt><dd>{{ turn.startedAt ? clockTime(turn.startedAt) + ' UTC' : '—' }}</dd></div>
        <div v-else class="facts__row"><dt>Took</dt>
          <dd>
            {{ formatHms(timing?.durationMs ?? null) }}
            <span v-if="timing && timing.durationMs !== null" class="facts__dim">
              {{ clockTime(timing.startedAt) }} → {{ clockTime(timing.endedAt) }}
            </span>
            <span v-else-if="timing && timing.unknownReason" class="facts__note">
              {{ timing.unknownReason }}
            </span>
          </dd>
        </div>
        <div v-if="!live" class="facts__row"><dt>Tokens</dt><dd>{{ formatMTokens(usageTokens(turn.usage)) }}</dd></div>
        <div v-if="!live && turn.usage?.permissionDenials" class="facts__row">
          <dt>Tool requests denied</dt><dd>{{ turn.usage.permissionDenials }} total · {{ turn.usage.bashDenials }} Bash</dd>
        </div>
        <div class="facts__row" v-if="turn.revision">
          <dt>Revision</dt>
          <dd>
            <code :title="turn.revision">{{ short(turn.revision) }}</code>
            <v-chip size="x-small" variant="tonal" class="ml-2"
                    :color="turn.appliesToCurrentRevision ? 'success' : undefined">
              {{ turn.appliesToCurrentRevision ? 'current candidate' : 'superseded' }}
            </v-chip>
          </dd>
        </div>
        <div class="facts__row facts__row--mono"><dt>Session</dt><dd :title="turn.session ?? ''"><code>{{ turn.session ?? '—' }}</code></dd></div>
        <div class="facts__row facts__row--mono"><dt>Invocation</dt><dd :title="turn.invocationId"><code>{{ turn.invocationId }}</code></dd></div>
      </dl>

      <div v-if="turn.findings && turn.findings.length" class="findings">
        <h3 class="section">Findings</h3>
        <div v-for="f in turn.findings" :key="f.id" class="finding">
          <v-chip size="x-small" variant="tonal" :color="severityColour(f)">{{ f.severity }}</v-chip>
          <v-chip v-if="f.blocking" size="x-small" variant="tonal" color="error">blocking</v-chip>
          <span class="finding__id">{{ f.id }}</span>
          <span class="finding__text">{{ f.description }}</span>
          <code v-if="f.location" class="finding__at">{{ f.location }}</code>
        </div>
      </div>

      <v-alert v-if="turn.output && turn.output.valid === false" type="warning" variant="tonal"
               density="compact" class="mt-3">
        The engine could not read this response as a {{ turn.output.contract }}:
        {{ turn.output.error }} — the same participant was asked to restate it.
      </v-alert>
    </details>

    <div ref="content" class="detail__content">
      <v-tabs v-model="tab" aria-label="Step content" density="compact" class="tabs">
        <v-tab value="log">Runtime log</v-tab>
        <v-tab value="prompt">Prompt</v-tab>
        <v-tab value="response">Response</v-tab>
        <v-tab value="structured">Output</v-tab>
      </v-tabs>

      <v-window :key="turn.invocationId ?? turn.number" v-model="tab" class="window" :touch="false">
        <v-window-item :transition="false" :reverse-transition="false" value="prompt" tabindex="0">
          <p v-if="prompt" class="muted">
            Recorded before the call. Select Raw text to inspect the exact prompt sent to the runtime.
            <template v-if="prompt.source?.kind === 'template'">
              Rendered from <code>{{ prompt.source.template }}</code>.
            </template>
            <template v-else>
              Written at runtime by the {{ prompt.source?.by || 'coordinator' }}.
            </template>
          </p>
          <details v-if="prompt?.appended?.length" class="additions">
            <summary>Sections added by the engine ({{ prompt.appended.length }})</summary>
            <ul class="appended">
              <li v-for="a in prompt.appended" :key="a.reason"><code>{{ a.reason }}</code></li>
            </ul>
          </details>
          <MarkdownText v-if="prompt" :text="prompt.rendered" structured prompt />
          <p v-else-if="live" class="waiting" role="status">The prompt will appear here when this step is recorded.</p>
          <p v-else class="muted">No prompt was recorded for this turn.</p>
          <details v-if="authored" class="handoff mt-4">
            <summary>Authored handoff</summary>
            <p class="muted mt-2">What the {{ authored.by || 'coordinator' }} wrote, before the engine added anything.</p>
            <MarkdownText :text="authored.text" structured prompt />
          </details>
        </v-window-item>

        <v-window-item :transition="false" :reverse-transition="false" value="response" :aria-busy="loading" tabindex="0">
          <p v-if="live" class="waiting" role="status">Waiting for the response. You can follow the step in Runtime log.</p>
          <div v-else-if="loading" class="muted">Loading…</div>
          <v-alert v-else-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
          <MarkdownText v-else-if="response" :key="turn.number" :text="response" structured />
          <p v-else class="muted">No response was recorded for this turn.</p>
        </v-window-item>

        <v-window-item :transition="false" :reverse-transition="false" value="structured" tabindex="0">
          <MarkdownText v-if="turn.output?.value != null" :key="`out-${turn.number}`" :text="JSON.stringify(turn.output.value, null, 2)" structured />
          <p v-else-if="live" class="waiting" role="status">Structured output will appear here after the response is processed.</p>
          <p v-else class="muted">No structured output was recorded for this turn.</p>
        </v-window-item>

        <v-window-item :transition="false" :reverse-transition="false" value="log">
          <div v-if="runId && tab === 'log'" class="log-terminal">
            <!-- The completed log gets a fresh tail and drops the live subscription. -->
            <RunTerminal :key="live ? 'live' : 'recorded'" :live="live"
                         :project="project" :issue-id="issueId" :run-id="runId"
                         :invocation-id="turn.invocationId" :role="turn.role" :step-id="turn.stepId"
                         :model="turn.participant?.model ?? null" />
          </div>
          <p v-else-if="!runId" class="muted">No run context.</p>
        </v-window-item>
      </v-window>
    </div>
  </div>

  <div v-else class="detail detail--empty">
    <p class="muted">Select a turn to see what was asked and what came back.</p>
  </div>
</template>

<style scoped>
.detail { padding: 10px 14px 12px; display: flex; flex-direction: column; container-type: inline-size; }
.window { overflow: clip; }
.window :deep(.markdown-raw) { max-height: none; overflow: visible; }
.waiting {
  padding: 14px 16px; border-radius: 8px; font-size: .875rem; line-height: 1.5;
  background: rgb(var(--v-theme-surface-variant)); color: rgb(var(--v-theme-on-surface-variant));
}
.window :deep(.markdown-controls button) { border: 0; cursor: pointer; color: rgb(var(--v-theme-muted)); opacity: 1; background: transparent; }
.window :deep(.markdown-controls button[aria-pressed="true"]) { color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .1); }
.detail--empty { display: grid; place-items: center; min-height: 200px; }

.detail__head { flex: none; padding-right: 42px; min-height: 32px; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.detail__title { min-width: 0; max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 1rem; font-weight: 650; text-transform: capitalize; }
.detail__heading { min-width: 0; display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 12px; }
.detail__sub { font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.step-info { flex: none; font-size: .8125rem; }
.step-info summary { cursor: pointer; color: rgb(var(--v-theme-primary)); font-weight: 600; padding-block: 4px; }
.step-info summary span + span { margin-left: 10px; }
.step-info__model { color: rgb(var(--v-theme-muted)); font-weight: 400; }
.step-info__findings { color: rgb(var(--v-theme-warning)); }
.step-info[open] summary { position: sticky; top: var(--step-top, 60px); z-index: 1; background: rgb(var(--v-theme-surface)); }

.facts { margin: 8px 0 2px; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 250px), 1fr)); gap: 2px 20px; }
.facts__row { display: flex; gap: 10px; font-size: 0.8125rem; min-width: 0; }
.facts__row dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
.facts__row--mono code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.6875rem; }
.facts__row dt { flex: none; min-width: 4.75rem; color: rgb(var(--v-theme-muted)); }
.facts__dim { color: rgb(var(--v-theme-muted)); margin-left: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; }
.facts--mono dd { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; }
.facts__note { display: block; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); margin-top: 2px; }

.wrap { overflow-wrap: anywhere; }

.section { font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: rgb(var(--v-theme-muted)); margin: 14px 0 6px; }

.finding { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; font-size: 0.8125rem; padding: 4px 0; }
.finding__id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.finding__text { flex: 1; min-width: 12rem; }
.finding__at { font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }

.additions { margin-bottom: 8px; overflow-wrap: anywhere; color: rgb(var(--v-theme-primary)); }
.additions summary, .handoff summary { cursor: pointer; font-size: 0.8125rem; font-weight: 550; }
.detail__content { margin-top: 4px; }
.tabs {
  position: sticky; top: var(--step-top, 60px); z-index: 1; margin-bottom: 8px;
  color: rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-surface));
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), .13);
}
.tabs :deep(.v-tab:not(.v-tab--selected)) { color: rgb(var(--v-theme-muted)); }
@container (max-width: 465px) {
  .tabs :deep(.v-tab) { min-width: 0; padding-inline: 5px; font-size: .8125rem; flex: 1 1 auto; }
  .detail__head { padding-right: 46px; }
  .detail__heading { display: block; }
  .step-info__model { display: none; }
}
@container (max-width: 320px) {
  .tabs :deep(.v-tab) { padding-inline: 2px; font-size: .75rem; }
}
@media (max-width: 600px) {
  .detail { padding: 8px; }
}

.appended { margin: 6px 0 8px 1rem; font-size: 0.75rem; color: rgb(var(--v-theme-muted)); }
.appended code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.muted { overflow-wrap: anywhere; font-size: 0.8125rem; color: rgb(var(--v-theme-muted)); margin-bottom: 8px; }
</style>
