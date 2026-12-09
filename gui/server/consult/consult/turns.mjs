// Consult part: one seat turn: its reservation on the spending ledger, the adapter call inside the fence, and the
// record of what the seat said.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { estimateCallCost } from '../../runtime/call-cost.mjs'
import { classifyFailure } from '../../runtime/failure.mjs'
import { writeAtomic, writeJson } from '../../runtime/persistence.mjs'
import { repairPrompt } from '../prompt.mjs'
import { NL, SEAT_INSTRUCTIONS, readJson } from './basics.mjs'

export function turnsPart (cs) {
  function reserveTurn ({ gate, panel, seat, tag }) {
    const turn = cs.admitting.then(async () => {
      const verdict = gate?.admit ? gate.admit({ subject: 'decision', maxCostUsd: panel.maxTurnCostUsd }) : { ok: true }
      if (!verdict.ok) return { refused: verdict.detail ?? verdict.limit ?? 'the spending policy refused the call' }
      if (!gate?.ledger) return { reservation: null }
      const reservation = `consult-${tag}-${crypto.randomUUID()}`
      await gate.ledger.reserve({ id: reservation, subject: 'decision', maxCostUsd: panel.maxTurnCostUsd, meta: { purpose: 'consult', seat: seat.seat, model: seat.model.id } })
      return { reservation }
    })
    cs.admitting = turn.catch(() => {})
    return turn
  }

  /** One adapter call of one seat, on the ledger, never throwing: `{ response, session, usage, costUsd }` or `{ error }`. */
  async function invoke ({ seat, prompt, session, dir, roots, scratchDir, panel, signal, tag, invocationId = `consult-${tag}-${crypto.randomUUID()}` }) {
    const fence = cs.buildFence({ roots, scratchDir })
    if (!fence) return { error: { class: 'environment', message: 'this host runs no seat fence, so read-only access cannot be proved' } }
    const gate = cs.spending()
    const { refused, reservation } = await reserveTurn({ gate, panel, seat, tag })
    if (refused) return { error: { class: 'spending-refused', message: refused } }
    const deadline = AbortSignal.timeout(panel.turnTimeoutMinutes * 60_000)
    const live = path.join(dir, 'live', `${tag}.jsonl`)
    await fs.mkdir(path.dirname(live), { recursive: true })
    let seq = 0
    try {
      const adapter = await cs.loadAdapter(seat.model.harness)
      const result = await adapter.invoke({
        model: seat.model.model, effort: seat.effort, profile: seat.model.profile ?? 'default',
        endpointRef: seat.model.endpointRef ?? null, credentialRef: seat.model.credentialRef ?? null, account: seat.model.account ?? null,
        cwd: roots.cwd, scratchDir, session,
        // The adapters' read seat (a coordinator turn with `access: read`): read
        // tools and a read-only shell inside a proved fence, tool-free otherwise.
        supervisorOnly: true, readOnlyTools: true, hygiene: true, fence,
        tooling: { writesCode: false, allowedRoots: [scratchDir, ...roots.roots.map((r) => r.path).filter((p) => p !== roots.cwd)], allowLiveCheckout: true, networkAccess: false },
        cliHome: path.join(dir, 'cli-homes', seat.seat), ledgerDir: path.join(dir, 'ledger'),
        instructions: SEAT_INSTRUCTIONS, prompt, marker: `consult-${tag}`,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        // The adapters call onOutput(stream, chunk) (harness/shared.mjs); the record has the shape of a run's live file.
        observe: { onOutput: (stream, chunk) => { fs.appendFile(live, JSON.stringify({ seq: seq++, at: cs.clock.iso(), kind: stream, text: String(chunk) }) + NL).catch(() => {}) } },
        meta: { invocationId, role: seat.seat, stepId: 'consult' }
      })
      const usage = result.usage ?? null
      const costUsd = typeof usage?.costUsd === 'number' ? usage.costUsd
        : estimateCallCost(usage, seat.model.pricing ?? null, { resumed: Boolean(session), ownUsage: Boolean(session) })?.usd ?? null
      if (reservation) await gate.ledger.settle({ id: reservation, costUsd: costUsd ?? panel.maxTurnCostUsd, meta: { costKnown: costUsd != null } })
      // A seat that ran without its read tools read nothing: not a second opinion.
      if (result.diagnostics?.access !== 'read') return { error: { class: 'environment', message: `the seat had no read access (${result.diagnostics?.fence?.reason ?? result.diagnostics?.access ?? 'fence not proved'})` }, costUsd, usage }
      return { response: String(result.response ?? ''), session: result.session ?? null, usage, costUsd }
    } catch (error) {
      // A seat that touched the operator's CLI configuration fails as that, cancelled or not.
      const cancelled = signal?.aborted && !error?.integrity
      const failure = cancelled ? { class: 'cancelled' } : deadline.aborted && !error?.integrity ? { class: 'timeout' } : classifyFailure(error)
      // A failed turn that reports its cost is settled at it; one that provably never started is released;
      // anything else stays reserved, the ledger's rule for a charge nobody can state.
      const failedCost = typeof error?.usage?.costUsd === 'number' ? error.usage.costUsd : null
      if (reservation && failedCost != null) await gate.ledger.settle({ id: reservation, costUsd: failedCost, meta: { costKnown: true, failure: failure.class ?? 'runtime' } })
      else if (reservation && error?.started === false) await gate.ledger.release({ id: reservation, reason: `consult ${failure.class ?? 'failure'}: the turn never started` })
      if (failure.class === 'quota' && cs.availability) {
        await cs.availability.recordExhausted({ modelId: seat.model.id, harness: seat.model.harness, reason: `consult: ${error.message}`, retryAfterMs: failure.retryAfterMs ?? null, role: seat.seat }).catch(() => {})
      }
      return { error: { class: failure.class ?? 'runtime', message: cancelled ? 'the consult was cancelled' : failure.class === 'timeout' ? `no answer within ${panel.turnTimeoutMinutes} minutes` : String(error.message ?? error).slice(0, 600), ...(error?.integrity ? { integrity: error.integrity } : {}) }, ...(failedCost != null ? { costUsd: failedCost } : {}) }
    }
  }

  /**
   * One seat's turn of one round, with one repair turn, recorded; a recorded turn is returned as it is.
   * @returns { seat, model, effort, opinion | null, error?, session, costUsd, durationMs }
   */
  async function seatTurn ({ seat, round, prompt, session, options, brief, dir, roots, panel, signal }) {
    const base = path.join(dir, `round-${round}`, seat.seat)
    const recorded = await readJson(`${base}.turn.json`)
    // The copy settlement persisted (it may hold a replayed verdict), so turn.json,
    // the result and its cache say the same.
    if (recorded) { await cs.settleRecorded(base); return (await readJson(`${base}.turn.json`)) ?? recorded }
    const turn = { seat: seat.seat, model: seat.model.id, effort: seat.effort, round, opinion: null, session: session ?? null, costUsd: null, costUnknown: false, startedAt: cs.clock.iso() }
    const ledgerDir = path.join(dir, 'ledger')
    const adapter = await cs.loadAdapter(seat.model.harness).catch(() => null)
    // An earlier attempt of this seat turn was interrupted (the panel stopped):
    // its own guarded invocations, by id, are checked before anything is asked
    // again. A violation is this turn's answer.
    const interrupted = await readJson(`${base}.pending.json`)
    // Through the adapter that took those snapshots (recorded with the ids),
    // never the one the seat resolves to now. Until that recovery has run, the
    // pending file is not overwritten: the turn is refused instead.
    const recovering = interrupted ? (interrupted.harness ? await cs.loadAdapter(interrupted.harness).catch(() => null) : adapter) : null
    if (interrupted && !recovering) {
      turn.error = { class: 'environment', message: `an interrupted turn of this seat ran on ${interrupted.harness ?? 'an unrecorded harness'}, which cannot be loaded to check it; the seat is not asked again until it can` }
      // Not an answer: nothing is recorded, and the consult's result is not
      // either, so a later consult() checks this seat again (consultOnce finish).
      turn.pendingRecovery = true
      return turn
    }
    // An adapter without the guard (claude) took no snapshot: nothing to check.
    if (interrupted && typeof recovering.recoverPending === 'function') {
      const found = []
      for (const id of [interrupted.initial, interrupted.repair].filter(Boolean)) {
        let r
        try { r = await recovering.recoverPending({ ledgerDir, invocationId: id }) } catch (error) {
          // The check itself failed (a verdict that could not be persisted): not an
          // answer, nothing recorded, the seat stays pending for the next consult().
          turn.error = { class: 'environment', message: `the check of interrupted invocation ${id} of this seat failed: ${error.message}` }
          turn.pendingRecovery = true
          return turn
        }
        if (r?.active) { turn.error = { class: 'environment', message: `invocation ${id} of this seat is still running` }; turn.pendingRecovery = true; return turn }
        if (r?.integrity?.violations?.length) found.push(r.integrity)
      }
      if (found.length) {
        turn.error = { class: 'environment', message: `an interrupted turn of this seat touched the operator's CLI configuration: ${found.flatMap((i) => i.violations.map((v) => `${v.change} ${v.path}`)).join('; ')}`, integrity: found.length === 1 ? found[0] : { kind: 'cli-config', violations: found.flatMap((i) => i.violations), invocations: found } }
        turn.durationMs = 0
        await writeJson(`${base}.turn.json`, turn)
        await cs.acknowledgeSeat(base, recovering, found.map((i) => i.invocationId), ledgerDir)
        return turn
      }
    }
    await writeAtomic(`${base}.prompt.md`, prompt)
    const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), `devpanel-consult-${seat.seat}-`))
    const started = cs.clock.now()
    const ids = { harness: seat.model.harness, initial: `consult-r${round}-${seat.seat}-${crypto.randomUUID()}` }
    const add = (r) => { if (typeof r.costUsd === 'number') turn.costUsd = (turn.costUsd ?? 0) + r.costUsd; else turn.costUnknown = true }
    try {
      await writeJson(`${base}.pending.json`, ids)
      let reply = await invoke({ seat, prompt, session, dir, roots, scratchDir, panel, signal, tag: `r${round}-${seat.seat}`, invocationId: ids.initial })
      add(reply)
      if (!reply.error) {
        await fs.writeFile(`${base}.response.md`, reply.response)
        turn.session = reply.session
        let read = await cs.readOpinion(reply.response, { options, brief })
        if (read.problem && !signal?.aborted) {
          ids.repair = `consult-r${round}-${seat.seat}-repair-${crypto.randomUUID()}`
          await writeJson(`${base}.pending.json`, ids)
          reply = await invoke({ seat, prompt: repairPrompt(read.problem), session: reply.session, dir, roots, scratchDir, panel, signal, tag: `r${round}-${seat.seat}-repair`, invocationId: ids.repair })
          add(reply)
          if (!reply.error) {
            await fs.writeFile(`${base}.repair.response.md`, reply.response)
            turn.session = reply.session
            read = await cs.readOpinion(reply.response, { options, brief })
          }
        }
        if (reply.error) turn.error = reply.error
        else if (read.problem) turn.error = { class: 'contract-violation', message: read.problem }
        else turn.opinion = read.opinion
      } else turn.error = reply.error
    } finally {
      await fs.rm(scratchDir, { recursive: true, force: true })
    }
    turn.durationMs = cs.clock.now() - started
    // A cancelled turn is not an answer about the question: it is asked again when the caller resumes.
    if (turn.error?.class !== 'cancelled') await writeJson(`${base}.turn.json`, turn)
    // Recorded durably above: the adapter stops replaying the violation.
    if (turn.error?.integrity) await cs.acknowledgeSeat(base, adapter, [ids.initial, ids.repair].filter(Boolean), ledgerDir)
    return turn
  }

  return { seatTurn }
}
