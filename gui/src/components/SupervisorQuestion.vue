<script setup>
import { inject, ref, watch } from 'vue'

import { api } from '@/api'
import { createSeq } from '@/freshness'
import { actorName, proxyUser, rememberedActor } from '@/identity'
import QuestionBrief from '@/components/QuestionBrief.vue'

/*
 * One question the top-level supervisor put to the operator (ask_operator).
 * The answer is recorded in the supervisor's state and reaches it as an
 * operator-answer event; a closed question takes exactly one of its options.
 */
const props = defineProps({ question: { type: Object, required: true }, compact: { type: Boolean, default: false } })
const emit = defineEmits(['answered'])
const text = ref('')
const actor = ref(rememberedActor())
const sending = ref(false)
const error = ref('')
/* On the issue page the answer goes through the page's guard, and a refusal is said on the page:
   this component is gone once the page refreshes without the question. */
const freshness = inject('issueFreshness', null)
const seq = createSeq()

// Attention rows carry the original question as headline. The supervisor
// and issue views receive question instead. Validate the text and all choices.
const wording = q => q.question ?? q.headline
const signature = q => JSON.stringify([wording(q), q.options ?? []])
watch(() => signature(props.question), () => { text.value = ''; error.value = '' })

async function send (choice = null) {
  if (sending.value) return
  const answer = (choice ?? text.value).trim()
  if (!answer || !actorName(actor.value)) { error.value = 'An answer and your name are both required.'; return }
  sending.value = true
  const id = props.question.id ?? props.question.questionId
  const shown = signature(props.question)
  const name = actorName(actor.value)
  const stillOpen = (open) => open.find((q) => (q.id ?? q.questionId) === id) ?? null
  try {
    if (freshness) {
      // Read the open questions again under the page's guard: answer only the one shown, still open, still asking the same.
      const r = await freshness.guard({
        label: 'Answer the supervisor',
        runId: null,
        source: () => freshness.ownRead(seq, 'supervisor-questions', () => api.supervisorQuestions()),
        offered: () => true,
        verify: (open) => {
          const still = stillOpen(open)
          if (!still) return 'This question was answered or withdrawn meanwhile. Nothing was sent.'
          return signature(still) === shown || 'The question changed since it was shown; read it again. Nothing was sent.'
        }
      }, () => api.answerSupervisorQuestion(id, answer, name))
      if (r.sent) { text.value = ''; error.value = '' }
      emit('answered')
      return
    }
    const still = stillOpen(await api.supervisorQuestions())
    if (!still || signature(still) !== shown) {
      error.value = still ? 'The question changed since it was shown; read it again. Nothing was sent.' : 'This question was answered or withdrawn meanwhile. Nothing was sent.'
      emit('answered')
      return
    }
    await api.answerSupervisorQuestion(id, answer, name)
    text.value = ''; error.value = ''
    emit('answered')
  } catch (e) { error.value = e.message } finally { sending.value = false }
}
</script>

<template>
  <div class="squestion">
    <div class="squestion__head">
      <strong>The supervisor asks</strong>
      <RouterLink v-if="question.project && question.issueId" :to="`/projects/${question.project}/${question.issueId}`">{{ question.issueId }}</RouterLink>
      <span v-else-if="question.project" class="muted">{{ question.project }}</span>
      <time v-if="question.at || question.since" class="muted">{{ new Date(question.at ?? question.since).toLocaleString() }}</time>
    </div>
    <!-- The consult panel's wording for a person first; the supervisor's own stays below it. -->
    <QuestionBrief v-if="question.brief" :brief="question.brief" :consult="question.consult"
                   :show-question="!compact" :selectable="!question.options?.length && !sending" @choose="text = $event" />
    <details v-if="question.brief" class="squestion__own">
      <summary>In the supervisor's words</summary>
      <p class="squestion__text">{{ wording(question) }}</p>
    </details>
    <p v-else-if="!compact" class="squestion__text">{{ wording(question) }}</p>
    <div v-if="!proxyUser || question.options?.length" class="squestion__row">
      <v-text-field v-if="!proxyUser" v-model="actor" :disabled="sending" label="Your name" density="compact" variant="outlined" hide-details class="squestion__actor" />
      <template v-if="question.options?.length">
        <v-btn v-for="option in question.options" :key="option" size="small" variant="tonal" color="primary" :loading="sending" @click="send(option)">{{ option }}</v-btn>
      </template>
    </div>
    <div v-if="!question.options?.length" class="squestion__row">
      <v-textarea v-model="text" :disabled="sending" label="Answer" rows="1" auto-grow density="compact" variant="outlined" hide-details />
      <v-btn size="small" variant="flat" color="primary" :loading="sending" @click="send()">Answer</v-btn>
    </div>
    <p v-if="error" class="squestion__error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.squestion { display: flex; flex-direction: column; gap: 12px; padding: 14px; border-radius: 10px; border: thin solid rgba(var(--v-theme-primary), .22); background: rgba(var(--v-theme-primary), .035); font-size: .875rem; overflow-wrap: anywhere; }
.squestion__head { display: flex; gap: 4px 10px; align-items: baseline; flex-wrap: wrap; font-size: .8125rem; }
.squestion__head time { margin-left: auto; color: rgb(var(--v-theme-muted)); }
.squestion__own { font-size: .8125rem; }
.squestion__own summary { color: rgb(var(--v-theme-primary)); }
.squestion :deep(.brief) { background: none; padding: 0; border: 0; }
.squestion__text { white-space: pre-wrap; margin: 0; overflow-wrap: anywhere; }
.squestion__row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.squestion__actor { max-width: 200px; }
.squestion__row .v-textarea { flex: 1 1 12rem; min-width: 0; }
.squestion__error { color: rgb(var(--v-theme-error)); font-size: 13px; margin: 0; }
</style>
