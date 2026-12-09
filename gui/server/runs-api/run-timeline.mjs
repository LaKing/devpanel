// runs-api part: the run's turns as a timeline, and the turns asked and not yet answered.
import { LIVE_STATUSES } from '../supervisor.mjs'

export function runTimeline (run, { outputs, prompts, snapshot, stepsOnDisk, currentRevision }) {
  return run.steps.map((step) => {
    const output = outputs[step.number] ?? null
    const prompt = prompts[step.invocationId] ?? null
    const participant = snapshot?.participants?.[step.role] ?? null
    const review = output?.contract === 'reviewResult' && output.valid ? output.output : null

    return {
      number: step.number,
      slug: step.slug,
      stepId: step.stepId,
      role: step.role,
      phase: step.phase,
      round: step.round,
      attempt: step.attempt,
      invocationId: step.invocationId,
      // A repair is a restatement of the same turn, not a new one.
      isRepair: step.attempt > 1,
      // Agent time: asked → answered. Deliberately excludes the persistence that
      // follows, which is devpanel's work rather than the model's.
      timing: {
        startedAt: step.startedAt ?? null,
        endedAt: step.endedAt ?? null,
        durationMs: step.durationMs ?? null,
        unknownReason: step.durationUnknown ?? null
      },
      participant: participant && {
        model: participant.model?.id ?? null,
        wireModel: participant.model?.wire ?? null,
        harness: participant.model?.harness ?? null,
        profile: participant.model?.profile ?? null,
        effort: participant.effort ?? null
      },
      session: run.participants[step.role]?.session?.id ?? null,
      prompt: prompt && {
        source: prompt.source,
        appended: prompt.appended ?? [],
        rendered: prompt.rendered,
        at: prompt.at
      },
      hasResponse: stepsOnDisk.has(step.number),
      output: output && { contract: output.contract, valid: output.valid, error: output.error ?? null, value: output.output ?? null, adopted: Boolean(output.adopted) },
      verdict: review?.verdict ?? null,
      findings: review?.findings ?? [],
      revision: step.revision ?? null,
      // Evidence is only evidence for the revision it names.
      appliesToCurrentRevision: step.revision ? step.revision === currentRevision : null,
      usage: step.usage ?? null,
      // Operator instructions this turn's prompt carried (coordinator chat).
      instructions: step.instructions ?? []
    }
  })
}

export function activeInvocations (run) {
  // An in-flight invocation is not streamed text — it is simply a turn that has
  // been asked and has not answered.
  return Object.entries(run.participants)
    .filter(([, p]) => LIVE_STATUSES.includes(run.status) && p.pendingInvocation)
    .map(([role, p]) => ({
      role,
      stepId: p.pendingInvocation.cursor?.stepId ?? null,
      round: p.pendingInvocation.cursor?.round ?? null,
      attempt: p.pendingInvocation.cursor?.attempt ?? null,
      invocationId: p.pendingInvocation.invocationId,
      startedAt: p.pendingInvocation.startedAt,
      state: p.state,
      // Liveness, as last persisted. Never a claim of progress.
      activity: p.pendingInvocation.activity ?? null
    }))
}
