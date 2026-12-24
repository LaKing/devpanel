import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { addSample, commandResources, parseSample, watchDrive } from '../server/runtime/drive-resources.mjs'
import { holdInstance, holdsInstance, releaseInstance } from '../server/runtime/stage-instances.mjs'
import { attemptTiming } from '../server/runtime/check-timings.mjs'

export const name = 'drive memory, swap, GC, instance evidence and pressure admission'

export default async function (t) {
  const host = {}
  const first = parseSample('MemAvailable: 600 kB\nSwapTotal: 900 kB\nSwapFree: 500 kB\n', 'pswpin 123\npswpout 5', 'some avg10=3.12 avg60=4\nfull avg10=0.25 avg60=3', 10)
  const next = parseSample('MemAvailable: 490 kB\nSwapTotal: 900 kB\nSwapFree: 400 kB\n', 'pswpin 133\npswpout 25', 'some avg10=1.5 avg60=2\nfull avg10=1.25 avg60=0', 2010)
  addSample(host, first)
  addSample(host, next, first)
  t.eq('host readings in their own units', host, { minAvailableKiB: 490, maxSwapKiB: 500, maxSomeAvg10: 3.12, maxFullAvg10: 1.25, samples: 2, inPages: 10, peakInPagesPerSec: 5, outPages: 20, peakOutPagesPerSec: 10 })
  addSample(host, { ...first, at: 3010 }, next)
  t.eq('counter reset ignored', host.inPages, 10)
  const blank = {}
  addSample(blank, parseSample('', '', '', 1))
  t.eq('missing metrics stay absent', blank, { samples: 1 })
  const gc = commandResources({}, { stderr: '(garbage collector) 5225ms\n(garbage collector) 5225ms', stdout: '(garbage collector) 500ms' })
  t.eq('repeated CPU profiles never sum', gc, { gcProfileMaxMs: 5225 })
  const memory = { stdout: 'MemoryCurrent=100\nMemoryPeak=140\nMemoryMax=500\nMemorySwapPeak=18446744073709551615\nMemorySwapCurrent=[not set]\n' }
  const collected = commandResources({ id: 'collect-instance-memory', passed: true }, memory)
  t.eq('only available fields', collected, { instance: { MemoryCurrent: 100, MemoryPeak: 140 } })
  t.eq('arbitrary commands cannot inject instance observations', commandResources({ passed: true }, memory), {})
  const points = [first, next]
  const finish = watchDrive({ readPoint: () => points.shift(), intervalMs: 60_000 })
  const resources = await finish([{ ...gc }, { fromSmoke: true, gcProfileMaxMs: 6400 }, { instanceMemory: collected.instance }])
  t.eq('short drive measured at both ends', [resources.host.samples, resources.host.inPages, resources.gcProfileMaxMs, resources.instance.MemoryPeak], [2, 10, 5225, 140])
  const timing = attemptTiming({ resources, stored: { tested: true, tests: { fresh: 1, reused: 2 }, saved: { ms: 56 } } })
  t.eq('history keeps both', [timing.resources.gcProfileMaxMs, timing.cache], [5225, { fresh: 1, reused: 2, savedMs: 56, unknown: 0 }])
  const unmeasured = await watchDrive({ readPoint: async () => { throw new Error('inaccessible') } })([])
  t.eq('sampling failure can never certify or fail a drive', unmeasured.host, {})
  const slotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-pressure-'))
  const instance = { name: 'dp-pressure', root: '/tmp/dp-pressure', destroy: { run: 'true' } }
  let tickets = 0, now = 0
  const gate = { tryDrive: () => { tickets++; return { ticket: { release: () => { tickets-- } } } } }
  const waits = []
  const args = { instance, host: 'local', kind: 'local', gate, slotsDir, pressureLimit: 10, pollMs: 1,
    clock: { iso: () => new Date(now).toISOString(), now: () => now },
    onWait: async ({ phase, reason }) => { waits.push([phase, reason, tickets]) } }
  try {
    const psi = [12, 10, 3]
    const slot = await holdInstance({ ...args, readPressure: () => psi.shift() })
    t.eq('high PSI followed by recovery, no tickets held while waiting', waits, [['start', 'memory-pressure', 0], ['end', 'memory-pressure', 1]])
    t.eq('recovery admits one', [slot.fresh, tickets], [true, 1])
    slot.ticket.release()
    const kept = await holdInstance({ ...args, readPressure: () => { throw new Error('existing instance') } })
    t.eq('the running instance can finish', kept.fresh, false)
    await releaseInstance(instance.name)
    const spare = await holdInstance({ ...args, instance: { ...instance, tryOnly: true }, readPressure: () => 11 }).catch(e => e)
    t.eq('parallel speculation falls back to one slot', [spare.code, tickets], ['INSTANCE_POOL_FULL', 0])
    const full = await holdInstance({ ...args, readPressure: () => { now += 90_000; return 10 } }).catch(e => e)
    t.eq('bounded deferral', [full.code, holdsInstance(instance.name), tickets], ['MEMORY_PRESSURE', false, 0])
    const controller = new AbortController()
    const aborted = await holdInstance({ ...args, signal: controller.signal, readPressure: () => { controller.abort(); return 20 } }).catch(e => e)
    t.eq('cancellable with no leaks', [aborted.name, holdsInstance(instance.name), tickets], ['AbortError', false, 0])
    const unavailable = await holdInstance({ ...args, readPressure: () => null })
    t.eq('no PSI on this platform', unavailable.fresh, true)
    unavailable.ticket.release()
    await releaseInstance(instance.name)
    const off = await holdInstance({ ...args, pressureLimit: null, readPressure: () => { throw new Error('disabled') } })
    t.eq('default off', off.fresh, true)
    off.ticket.release()
  } finally {
    await releaseInstance(instance.name)
    await fs.rm(slotsDir, { recursive: true, force: true })
  }
}
