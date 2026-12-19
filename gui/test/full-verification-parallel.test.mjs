import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { holdInstance, releaseInstance } from '../server/runtime/stage-instances.mjs'
import { createCycleGates } from '../server/cycle-gates.mjs'
import { withStageInstance } from '../server/runtime/checks.mjs'
import { parallelBrowserDrive } from '../server/runtime/parallel-browser.mjs'
import { instanceCycleTarget } from '../server/runtime/full-verification-drive.mjs'
import { cycleInstanceName } from '../server/runtime/instance-drive.mjs'

export const name = 'Full verification parallelism, admission and cancellation'

export default async function (t) {
  const gates = createCycleGates()
  const record = { project: 'app', runId: 'r', whole: false, writes: true }
  const gate = gates.gateFor(record)
  const owner = { root: '/instances', name: 'dp-fv-x', cap: 4 }
  const instance = { ...owner, name: 'dp-task' }
  const freeze = cycleId => gates.setFreeze({ cycleId, hosts: [{ host: 'stage' }], snapshotted: { repositories: ['/src'] } })
  freeze('a')
  const waiting = gate.tryDrive('stage', { instance }).wait
  const regular = gate.tryDrive('stage').wait
  const write = gate.tryWrite(['/src']).wait
  t.ok('before the cycle holds a slot everything waits', waiting && regular && write)
  t.eq('an old cycle cannot reopen admission', gates.allowInstances('old', 'stage', owner), false)
  gates.allowInstances('a', 'stage', owner)
  t.eq('only a private instance is woken', [waiting.ended?.released, regular.ended, write.ended], [true, null, null])
  for (const bad of [owner, { ...instance, root: '/other' }, { ...instance, cap: 5 }, { ...instance, cap: 1 }]) {
    t.ok('incompatible instance waits', gate.tryDrive('stage', { instance: bad }).wait)
  }
  const { ticket } = gate.tryDrive('stage', { instance })
  t.eq('parallel ticket recorded', ticket?.parallelCycle, 'a')
  t.ok('cannot upgrade to a snapshot write', gate.tryWrite(['/src'], { held: ticket }).wait)
  t.ok('cannot upgrade to shared drive', gate.tryDrive('stage', { held: ticket }).wait)
  gates.thaw('a')
  freeze('b')
  t.ok('permission expires with cycle', gate.tryDrive('stage', { instance }).wait)
  t.ok('next freeze drains the still live ticket', gates.pending().some(t => t.id === ticket.id))
  ticket.release()
  gates.thaw('b')

  t.section('a queued check cannot take the slot needed by a deferred stage')
  const slotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cycle-slots-'))
  freeze('reserved')
  gates.allowInstances('reserved', 'stage', owner)
  const take = (name, options) => holdInstance({
    instance: { name, root: path.join(slotsDir, name), max: 2, tryOnly: true, destroy: { run: 'true' } },
    host: 'stage', kind: 'local', runId: name, slotsDir, ...options
  })
  const checkGate = { tryDrive: host => gate.tryDrive(host, { instance: { ...instance, cap: 2 } }) }
  try {
    const task = await take('test-check', { gate: checkGate })
    task.ticket.release()
    const stage = await take('test-deferred')
    t.eq('task uses the spare slot, framework gets slot zero', [task.slot, stage.slot], [1, 0])
  } finally {
    await releaseInstance('test-check')
    await releaseInstance('test-deferred')
    await fs.rm(slotsDir, { recursive: true, force: true })
    gates.thaw('reserved')
  }

  t.section('shared limits apply only to private checks during the frozen cycle')
  const limitedSlots = await fs.mkdtemp(path.join(os.tmpdir(), 'limited-cycle-slots-'))
  const requested = new Set()
  const request = async (name, gated = false) => {
    requested.add(name)
    return take(name, { slotsDir: limitedSlots,
      instance: { name, root: path.join(limitedSlots, name), max: 4, tryOnly: true, destroy: { run: 'true' } },
      gate: gated ? checkGate : null })
  }
  const refused = name => request(name, true).then(() => false, e => e.code === 'INSTANCE_POOL_FULL')
  freeze('limited')
  try {
    const limited = { ...owner, sharedSlotLimit: 2 }
    gates.allowInstances('limited', 'stage', limited)
    for (const slot of [0, 2, 3]) t.ok('already held slot ' + slot + ' waits', gate.tryDrive('stage', { instance: { ...instance, slot } }).wait)
    const reuse = gate.tryDrive('stage', { instance: { ...instance, slot: 1 } }).ticket
    t.eq('the ticket carries the cycle budget', reuse?.sharedSlotLimit, 2)
    reuse.release()
    const primary = await request('test-main')
    const service = await request('test-services')
    t.eq('cycle takes both slots', [primary.slot, service.slot], [0, 1])
    t.ok('no third drive while both are busy', await refused('test-extra'))
    const previous = await request('test-previous')
    t.eq('unrelated prior holder in a higher slot', previous.slot, 2)
    await releaseInstance('test-services')
    t.ok('a high slot still counts against the pool', await refused('test-extra'))
    await releaseInstance('test-previous')
    const race = await Promise.allSettled([request('test-a', true), request('test-b', true)])
    const winners = race.filter(x => x.status === 'fulfilled')
    t.eq('two private waiters claim at most the released slot', winners.map(x => x.value.slot), [1])
    t.eq('second check gets a clean refusal', race.filter(x => x.reason?.code === 'INSTANCE_POOL_FULL').length, 1)
    for (const result of winners) result.value.ticket.release()
    gates.thaw('limited')
    const normal = await request('test-restored', true)
    t.eq('thaw restores ordinary capacity', normal.slot, 2)
    normal.ticket.release()
    freeze('none')
    gates.allowInstances('none', 'stage', { ...owner, sharedSlotLimit: 1 })
    t.ok('one slot admits no private drive', gate.tryDrive('stage', { instance }).wait)
  } finally {
    for (const name of requested) await releaseInstance(name)
    await fs.rm(limitedSlots, { recursive: true, force: true })
    gates.thaw('limited')
    gates.thaw('none')
  }

  t.section('only private module checks without a dependency sync ask to overlap')
  for (const [tier, changed, eligible] of [['modules', false, true], ['targeted', false, true], ['modules', true, false], ['full', false, false]]) {
    let identity
    const target = { kind: 'ssh', tier, stageInstance: { name: 'dp-x', root: '/instances/dp-x', syncDependencies: { run: 'sync {{changed}}' } } }
    const stop = new Error('stop before taking a slot')
    try {
      await withStageInstance({ target, host: 'stage', result: {}, driveTiming: {},
        entries: changed ? [{ path: 'package.json', status: 'modified' }] : [],
        gate: { tryDrive: (host, opts) => { identity = opts?.instance; throw stop } } })
    } catch (e) { if (e !== stop) throw e }
    t.eq(tier + ' manifest change ' + changed, Boolean(identity), eligible)
  }

  t.section('a primary error joins the browser before leaving the workspace')
  const cmd = id => ({ id, run: 'true {{instance}}' })
  const infra = { staging: { ssh: {} }, testDrive: { modules: {
    lint: cmd('lint'), load: cmd('load'), restart: cmd('restart'), ready: cmd('ready'),
    instance: { root: '/instances', create: cmd('create'), start: cmd('start'), destroy: cmd('destroy'),
      fullSuite: { parallelBrowser: true, test: cmd('suite'), browser: cmd('browser') } }
  } } }
  const cycleId = '2026-12-12.1'
  const project = 'app'
  const args = { target: instanceCycleTarget(infra, cycleInstanceName(cycleId, project)), clock: Date, dirName: 'full' }
  const order = []
  const drive = async a => {
    if (a.dirName === 'full') {
      a.onInstanceHeld(owner)
      throw new Error('primary failed')
    }
    await new Promise(resolve => setImmediate(resolve))
    order.push('browser ended')
    return {}
  }
  try { await parallelBrowserDrive({ infra, cycleId, project, drive })(args) } catch (e) { order.push(e.message) }
  t.eq('no background browser on cleanup', order, ['browser ended', 'primary failed'])
  const mismatch = await parallelBrowserDrive({ infra, cycleId, project, drive: async a => {
    a.onInstanceHeld?.(owner)
    return { result: 'passed', treeIdentity: a.dirName, stageInstance: a.target.stageInstance, commands: [] }
  } })(args)
  t.eq('different tree or missing browser evidence fails closed', mismatch.result, 'unavailable')

  t.section('a refused reservation gives no permission to overlap an unfinished suite')
  for (const [failure, result, command] of [
    ['partition', { partitionFailure: true }, { passed: false, exitCode: 1 }],
    ['timeout', {}, { timedOut: true, passed: false, exitCode: 1 }],
    ['transport', {}, { passed: false, exitCode: 255 }],
    ['signal', {}, { passed: false, exitCode: 1, signal: 'SIGTERM' }],
    ['lost', { result: 'unavailable' }, { passed: true, exitCode: 0 }]
  ]) {
    const names = []
    const check = await parallelBrowserDrive({ infra, cycleId, project, drive: async a => {
      names.push(a.dirName)
      if (a.dirName === 'full-browser') return { result: 'unavailable', instancePoolFull: true }
      a.onInstanceHeld?.(owner)
      return { result: 'failed', ...result, treeIdentity: 'tree', stageInstance: { ...a.target.stageInstance, state: 'live' },
        commands: [{ id: 'suite', ...command }] }
    } })(args)
    t.eq(failure + ' cannot start a browser on the primary', [names, check.result, check.browserFailure], [['full', 'full-browser'], 'unavailable', true])
  }
}
