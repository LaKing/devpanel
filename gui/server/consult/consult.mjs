import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { DEFAULT_CONFIG_ROOT } from '../config/host-config.mjs'
import { hostSettings } from '../config/host-settings.mjs'
import { canonical } from '../decisions/index.mjs'
import { fencePolicy } from '../runtime/confinement-policy.mjs'
import { writeJson } from '../runtime/persistence.mjs'
import { loadPanel, resolveSeats, seatsFor } from './panel.mjs'
import { briefPrompt, decidePrompt, reconcilePrompt } from './prompt.mjs'
import { consultRoots } from './roots.mjs'
import { answerText, briefFor, judge, nextOptions, optionsFor } from './rule.mjs'
import { sha, readJson } from './consult/basics.mjs'
import { opinionsPart } from './consult/opinions.mjs'
import { turnsPart } from './consult/turns.mjs'
import { settlePart } from './consult/settle.mjs'

/*
 * The consult panel (docs/consult.md): a question is put to the panel's senior
 * seats (one to three, whichever are occupied), which read everything
 * read-only, before it reaches a person.
 *
 * Called by the engine for a run's questions and by the top-level supervisor
 * for its own. It decides nothing about runs: it returns `resolved` with the
 * agreed answer, `escalated` with the question written for a person, or
 * `unavailable`, and the caller acts as its own rules say.
 *
 * Everything is recorded under `<callerDir>/consults/<id>/` as it happens and
 * `result.json` is written before the result is returned, so a caller that
 * replays (a run after a crash) reads the record and never asks twice. The id
 * is the hash of the caller's key, the question and the mode: the same question
 * is one consult however often it is put.
 */

const HARNESS_DIR = () => process.env.DEVPANEL_HARNESS_DIR ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..', 'harness')
const PANEL_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')

// The asker's own seats are part of the identity only when it named some: the same question put to other models is
// another consult, and a consult asked of the panel's own seats keeps the id it always had.
export const consultId = ({ key, question, mode = 'decide', seats = null }) => sha(canonical({ key: key ?? null, question, mode, ...(seats && Object.keys(seats).length ? { seats } : {}) })).slice(0, 16)

/** The fence of one seat turn: every root read-only, the scratch writable, credentials masked. Null when this host runs no fence. */
function defaultFence ({ roots, scratchDir }) {
  if (fencePolicy().mode !== 'fence') return null
  return { cwd: roots.cwd, writable: [scratchDir], readOnly: roots.roots.map((r) => r.alias ?? r.path), entries: [], masks: roots.masks, panelRoot: PANEL_ROOT }
}

/**
 * @param spending      () => ({ ledger, admit }) | null — the spending ledger and its gate (top-supervisor.mjs decisionSpending)
 * @param availability  the host's model availability store, or null
 * @param loadRoster    () => Map of roster entries
 * @param relatedOf     (project) => further project ids a consult on it may read
 * @param filesOf       (project) => [{ path, what }] single files it may read as well (the project's configuration)
 * @param buildFence    ({ roots, scratchDir }) => fence spec | null; null means no proved read access, so no consult
 */
export function createConsult ({
  root = DEFAULT_CONFIG_ROOT,
  loadPanelConfig = () => loadPanel({ root }),
  loadRoster = async () => (await (await import('../config/load.mjs')).loadConfig({ root })).roster,
  relatedOf = async () => [],
  filesOf = async () => [],
  loadAdapter = (harness) => import(pathToFileURL(path.join(HARNESS_DIR(), `${harness}.mjs`)).href),
  rootsFor = consultRoots,
  buildFence = defaultFence,
  spending = () => null,
  availability = null,
  language = () => hostSettings().operatorLanguage,
  clock = { now: () => Date.now(), iso: () => new Date().toISOString() }
} = {}) {
  // What this function shares with its parts (./consult/): parameters first, then its own state and functions,
  // then each part's (installed below, before the set-up code that calls them). A part reads all of it as `cs.name`.
  const cs = { root, loadAdapter, buildFence, spending, availability, clock }
  cs.validateOpinion = null

  // Admission reads the ledger's usage and the reservation changes it: the
  // seats of a round start together, so each must see the others' reservations
  // or all pass on the last dollars. One at a time through this chain.
  cs.admitting = Promise.resolve()

  Object.assign(cs, opinionsPart(cs), turnsPart(cs), settlePart(cs))
  const { seatTurn, unsettledSeats, settleConsult, ensureRound } = cs

  /** Consults in flight in this process, by their record directory. */
  const running = new Map()

  const summary = (turns) => turns.map((t) => ({
    seat: t.seat, model: t.model, effort: t.effort, round: t.round,
    ...(t.opinion ? { verdict: t.opinion.verdict, choice: t.opinion.choice ?? null, answer: t.opinion.answer ?? null, conditions: t.opinion.conditions ?? [], confidence: t.opinion.confidence, reasoning: t.opinion.reasoning, evidence: t.opinion.evidence ?? [], ownerReason: t.opinion.ownerReason ?? null } : { error: t.error })
  }))

  return {
    /** The panel as configured now, or null. */
    panel: loadPanelConfig,

    /** The seats of this request's consult not yet settled (unsettledSeats): a caller never finalizes past them. */
    async unsettled (request, { callerDir }) {
      return unsettledSeats(path.join(callerDir, 'consults', consultId(request)))
    },

    /** A recorded result for this request, or null: what a caller reads before deciding whether to ask. */
    async recorded (request, { callerDir }) {
      const dir = path.join(callerDir, 'consults', consultId(request))
      const result = await readJson(path.join(dir, 'result.json'))
      // A caller that reads the record instead of consulting (the engine) still
      // keeps the route open to a seat violation not yet acknowledged.
      if (result) await settleConsult(dir)
      return result
    },

    /**
     * @param request   { key, mode: 'decide' | 'brief', question, reason?, recommendation?, options?, category?, askedBy?, project, issueDir?, worktree?,
     *                    seats?: { '<seat>': { model, effort? } | null } the asker's own choice over the panel's seats (panel.mjs seatsFor) }
     * @param callerDir where the caller keeps its records (a run's directory, the supervisor's)
     * @returns { id, outcome: 'resolved' | 'escalated' | 'unavailable', answer?, answerText?, choice?, conditions?, opinions, brief?, reason?, rounds, costUsd, costUnknown, durationMs, replayed }
     */
    async consult (request, options = {}) {
      const { callerDir } = options
      if (!callerDir || !path.isAbsolute(callerDir)) throw new Error('a consult needs an absolute directory to be recorded in')
      if (typeof request?.question !== 'string' || !request.question.trim()) throw new Error('a consult needs a question')
      if (!request.project) throw new Error('a consult names the project it concerns')
      // Two callers with the same question share one consult: the second waits for
      // the first and reads its record, instead of running the seats over each
      // other's files. (One panel process per installation; the command line
      // records under another caller key.)
      const dir = path.join(callerDir, 'consults', consultId({ ...request, mode: request.mode === 'brief' ? 'brief' : 'decide' }))
      while (running.has(dir)) await running.get(dir).catch(() => {})
      const mine = this.consultOnce(request, options).finally(() => running.delete(dir))
      running.set(dir, mine)
      return mine
    },

    async consultOnce (request, { callerDir, signal = null } = {}) {
      const mode = request.mode === 'brief' ? 'brief' : 'decide'
      const id = consultId({ ...request, mode })
      const dir = path.join(callerDir, 'consults', id)
      const existing = await readJson(path.join(dir, 'result.json'))
      if (existing) { await settleConsult(dir); return { ...existing, replayed: true } }

      const started = clock.now()
      const base = { id, mode, key: request.key ?? null, question: request.question, project: request.project, askedAt: clock.iso() }
      const turns = []
      const finish = async (result, { record = true } = {}) => {
        const priced = turns.filter((t) => typeof t.costUsd === 'number')
        // A seat whose interrupted turn could not be checked yet keeps the consult
        // open, however this attempt ends (a seat turn, or an early return such as
        // the roster failing): nothing is cached, and the caller is told so.
        const unsettled = await unsettledSeats(dir)
        const pendingRecovery = turns.some((t) => t.pendingRecovery) || unsettled.length > 0
        const full = { ...base, ...result, opinions: summary(turns), rounds: Math.max(0, ...turns.map((t) => t.round)),
          costUsd: priced.length ? priced.reduce((s, t) => s + t.costUsd, 0) : null, costUnknown: turns.some((t) => t.costUnknown),
          durationMs: clock.now() - started, recordedAt: clock.iso(), ...(pendingRecovery ? { pendingRecovery: true, unsettled } : {}) }
        if (record && !pendingRecovery) await writeJson(path.join(dir, 'result.json'), full)
        return { ...full, replayed: false }
      }
      const unavailable = (reason, options) => finish({ outcome: 'unavailable', reason }, options)

      // Nothing configured, or switched off: the question goes on as it did before
      // the panel existed, and is not recorded, so enabling the panel later asks it.
      let panel
      try { panel = await loadPanelConfig() } catch (error) { return unavailable(`the panel's configuration is invalid: ${error.message}`, { record: false }) }
      if (!panel) return unavailable('no consult panel is configured', { record: false })
      if (!panel.enabled) return unavailable('the consult panel is switched off', { record: false })

      if (!await readJson(path.join(dir, 'request.json'))) await writeJson(path.join(dir, 'request.json'), { ...request, mode, id, panel: { hash: panel.hash, seats: seatsFor(panel, request.seats ?? null).seats } })

      // Every occupied seat must be usable for a decision; the question for a person is written by the first that is.
      const { seats, problems } = await resolveSeats(panel, { roster: await loadRoster(), availability, overrides: request.seats ?? null })
      const needed = mode === 'brief' ? seats.slice(0, 1) : seats
      if (mode === 'brief' ? !needed.length : problems.length || !needed.length) return unavailable(problems.join('; ') || 'no seat of the panel is occupied')

      let roots
      try {
        roots = await rootsFor({ project: request.project, issueDir: request.issueDir ?? null, worktree: request.worktree ?? null, related: await relatedOf(request.project), files: await filesOf(request.project), panel })
      } catch (error) { return unavailable(error.message) }
      if (roots.refused?.length) await writeJson(path.join(dir, 'roots.json'), { granted: roots.roots, masks: roots.masks, refused: roots.refused })

      let options = optionsFor(request)
      const common = { dir, roots, panel, signal }
      const scratchNote = 'a temporary directory named in your environment as DEVPANEL_SCRATCH_DIR'
      const promptArgs = { request, roots: roots.roots, scratchDir: scratchNote, language: language() }

      if (mode === 'brief') {
        await ensureRound(dir, 1)
        const turn = await seatTurn({ ...common, seat: needed[0], round: 1, prompt: briefPrompt({ ...promptArgs, options }), session: null, options, brief: true })
        turns.push(turn)
        if (signal?.aborted) throw Object.assign(new Error('the consult was cancelled'), { name: 'AbortError' })
        if (!turn.opinion) return unavailable(`${turn.seat}: ${turn.error?.message ?? 'no opinion'}`)
        return finish({ outcome: 'escalated', reason: 'reserved to a person', brief: briefFor([turn], 'the decision is reserved to a person') })
      }

      // Three occupied seats: the third is the tie-breaker. Two that agree are already the majority, so it is asked
      // only once the first two differ, and then blind, in the same round, like the others were.
      let asked = needed.length === 3 ? needed.slice(0, 2) : needed
      let previous = null
      for (let round = 1; round <= panel.maxRounds; round++) {
        await ensureRound(dir, round)
        // A second round shows a seat the others' opinions: a single seat has none to be shown.
        const last = round === panel.maxRounds || needed.length === 1
        const ask = (seats) => Promise.all(seats.map((seat) => {
          const mine = previous?.find((t) => t.seat === seat.seat)
          const others = previous?.filter((t) => t.seat !== seat.seat) ?? []
          const prompt = mine ? reconcilePrompt({ options, others, language: language(), last, seats: needed.length }) : decidePrompt({ ...promptArgs, options, others: seats === asked ? asked.length - 1 : needed.length - 1 })
          return seatTurn({ ...common, seat, round, prompt, session: mine?.session ?? null, options, brief: false })
        }))
        let current = await ask(asked)
        turns.push(...current)
        if (signal?.aborted) throw Object.assign(new Error('the consult was cancelled'), { name: 'AbortError' })
        let verdict = judge(options, current, { last: last && asked.length === needed.length })
        if (verdict.outcome === 'undecided' && asked.length < needed.length) {
          const joined = await ask(needed.slice(asked.length))
          turns.push(...joined)
          if (signal?.aborted) throw Object.assign(new Error('the consult was cancelled'), { name: 'AbortError' })
          current = [...current, ...joined]
          asked = needed
          verdict = judge(options, current, { last })
        }
        if (verdict.outcome === 'resolved') return finish({ outcome: 'resolved', choice: verdict.choice, answer: verdict.answer, conditions: verdict.conditions, answerText: answerText(verdict), ...(verdict.dissent?.length ? { dissent: verdict.dissent } : {}) })
        if (verdict.outcome === 'unavailable') return unavailable(`${verdict.why}: ${current.filter((t) => !t.opinion).map((t) => `${t.seat}: ${t.error?.message}`).join('; ')}`)
        if (verdict.outcome === 'escalated' || last) return finish({ outcome: 'escalated', reason: verdict.why, brief: briefFor(current, verdict.why) })
        options = nextOptions(options, current)
        previous = current
      }
      return unavailable('the panel allows no round')
    }
  }
}
