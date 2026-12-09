// Consult part: settling a consult from its records: the seats that answered, the rounds, and the result.
import fs from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic, writeJson } from '../../runtime/persistence.mjs'
import { NL, readJson } from './basics.mjs'

export function settlePart (cs) {
  /**
   * A seat turn whose violation is recorded counts as settled only once its
   * adapter acknowledged every invocation (resolveConfig returned true): then
   * `<seat>.settled.json` says so. A false, rejected or missing acknowledgement
   * leaves it unsettled (unsettledSeats), so the consult stays open.
   */
  async function acknowledgeSeat (base, adapter, invocationIds, ledgerDir) {
    if (typeof adapter?.resolveConfig !== 'function') return false
    for (const id of invocationIds) {
      // Exactly true: undefined, null, false or a rejection acknowledges nothing.
      if (!await adapter.resolveConfig(id, { ledgerDir }).then((v) => v === true, () => false)) return false
    }
    await writeJson(`${base}.settled.json`, { invocations: invocationIds, at: cs.clock.iso() })
    return true
  }

  /**
   * A recorded seat turn whose violation the adapter has not yet acknowledged
   * (a move still unsynced): replay it from the adapter's ledger and
   * acknowledge it once that verdict is recorded. The turn record already
   * names the violation; this only keeps the route to the replay open.
   */
  async function settleRecorded (base) {
    const turn = await readJson(`${base}.turn.json`)
    const ids = await readJson(`${base}.pending.json`)
    if (!turn?.error?.integrity || !ids?.harness || await readJson(`${base}.settled.json`)) return
    const adapter = await cs.loadAdapter(ids.harness).catch(() => null)
    if (typeof adapter?.resolveConfig !== 'function') return
    const ledgerDir = path.join(path.dirname(path.dirname(base)), 'ledger')
    const invocationIds = [ids.initial, ids.repair].filter(Boolean)
    for (const id of invocationIds) {
      let r = null
      // A replay that throws settles nothing: the seat stays unsettled.
      try { r = await adapter.recoverPending?.({ ledgerDir, invocationId: id }) } catch { return }
      // The replayed verdict (it may have found or moved more) is recorded on
      // the turn before the adapter is told to stop replaying it.
      if (r?.integrity?.violations?.length) {
        turn.error.integrity = turn.error.integrity?.invocationId === id || !turn.error.integrity?.invocations ? r.integrity
          : { ...turn.error.integrity, invocations: turn.error.integrity.invocations.map((i) => (i.invocationId === id ? r.integrity : i)) }
        await writeJson(`${base}.turn.json`, turn)
      }
    }
    await acknowledgeSeat(base, adapter, invocationIds, ledgerDir)
  }

  /**
   * Seat turns not settled: started (pending ids written) and never recorded,
   * an interrupted guarded turn whose check has not run yet; or recorded with a
   * violation its adapter has not acknowledged (no settled marker, acknowledgeSeat).
   * While any exists the consult is not finished, whatever path ends this
   * attempt (consultOnce finish).
   */
  async function unsettledSeats (dir) {
    const open = []
    // Fail closed: what cannot be read counts as unsettled, never as settled.
    let rounds = []
    try { rounds = (await fs.readdir(dir)).filter((n) => /^round-\d+$/.test(n)) } catch (error) { return error.code === 'ENOENT' ? open : [`(consult record unreadable: ${error.code ?? error.message})`] }
    for (const r of rounds) {
      let names
      try { names = await fs.readdir(path.join(dir, r)) } catch (error) { open.push(`${r} (unreadable: ${error.code ?? error.message})`); continue }
      for (const f of names) {
        if (!f.endsWith('.pending.json')) continue
        const seat = f.slice(0, -'.pending.json'.length)
        if (!names.includes(`${seat}.turn.json`)) { open.push(`${r}/${seat}`); continue }
        if (names.includes(`${seat}.settled.json`)) continue
        const turn = await readJson(path.join(dir, r, `${seat}.turn.json`)).catch(() => undefined)
        if (turn === undefined || turn === null || turn.error?.integrity) open.push(`${r}/${seat}`)
      }
    }
    return open
  }

  /** Every recorded seat turn of a consult, for settleRecorded. */
  async function settleConsult (dir) {
    let rounds = []
    try { rounds = (await fs.readdir(dir)).filter((n) => /^round-\d+$/.test(n)) } catch { return }
    for (const r of rounds) {
      for (const f of await fs.readdir(path.join(dir, r)).catch(() => [])) {
        if (f.endsWith('.pending.json')) await settleRecorded(path.join(dir, r, f.slice(0, -'.pending.json'.length)))
      }
    }
  }

  /**
   * The round's directory, created and made durable along its whole chain
   * once, before any seat of the round starts: no seat writes or acknowledges
   * inside a directory whose entry is not yet synced (persistence.mjs prepare).
   */
  const ensureRound = (dir, round) => writeAtomic(path.join(dir, `round-${round}`, 'round.json'), JSON.stringify({ round }) + NL)

  return { acknowledgeSeat, settleRecorded, unsettledSeats, settleConsult, ensureRound }
}
