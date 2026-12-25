// Top-level supervisor part: its open questions to the operator, and withdrawing the ones events have settled.
import { live } from './basics.mjs'

/** Neither answered nor withdrawn: the one test of what still waits for a person. */
export const isOpen = (q) => !q.answer && !q.withdrawn

// These leave work on the issue, so its questions may still matter.
const UNDECIDED = ['partially-resolved', 'not-resolved']

// Characters of a question the prompt repeats: enough to recognise it, the whole text is in the session.
const PROMPT_TEXT = 400

const after = (at, asked) => !at || Date.parse(at) > Date.parse(asked)

/**
 * Why events since it was asked have settled a question, or null while it stands. `standing` is the issue as
 * tools.issueStanding reads it. Only what the records state counts; a cause that went away outside them is the
 * supervisor's to notice (withdraw_question). A question asked about an issue already decided stands: it was
 * asked knowing that.
 */
export function settledBy (q, standing) {
  if (!standing) return null
  if (standing.deleted) return 'its issue was deleted'
  if (standing.archived && after(standing.archivedAt, q.at)) return 'its issue was archived'
  const d = standing.disposition
  if (d && !UNDECIDED.includes(d.value) && d.at && after(d.at, q.at)) return `its issue was decided: ${d.value}`
  if (!q.run) return null
  const named = standing.runs.find((r) => r.runId === q.run.runId)
  if (named?.status === 'completed') return `run ${q.run.runId}, which it was about, has completed`
  const later = standing.runs.find((r) => r.runId !== q.run.runId && r.startedAt && after(r.startedAt, q.at) && r.status === 'completed' && r.result === 'delivered')
  return later ? `run ${later.runId} delivered this issue's work since` : null
}

export function questionsPart (ts) {
  const openQuestions = () => (ts.state.questions ?? []).filter(isOpen)

  function withdraw (q, { by, reason }) {
    q.withdrawn = { at: new Date().toISOString(), by, reason }
    ts.message('system', `Question withdrawn (${reason}): ${q.question.slice(0, 200)}`, { questionId: q.id })
  }

  /** What each prompt says is still open, so the supervisor can withdraw what no longer needs a person. */
  const questionsForPrompt = () => {
    const open = openQuestions()
    return open.length ? { openQuestions: open.map((q) => ({ questionId: q.id, at: q.at, project: q.project, issueId: q.issueId, question: q.question.slice(0, PROMPT_TEXT) })) } : {}
  }

  /** The run a question names, as it stood when asked. A live run's own ending is not an answer, so it is not kept. */
  async function runOfQuestion (project, issueId, runId) {
    if (!project || !issueId || !runId) return null
    const run = await ts.tools.getRun(project, issueId, runId).catch(() => null)
    return run && ![...live, 'completed'].includes(run.status) ? { runId, status: run.status } : null
  }

  let checking = null

  /**
   * Withdraw every open question its issue's records have settled, in any status of the supervisor: a stopped
   * one is when questions go stale. The issues are read outside the serial chain, so a slow read holds up no
   * operator action, and a question answered meanwhile is left alone. An issue that cannot be read keeps its
   * questions.
   */
  function recheckQuestions () {
    if (!ts.tools.issueStanding || ts.closing) return Promise.resolve()
    // A change that arrives during a check may have been missed by it: one more follows.
    if (checking) { checking.again = true; return checking.done }
    const mine = checking = { again: false }
    mine.done = (async () => {
      do {
        mine.again = false
        const found = []
        for (const q of openQuestions()) {
          if (!q.project || !q.issueId) continue
          const reason = settledBy(q, await ts.tools.issueStanding(q.project, q.issueId, { runs: Boolean(q.run) }).catch(() => null))
          if (reason) found.push([q.id, reason])
        }
        if (!found.length) continue
        await ts.serial(async () => {
          const gone = found.map(([id, reason]) => [openQuestions().find((q) => q.id === id), reason]).filter(([q]) => q)
          if (!gone.length) return
          for (const [q, reason] of gone) withdraw(q, { by: 'devpanel', reason })
          await ts.save()
          for (const [q] of gone) ts.emit({ type: 'question', questionId: q.id })
        })
      } while (mine.again && !ts.closing)
    })().catch((error) => console.error('supervisor questions could not be rechecked', error)).finally(() => { checking = null })
    return mine.done
  }

  return { openQuestions, withdrawQuestion: withdraw, questionsForPrompt, runOfQuestion, recheckQuestions }
}
