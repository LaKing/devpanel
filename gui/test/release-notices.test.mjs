import { getEventListeners } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { systemClock as clock } from '../server/runtime/clock.mjs'
import { Engine } from '../server/runtime/engine.mjs'
import { holdDriveSlot } from '../server/runtime/drive-slots.mjs'
import { moduleReleaseVersion, releaseModules, takeModules, waitForModuleRelease } from '../server/runtime/module-locks.mjs'
import { releaseNotices } from '../server/runtime/release-notices.mjs'
import { destroyInstance, holdInstance, releaseInstance } from '../server/runtime/stage-instances.mjs'

export const name = 'release notifications retry the normal admission without waiting for a poll'

const poll = 60000
const turn = () => new Promise(resolve => setImmediate(resolve))

export default async function (t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'release-notices-'))
  const controller = new AbortController()
  const { signal } = controller
  const watchdog = setTimeout(() => controller.abort(), 10000)
  try {
    t.section('a release before or after subscription, polling and cancellation')
    const notes = releaseNotices()
    const first = notes.version()
    notes.released('a')
    await notes.wait(['a'], first, poll, signal)
    t.eq('no listener after a release during admission', getEventListeners(signal, 'abort').length, 0)
    const observed = []
    const listen = keys => notes.wait(keys, notes.version(), poll, signal).then(() => observed.push(keys.join()))
    const both = Promise.all([listen(['a', 'b']), listen(['b'])])
    notes.released('c')
    await turn()
    t.eq('neither an older release nor a different key wakes the checks', observed, [])
    notes.released('b')
    await both
    t.eq('everyone waiting on the released key is notified', observed.sort(), ['a,b', 'b'])
    notes.released('a')
    await notes.wait(['unknown'], notes.version(), 1, signal)
    t.eq('polling and notifications drop all listeners', getEventListeners(signal, 'abort').length, 0)
    const stop = new AbortController()
    const current = notes.wait(['a'], notes.version(), poll, stop.signal)
    stop.abort()
    await current
    await notes.wait(['a'], notes.version(), poll, stop.signal)
    t.eq('abort during and before a wait leaves no listener', getEventListeners(stop.signal, 'abort').length, 0)

    t.section('the module file, owner token and pool determine which waiter to wake')
    const pool = 'project'
    const dir = path.join(temp, 'locks')
    const modules = ['@c/test']
    const take = runId => takeModules({ pool, dir, modules, project: pool, issueId: 'issue', issuePath: temp, runId })
    const held = await take('holder')
    const since = moduleReleaseVersion()
    const second = await take('waiter')
    t.eq('the second claim really conflicts', second.conflicts.map(c => c.module), modules)
    let woken = false
    const waiting = waitForModuleRelease(pool, second.conflicts, since, poll, signal, dir).then(() => { woken = true })
    const wrong = await releaseModules({ pool, dir, held: [{ ...held.held[0], token: 'wrong' }] })
    const other = await takeModules({ pool: 'other', dir, modules, project: 'other', issueId: 'issue', issuePath: temp, runId: 'other' })
    await releaseModules({ pool: 'other', dir, held: other.held })
    await turn()
    t.eq('another pool and a rejected token leave it asleep', [wrong, woken], [0, false])
    await releaseModules({ pool, dir, held: held.held })
    await waiting
    const next = await take('waiter')
    t.eq('ordinary acquisition succeeds on retry', [woken, next.held.length, signal.aborted], [true, 1, false])
    await releaseModules({ pool, dir, held: next.held })

    t.section('a release or stop during the engine journal write cannot be lost')
    for (const stop of [false, true]) {
      const holder = runId => takeModules({ pool, modules, project: pool, issueId: 'owner', issuePath: temp, runId })
      const locks = { pool, held: [], owed: modules, project: pool, issueId: 'waiter' }
      let owner = await holder('first')
      const engine = new Engine({ clock, runId: 'waiting', issuePath: temp })
      engine.run = { moduleLocks: locks, startedAt: clock.iso() }
      engine.moduleLockPollMs = poll
      const abort = () => engine.controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      const seen = []
      engine.persist = async event => {
        seen.push(event.holders?.[0]?.runId ?? event.type)
        if (event.type !== 'module-lock-wait') return
        if (stop) return abort()
        await releaseModules({ pool, held: owner.held })
        if (seen.length === 1) owner = await holder('replacement')
      }
      try {
        t.eq('only a new successful claim grants the lock', await engine.takePendingModules(), !stop)
        t.eq('the engine records every holder or the cancellation', seen,
          stop ? ['first', 'module-lock-wait-stopped'] : ['first', 'replacement', 'module-locks-taken'])
        t.eq('one wait closes with no open intervals', [engine.run.moduleLockWaits?.length, engine.openDriveWaits.size, locks.held.length], [1, 0, stop ? 0 : 1])
      } finally {
        signal.removeEventListener('abort', abort)
        await releaseModules({ pool, held: owner.held })
        await releaseModules({ pool, held: locks.held })
      }
    }

    t.section('instance and drive slots released while the start of the wait is being recorded')
    const host = 'stage'
    const opts = { host, kind: 'local', slotsDir: temp, clock, signal, pollMs: poll }
    const hold = (name, onWait) => holdInstance({ ...opts, onWait, runId: name,
      instance: { name, max: 1, root: path.join(temp, name), destroy: { run: 'true' } } })
    for (const destroy of [false, true]) {
      const events = []
      const a = 'release-a-' + destroy
      const b = 'release-b-' + destroy
      try {
        await hold(a)
        const got = await hold(b, async w => {
          events.push([w.phase, w.reason])
          if (w.phase === 'start') {
            if (destroy) await destroyInstance(a, { reason: 'test' })
            else await releaseInstance(a)
          }
        })
        t.eq('one complete instance wait after ' + (destroy ? 'destroy' : 'release'),
          [got.slot, events], [0, [['start', 'instances-full'], ['end', 'instances-full']]])
      } finally { await releaseInstance(a); await releaseInstance(b) }
    }
    const drive = (exclusive, onWait) => holdDriveSlot({ ...opts, exclusive, onWait, result: {}, target: {}, resolved: { host, pinned: {} } })
    for (const exclusive of [false, true]) {
      const events = []
      let owner, next
      try {
        owner = await drive(exclusive)
        next = await drive(!exclusive, async w => {
          events.push(w.phase)
          if (w.phase === 'start') { await owner.release(); owner = null }
        })
        t.eq('a ' + (exclusive ? 'shared' : 'whole-host') + ' drive retries through admission', events, ['start', 'end'])
      } finally { await owner?.release(); await next?.release() }
    }
    t.eq('no long poll expired and no listener remains', [signal.aborted, getEventListeners(signal, 'abort').length], [false, 0])
  } finally {
    clearTimeout(watchdog)
    controller.abort()
    await fs.rm(temp, { recursive: true, force: true })
  }
}
