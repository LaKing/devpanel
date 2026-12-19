<script setup>
import { inject } from 'vue'
import OwnerInput from '@/components/OwnerInput.vue'
import QuestionBrief from '@/components/QuestionBrief.vue'
import { proxyUser } from '@/identity'

const { run, playbookTitle, answerText, answerActor, answerSending, project, issueId, shown, alertTarget, explanation, statusOpen, statusIsLong, isPreflighting, load, sendAnswer } = inject('issuePage')
</script>

<template>
  <div v-show="shown('status')" :class="['status', `status--${explanation.tone}`]">
    <div class="status__top">
      <v-progress-circular v-if="explanation.tone === 'progress'" indeterminate size="16" width="2" color="primary" />
      <div class="status__headline">{{ explanation.headline }}</div>
    </div>
    <p v-if="explanation.detail" :class="['status__detail', { 'is-clamped': statusIsLong && !statusOpen }]">{{ explanation.detail }}</p>
    <pre v-if="explanation.cause" class="status__cause">{{ explanation.cause }}</pre>

    <ul v-if="explanation.unmet?.length" class="status__unmet">
      <li v-for="(u, i) in explanation.unmet" :key="i" :class="{ 'is-clamped': statusIsLong && !statusOpen }">
        <strong v-if="u.id">{{ u.id }}</strong><span v-if="u.id && u.text"> · </span>{{ u.text ?? 'not met' }}
      </li>
    </ul>
    <button v-if="statusIsLong" type="button" class="status__more" @click="statusOpen = !statusOpen">
      {{ statusOpen ? 'Show less' : 'Show the full reasoning' }}
    </button>

    <!-- What a triage's autoStart did when the run ended (auto-start.mjs). -->
    <div v-if="run.autoStart" class="status__suggest" data-testid="auto-start">
      <template v-if="run.autoStart.startedRunId">
        <strong>Started {{ playbookTitle(run.autoStart.playbook) }}</strong>
        <span class="muted"> — run {{ run.autoStart.startedRunId }}, as this triage recommended</span>
      </template>
      <template v-else-if="run.autoStart.refusal">
        <strong>{{ playbookTitle(run.autoStart.playbook) }} was not started</strong>
        <span class="status__suggest-why" :title="run.autoStart.refusal.message"> — {{ run.autoStart.refusal.message }}</span>
      </template>
      <template v-else>
        <strong>Nothing started automatically</strong>
        <span class="muted"> — {{ run.autoStart.reason?.startsWith('verdict:') ? `the triage verdict was ${run.autoStart.reason.slice(8)}` : run.autoStart.reason }}</span>
      </template>
    </div>
    <!-- What triage advised doing with the issue: a suggestion, never an action. -->
    <div v-if="run.triageSuggestion?.action" class="status__suggest">
      <strong>Triage suggests: {{ run.triageSuggestion.label }}</strong>
      <span v-if="run.triageSuggestion.source === 'operator'" class="muted"> (set by an operator)</span>
      <span v-if="run.triageSuggestion.reason" class="status__suggest-why" :title="run.triageSuggestion.reason"> — {{ run.triageSuggestion.reason }}</span>
    </div>

    <!-- A paused run asked a question. Nothing is in flight; the answer is
         recorded as a step of its own and the run goes on from it. -->
    <div v-if="run.status === 'paused' && run.pause && !['manual', 'full-verification'].includes(run.pause.kind) && !run.journal?.recoveryRequired" class="answer" data-alert-action="answer" :class="{ 'alert-focus': alertTarget?.target === 'answer' && alertTarget.state === 'waiting' }">
      <!-- The consult panel's wording of the question for a person; an option fills the answer. -->
      <QuestionBrief v-if="run.pause.brief" :brief="run.pause.brief" :selectable="!run.pause.options?.length && !answerSending" :consult="run.pause.consult" @choose="answerText = $event" />
      <v-text-field v-if="!proxyUser" v-model="answerActor" label="Your name" density="compact"
                    variant="outlined" hide-details class="answer__actor" />
      <div v-if="run.pause.options" class="answer__options">
        <v-btn v-for="option in run.pause.options" :key="option" size="small" variant="tonal"
               color="primary" :loading="answerSending" @click="sendAnswer(option)">{{ option }}</v-btn>
      </div>
      <template v-else>
        <v-textarea v-model="answerText" label="Answer" rows="3" auto-grow density="compact"
                    variant="outlined" hide-details />
        <v-btn size="small" variant="flat" color="primary" :loading="answerSending" @click="sendAnswer()">
          Send answer and continue
        </v-btn>
      </template>
    </div>

    <!-- Triage asked the owner before starting; the run has ended and holds nothing. -->
    <OwnerInput v-if="run.ownerInput && !run.ownerInput.answer" :project="project" :issue-id="issueId" :run="run" data-alert-action="owner-input" :class="{ 'alert-focus': alertTarget?.target === 'owner-input' && alertTarget.state === 'waiting' }" @answered="load()" />

    <p v-if="explanation.next || explanation.kept" class="status__next">
      {{ [explanation.kept, explanation.next].filter(Boolean).join(' ') }}
    </p>

    <p v-if="run.pauseRequested" class="status__note" role="status">{{ isPreflighting ? 'Pausing after setup finishes…' : 'Pausing after the current turn…' }}</p>
  </div>
</template>

<style scoped>
/* ---- the status card: tone is a coloured edge, the words carry the meaning */
.status { margin: 0 16px 12px; padding: 10px 14px; border-left: 4px solid rgba(var(--v-theme-on-surface), 0.2); border-radius: 4px; background: rgba(var(--v-theme-on-surface), 0.025); }
.status--neutral { margin-top: 14px; }
.status--progress { border-left-color: rgb(var(--v-theme-primary)); }
.status--waiting { border-left-color: rgb(var(--v-theme-info)); }
.status--success { border-left-color: rgb(var(--v-theme-success)); }
.status--warning { border-left-color: rgb(var(--v-theme-warning)); }
.status--error { border-left-color: rgb(var(--v-theme-error)); }
.status__top { display: flex; flex-wrap: wrap; overflow-wrap: anywhere; align-items: center; gap: 10px; }
.status__headline { font-size: 1.0625rem; font-weight: 650; line-height: 1.35; }
.status__detail { margin-top: 8px; font-size: 0.875rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.status__cause {
  margin-top: 8px; padding: 8px 10px; border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere;
  background: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 5%, transparent);
}
.status__unmet { margin: 6px 0 0; padding-left: 1.1rem; font-size: 0.8125rem; line-height: 1.5; }
.status__unmet li { margin-bottom: 2px; overflow-wrap: anywhere; }
/* Coordinator reasoning can run to a page; the gist is the first lines. */
.status__detail.is-clamped { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.status__unmet li.is-clamped { display: -webkit-box; -webkit-line-clamp: 1; line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
.status__more { margin-top: 6px; padding: 0; border: 0; background: none; color: rgb(var(--v-theme-primary)); font: inherit; font-size: 0.8125rem; cursor: pointer; }
.status__next { margin-top: 6px; font-size: 0.8125rem; line-height: 1.5; opacity: 0.75; }
.status__suggest { margin-top: 8px; font-size: 0.8125rem; line-height: 1.5; overflow-wrap: anywhere; }
.status__suggest-why { opacity: 0.75; }


.status__note { margin-top: 8px; font-size: 0.75rem; opacity: 0.6; }

.answer { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.answer__actor { max-width: 260px; }
.answer__options { display: flex; flex-wrap: wrap; gap: 8px; }
.answer .v-btn { align-self: flex-start; }
.muted { font-size: 0.8125rem; opacity: 0.6; }
.alert-focus { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 4px; border-radius: 6px; }
</style>
