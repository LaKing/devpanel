// runs-api part: what getRun reads before it assembles anything: the run record, the lock owner of a
// live-looking run, and the run's snapshot, outputs, prompts and journal.
import fs from 'node:fs/promises'
import path from 'node:path'
import * as store from '../runtime/store.mjs'
import { ownerLiveness } from '../runtime/lock.mjs'
import { LIVE_STATUSES } from '../supervisor.mjs'

export const err = (status, message) => Object.assign(new Error(message), { status })

export async function readRunRecord (issuePath, runId) {
  let run
  try {
    run = await store.readRun(issuePath, runId)
  } catch (error) {
    // Only a missing record is gone: monitoring stops following a run on a 404, and one that cannot be read today may read tomorrow.
    if (error.code === 'ENOENT') throw err(404, 'no such run')
    throw err(503, `this run's record cannot be read: ${error.message}`)
  }
  return run
}

export async function readOwnership (issuePath, runId, run, { isActive, platform }) {
  // A live-looking run this process is not driving, whose lock owner cannot be
  // proved alive or dead: the explanation says so and names the lock.
  let ownership = null
  if (!isActive && LIVE_STATUSES.includes(run.status)) {
    const file = path.join(issuePath, '.run.lock')
    const lock = await fs.readFile(file, 'utf8').then(JSON.parse, () => null)
    if (lock?.owner?.runId === runId && await ownerLiveness(lock.owner, { platform }) === 'unknown') {
      ownership = { state: 'owner-unknown', pid: lock.owner.pid ?? null, host: lock.owner.host ?? null, file }
    }
  }
  return ownership
}

export async function readRunFiles (issuePath, runId, { strict }) {
  const [snapshot, outputs, prompts, events] = await Promise.all([
    store.readSnapshot(issuePath, runId).catch(() => null),
    // With `strict` (the panel's run detail) outputs that exist but cannot be read fail the read (503), never read as none.
    store.readOutputs(issuePath, runId, { strict }).catch((error) => { throw err(503, `this run's outputs cannot be read: ${error.message}`) }),
    store.readPrompts(issuePath, runId),
    store.inspectRunJournal(issuePath, runId)
  ])
  return { snapshot, outputs, prompts, events }
}
