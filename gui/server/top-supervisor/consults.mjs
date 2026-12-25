// Top-level supervisor part: consults of the panel it asked for.
import { isOpen } from './questions.mjs'

export function consultsPart (ts) {
  /**
   * One consult of the panel, in the background: the supervisor's own question
   * (`consult`), whose result wakes it as a `consult-result` event, or the plain
   * wording of a reserved question (`questionId`), attached to that question.
   * The panel records as it goes and answers a repeated request from its record,
   * so a consult interrupted by a restart is simply run again (rearmConsults).
   */
  function runConsult (c) {
    const done = (result, error = null) => ts.serial(async () => {
      // A New session archived the state this consult belonged to: its result is nobody's news.
      if (!(ts.state.consults ?? []).includes(c)) return
      c.status = error ? 'failed' : 'done'
      c.outcome = error ? 'unavailable' : result.outcome
      c.result = error ? { reason: String(error.message ?? error).slice(0, 400) }
        : { id: result.id, outcome: result.outcome, answer: result.answerText ?? null, conditions: result.conditions ?? [], reason: result.reason ?? null, brief: result.brief ?? null, costUsd: result.costUsd ?? null, dissent: result.dissent ?? [],
            positions: (result.opinions ?? []).filter((o, i, all) => all.findLast((x) => x.seat === o.seat) === o).map((o) => ({ seat: o.seat, model: o.model, verdict: o.verdict ?? null, choice: o.choice ?? null, answer: o.answer ?? null, confidence: o.confidence ?? null, reasoning: o.reasoning ?? null, error: o.error?.message ?? null })) }
      if (c.questionId) {
        const q = (ts.state.questions ?? []).find((x) => x.id === c.questionId)
        if (q && isOpen(q) && c.result.brief) { q.brief = c.result.brief; ts.emit({ type: 'question', questionId: q.id }) }
      } else {
        ts.state.queue.push({ type: 'consult-result', consultId: c.id, project: c.project, issueId: c.issueId, question: c.question, outcome: c.outcome, answer: c.result.answer ?? null, conditions: c.result.conditions ?? [], reason: c.result.reason ?? null,
          positions: c.result.positions ?? [], brief: c.result.brief ?? null, ...(c.result.dissent?.length ? { dissent: c.result.dissent } : {}),
          next: c.outcome === 'resolved' ? `${c.result.dissent?.length ? 'the panel decided this by majority after its last round (dissent names who chose otherwise)' : 'every seat of the panel that was asked chose this answer'}: act on it within your authority and record it with add_note` : 'not settled: decide from the positions if you can defend the choice, otherwise ask_operator with kind undecided and this consultId' })
      }
      await ts.save()
      if (!c.questionId) ts.kick()
    }).catch((error) => console.error('supervisor consult could not be recorded', error))
    Promise.resolve()
      .then(() => ts.tools.consult({ key: `supervisor:${c.id}`, mode: c.mode, question: c.question, recommendation: c.recommendation, reason: c.reason, project: c.project, issueId: c.issueId, runId: c.runId, ...(c.seats ? { seats: c.seats } : {}) }))
      .then((result) => done(result), (error) => done(null, error))
  }

  /** Consults a restart interrupted are asked again; the panel resumes each from its record. */
  function rearmConsults () {
    if (!ts.tools.consult) return
    for (const c of ts.state.consults ?? []) if (c.status === 'running') runConsult(c)
  }

  return { runConsult, rearmConsults }
}
